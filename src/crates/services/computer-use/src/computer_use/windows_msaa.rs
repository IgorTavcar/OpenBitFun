//! Windows MSAA (Microsoft Active Accessibility) tree walker — UIA fallback.
//!
//! Ported from cua-driver-rs v0.6.8 (`platform-windows/src/msaa.rs`).
//!
//! SAL/VCL can return an empty UIA tree. Read legacy roles and states through
//! oleacc.dll on the existing provider worker when a UIA request returns
//! without a usable tree. A blocked UIA provider still owns that worker.
//! MSAA role hints describe the control. They do not grant input authority or
//! permit retrying a failed UIA action at screen coordinates.

use std::ptr::null_mut;

use openbitfun_agent_tools::computer_use_host::error::{OpenBitFunError, OpenBitFunResult};
use windows::core::Interface;
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Variant::{VARIANT, VT_I4};
use windows::Win32::UI::Accessibility::{AccessibleObjectFromWindow, IAccessible};
use windows::Win32::UI::WindowsAndMessaging::{
    GetClassNameW, STATE_SYSTEM_COLLAPSED, STATE_SYSTEM_EXPANDED, STATE_SYSTEM_FOCUSED,
    STATE_SYSTEM_SELECTABLE, STATE_SYSTEM_SELECTED,
};

use super::windows_ax_ui::{request_checkpoint, TreeBudget, UiaNode};

// winuser.h. The generated STATE_SYSTEM_UNAVAILABLE binding belongs to the
// otherwise unused Win32_UI_Controls feature.
const STATE_SYSTEM_UNAVAILABLE: u32 = 0x1;

/// `OBJID_CLIENT` — request the `IAccessible` for the window's client area.
const OBJID_CLIENT: u32 = 0xFFFFFFFC;
/// `CHILDID_SELF` — identify the object itself rather than one of its children.
const CHILDID_SELF: i32 = 0;

// MSAA role codes (subset; full list in winuser.h / oleacc.h).
const ROLE_SYSTEM_TITLEBAR: i32 = 0x01;
const ROLE_SYSTEM_MENUBAR: i32 = 0x02;
const ROLE_SYSTEM_SCROLLBAR: i32 = 0x03;
const ROLE_SYSTEM_WINDOW: i32 = 0x09;
const ROLE_SYSTEM_CLIENT: i32 = 0x0A;
const ROLE_SYSTEM_MENUPOPUP: i32 = 0x0B;
const ROLE_SYSTEM_MENUITEM: i32 = 0x0C;
const ROLE_SYSTEM_TOOLTIP: i32 = 0x0D;
const ROLE_SYSTEM_DIALOG: i32 = 0x12;
const ROLE_SYSTEM_GROUPING: i32 = 0x14;
const ROLE_SYSTEM_TOOLBAR: i32 = 0x16;
const ROLE_SYSTEM_STATUSBAR: i32 = 0x17;
const ROLE_SYSTEM_LINK: i32 = 0x1E;
const ROLE_SYSTEM_LIST: i32 = 0x21;
const ROLE_SYSTEM_LISTITEM: i32 = 0x22;
const ROLE_SYSTEM_PAGETAB: i32 = 0x25;
const ROLE_SYSTEM_GRAPHIC: i32 = 0x28;
const ROLE_SYSTEM_STATICTEXT: i32 = 0x29;
const ROLE_SYSTEM_TEXT: i32 = 0x2A;
const ROLE_SYSTEM_PUSHBUTTON: i32 = 0x2B;
const ROLE_SYSTEM_CHECKBUTTON: i32 = 0x2C;
const ROLE_SYSTEM_RADIOBUTTON: i32 = 0x2D;
const ROLE_SYSTEM_COMBOBOX: i32 = 0x2E;
const ROLE_SYSTEM_PROGRESSBAR: i32 = 0x30;
const ROLE_SYSTEM_SLIDER: i32 = 0x33;
/// Preserved verbatim — Windows' built-in MSAA→UIA proxy collapses this to a
/// featureless `SplitButton`; MSAA keeps it so `expand` can address the
/// dropdown half separately.
const ROLE_SYSTEM_BUTTONDROPDOWN: i32 = 0x38;
const ROLE_SYSTEM_BUTTONMENU: i32 = 0x39;
const ROLE_SYSTEM_BUTTONDROPDOWNGRID: i32 = 0x3A;
const ROLE_SYSTEM_PAGETABLIST: i32 = 0x3C;
const ROLE_SYSTEM_SPLITBUTTON: i32 = 0x3E;

/// Default depth cap; mirrors cua-driver-rs and the UIA path.
const MAX_DEPTH: usize = 25;
/// Default total-element cap; mirrors cua-driver-rs and the UIA path.
const MAX_TOTAL_ELEMENTS: usize = 5000;

/// Walk the MSAA tree for the window with the given HWND.
///
/// Used when UIA returned no usable tree for a SAL/VCL target.
pub(super) fn walk_msaa_tree(hwnd: isize, max_depth: usize) -> OpenBitFunResult<Vec<UiaNode>> {
    // run_uia owns the MTA and its retained interfaces for the whole worker
    // lifetime. Do not try to switch this thread to an STA for the fallback.
    request_checkpoint("msaa_window")?;
    let hwnd_win = HWND(hwnd as *mut _);
    let mut raw_root: *mut std::ffi::c_void = null_mut();
    // `AccessibleObjectFromWindow` returns the IAccessible for the window's
    // client area (OBJID_CLIENT) via the IID we pass.
    let iid = IAccessible::IID;
    // SAFETY: `raw_root` is a valid out-pointer for the requested `IAccessible`
    // IID. The API owns initialization and reports invalid HWNDs as errors.
    let res = unsafe {
        AccessibleObjectFromWindow(
            hwnd_win,
            OBJID_CLIENT,
            &iid,
            &mut raw_root as *mut _ as *mut _,
        )
    };
    if res.is_err() || raw_root.is_null() {
        return Err(OpenBitFunError::tool(format!(
            "MSAA AccessibleObjectFromWindow failed for hwnd 0x{hwnd:x}: {res:?}."
        )));
    }
    // SAFETY: success returned a non-null COM pointer for exactly
    // `IAccessible::IID`; ownership is transferred into the interface wrapper.
    let root: IAccessible = unsafe { IAccessible::from_raw(raw_root) };

    let mut nodes: Vec<UiaNode> = Vec::new();
    let mut budget = TreeBudget::new(MAX_TOTAL_ELEMENTS, max_depth.min(MAX_DEPTH));
    walk(&root, 0, None, &mut nodes, &mut budget)?;

    log::debug!(
        "MSAA walk for hwnd 0x{hwnd:x} produced {} nodes ({} actionable).",
        nodes.len(),
        nodes.iter().filter(|n| !n.actions.is_empty()).count()
    );

    Ok(nodes)
}

/// SAL/VCL window classes (LibreOffice and OpenOffice) support legacy observation.
pub(super) fn is_sal_vcl_window(hwnd: isize) -> bool {
    match window_class_name(hwnd) {
        Some(class) if class.starts_with("SAL") => {
            log::debug!(
                "MSAA fallback selected: hwnd 0x{hwnd:x} class \"{class}\" is a SAL/VCL window."
            );
            true
        }
        Some(_) => false,
        None => false,
    }
}

/// Read the window class name via `GetClassNameW`. Returns `None` on failure or
/// an empty name. The buffer is sized to the documented window-class-name max
/// (256 wchars); class names longer than that are truncated by the API, which is
/// fine because the SAL prefix lives in the first 3 characters.
fn window_class_name(hwnd: isize) -> Option<String> {
    const BUF_LEN: usize = 256;
    let mut buf = [0u16; BUF_LEN];
    // SAFETY: `GetClassNameW` writes up to `BUF_LEN` wchars into `buf` and
    // returns the count (excluding the NUL terminator). `hwnd` is treated as an
    // opaque handle; an invalid handle yields a 0 return, handled below.
    let n = unsafe { GetClassNameW(HWND(hwnd as *mut std::ffi::c_void), &mut buf) };
    if n <= 0 {
        return None;
    }
    let len = n as usize;
    String::from_utf16(&buf[..len])
        .ok()
        .filter(|s| !s.is_empty())
}

#[derive(Debug, PartialEq)]
struct LegacyState {
    enabled: bool,
    focused: bool,
    selected: Option<bool>,
    expanded: Option<bool>,
}

fn legacy_state(flags: u32) -> LegacyState {
    LegacyState {
        enabled: flags & STATE_SYSTEM_UNAVAILABLE == 0,
        focused: flags & STATE_SYSTEM_FOCUSED != 0,
        selected: (flags & (STATE_SYSTEM_SELECTABLE | STATE_SYSTEM_SELECTED) != 0)
            .then_some(flags & STATE_SYSTEM_SELECTED != 0),
        expanded: match flags & (STATE_SYSTEM_EXPANDED | STATE_SYSTEM_COLLAPSED) {
            STATE_SYSTEM_EXPANDED => Some(true),
            STATE_SYSTEM_COLLAPSED => Some(false),
            _ => None,
        },
    }
}

fn walk(
    acc: &IAccessible,
    depth: usize,
    parent_idx: Option<u32>,
    nodes: &mut Vec<UiaNode>,
    budget: &mut TreeBudget,
) -> OpenBitFunResult<()> {
    request_checkpoint("msaa_role")?;
    // SAFETY: constructs the documented `VT_I4` representation used by MSAA
    // for `CHILDID_SELF` and the child indices below.
    let self_var = unsafe { child_id_variant(CHILDID_SELF) };

    // Properties — each call wrapped to swallow per-element COM errors.
    let role_int: Option<i32> = unsafe { acc.get_accRole(&self_var) }
        .ok()
        .and_then(|v| unsafe { variant_to_i32(&v) });
    request_checkpoint("msaa_name")?;
    let name: Option<String> = unsafe { acc.get_accName(&self_var) }
        .ok()
        .map(|b| b.to_string())
        .filter(|s| !s.trim().is_empty());
    request_checkpoint("msaa_default_action")?;
    let default_action: Option<String> = unsafe { acc.get_accDefaultAction(&self_var) }
        .ok()
        .map(|b| b.to_string())
        .filter(|s| !s.trim().is_empty());

    request_checkpoint("msaa_state")?;
    let state = legacy_state(
        unsafe { acc.get_accState(&self_var) }
            .ok()
            .and_then(|v| unsafe { variant_to_i32(&v) })
            .unwrap_or(0) as u32,
    );
    let role = role_int.unwrap_or(0);
    let actions = actions_for(role, default_action.as_deref());
    let mut next_parent = parent_idx;
    if !actions.is_empty() || name.is_some() || state.focused {
        request_checkpoint("msaa_location")?;
        let (mut l, mut t, mut w, mut h) = (0i32, 0i32, 0i32, 0i32);
        let rect = if unsafe { acc.accLocation(&mut l, &mut t, &mut w, &mut h, &self_var) }.is_ok()
            && w > 0
            && h > 0
        {
            l.checked_add(w)
                .zip(t.checked_add(h))
                .map(|(r, b)| (l, t, r, b))
        } else {
            None
        };
        next_parent = Some(nodes.len() as u32);
        nodes.push(UiaNode {
            control_type: role_to_control_type(role),
            name,
            value: None,
            automation_id: None,
            help_text: None,
            actions: if state.enabled { actions } else { vec![] },
            element: acc.cast().ok(),
            rect,
            msaa_role: role_int,
            depth,
            parent_idx,
            enabled: state.enabled,
            focused: state.focused,
            selected: state.selected,
            expanded: state.expanded,
        });
    }

    if !budget.can_descend(depth) {
        return Ok(());
    }
    request_checkpoint("msaa_child_count")?;
    let child_count = unsafe { acc.accChildCount() }.unwrap_or(0);
    for i in 1..=child_count {
        if !budget.take_child(depth) {
            break;
        }
        request_checkpoint("msaa_child")?;
        let child_var = unsafe { child_id_variant(i) };
        if let Ok(child_disp) = unsafe { acc.get_accChild(&child_var) } {
            request_checkpoint("msaa_child_interface")?;
            if let Ok(child_acc) = child_disp.cast::<IAccessible>() {
                walk(&child_acc, depth + 1, next_parent, nodes, budget)?;
            }
        }
    }
    Ok(())
}

/// Construct a `VT_I4` VARIANT carrying `id` (used for `CHILDID_SELF` and child
/// indices). The `windows` 0.61 crate exposes `VARIANT` as a `#[repr(C)]` struct
/// with no `From<i32>` helper (the 0.58 `windows::core::VARIANT` wrapper was
/// removed), so `vt` + `lVal` are set manually on a zeroed variant. The
/// `VARIANT_0.Anonymous` field is `ManuallyDrop<VARIANT_0_0>` inside a union;
/// the borrow checker refuses to auto-`DerefMut` it for a write, so the
/// `ManuallyDrop` is dereferenced explicitly.
unsafe fn child_id_variant(id: i32) -> VARIANT {
    let mut var = VARIANT::default();
    // SAFETY: `VARIANT::default` is initialized, and setting `vt = VT_I4`
    // selects the `lVal` union member written immediately afterward.
    unsafe {
        (*var.Anonymous.Anonymous).vt = VT_I4;
        (*var.Anonymous.Anonymous).Anonymous.lVal = id;
    }
    var
}

/// Read a `VT_I4` out of a VARIANT. `get_accRole` returns `VT_I4` in practice
/// (custom roles may arrive as `VT_BSTR`, which we map to `None` = unknown).
unsafe fn variant_to_i32(v: &VARIANT) -> Option<i32> {
    // SAFETY: the `lVal` union member is read only after the discriminant is
    // confirmed to be `VT_I4`.
    unsafe {
        if (*v.Anonymous.Anonymous).vt == VT_I4 {
            Some((*v.Anonymous.Anonymous).Anonymous.lVal)
        } else {
            None
        }
    }
}

/// Map an MSAA role id to a `control_type` string matching the UIA path. For
/// roles not in this list we emit `Role_<hex>` so the agent still sees something
/// diagnostic.
fn role_to_control_type(role: i32) -> String {
    match role {
        ROLE_SYSTEM_TITLEBAR => "TitleBar",
        ROLE_SYSTEM_MENUBAR => "MenuBar",
        ROLE_SYSTEM_SCROLLBAR => "ScrollBar",
        ROLE_SYSTEM_WINDOW => "Window",
        ROLE_SYSTEM_CLIENT => "Pane",
        ROLE_SYSTEM_MENUPOPUP => "Menu",
        ROLE_SYSTEM_MENUITEM => "MenuItem",
        ROLE_SYSTEM_TOOLTIP => "ToolTip",
        ROLE_SYSTEM_DIALOG => "Window",
        ROLE_SYSTEM_GROUPING => "Group",
        ROLE_SYSTEM_TOOLBAR => "ToolBar",
        ROLE_SYSTEM_STATUSBAR => "StatusBar",
        ROLE_SYSTEM_LINK => "Hyperlink",
        ROLE_SYSTEM_LIST => "List",
        ROLE_SYSTEM_LISTITEM => "ListItem",
        ROLE_SYSTEM_PAGETAB => "TabItem",
        ROLE_SYSTEM_PAGETABLIST => "Tab",
        ROLE_SYSTEM_GRAPHIC => "Image",
        ROLE_SYSTEM_STATICTEXT => "Text",
        ROLE_SYSTEM_TEXT => "Edit",
        ROLE_SYSTEM_PUSHBUTTON => "Button",
        ROLE_SYSTEM_CHECKBUTTON => "CheckBox",
        ROLE_SYSTEM_RADIOBUTTON => "RadioButton",
        ROLE_SYSTEM_COMBOBOX => "ComboBox",
        ROLE_SYSTEM_PROGRESSBAR => "ProgressBar",
        ROLE_SYSTEM_SLIDER => "Slider",
        ROLE_SYSTEM_BUTTONDROPDOWN
        | ROLE_SYSTEM_BUTTONMENU
        | ROLE_SYSTEM_BUTTONDROPDOWNGRID
        | ROLE_SYSTEM_SPLITBUTTON => "SplitButton",
        0 => "Unknown",
        other => return format!("Role_0x{:X}", other),
    }
    .into()
}

/// Preserve observed dropdown semantics separately from the default action.
fn actions_for(role: i32, default_action: Option<&str>) -> Vec<String> {
    let has_action = default_action
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    let mut actions = Vec::new();

    let is_dropdown = matches!(
        role,
        ROLE_SYSTEM_BUTTONDROPDOWN
            | ROLE_SYSTEM_BUTTONMENU
            | ROLE_SYSTEM_BUTTONDROPDOWNGRID
            | ROLE_SYSTEM_SPLITBUTTON
    );
    let is_clickable = matches!(
        role,
        ROLE_SYSTEM_PUSHBUTTON
            | ROLE_SYSTEM_CHECKBUTTON
            | ROLE_SYSTEM_RADIOBUTTON
            | ROLE_SYSTEM_LINK
            | ROLE_SYSTEM_MENUITEM
            | ROLE_SYSTEM_LISTITEM
            | ROLE_SYSTEM_PAGETAB
            | ROLE_SYSTEM_COMBOBOX
    );

    if has_action || is_dropdown || is_clickable {
        actions.push("invoke".into());
    }
    if is_dropdown {
        actions.push("expand".into());
    }
    actions
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_state_distinguishes_unknown_from_disabled_or_collapsed() {
        assert_eq!(
            legacy_state(0),
            LegacyState {
                enabled: true,
                focused: false,
                selected: None,
                expanded: None,
            }
        );
        let state = legacy_state(
            STATE_SYSTEM_UNAVAILABLE | STATE_SYSTEM_SELECTABLE | STATE_SYSTEM_COLLAPSED,
        );
        assert!(!state.enabled);
        assert_eq!(state.selected, Some(false));
        assert_eq!(state.expanded, Some(false));
        let state =
            legacy_state(STATE_SYSTEM_FOCUSED | STATE_SYSTEM_SELECTED | STATE_SYSTEM_EXPANDED);
        assert!(state.focused);
        assert_eq!(state.selected, Some(true));
        assert_eq!(state.expanded, Some(true));
    }
}

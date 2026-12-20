//! AX-first writers: prefer `AXUIElementPerformAction` /
//! `AXUIElementSetAttributeValue` over synthetic `CGEvent` injection.
//!
//! The dispatch layer's contract:
//!   1. Resolve `(pid, idx)` to a live `AxRef` via `macos_ax_dump::cached_ref`.
//!   2. Try the AX path here without activating the target. The target owns
//!      the semantic action's effects; dispatch alone does not verify them.
//!   3. Only preflight/unsupported outcomes may select `macos_bg_input`.
//!      An attempted mutation with an unknown outcome must never be replayed.
//!
//! Target applications decide which semantic operations they accept.

#![allow(dead_code)]

use super::macos_ax_dispatch::{
    copy_action_names as AXUIElementCopyActionNames,
    copy_attribute_value as AXUIElementCopyAttributeValue,
    is_attribute_settable as AXUIElementIsAttributeSettable,
    perform_action as AXUIElementPerformAction,
    set_input_attribute_value as AXUIElementSetAttributeValue,
};
use crate::computer_use::macos_ax_dump::AxRef;
use core_foundation::array::{CFArray, CFArrayRef};
use core_foundation::base::{CFGetTypeID, CFRange, CFType, CFTypeRef, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::string::{CFString, CFStringGetTypeID, CFStringRef};
use openbitfun_agent_tools::computer_use_host::{find_utf16_text_selection, TextSelectionMode};
use std::ffi::c_void;
use std::sync::{Mutex, OnceLock};

type AXUIElementRef = *const std::ffi::c_void;

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXUIElementGetPid(element: AXUIElementRef, pid: *mut i32) -> i32;
    fn AXValueCreate(kind: u32, value: *const std::ffi::c_void) -> CFTypeRef;
    fn AXValueGetType(value: *const c_void) -> u32;
    fn AXValueGetValue(value: *const c_void, the_type: u32, ptr: *mut c_void) -> bool;
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    fn CFEqual(a: CFTypeRef, b: CFTypeRef) -> u8;
    fn CFRetain(cf: CFTypeRef) -> CFTypeRef;
}

/// Result of an AX-first attempt.
#[derive(Debug)]
pub(super) enum AxWriteOutcome {
    /// The AX call succeeded — no fallback needed.
    Ok,
    /// AX rejected the call. Only an explicitly unsupported operation permits
    /// event injection; other failures may have an unknown mutation outcome.
    Unavailable(i32),
}

fn can_write(target: AxRef) -> bool {
    if target.0.is_null() || super::control_session::input_allowed().is_err() {
        return false;
    }
    let mut pid = 0;
    if unsafe { AXUIElementGetPid(target.0, &mut pid) } != 0 {
        return false;
    }
    super::macos_ax_dump::validate_bound_target(pid, target).is_ok()
}

fn note_dispatched_input(target: AxRef) {
    // A semantic action can move DOM focus without any pointer input.
    super::macos_input_focus::forget_web_text_focus();
    let mut pid = 0;
    if unsafe { AXUIElementGetPid(target.0, &mut pid) } == 0 {
        super::macos_capture::note_input(pid);
    }
}

/// Try to "click" via AXPress. Most controls (NSButton, links, menu items)
/// implement this; many text fields and webviews do not.
pub(super) fn try_ax_press(target: AxRef) -> AxWriteOutcome {
    if !can_write(target) {
        return AxWriteOutcome::Unavailable(-1);
    }
    let action = CFString::new("AXPress");
    let st = unsafe { AXUIElementPerformAction(target.0, action.as_concrete_TypeRef()) };
    if st == 0 {
        note_dispatched_input(target);
        AxWriteOutcome::Ok
    } else {
        AxWriteOutcome::Unavailable(st)
    }
}

/// Try to set the AXValue of a text field. `value` is sent as a CFString.
/// Caller is responsible for any subsequent focus / commit (Tab, Return).
pub(super) fn try_ax_set_value(target: AxRef, value: &str) -> AxWriteOutcome {
    if !can_write(target) {
        return AxWriteOutcome::Unavailable(-1);
    }
    let attr = CFString::new("AXValue");
    let v = CFString::new(value);
    let st = unsafe {
        AXUIElementSetAttributeValue(
            target.0,
            attr.as_concrete_TypeRef(),
            v.as_concrete_TypeRef() as CFTypeRef,
        )
    };
    if st == 0 {
        note_dispatched_input(target);
        AxWriteOutcome::Ok
    } else {
        AxWriteOutcome::Unavailable(st)
    }
}

/// AppKit can drop Command-A when a background editor lacks a matching menu
/// item. Select the focused native field directly and check what it accepted
/// before a batch can insert text or submit the form.
pub(super) fn select_all_in_focused_field(
    pid: i32,
) -> openbitfun_agent_tools::computer_use_host::error::OpenBitFunResult<bool> {
    use super::macos_ax_dump::{focused_text_target, validate_bound_target, K_AX_VALUE_CF_RANGE};
    use openbitfun_agent_tools::computer_use_host::error::OpenBitFunError;
    let Some(field) = focused_text_target(pid)? else {
        return Ok(false);
    };
    let target = field.reference();
    validate_bound_target(pid, target)?;
    if field.is_web_text_input()
        || unsafe { super::macos_ax_dispatch::actual_pid(target.0) } != Ok(pid)
    {
        return Ok(false);
    }
    let Some((count, _)) = field.text_selection() else {
        return Ok(false);
    };
    let attr = CFString::new("AXSelectedTextRange");
    let mut settable = 0u8;
    let status = unsafe {
        AXUIElementIsAttributeSettable(target.0, attr.as_concrete_TypeRef(), &mut settable)
    };
    if matches!(status, -25205 | -25208 | -25212) || (status == 0 && settable == 0) {
        return Ok(false);
    }
    if status != 0 || !can_write(target) || !field.is_focused() {
        return Err(OpenBitFunError::tool("[AX_TEXT_PREFLIGHT_FAILED] Could not confirm the focused editor before Select All. Observe the window again."));
    }
    let range = CFRange::init(0, count);
    let raw = unsafe { AXValueCreate(K_AX_VALUE_CF_RANGE, std::ptr::addr_of!(range).cast()) };
    if raw.is_null() {
        return Err(OpenBitFunError::tool(
            "[AX_TEXT_PREFLIGHT_FAILED] Cannot allocate selection range",
        ));
    }
    let selection = unsafe { CFType::wrap_under_create_rule(raw) };
    let status = unsafe {
        AXUIElementSetAttributeValue(
            target.0,
            attr.as_concrete_TypeRef(),
            selection.as_CFTypeRef(),
        )
    };
    note_dispatched_input(target);
    if status != 0
        || !field.is_focused()
        || !field.text_selection().is_some_and(|(length, selected)| {
            length == count && selected.location == 0 && selected.length == count
        })
    {
        return Err(OpenBitFunError::tool("[INPUT_OUTCOME_UNKNOWN] The editor did not confirm Select All. Check the field before typing or submitting."));
    }
    Ok(true)
}

/// Replace the selection (or insert at the caret) in one native operation.
/// `false` is returned only before mutation when this attribute is unsupported.
/// A failed write has an unknown outcome and must never fall back to key events.
pub(super) fn insert_selected_text(
    target: AxRef,
    text: &str,
) -> openbitfun_agent_tools::computer_use_host::error::OpenBitFunResult<bool> {
    use openbitfun_agent_tools::computer_use_host::error::OpenBitFunError;
    if !can_write(target) {
        return Err(OpenBitFunError::tool(
            "[CONTROL_TARGET_CHANGED] Text target is outside the active capture",
        ));
    }
    // Cross-process accessibility proxies (notably WebKit content) can report
    // AXSelectedText as settable while its implementation is a no-op. Do not
    // submit that write and then retry: choose directed keyboard input during
    // preflight. Native controls keep the selection-preserving AX fast path.
    let mut presenter = 0;
    let status = unsafe { AXUIElementGetPid(target.0, &mut presenter) };
    if status != 0 {
        return Err(OpenBitFunError::tool(format!(
            "[AX_TEXT_PREFLIGHT_FAILED] Cannot resolve the text target process (status={status}); no text was submitted"
        )));
    }
    let serving = unsafe { super::macos_ax_dispatch::actual_pid(target.0) }.map_err(|status| {
        OpenBitFunError::tool(format!(
            "[AX_TEXT_PREFLIGHT_FAILED] Cannot resolve the text provider process (status={status}); no text was submitted"
        ))
    })?;
    if serving != presenter {
        return Ok(false);
    }
    let attr = CFString::new("AXSelectedText");
    let mut settable = 0u8;
    let status = unsafe {
        AXUIElementIsAttributeSettable(target.0, attr.as_concrete_TypeRef(), &mut settable)
    };
    if matches!(status, -25205 | -25208 | -25212) || (status == 0 && settable == 0) {
        return Ok(false);
    }
    if status != 0 {
        return Err(OpenBitFunError::tool(format!("[AX_TEXT_PREFLIGHT_FAILED] Cannot inspect selected-text support (status={status}); no text was submitted")));
    }
    if !can_write(target) {
        return Err(OpenBitFunError::tool(
            "[CONTROL_TARGET_CHANGED] Text target changed before insertion",
        ));
    }
    let value = CFString::new(text);
    let status = unsafe {
        AXUIElementSetAttributeValue(
            target.0,
            attr.as_concrete_TypeRef(),
            value.as_concrete_TypeRef() as CFTypeRef,
        )
    };
    note_dispatched_input(target);
    if status != 0 {
        return Err(OpenBitFunError::tool(format!("[INPUT_OUTCOME_UNKNOWN] AXSelectedText returned {status}; do not repeat the insertion or send fallback keys")));
    }
    Ok(true)
}

/// Try a generic AX action by name (e.g. `"AXShowMenu"`, `"AXIncrement"`).
pub(super) fn try_ax_action(target: AxRef, action_name: &str) -> AxWriteOutcome {
    if !can_write(target) {
        return AxWriteOutcome::Unavailable(-1);
    }
    let a = CFString::new(action_name);
    let st = unsafe { AXUIElementPerformAction(target.0, a.as_concrete_TypeRef()) };
    if st == 0 {
        note_dispatched_input(target);
        AxWriteOutcome::Ok
    } else {
        AxWriteOutcome::Unavailable(st)
    }
}

/// Try to set `AXFocused = true` on the target element. This is a first-class
/// pre-focus primitive: focusing a control before sending a key event ensures
/// reliable key delivery to the right field.
///
/// Reports rejected focus changes as unavailable. A failed focus request is
/// never evidence that subsequent text input has the intended destination.
pub(super) fn try_ax_focus(target: AxRef) -> AxWriteOutcome {
    if !can_write(target) {
        return AxWriteOutcome::Unavailable(-1);
    }
    let attr = CFString::new("AXFocused");
    let val = CFBoolean::true_value();
    let st = unsafe {
        AXUIElementSetAttributeValue(
            target.0,
            attr.as_concrete_TypeRef(),
            val.as_concrete_TypeRef() as CFTypeRef,
        )
    };
    if st == 0 {
        note_dispatched_input(target);
        AxWriteOutcome::Ok
    } else {
        AxWriteOutcome::Unavailable(st)
    }
}

/// Prior element whose alternate hover UI was revealed via `AXShowAlternateUI`,
/// cleared via `AXShowDefaultUI` when hovering a new element (exact `dsh-cua-macos`
/// hover lifecycle).
struct LastHovered(Option<AxRef>);
unsafe impl Send for LastHovered {}
static LAST_HOVERED: OnceLock<Mutex<LastHovered>> = OnceLock::new();

fn last_hovered() -> &'static Mutex<LastHovered> {
    LAST_HOVERED.get_or_init(|| Mutex::new(LastHovered(None)))
}

fn element_has_action(elem: AXUIElementRef, wanted: &str) -> bool {
    let mut raw: CFArrayRef = std::ptr::null();
    let st = unsafe { AXUIElementCopyActionNames(elem, &mut raw) };
    if st != 0 || raw.is_null() {
        if !raw.is_null() {
            unsafe { core_foundation::base::CFRelease(raw as CFTypeRef) };
        }
        return false;
    }
    let arr = unsafe { CFArray::<*const c_void>::wrap_under_create_rule(raw) };
    for i in 0..arr.len() {
        if let Some(slot) = arr.get(i) {
            let item = *slot as CFTypeRef;
            if !item.is_null() && unsafe { CFGetTypeID(item) == CFStringGetTypeID() } {
                let s = unsafe { CFString::wrap_under_get_rule(item as CFStringRef) };
                if s.to_string() == wanted {
                    return true;
                }
            }
        }
    }
    false
}

/// Semantic AX hover: walk up `AXParent` (bounded + cycle-guarded) to find an
/// ancestor exposing `AXShowAlternateUI`, dismiss any previous hover via
/// `AXShowDefaultUI`, and trigger the hover reveal without moving the user's cursor.
pub(super) fn try_ax_hover(target: AxRef) -> AxWriteOutcome {
    if !can_write(target) {
        return AxWriteOutcome::Unavailable(-1);
    }
    let mut cur = unsafe { CFRetain(target.0 as CFTypeRef) as AXUIElementRef };
    let mut visited: Vec<AXUIElementRef> = Vec::new();
    let mut found: Option<AXUIElementRef> = None;

    for _ in 0..16 {
        if cur.is_null() {
            break;
        }
        if visited
            .iter()
            .any(|v| unsafe { CFEqual(*v as CFTypeRef, cur as CFTypeRef) != 0 })
        {
            unsafe { core_foundation::base::CFRelease(cur as CFTypeRef) };
            break;
        }
        if element_has_action(cur, "AXShowAlternateUI") {
            found = Some(cur);
            break;
        }
        visited.push(cur);
        let parent_key = CFString::new("AXParent");
        let mut parent_val: CFTypeRef = std::ptr::null();
        let st = unsafe {
            AXUIElementCopyAttributeValue(cur, parent_key.as_concrete_TypeRef(), &mut parent_val)
        };
        if st != 0 || parent_val.is_null() {
            if !parent_val.is_null() {
                unsafe { core_foundation::base::CFRelease(parent_val) };
            }
            break;
        }
        cur = parent_val as AXUIElementRef;
    }

    for v in visited {
        unsafe { core_foundation::base::CFRelease(v as CFTypeRef) };
    }

    let Some(hover_elem) = found else {
        return AxWriteOutcome::Unavailable(-25206); // kAXErrorActionUnsupported
    };

    // Dismiss any previous hover target cleanly.
    if let Ok(mut guard) = last_hovered().lock() {
        if let Some(prev) = guard.0.take() {
            let same = unsafe { CFEqual(prev.0 as CFTypeRef, hover_elem as CFTypeRef) != 0 };
            if !same {
                let dismiss = CFString::new("AXShowDefaultUI");
                let _ = unsafe { AXUIElementPerformAction(prev.0, dismiss.as_concrete_TypeRef()) };
            }
            unsafe { core_foundation::base::CFRelease(prev.0 as CFTypeRef) };
        }
    }

    let show = CFString::new("AXShowAlternateUI");
    let st = unsafe { AXUIElementPerformAction(hover_elem, show.as_concrete_TypeRef()) };
    if st == 0 {
        note_dispatched_input(AxRef(hover_elem));
        if let Ok(mut guard) = last_hovered().lock() {
            guard.0 = Some(AxRef(hover_elem));
        } else {
            unsafe { core_foundation::base::CFRelease(hover_elem as CFTypeRef) };
        }
        AxWriteOutcome::Ok
    } else {
        unsafe { core_foundation::base::CFRelease(hover_elem as CFTypeRef) };
        AxWriteOutcome::Unavailable(st)
    }
}

/// Select a literal substring (or position caret before/after it) inside an AX
/// text node using `AXSelectedTextRange` with UTF-16 offsets and post-write
/// verification (`dsh-cua-macos` semantics).
pub(super) fn select_text_in_target(
    target: AxRef,
    needle: &str,
    prefix: Option<&str>,
    suffix: Option<&str>,
    mode: TextSelectionMode,
) -> openbitfun_agent_tools::computer_use_host::error::OpenBitFunResult<()> {
    use super::macos_ax_dump::K_AX_VALUE_CF_RANGE;
    use openbitfun_agent_tools::computer_use_host::error::OpenBitFunError;

    if !can_write(target) {
        return Err(OpenBitFunError::tool(
            "[CONTROL_TARGET_CHANGED] Text target is outside the active capture",
        ));
    }
    // Never read or select inside secure password fields.
    let subrole_key = CFString::new("AXSubrole");
    let mut subrole_val: CFTypeRef = std::ptr::null();
    if unsafe {
        AXUIElementCopyAttributeValue(
            target.0,
            subrole_key.as_concrete_TypeRef(),
            &mut subrole_val,
        )
    } == 0
        && !subrole_val.is_null()
    {
        let is_secure = unsafe { CFGetTypeID(subrole_val) == CFStringGetTypeID() }
            && unsafe { CFString::wrap_under_get_rule(subrole_val as CFStringRef).to_string() }
                == "AXSecureTextField";
        unsafe { core_foundation::base::CFRelease(subrole_val) };
        if is_secure {
            return Err(OpenBitFunError::tool(
                "[PASSWORD_REDACTED] Cannot read or select text inside a secure password field",
            ));
        }
    }

    // Read full text value.
    let val_key = CFString::new("AXValue");
    let mut val_raw: CFTypeRef = std::ptr::null();
    let vst = unsafe {
        AXUIElementCopyAttributeValue(target.0, val_key.as_concrete_TypeRef(), &mut val_raw)
    };
    if vst != 0 || val_raw.is_null() || unsafe { CFGetTypeID(val_raw) != CFStringGetTypeID() } {
        if !val_raw.is_null() {
            unsafe { core_foundation::base::CFRelease(val_raw) };
        }
        return Err(OpenBitFunError::tool(
            "[BACKGROUND_TEXT_UNAVAILABLE] Target node does not expose readable AXValue text",
        ));
    }
    let haystack = unsafe { CFString::wrap_under_create_rule(val_raw as CFStringRef).to_string() };
    let (loc, len) = find_utf16_text_selection(&haystack, needle, prefix, suffix, mode)
        .map_err(OpenBitFunError::tool)?;

    let range_key = CFString::new("AXSelectedTextRange");
    let mut settable = 0u8;
    let sst = unsafe {
        AXUIElementIsAttributeSettable(target.0, range_key.as_concrete_TypeRef(), &mut settable)
    };
    if sst != 0 || settable == 0 {
        return Err(OpenBitFunError::tool(
            "[BACKGROUND_TEXT_UNAVAILABLE] Target node does not support writable AXSelectedTextRange",
        ));
    }

    let range = CFRange::init(loc as isize, len as isize);
    let raw = unsafe { AXValueCreate(K_AX_VALUE_CF_RANGE, std::ptr::addr_of!(range).cast()) };
    if raw.is_null() {
        return Err(OpenBitFunError::tool(
            "[AX_TEXT_PREFLIGHT_FAILED] Cannot allocate AXSelectedTextRange value",
        ));
    }
    let selection = unsafe { CFType::wrap_under_create_rule(raw) };
    let st = unsafe {
        AXUIElementSetAttributeValue(
            target.0,
            range_key.as_concrete_TypeRef(),
            selection.as_CFTypeRef(),
        )
    };
    note_dispatched_input(target);
    if st != 0 {
        return Err(OpenBitFunError::tool(format!(
            "[ACTION_REJECTED] AXSelectedTextRange write returned status={st}"
        )));
    }

    // Post-write verification (best-effort confirmation that range stuck).
    let mut verify_raw: CFTypeRef = std::ptr::null();
    if unsafe {
        AXUIElementCopyAttributeValue(target.0, range_key.as_concrete_TypeRef(), &mut verify_raw)
    } == 0
        && !verify_raw.is_null()
    {
        let mut actual = CFRange::init(0, 0);
        let ok = unsafe {
            AXValueGetType(verify_raw) == K_AX_VALUE_CF_RANGE
                && AXValueGetValue(
                    verify_raw,
                    K_AX_VALUE_CF_RANGE,
                    std::ptr::addr_of_mut!(actual).cast(),
                )
        };
        unsafe { core_foundation::base::CFRelease(verify_raw) };
        if ok && (actual.location != loc as isize || actual.length != len as isize) {
            return Err(OpenBitFunError::tool(format!(
                "[SELECTION_UNVERIFIED] Requested UTF-16 range ({loc}, {len}) but control reported ({}, {})",
                actual.location, actual.length
            )));
        }
    }
    Ok(())
}

/// Level-3 background restore: unhide app and un-minimize its target window
/// while preserving whichever application was previously frontmost so the
/// user's focus is not stolen.
pub(super) fn show_window_background(
    pid: i32,
    window_id: Option<u32>,
) -> openbitfun_agent_tools::computer_use_host::error::OpenBitFunResult<bool> {
    use objc2::msg_send;
    use objc2_app_kit::{NSRunningApplication, NSWorkspace};
    use openbitfun_agent_tools::computer_use_host::error::OpenBitFunError;

    let prior_frontmost = NSWorkspace::sharedWorkspace().frontmostApplication();
    let prior_pid = prior_frontmost.as_ref().map(|a| a.processIdentifier());
    let mut changed = false;

    if let Some(app) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid) {
        if app.isHidden() && app.unhide() {
            changed = true;
        }
    }

    if let Some(wid) = window_id {
        #[link(name = "ApplicationServices", kind = "framework")]
        unsafe extern "C" {
            fn AXUIElementCreateApplication(pid: i32) -> AXUIElementRef;
        }
        let app_ax = unsafe { AXUIElementCreateApplication(pid) };
        if !app_ax.is_null() {
            if let Some(win) = unsafe { super::macos_ax_ui::try_window_element_by_id(app_ax, wid) }
            {
                let attr = CFString::new("AXMinimized");
                let mut raw: CFTypeRef = std::ptr::null();
                let was_min = unsafe {
                    AXUIElementCopyAttributeValue(win, attr.as_concrete_TypeRef(), &mut raw) == 0
                        && !raw.is_null()
                        && core_foundation::base::CFGetTypeID(raw)
                            == core_foundation::boolean::CFBooleanGetTypeID()
                        && {
                            let val = core_foundation::boolean::CFBoolean::wrap_under_get_rule(
                                raw as core_foundation::boolean::CFBooleanRef,
                            );
                            bool::from(val)
                        }
                };
                if !raw.is_null() {
                    unsafe { core_foundation::base::CFRelease(raw) };
                }
                if was_min {
                    let f = CFBoolean::false_value();
                    let st = unsafe {
                        AXUIElementSetAttributeValue(
                            win,
                            attr.as_concrete_TypeRef(),
                            f.as_concrete_TypeRef() as CFTypeRef,
                        )
                    };
                    if st == 0 {
                        changed = true;
                    } else {
                        unsafe { core_foundation::base::CFRelease(win as CFTypeRef) };
                        unsafe { core_foundation::base::CFRelease(app_ax as CFTypeRef) };
                        return Err(OpenBitFunError::tool(format!(
                            "[SHOW_WINDOW_FAILED] Failed to un-minimize window {wid} (AX status={st})"
                        )));
                    }
                }
                unsafe { core_foundation::base::CFRelease(win as CFTypeRef) };
            }
            unsafe { core_foundation::base::CFRelease(app_ax as CFTypeRef) };
        }
    }

    // If unhiding/un-minimizing caused macOS to pull focus away from the user's
    // prior frontmost application, immediately hand focus back.
    if let (Some(prev), Some(prev_pid)) = (prior_frontmost, prior_pid) {
        if prev_pid != pid {
            let current_pid = NSWorkspace::sharedWorkspace()
                .frontmostApplication()
                .map(|a| a.processIdentifier());
            if current_pid != Some(prev_pid) {
                let _: bool = unsafe { msg_send![&*prev, activateWithOptions: 1u64 << 1] };
            }
        }
    }

    Ok(changed)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Null AX refs must short-circuit to `Unavailable(-1)` so the dispatch
    /// layer falls back to event injection instead of dereferencing a null
    /// pointer in the AX framework.
    #[test]
    fn null_ref_press_returns_unavailable() {
        let r = AxRef(std::ptr::null());
        match try_ax_press(r) {
            AxWriteOutcome::Unavailable(-1) => {}
            other => panic!("expected Unavailable(-1), got {:?}", other),
        }
    }

    #[test]
    fn null_ref_set_value_returns_unavailable() {
        let r = AxRef(std::ptr::null());
        match try_ax_set_value(r, "hello") {
            AxWriteOutcome::Unavailable(-1) => {}
            other => panic!("expected Unavailable(-1), got {:?}", other),
        }
    }

    #[test]
    fn null_ref_action_returns_unavailable() {
        let r = AxRef(std::ptr::null());
        match try_ax_action(r, "AXShowMenu") {
            AxWriteOutcome::Unavailable(-1) => {}
            other => panic!("expected Unavailable(-1), got {:?}", other),
        }
    }

    #[test]
    fn null_ref_focus_returns_unavailable() {
        let r = AxRef(std::ptr::null());
        match try_ax_focus(r) {
            AxWriteOutcome::Unavailable(-1) => {}
            other => panic!("expected Unavailable(-1), got {:?}", other),
        }
    }
}

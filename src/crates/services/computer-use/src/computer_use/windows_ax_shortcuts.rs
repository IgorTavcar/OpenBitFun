//! Windows UI Automation (UIA) menu-bar keyboard shortcut extraction
//! (`get_app_shortcuts`).
//!
//! Native Win32 `HMENU`-backed menu bars expose their full item structure
//! through the default UIA proxy without requiring the menu to be open
//! (this is how tools like WinAppDriver enumerate "File > Save" without
//! ever clicking "File"), and UIA already renders `AcceleratorKey` as a
//! human-readable string (e.g. `"Ctrl+Shift+S"`) rather than a raw
//! keycode/modifier pair — so this walk is a straightforward cached
//! `UIA_MenuBarControlTypeId` / `UIA_MenuItemControlTypeId` traversal
//! followed by [`parse_windows_accelerator_display`].
//!
//! Reuses [`super::windows_ax_ui::build_updated_cache_with_retry`] rather
//! than duplicating the transient-`E_FAIL` retry handling.

#![cfg(target_os = "windows")]
#![allow(dead_code)]

use super::windows_ax_ui::{build_updated_cache_with_retry, request_checkpoint, TreeBudget};
use openbitfun_agent_tools::computer_use_host::error::{OpenBitFunError, OpenBitFunResult};
use openbitfun_agent_tools::computer_use_host::{
    parse_windows_accelerator_display, AppMenuShortcut,
};
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::Accessibility::{
    IUIAutomation, IUIAutomationCacheRequest, IUIAutomationElement, IUIAutomationTogglePattern,
    ToggleState, ToggleState_Off, ToggleState_On, TreeScope_Subtree, UIA_AcceleratorKeyPropertyId,
    UIA_ControlTypePropertyId, UIA_IsEnabledPropertyId, UIA_MenuBarControlTypeId,
    UIA_MenuItemControlTypeId, UIA_NamePropertyId, UIA_TogglePatternId,
    UIA_ToggleToggleStatePropertyId,
};

/// Menu-tree recursion depth cap (menu bar → menu → item → submenu → …).
const MAX_DEPTH: usize = 12;
/// Total UIA elements visited cap, mirroring the macOS walker's defense.
const MAX_VISITED: usize = 3_000;
/// Bound on how deep we search from the window root to *find* the menu
/// bar before concluding the window has none (a legitimate result for
/// modern Fluent/Electron apps with no classic menu bar).
const MENU_BAR_SEARCH_DEPTH: usize = 6;
const MENU_BAR_SEARCH_MAX_VISITED: usize = 4_000;

unsafe fn build_shortcuts_cache_request(
    automation: &IUIAutomation,
) -> OpenBitFunResult<IUIAutomationCacheRequest> {
    // SAFETY: `automation` is a live UI Automation COM interface and every
    // property, pattern, and scope identifier below is a documented UIA value.
    let cache_req = unsafe { automation.CreateCacheRequest() }
        .map_err(|e| OpenBitFunError::tool(format!("UI Automation CreateCacheRequest: {}.", e)))?;
    for prop in [
        UIA_ControlTypePropertyId,
        UIA_NamePropertyId,
        UIA_AcceleratorKeyPropertyId,
        UIA_IsEnabledPropertyId,
        UIA_ToggleToggleStatePropertyId,
    ] {
        let _ = unsafe { cache_req.AddProperty(prop) };
    }
    let _ = unsafe { cache_req.AddPattern(UIA_TogglePatternId) };
    let _ = unsafe { cache_req.SetTreeScope(TreeScope_Subtree) };
    Ok(cache_req)
}

fn read_cached_name(element: &IUIAutomationElement) -> Option<String> {
    unsafe {
        let s = element.CachedName().ok()?.to_string();
        if s.trim().is_empty() {
            None
        } else {
            Some(s)
        }
    }
}

fn read_cached_accelerator_key(element: &IUIAutomationElement) -> Option<String> {
    unsafe {
        let s = element.CachedAcceleratorKey().ok()?.to_string();
        if s.trim().is_empty() {
            None
        } else {
            Some(s)
        }
    }
}

fn read_cached_is_enabled(element: &IUIAutomationElement) -> bool {
    unsafe {
        element
            .CachedIsEnabled()
            .ok()
            .map(|b| b.0 != 0)
            .unwrap_or(true)
    }
}

fn read_cached_control_type(element: &IUIAutomationElement) -> i32 {
    unsafe { element.CachedControlType().map(|c| c.0).unwrap_or(0) }
}

fn read_cached_toggle_state(element: &IUIAutomationElement) -> Option<bool> {
    unsafe {
        let tp = element
            .GetCachedPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
            .ok()?;
        let state = tp.CachedToggleState().ok()?;
        toggle_checked(state)
    }
}

fn toggle_checked(state: ToggleState) -> Option<bool> {
    if state == ToggleState_On {
        Some(true)
    } else if state == ToggleState_Off {
        Some(false)
    } else {
        None
    }
}

struct WalkState {
    out: Vec<AppMenuShortcut>,
    without_shortcut: u32,
    budget: TreeBudget,
}

fn walk(
    element: &IUIAutomationElement,
    path: &[String],
    depth: usize,
    state: &mut WalkState,
) -> OpenBitFunResult<()> {
    request_checkpoint("menu_shortcuts")?;

    let control_type = read_cached_control_type(element);
    let is_menu_item = control_type == UIA_MenuItemControlTypeId.0;

    let mut next_path = path.to_vec();
    if is_menu_item {
        if let Some(name) = read_cached_name(element) {
            next_path.push(name);

            match read_cached_accelerator_key(element).and_then(|s| {
                let (modifiers, key) = parse_windows_accelerator_display(&s);
                key.map(|k| (modifiers, k))
            }) {
                Some((modifiers, key)) => {
                    let enabled = read_cached_is_enabled(element);
                    let checked = read_cached_toggle_state(element);
                    let shortcut_display = if modifiers.is_empty() {
                        key.clone()
                    } else {
                        format!(
                            "{}+{}",
                            modifiers
                                .iter()
                                .map(|m| capitalize(m))
                                .collect::<Vec<_>>()
                                .join("+"),
                            capitalize(&key)
                        )
                    };
                    state.out.push(AppMenuShortcut {
                        menu_path: next_path.clone(),
                        title: next_path.last().cloned().unwrap_or_default(),
                        shortcut_display: Some(shortcut_display),
                        modifiers,
                        key: Some(key),
                        enabled,
                        checked,
                    });
                }
                None => {
                    state.without_shortcut += 1;
                }
            }
        }
    }

    if !state.budget.can_descend(depth) {
        return Ok(());
    }
    if let Ok(children) = unsafe { element.GetCachedChildren() } {
        let len = unsafe { children.Length() }.unwrap_or(0);
        for i in 0..len {
            if !state.budget.take_child(depth) {
                break;
            }
            request_checkpoint("menu_shortcut_child")?;
            if let Ok(child) = unsafe { children.GetElement(i) } {
                walk(&child, &next_path, depth + 1, state)?;
            }
        }
    }
    Ok(())
}

fn capitalize(s: &str) -> String {
    let mut chars = s.chars();
    match chars.next() {
        Some(c) => c.to_uppercase().collect::<String>() + chars.as_str(),
        None => String::new(),
    }
}

/// Bounded BFS from `root` for the first `UIA_MenuBarControlTypeId`
/// descendant. Separate from the shortcut walk's depth/visited budget
/// since a menu bar can sit a few levels below the window root (title
/// bar, ribbon container, ...).
fn find_menu_bar(root: &IUIAutomationElement) -> OpenBitFunResult<Option<IUIAutomationElement>> {
    let mut queue = std::collections::VecDeque::from([(root.clone(), 0usize)]);
    let mut budget = TreeBudget::new(MENU_BAR_SEARCH_MAX_VISITED, MENU_BAR_SEARCH_DEPTH);
    while let Some((elem, depth)) = queue.pop_front() {
        request_checkpoint("find_menu_bar")?;
        if read_cached_control_type(&elem) == UIA_MenuBarControlTypeId.0 {
            return Ok(Some(elem));
        }
        if !budget.can_descend(depth) {
            continue;
        }
        if let Ok(children) = unsafe { elem.GetCachedChildren() } {
            let len = unsafe { children.Length() }.unwrap_or(0);
            for i in 0..len {
                if !budget.take_child(depth) {
                    break;
                }
                request_checkpoint("menu_bar_child")?;
                if let Ok(child) = unsafe { children.GetElement(i) } {
                    queue.push_back((child, depth + 1));
                }
            }
        }
    }
    Ok(None)
}

/// Walk `hwnd`'s UIA tree and return `(shortcuts, menu_items_without_shortcut)`.
///
/// Returns an empty result (not an error) when no `MenuBar` element is
/// found — modern Fluent/Electron apps frequently have no classic menu
/// bar, which is a legitimate "no shortcuts (via this mechanism)" answer.
pub(super) fn get_app_menu_shortcuts(
    hwnd: HWND,
    expected_pid: u32,
) -> OpenBitFunResult<(Vec<AppMenuShortcut>, u32)> {
    let hwnd = hwnd.0 as isize;
    super::windows_ax_ui::run_read("shortcuts", move || unsafe {
        let scope = super::control_session::observation_scope().map_err(OpenBitFunError::tool)?;
        super::control_session::target_admissible(&format!("pid:{expected_pid}/window:{hwnd}"))
            .map_err(OpenBitFunError::tool)?;
        let hwnd = HWND(hwnd as *mut _);
        if !super::windows_ax_ui::target_window_matches(hwnd, expected_pid) {
            return Err(OpenBitFunError::tool("[TARGET_WINDOW_UNAVAILABLE] The menu window no longer belongs to this application."));
        }
        let automation = super::windows_ax_ui::create_automation()?;

        let cache_req = build_shortcuts_cache_request(&automation)?;

        let uncached = automation.ElementFromHandle(hwnd).map_err(|e| {
            OpenBitFunError::tool(format!("UI Automation ElementFromHandle: {}.", e))
        })?;

        let root = build_updated_cache_with_retry(&uncached, &cache_req)?;

        let mut state = WalkState {
            out: Vec::new(),
            without_shortcut: 0,
            budget: TreeBudget::new(MAX_VISITED, MAX_DEPTH),
        };
        if let Some(menu_bar) = find_menu_bar(&root)? {
            walk(&menu_bar, &[], 0, &mut state)?;
        }
        // A missing menu is valid only if the same authorized window survived.
        super::control_session::validate_observation_scope(&scope)
            .map_err(OpenBitFunError::tool)?;
        if !super::windows_ax_ui::target_window_matches(hwnd, expected_pid) {
            return Err(OpenBitFunError::tool(
                "[TARGET_WINDOW_UNAVAILABLE] The target changed during menu discovery.",
            ));
        }
        Ok((state.out, state.without_shortcut))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn menu_toggle_preserves_indeterminate_state() {
        use windows::Win32::UI::Accessibility::ToggleState_Indeterminate;
        assert_eq!(toggle_checked(ToggleState_On), Some(true));
        assert_eq!(toggle_checked(ToggleState_Off), Some(false));
        assert_eq!(toggle_checked(ToggleState_Indeterminate), None);
    }

    #[test]
    fn capitalize_lowercases_are_titled() {
        assert_eq!(capitalize("control"), "Control".to_string());
        assert_eq!(capitalize("s"), "S".to_string());
        assert_eq!(capitalize(""), "".to_string());
    }
}

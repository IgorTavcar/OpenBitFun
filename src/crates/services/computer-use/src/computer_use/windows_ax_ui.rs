//! Windows UI Automation (UIA) tree walk for stable screen coordinates.
//!
//! Ported from cua-driver-rs v0.6.8 (`platform-windows/src/uia/mod.rs`):
//!   * `IUIAutomationCacheRequest` batches every property + pattern fetch into
//!     a single cross-process RPC (one `BuildUpdatedCache` instead of N
//!     per-property `CurrentXxx()` calls — Chrome's ~5000-node tree drops from
//!     >4s to a few hundred ms).
//!   * `ControlViewCondition()` filter skips decorative / raw-view nodes.
//!   * Full indexed tree (`Vec<UiaNode>`) with COM element-pointer retention
//!     (owned COM references) for later pattern dispatch.
//!   * `detect_cached_actions` probes cached patterns (Invoke / Toggle /
//!     SelectionItem / ExpandCollapse / Value / RangeValue / Text / Scroll).
//!   * Transient `E_FAIL` provider errors retried (3 attempts, 40ms backoff).
//!
//! Every provider call runs on one dedicated MTA thread, including locate,
//! hit-testing and shortcut discovery. Callers have a deadline independent of
//! COM timeouts; a blocked provider retains its slot until it really returns.

// Symbols here are wired up by the desktop host / ControlHub dispatch layer in a
// follow-up step. Until then, suppress dead-code lints without weakening real
// warnings elsewhere.
#![allow(dead_code)]

use super::ax_snapshot_digest::compute_digest;
use crate::computer_use::ui_locate_common;
use openbitfun_agent_tools::computer_use_host::error::{OpenBitFunError, OpenBitFunResult};
use openbitfun_agent_tools::computer_use_host::{
    AppInfo, AppStateSnapshot, AxNode, OcrAccessibilityHit, UiElementLocateQuery,
    UiElementLocateResult,
};
use windows::core::Interface;
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation8, IUIAutomation, IUIAutomation2, IUIAutomationCacheRequest, IUIAutomationElement,
    IUIAutomationValuePattern, TreeScope_Subtree, UIA_AutomationIdPropertyId,
    UIA_BoundingRectanglePropertyId, UIA_ControlTypePropertyId, UIA_ExpandCollapsePatternId,
    UIA_HelpTextPropertyId, UIA_InvokePatternId, UIA_IsEnabledPropertyId,
    UIA_IsOffscreenPropertyId, UIA_IsPasswordPropertyId, UIA_NamePropertyId,
    UIA_RangeValuePatternId, UIA_ScrollItemPatternId, UIA_ScrollPatternId,
    UIA_SelectionItemPatternId, UIA_TextPatternId, UIA_TogglePatternId, UIA_ValuePatternId,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetWindowThreadProcessId, IsWindow,
};

/// Transient-provider retry count for `BuildUpdatedCache`.
const BUILD_CACHE_MAX_ATTEMPTS: u32 = 3;
/// Backoff between `BuildUpdatedCache` retries (milliseconds).
const BUILD_CACHE_BACKOFF_MS: u64 = 40;

/// A single node in the UIA accessibility tree.
///
/// Owns retained COM references. Observation and semantic action cache entries
/// are created and released on the dedicated UIA worker apartment.
#[derive(Clone)]
pub(super) struct UiaNode {
    pub control_type: String,
    pub name: Option<String>,
    pub value: Option<String>,
    pub automation_id: Option<String>,
    pub help_text: Option<String>,
    pub actions: Vec<String>,
    /// UIA or legacy MSAA interface retained without leaking a raw pointer.
    pub element: Option<windows::core::IUnknown>,
    /// Full screen-coord rect `(left, top, right, bottom)`.
    pub rect: Option<(i32, i32, i32, i32)>,
    /// MSAA role code; `None` on the UIA primary path.
    pub msaa_role: Option<i32>,
    /// Depth in the rendered tree (matches indent level).
    pub depth: usize,
    /// Nearest rendered ancestor in the same dense observation.
    pub parent_idx: Option<u32>,
    /// Cached `UIA_IsEnabled`. Feeds [`AxNode::enabled`] on conversion.
    pub enabled: bool,
    pub focused: bool,
    pub selected: Option<bool>,
    pub expanded: Option<bool>,
}

impl UiaNode {
    fn to_ax_node(&self, idx: u32) -> AxNode {
        let frame_global = self
            .rect
            .map(|(l, t, r, b)| (l as f64, t as f64, r as f64 - l as f64, b as f64 - t as f64));
        AxNode {
            idx,
            parent_idx: self.parent_idx,
            role: self.control_type.clone(),
            title: self.name.clone(),
            value: self.value.clone(),
            description: None,
            identifier: self.automation_id.clone(),
            enabled: self.enabled,
            focused: self.focused,
            selected: self.selected,
            frame_global,
            actions: self.actions.clone(),
            role_description: None,
            subrole: None,
            help: self.help_text.clone(),
            url: None,
            expanded: self.expanded,
        }
    }
}

fn bstr_to_string(b: windows::core::BSTR) -> String {
    b.to_string()
}

fn localized_control_type_string(elem: &IUIAutomationElement) -> String {
    unsafe {
        elem.CurrentLocalizedControlType()
            .map(bstr_to_string)
            .unwrap_or_default()
    }
}

// ── Cache build ────────────────────────────────────────────────────────────

/// Build a cache request that pre-fetches every property + pattern we later
/// read, so the walk itself issues zero cross-process RPCs.
unsafe fn build_cache_request(
    automation: &IUIAutomation,
) -> OpenBitFunResult<IUIAutomationCacheRequest> {
    // SAFETY: `automation` is a live UI Automation COM interface and all ids
    // supplied below are documented properties, patterns, scopes, or filters.
    let cache_req = unsafe { automation.CreateCacheRequest() }
        .map_err(|e| OpenBitFunError::tool(format!("UI Automation CreateCacheRequest: {}.", e)))?;

    // Properties to pre-fetch (typed cached accessors read these).
    for prop in [
        UIA_ControlTypePropertyId,
        UIA_NamePropertyId,
        UIA_AutomationIdPropertyId,
        UIA_HelpTextPropertyId,
        UIA_IsEnabledPropertyId,
        UIA_IsOffscreenPropertyId,
        UIA_IsPasswordPropertyId,
        UIA_BoundingRectanglePropertyId,
        windows::Win32::UI::Accessibility::UIA_HasKeyboardFocusPropertyId,
        windows::Win32::UI::Accessibility::UIA_ValueValuePropertyId,
        windows::Win32::UI::Accessibility::UIA_ToggleToggleStatePropertyId,
        windows::Win32::UI::Accessibility::UIA_SelectionItemIsSelectedPropertyId,
        windows::Win32::UI::Accessibility::UIA_ExpandCollapseExpandCollapseStatePropertyId,
    ] {
        let _ = unsafe { cache_req.AddProperty(prop) };
    }

    // Patterns to pre-fetch (for action detection + Value read).
    for pat in [
        UIA_InvokePatternId,
        UIA_TogglePatternId,
        UIA_SelectionItemPatternId,
        UIA_ExpandCollapsePatternId,
        UIA_ValuePatternId,
        UIA_RangeValuePatternId,
        UIA_TextPatternId,
        UIA_ScrollPatternId,
    ] {
        let _ = unsafe { cache_req.AddPattern(pat) };
    }

    // Fetch the entire subtree in one bulk RPC.
    let _ = unsafe { cache_req.SetTreeScope(TreeScope_Subtree) };

    // Control-view filter (same set ControlViewWalker would walk) — drops
    // decorative / raw-view nodes that only add noise.
    if let Ok(ctrl_cond) = unsafe { automation.ControlViewCondition() } {
        let _ = unsafe { cache_req.SetTreeFilter(&ctrl_cond) };
    }

    Ok(cache_req)
}

/// `BuildUpdatedCache` with a short retry loop. A single transient provider
/// error (commonly `E_FAIL` / `0x80004005` from a control rebuilding its
/// automation subtree mid-walk) must not take down the whole snapshot — the
/// same call usually succeeds a beat later. See cua #1881.
pub(crate) unsafe fn build_updated_cache_with_retry(
    uncached: &IUIAutomationElement,
    cache_req: &IUIAutomationCacheRequest,
) -> OpenBitFunResult<IUIAutomationElement> {
    let mut attempt = 0u32;
    loop {
        // SAFETY: both COM interfaces are live for the call and `cache_req`
        // was constructed by the same UI Automation instance.
        checkpoint("build_updated_cache")?;
        match unsafe { uncached.BuildUpdatedCache(cache_req) } {
            Ok(e) => return Ok(e),
            Err(e) => {
                attempt += 1;
                if attempt >= BUILD_CACHE_MAX_ATTEMPTS
                    || e.code() != windows::Win32::Foundation::E_FAIL
                {
                    return Err(OpenBitFunError::tool(format!(
                        "UI Automation BuildUpdatedCache failed after {} attempts: {}.",
                        attempt, e
                    )));
                }
                log::debug!(
                    "UIA BuildUpdatedCache transient error (attempt {}): {}; retrying in {}ms",
                    attempt,
                    e,
                    BUILD_CACHE_BACKOFF_MS
                );
                std::thread::sleep(std::time::Duration::from_millis(BUILD_CACHE_BACKOFF_MS));
            }
        }
    }
}

// ── Cached property readers ─────────────────────────────────────────────────
//
// Every reader calls a `CachedXxx` accessor (or `GetCachedPatternAs`) which
// reads from the element's local cache populated by `BuildUpdatedCache`. No
// cross-process RPC is issued during the walk.

fn read_cached_control_type(element: &IUIAutomationElement) -> String {
    unsafe {
        element
            .CachedControlType()
            .ok()
            .map(|ct| control_type_name(ct.0))
            .unwrap_or_else(|| "Unknown".to_string())
    }
}

fn read_cached_name(element: &IUIAutomationElement) -> Option<String> {
    unsafe {
        let bstr = element.CachedName().ok()?;
        let s = bstr.to_string();
        if s.trim().is_empty() {
            None
        } else {
            Some(s)
        }
    }
}

fn read_cached_automation_id(element: &IUIAutomationElement) -> Option<String> {
    unsafe {
        let bstr = element.CachedAutomationId().ok()?;
        let s = bstr.to_string();
        if s.trim().is_empty() {
            None
        } else {
            Some(s)
        }
    }
}

fn read_cached_help_text(element: &IUIAutomationElement) -> Option<String> {
    unsafe {
        let bstr = element.CachedHelpText().ok()?;
        let s = bstr.to_string();
        if s.trim().is_empty() {
            None
        } else {
            Some(s)
        }
    }
}

/// Read `ValuePattern.Value` via the cached pattern (no VARIANT needed).
fn read_cached_value(element: &IUIAutomationElement) -> Option<String> {
    unsafe {
        let vp = element
            .GetCachedPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
            .ok()?;
        let bstr = vp.CachedValue().ok()?;
        let s = bstr.to_string();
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

fn read_cached_is_password(element: &IUIAutomationElement) -> bool {
    unsafe {
        element
            .CachedIsPassword()
            .ok()
            .map(|b| b.0 != 0)
            .unwrap_or(false)
    }
}

fn read_cached_is_offscreen(element: &IUIAutomationElement) -> bool {
    unsafe {
        element
            .CachedIsOffscreen()
            .ok()
            .map(|b| b.0 != 0)
            .unwrap_or(false)
    }
}

fn read_cached_rect(element: &IUIAutomationElement) -> Option<(i32, i32, i32, i32)> {
    let r = unsafe { element.CachedBoundingRectangle() }.ok()?;
    (r.right > r.left && r.bottom > r.top).then_some((r.left, r.top, r.right, r.bottom))
}

/// Probe cached patterns to enumerate the actions an element supports. Each
/// `GetCachedPattern` is an in-process vtable read from the element's cache
/// (no cross-process RPC), so calling it 8 times per element is cheap.
fn detect_cached_actions(element: &IUIAutomationElement, is_enabled: bool) -> Vec<String> {
    if !is_enabled {
        return vec![];
    }
    let mut actions = Vec::new();
    unsafe {
        if element.GetCachedPattern(UIA_InvokePatternId).is_ok() {
            actions.push("invoke".to_string());
        }
        if element.GetCachedPattern(UIA_TogglePatternId).is_ok() {
            actions.push("toggle".to_string());
        }
        if element.GetCachedPattern(UIA_SelectionItemPatternId).is_ok() {
            actions.push("select".to_string());
        }
        if element
            .GetCachedPattern(UIA_ExpandCollapsePatternId)
            .is_ok()
        {
            actions.push("expand".to_string());
        }
        if element.GetCachedPattern(UIA_ValuePatternId).is_ok() {
            actions.push("set_value".to_string());
        }
        // RangeValuePattern is exposed by Sliders / ProgressBars. Without this
        // entry the slider parent gets actions=[] → no `[N]` index, making it
        // unaddressable by AutomationId.
        if element.GetCachedPattern(UIA_RangeValuePatternId).is_ok() {
            actions.push("set_value".to_string());
        }
        if element.GetCachedPattern(UIA_TextPatternId).is_ok() {
            actions.push("text".to_string());
        }
        if element.GetCachedPattern(UIA_ScrollPatternId).is_ok() {
            actions.push("scroll".to_string());
        }
    }
    actions
}

/// Map a UIA control-type id to a stable name. Matches the table in
/// cua-driver-rs (literal numeric ids kept for parity with the proven port).
fn control_type_name(id: i32) -> String {
    match id {
        50000 => "Button",
        50001 => "Calendar",
        50002 => "CheckBox",
        50003 => "ComboBox",
        50004 => "Edit",
        50005 => "Hyperlink",
        50006 => "Image",
        50007 => "ListItem",
        50008 => "List",
        50009 => "Menu",
        50010 => "MenuBar",
        50011 => "MenuItem",
        50012 => "ProgressBar",
        50013 => "RadioButton",
        50014 => "ScrollBar",
        50015 => "Slider",
        50016 => "Spinner",
        50017 => "StatusBar",
        50018 => "Tab",
        50019 => "TabItem",
        50020 => "Text",
        50021 => "ToolBar",
        50022 => "ToolTip",
        50023 => "Tree",
        50024 => "TreeItem",
        50025 => "Custom",
        50026 => "Group",
        50027 => "Thumb",
        50028 => "DataGrid",
        50029 => "DataItem",
        50030 => "Document",
        50031 => "SplitButton",
        50032 => "Window",
        50033 => "Pane",
        50034 => "Header",
        50035 => "HeaderItem",
        50036 => "Table",
        50037 => "TitleBar",
        50038 => "Separator",
        50039 => "SemanticZoom",
        50040 => "AppBar",
        _ => "Unknown",
    }
    .to_string()
}

// ── Tree walk ───────────────────────────────────────────────────────────────

/// Bound work at child acquisition, including failed lookups and queued siblings.
/// A root is already present. A node at the depth limit has no child budget.
pub(super) struct TreeBudget {
    remaining: usize,
    max_depth: usize,
    truncated: bool,
}

impl TreeBudget {
    pub(super) fn new(max_elements: usize, max_depth: usize) -> Self {
        Self {
            remaining: max_elements.saturating_sub(1),
            max_depth,
            truncated: false,
        }
    }

    pub(super) fn can_descend(&self, depth: usize) -> bool {
        depth < self.max_depth && self.remaining > 0
    }

    pub(super) fn take_child(&mut self, depth: usize) -> bool {
        if !self.can_descend(depth) {
            self.truncated = true;
            return false;
        }
        self.remaining -= 1;
        true
    }

    pub(super) fn mark_truncated(&mut self) {
        self.truncated = true;
    }

    pub(super) fn is_truncated(&self) -> bool {
        self.truncated
    }
}

/// Read an authorized HWND. Only a published observation assigns public indices.
unsafe fn walk_tree_full(
    hwnd: HWND,
    max_elements: usize,
    max_depth: usize,
) -> OpenBitFunResult<Vec<UiaNode>> {
    let (nodes, _) = unsafe { walk_tree_full_with_status(hwnd, max_elements, max_depth) }?;
    Ok(nodes)
}

unsafe fn walk_tree_full_with_status(
    hwnd: HWND,
    max_elements: usize,
    max_depth: usize,
) -> OpenBitFunResult<(Vec<UiaNode>, bool)> {
    let automation = create_automation()?;

    let cache_req = unsafe { build_cache_request(&automation) }?;

    // SAFETY: `hwnd` is the caller-provided target handle. UIA reports an
    // error for an invalid or stale handle, which is propagated here.
    checkpoint("element_from_handle")?;
    let uncached = unsafe { automation.ElementFromHandle(hwnd) }.map_err(|e| {
        OpenBitFunError::tool(format!("UI Automation ElementFromHandle failed: {}.", e))
    })?;

    let root_elem = unsafe { build_updated_cache_with_retry(&uncached, &cache_req) }?;

    let mut nodes = Vec::new();
    let mut budget = TreeBudget::new(max_elements, max_depth);
    walk_cached_bounded(&root_elem, 0, 0, None, &mut nodes, &mut budget)?;
    Ok((nodes, budget.is_truncated()))
}

fn walk_cached_bounded(
    element: &IUIAutomationElement,
    depth: usize,
    render_depth: usize,
    parent_idx: Option<u32>,
    nodes: &mut Vec<UiaNode>,
    budget: &mut TreeBudget,
) -> OpenBitFunResult<()> {
    request_checkpoint("walk_cached_tree")?;
    let control_type = read_cached_control_type(element);
    let name = read_cached_name(element);
    let is_password = read_cached_is_password(element);
    let value = if is_password {
        None
    } else {
        read_cached_value(element).or_else(|| unsafe {
            use windows::Win32::UI::Accessibility::*;
            let state = element
                .GetCachedPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
                .ok()?
                .CachedToggleState()
                .ok()?;
            Some(
                if state == ToggleState_On {
                    "on"
                } else if state == ToggleState_Off {
                    "off"
                } else {
                    "mixed"
                }
                .into(),
            )
        })
    };
    let focused = unsafe {
        element
            .CachedHasKeyboardFocus()
            .map(|v| v.as_bool())
            .unwrap_or(false)
    };
    let selected = unsafe {
        use windows::Win32::UI::Accessibility::*;
        element
            .GetCachedPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId)
            .ok()
            .and_then(|p| p.CachedIsSelected().ok())
            .map(|v| v.as_bool())
    };
    let expanded = unsafe {
        use windows::Win32::UI::Accessibility::*;
        element
            .GetCachedPatternAs::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId)
            .ok()
            .and_then(|p| p.CachedExpandCollapseState().ok())
            .and_then(|v| {
                if v == ExpandCollapseState_Expanded {
                    Some(true)
                } else if v == ExpandCollapseState_Collapsed {
                    Some(false)
                } else {
                    None
                }
            })
    };
    let automation_id = read_cached_automation_id(element);
    let help_text = read_cached_help_text(element);
    let enabled = read_cached_is_enabled(element);
    let offscreen = read_cached_is_offscreen(element);

    let actions = detect_cached_actions(element, enabled);
    let is_actionable = !actions.is_empty() && enabled && !offscreen;
    let has_content = name
        .as_deref()
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false)
        || value
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
    let transparent_wrapper = depth > 0
        && !is_actionable
        && !has_content
        && !focused
        && matches!(
            control_type.as_str(),
            "Group" | "Pane" | "Custom" | "Unknown"
        );

    let (emitted_parent, next_render_depth) =
        if !transparent_wrapper && (is_actionable || has_content || focused) {
            let rect = read_cached_rect(element);
            let new_parent = Some(nodes.len() as u32);
            nodes.push(UiaNode {
                control_type,
                name,
                value,
                automation_id,
                help_text,
                actions: if is_actionable { actions } else { vec![] },
                element: element.cast().ok(),
                rect,
                msaa_role: None,
                depth: render_depth,
                parent_idx,
                enabled,
                focused,
                selected,
                expanded,
            });
            (new_parent, render_depth + 1)
        } else {
            (parent_idx, render_depth)
        };

    if !budget.can_descend(depth) {
        if let Ok(children) = unsafe { element.GetCachedChildren() } {
            if unsafe { children.Length() }.unwrap_or(0) > 0 {
                budget.mark_truncated();
            }
        }
        return Ok(());
    }
    // SAFETY: this is a cached UIA element and its own array bounds the indices.
    if let Ok(children) = unsafe { element.GetCachedChildren() } {
        let len = unsafe { children.Length() }.unwrap_or(0);
        for i in 0..len {
            if !budget.take_child(depth) {
                break;
            }
            request_checkpoint("walk_cached_child")?;
            if let Ok(child) = unsafe { children.GetElement(i) } {
                walk_cached_bounded(
                    &child,
                    depth + 1,
                    next_render_depth,
                    emitted_parent,
                    nodes,
                    budget,
                )?;
            }
        }
    }
    Ok(())
}

// ── Rendering ──────────────────────────────────────────────────────────────

/// Escape provider strings so an embedded newline cannot introduce a fake row.
/// Ad-hoc filter diagnostics do not have a reusable observation index.
fn format_node_line(node: &UiaNode, idx: Option<usize>) -> String {
    let mut s = match idx {
        Some(idx) => format!("- [{idx}] {}", node.control_type),
        None => format!("- {}", node.control_type),
    };
    if let Some(name) = &node.name {
        s.push_str(&format!(" {name:?}"));
    }
    let mut attrs = Vec::new();
    if let Some(value) = &node.value {
        attrs.push(format!("value={value:?}"));
    }
    if let Some(id) = &node.automation_id {
        attrs.push(format!("id={id:?}"));
    }
    if let Some(help) = &node.help_text {
        attrs.push(format!("help={help:?}"));
    }
    if !node.enabled {
        attrs.push("enabled=false".to_string());
    }
    if node.focused {
        attrs.push("focused=true".to_string());
    }
    if let Some(selected) = node.selected {
        attrs.push(format!("selected={selected}"));
    }
    if let Some(expanded) = node.expanded {
        attrs.push(format!("expanded={expanded}"));
    }
    if !node.actions.is_empty() {
        attrs.push(format!("actions=[{}]", node.actions.join(",")));
    }
    if !attrs.is_empty() {
        s.push_str(&format!(" [{}]", attrs.join(" ")));
    }
    s
}

/// The COM cache, DTO and model text use one address space, including static text.
fn project_observation(nodes: &[UiaNode]) -> (Vec<AxNode>, String) {
    let mut tree = String::new();
    let mut rows = Vec::with_capacity(nodes.len());
    for (idx, node) in nodes.iter().enumerate() {
        rows.push(node.to_ax_node(idx as u32));
        for _ in 0..node.depth {
            tree.push_str("  ");
        }
        tree.push_str(&format_node_line(node, Some(idx)));
        tree.push('\n');
    }
    (rows, tree)
}

// ── Locate (cached approach) ────────────────────────────────────────────────

/// Build a locate result from a walked node's retained rect + metadata.
fn center_result_from_node(
    node: &UiaNode,
    matched_node_idx: Option<u32>,
    matched_via: &str,
) -> OpenBitFunResult<UiElementLocateResult> {
    let (l, t, r, b) = node.rect.ok_or_else(|| {
        OpenBitFunError::tool(format!(
            "Matched UI element \"{}\" has no usable bounding rectangle.",
            node.name.as_deref().unwrap_or(node.control_type.as_str())
        ))
    })?;
    let gx = (l as f64 + r as f64) / 2.0;
    let gy = (t as f64 + b as f64) / 2.0;
    let bl = l as f64;
    let bt = t as f64;
    let bw = r as f64 - l as f64;
    let bh = b as f64 - t as f64;
    ui_locate_common::ok_result_with_context_full(
        gx,
        gy,
        bl,
        bt,
        bw,
        bh,
        node.control_type.clone(),
        node.name.clone(),
        node.automation_id.clone(),
        None,
        1,
        vec![],
        matched_node_idx,
        Some(matched_via.to_string()),
    )
}

/// Locate in the foreground window using the same scoped lookup as a bound target.
pub(super) fn locate_ui_element_center(
    query: &UiElementLocateQuery,
) -> OpenBitFunResult<UiElementLocateResult> {
    let hwnd = unsafe { GetForegroundWindow() };
    let mut pid = 0;
    unsafe {
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
    }
    locate_ui_element_center_for_window(hwnd.0 as isize, pid, query)
}

pub(super) fn target_window_matches(hwnd: HWND, expected_pid: u32) -> bool {
    if expected_pid == 0 || hwnd.is_invalid() || !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
        return false;
    }
    let mut actual_pid = 0;
    unsafe {
        GetWindowThreadProcessId(hwnd, Some(&mut actual_pid));
    }
    actual_pid == expected_pid
}

/// Locate only inside the explicitly authorized window, regardless of which
/// application the human has brought to the foreground.
pub(super) fn locate_ui_element_center_for_window(
    hwnd_raw: isize,
    expected_pid: u32,
    query: &UiElementLocateQuery,
) -> OpenBitFunResult<UiElementLocateResult> {
    ui_locate_common::validate_query(query)?;
    let query = query.clone();
    run_uia("locate", move |state| {
        if let Some(idx) = query.node_idx {
            let observed = state.observed.as_ref().ok_or_else(|| {
                OpenBitFunError::tool(
                    "[AX_IDX_STALE] Observe the target window before locating a node index",
                )
            })?;
            if observed.pid != expected_pid {
                return Err(OpenBitFunError::tool(
                    "[AX_IDX_STALE] The observed application changed",
                ));
            }
            let node = observed_node(
                &observed.nodes,
                &observed.digest,
                idx,
                query.app_state_digest.as_deref(),
            )?;
            // Revalidate the retained element's root, generation, response fence,
            // enabled state and exact rectangle. Center never submits input.
            apply_semantic(observed, hwnd_raw, SemanticAction::Center(idx))?;
            return center_result_from_node(node, Some(idx), "node_idx");
        }
        locate_by_filters(hwnd_raw, expected_pid, &query)
    })
}

fn observed_node<'a>(
    nodes: &'a [UiaNode],
    digest: &str,
    idx: u32,
    requested_digest: Option<&str>,
) -> OpenBitFunResult<&'a UiaNode> {
    if requested_digest.is_some_and(|requested| requested != digest) {
        return Err(OpenBitFunError::tool(
            "[AX_IDX_STALE] The observation digest changed. Observe the target again.",
        ));
    }
    nodes.get(idx as usize).ok_or_else(|| {
        OpenBitFunError::tool(format!(
            "[AX_IDX_STALE] No node_idx={idx} in the current observation"
        ))
    })
}

fn locate_by_filters(
    hwnd_raw: isize,
    expected_pid: u32,
    query: &UiElementLocateQuery,
) -> OpenBitFunResult<UiElementLocateResult> {
    let max_depth = query.max_depth.unwrap_or(48).clamp(1, 200) as usize;
    let max_elements = 12_000usize;

    let hwnd = HWND(hwnd_raw as *mut _);
    if !target_window_matches(hwnd, expected_pid) {
        return Err(OpenBitFunError::tool(
            "[TARGET_WINDOW_UNAVAILABLE] Authorized window identity is no longer valid."
                .to_string(),
        ));
    }

    let nodes = unsafe { walk_tree_full(hwnd, max_elements, max_depth) }?;
    if !target_window_matches(hwnd, expected_pid) {
        return Err(OpenBitFunError::tool(
            "[TARGET_WINDOW_UNAVAILABLE] Target changed during UIA observation",
        ));
    }

    // This fresh scan does not replace the observation. Its local offsets
    // must never be advertised as node_idx for subsequent input.
    let node = filter_match(&nodes, query)?;
    center_result_from_node(node, None, "filters")
}

fn filter_match<'a>(
    nodes: &'a [UiaNode],
    query: &UiElementLocateQuery,
) -> OpenBitFunResult<&'a UiaNode> {
    // Keep the first matching node with a usable rectangle.
    let mut total_matches = 0u32;
    let mut other_matches: Vec<String> = Vec::new();
    for node in nodes {
        let attrs = ui_locate_common::NodeAttrs {
            role: Some(node.control_type.as_str()),
            subrole: None,
            title: node.name.as_deref(),
            value: node.value.as_deref(),
            description: None,
            identifier: node.automation_id.as_deref(),
            help: node.help_text.as_deref(),
        };
        if !ui_locate_common::matches_filters_attrs(query, &attrs) {
            continue;
        }
        total_matches += 1;
        if node.rect.is_some() {
            return Ok(node);
        }
        // Matched but no usable rect — record for diagnostics, keep scanning.
        if other_matches.len() < 5 {
            other_matches.push(format_node_line(node, None));
        }
    }

    if total_matches == 0 {
        Err(OpenBitFunError::tool(
            "No UI element matched in the target window for this query. Refine filters or \
             use ComputerUse screenshot. Locate uses the same UI Automation permission as \
             mouse/keyboard automation."
                .to_string(),
        ))
    } else {
        Err(OpenBitFunError::tool(format!(
            "UI element matched filters but had no usable bounding rectangle ({} match(es): {}).",
            total_matches,
            other_matches.join(" | ")
        )))
    }
}

// ── Window-scoped hit-test ────────────────────────────────────────────────

pub(super) fn accessibility_hit_at_global_point(
    gx: f64,
    gy: f64,
) -> OpenBitFunResult<Option<OcrAccessibilityHit>> {
    let hwnd = unsafe { GetForegroundWindow() };
    let mut pid = 0;
    unsafe {
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
    }
    accessibility_hit_at_global_point_for_window(hwnd.0 as isize, pid, gx, gy)
}

/// Search the authorized window's subtree by geometry. ElementFromPoint would
/// resolve the covering application's element and disclose unrelated content.
pub(super) fn accessibility_hit_at_global_point_for_window(
    hwnd_raw: isize,
    expected_pid: u32,
    gx: f64,
    gy: f64,
) -> OpenBitFunResult<Option<OcrAccessibilityHit>> {
    run_read("hit_test", move || {
        accessibility_hit_at_global_point_for_window_native(hwnd_raw, expected_pid, gx, gy)
    })
}

fn accessibility_hit_at_global_point_for_window_native(
    hwnd_raw: isize,
    expected_pid: u32,
    gx: f64,
    gy: f64,
) -> OpenBitFunResult<Option<OcrAccessibilityHit>> {
    let hwnd = HWND(hwnd_raw as *mut _);
    if !gx.is_finite() || !gy.is_finite() || !target_window_matches(hwnd, expected_pid) {
        return Ok(None);
    }
    let nodes = unsafe { walk_tree_full(hwnd, 12_000, 64) }?;
    let Some(node) = nodes
        .iter()
        .filter(|node| {
            node.rect.is_some_and(|(left, top, right, bottom)| {
                gx >= left as f64 && gx < right as f64 && gy >= top as f64 && gy < bottom as f64
            })
        })
        .max_by_key(|node| node.depth)
    else {
        return Ok(None);
    };
    let Some(element) = node
        .element
        .as_ref()
        .and_then(|element| element.cast::<IUIAutomationElement>().ok())
    else {
        return Ok(None);
    };
    if !element_belongs_to_window(&element, hwnd, expected_pid)? {
        return Ok(None);
    }
    // Parent context, when present, comes from this same bounded observation;
    // never follow a top-level window's parent into the desktop tree.
    let parent_context = node.parent_idx.and_then(|idx| {
        nodes.get(idx as usize).map(|parent| {
            format!(
                "{}: {}",
                parent.control_type,
                parent.name.as_deref().unwrap_or("")
            )
        })
    });
    Ok(Some(OcrAccessibilityHit {
        role: Some(node.control_type.clone()),
        title: node.name.clone(),
        identifier: node.automation_id.clone(),
        description: format!(
            "role={} name={:?} id={:?} parent={:?}",
            node.control_type, node.name, node.automation_id, parent_context
        ),
        parent_context,
    }))
}

/// UIA can stitch a hosted provider from another process into this window's
/// tree (UWP, WebView). Membership is ancestry, not equality with the HWND PID.
/// Revalidate the native root on both sides of the bounded provider walk.
fn element_belongs_to_window(
    element: &IUIAutomationElement,
    hwnd: HWND,
    expected_pid: u32,
) -> OpenBitFunResult<bool> {
    if !target_window_matches(hwnd, expected_pid) {
        return Ok(false);
    }
    let automation = create_automation()?;
    checkpoint("target_root")?;
    let root = unsafe { automation.ElementFromHandle(hwnd) }
        .map_err(|error| OpenBitFunError::tool(format!("UI Automation target root: {error}")))?;
    let walker = unsafe { automation.RawViewWalker() }
        .map_err(|error| OpenBitFunError::tool(format!("UI Automation target walker: {error}")))?;
    let mut current = element.clone();
    let mut belongs_to_window = false;
    for _ in 0..200 {
        checkpoint("target_ancestry")?;
        if unsafe { automation.CompareElements(&current, &root) }.is_ok_and(|same| same.as_bool()) {
            belongs_to_window = true;
            break;
        }
        match unsafe { walker.GetParentElement(&current) } {
            Ok(parent) => current = parent,
            Err(_) => break,
        }
    }
    Ok(belongs_to_window && target_window_matches(hwnd, expected_pid))
}

// ── AppStateSnapshot builder ────────────────────────────────────────────────

const DEFAULT_UIA_MAX_ELEMENTS: usize = 2_000;
const MAX_UIA_ELEMENTS_CEILING: usize = 10_000;
const MAX_UIA_DEPTH_CEILING: usize = 100;

/// Build a full [`AppStateSnapshot`] for an explicit top-level HWND selected by
/// the caller, appending any live popup/menu HWNDs above the bound window.
fn snapshot_and_nodes(
    hwnd: windows::Win32::Foundation::HWND,
    expected_pid: u32,
    max_depth: u32,
    max_elements: Option<u32>,
    focus_window_only: bool,
) -> OpenBitFunResult<(AppStateSnapshot, Vec<UiaNode>, Vec<isize>)> {
    if !target_window_matches(hwnd, expected_pid) {
        return Err(OpenBitFunError::tool(
            "[TARGET_WINDOW_UNAVAILABLE] The observed window no longer belongs to this application.",
        ));
    }
    let _ = focus_window_only; // Windows UIA walk is always rooted at the given HWND.

    let hwnd_raw = hwnd.0 as isize;
    let max_depth = (max_depth as usize).clamp(1, MAX_UIA_DEPTH_CEILING);
    let max_elements = max_elements
        .map(|v| v as usize)
        .unwrap_or(DEFAULT_UIA_MAX_ELEMENTS)
        .clamp(50, MAX_UIA_ELEMENTS_CEILING);

    // Primary: UIA control-view walk. Fallback: MSAA for SAL/VCL windows
    // (LibreOffice / OpenOffice) whose UIA provider hangs on
    // `BuildUpdatedCache(Subtree)` or returns an empty tree, OR whenever the
    // UIA walk errors / yields nothing on a SAL/VCL class.
    let (mut uia_nodes, mut truncated) =
        match unsafe { walk_tree_full_with_status(hwnd, max_elements, max_depth) } {
            Ok((nodes, trunc)) if !nodes.is_empty() => (nodes, trunc),
            primary => {
                checkpoint("legacy_observation_fallback")?;
                if !target_window_matches(hwnd, expected_pid) {
                    return Err(OpenBitFunError::tool(
                        "[TARGET_WINDOW_UNAVAILABLE] The target changed before legacy observation.",
                    ));
                }
                if super::windows_msaa::is_sal_vcl_window(hwnd_raw) {
                    match super::windows_msaa::walk_msaa_tree(hwnd_raw, max_depth) {
                        Ok(nodes) if !nodes.is_empty() => (nodes, false),
                        _ => primary?,
                    }
                } else {
                    primary?
                }
            }
        };

    // Also walk live same-process popup/menu HWNDs above the bound window
    // (matching macOS `popup_ax_roots`) so menus & dropdowns are addressable.
    let mut popup_hwnds: Vec<isize> = Vec::new();
    let mut has_unreadable_elements = false;
    if let Ok(bound_bounds) = super::windows_capture::window_bounds(hwnd) {
        let popups = super::windows_overlay::popups_above(hwnd, bound_bounds);
        for popup in popups {
            let popup_raw = popup.window_id as usize as isize;
            if popup_raw == 0 || popup_raw == hwnd_raw {
                continue;
            }
            let remaining = max_elements.saturating_sub(uia_nodes.len());
            if remaining < 16 {
                truncated = true;
                break;
            }
            let popup_hwnd = HWND(popup_raw as *mut _);
            match unsafe { walk_tree_full_with_status(popup_hwnd, remaining, max_depth) } {
                Ok((mut extra, extra_trunc)) if !extra.is_empty() => {
                    let base_offset = uia_nodes.len() as u32;
                    for node in &mut extra {
                        node.parent_idx = node.parent_idx.map(|p| p + base_offset);
                    }
                    uia_nodes.extend(extra);
                    popup_hwnds.push(popup_raw);
                    truncated |= extra_trunc;
                }
                Ok(_) => {}
                Err(_) => {
                    has_unreadable_elements = true;
                }
            }
        }
    }

    let (nodes, mut tree_text) = project_observation(&uia_nodes);
    if !popup_hwnds.is_empty() {
        tree_text.push_str(&format!(
            "\n[note] {} open popup/menu window(s) of this window are listed as additional top-level nodes and accept app_click.\n",
            popup_hwnds.len()
        ));
    }
    if truncated {
        tree_text.push_str(&format!(
            "\n[note] UIA tree truncated (max_elements={max_elements}, max_depth={max_depth}); narrow focus or increase max_elements/max_depth if needed.\n"
        ));
    }

    // Compute digest — same algorithm as macOS `compute_digest`.
    let digest = compute_digest(&nodes);

    let window_title = window_title_for(hwnd);
    let app = AppInfo {
        name: window_title
            .clone()
            .unwrap_or_else(|| "unknown".to_string()),
        bundle_id: None,
        pid: Some(expected_pid as i32),
        running: true,
        last_used_ms: None,
        launch_count: 0,
    };

    Ok((
        AppStateSnapshot {
            observation_id: None,
            app,
            window_title,
            tree_text,
            nodes,
            digest,
            captured_at_ms: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
            screenshot: None,
            loop_warning: None,
            truncated,
            has_unreadable_elements,
            tree_diff_applied: false,
            previous_observation_id: None,
            external_activity_notice: None,
        },
        uia_nodes,
        popup_hwnds,
    ))
}

fn foreground_app_name() -> Option<String> {
    let hwnd = unsafe { GetForegroundWindow() };
    window_title_for(hwnd)
}

fn window_title_for(hwnd: windows::Win32::Foundation::HWND) -> Option<String> {
    use windows::Win32::UI::WindowsAndMessaging::GetWindowTextW;
    if hwnd.is_invalid() {
        return None;
    }
    unsafe {
        let mut buf = [0u16; 256];
        let len = GetWindowTextW(hwnd, &mut buf);
        if len == 0 {
            return None;
        }
        Some(String::from_utf16_lossy(&buf[..len as usize]))
    }
}

fn window_pid_for(hwnd: windows::Win32::Foundation::HWND) -> Option<u32> {
    use windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;
    if hwnd.is_invalid() {
        return None;
    }
    unsafe {
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == 0 {
            None
        } else {
            Some(pid)
        }
    }
}

/// Owning process id of the current foreground window, if any.
pub(super) fn foreground_window_pid() -> Option<u32> {
    let hwnd = unsafe { GetForegroundWindow() };
    window_pid_for(hwnd)
}

// Snapshot COM references never cross threads. A request carries the originating
// action token so cancellation cannot borrow a later action's input lease.
enum SemanticAction {
    Invoke(u32),
    Insert(u32, String),
    SetValue(u32, String),
    SelectText {
        idx: u32,
        text: String,
        prefix: Option<String>,
        suffix: Option<String>,
        selection_type: openbitfun_agent_tools::computer_use_host::TextSelectionMode,
    },
    PerformAction(u32, String),
    Scroll(u32, i32, i32),
    Center(u32),
}
struct ObservedWindow {
    hwnd: isize,
    popup_hwnds: Vec<isize>,
    scope: openbitfun_agent_tools::computer_use_control::ObservationScope,
    pid: u32,
    digest: String,
    nodes: Vec<UiaNode>,
    response: std::sync::Arc<super::provider_worker::Request>,
}
struct WorkerState {
    initialized: bool,
    observed: Option<ObservedWindow>,
}
impl Drop for WorkerState {
    fn drop(&mut self) {
        self.observed = None;
        if self.initialized {
            unsafe { windows::Win32::System::Com::CoUninitialize() };
        }
    }
}
// Two seconds for connection, five for one provider transaction and ten for
// the complete request (including retries). COM limits alone do not bound a
// misbehaving Invoke provider, so the caller also enforces the outer deadline.
const REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
static UIA_WORKER: std::sync::OnceLock<super::provider_worker::Worker<WorkerState>> =
    std::sync::OnceLock::new();
static CLEAR_OBSERVATIONS: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
thread_local! {
    static CURRENT_REQUEST: std::cell::RefCell<Option<std::sync::Arc<super::provider_worker::Request>>> = const { std::cell::RefCell::new(None) };
}

pub(super) fn clear_observations() {
    // Never enqueue behind a stuck provider, and never release COM on the
    // cancelling thread. Idle cleanup releases cached references promptly;
    // occupied workers consume the flag when their current call returns.
    CLEAR_OBSERVATIONS.store(true, std::sync::atomic::Ordering::Release);
    if let Some(worker) = UIA_WORKER.get() {
        worker.try_cleanup(|state| {
            if CLEAR_OBSERVATIONS.swap(false, std::sync::atomic::Ordering::AcqRel) {
                state.observed = None;
            }
        });
    }
}

pub(super) fn checkpoint(phase: &'static str) -> OpenBitFunResult<()> {
    super::control_session::capture_allowed().map_err(OpenBitFunError::tool)?;
    request_checkpoint(phase)
}

// Cached traversal checks the caller's fence without repeatedly opening the
// authorized process. Full authority is rechecked before publication and input.
pub(super) fn request_checkpoint(phase: &'static str) -> OpenBitFunResult<()> {
    CURRENT_REQUEST.with_borrow(|request| {
        request
            .as_ref()
            .ok_or_else(|| {
                OpenBitFunError::tool("[AX_WORKER_REQUIRED] UIA requires the provider worker")
            })?
            .checkpoint(phase)
            .map_err(OpenBitFunError::tool)
    })
}
fn begin_input(phase: &'static str) -> OpenBitFunResult<()> {
    super::control_session::input_allowed().map_err(OpenBitFunError::tool)?;
    CURRENT_REQUEST.with_borrow(|request| {
        request
            .as_ref()
            .ok_or_else(|| {
                OpenBitFunError::tool("[AX_WORKER_REQUIRED] UIA input requires the provider worker")
            })?
            .begin_input(phase)
            .map_err(OpenBitFunError::tool)
    })
}

fn current_pattern<T: Interface>(
    element: &IUIAutomationElement,
    pattern_id: windows::Win32::UI::Accessibility::UIA_PATTERN_ID,
    phase: &'static str,
) -> OpenBitFunResult<Option<T>> {
    checkpoint(phase)?;
    let pattern = unsafe { element.GetCurrentPatternAs::<T>(pattern_id) };
    // A failed lookup can return long after cancellation. Do not proceed to
    // another pattern lookup (or another native input route) in that case.
    checkpoint(phase)?;
    Ok(pattern.ok())
}

pub(super) fn create_automation() -> OpenBitFunResult<IUIAutomation> {
    checkpoint("create_automation")?;
    let configured: IUIAutomation2 =
        unsafe { CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER) }.map_err(
            |error| OpenBitFunError::tool(format!("UI Automation initialization: {error}")),
        )?;
    unsafe {
        configured
            .SetAutoSetFocus(false)
            .and_then(|_| configured.SetConnectionTimeout(2000))
            .and_then(|_| configured.SetTransactionTimeout(5000))
    }
    .map_err(|error| {
        OpenBitFunError::tool(format!(
            "UI Automation timeout/focus configuration: {error}"
        ))
    })?;
    configured
        .cast()
        .map_err(|error| OpenBitFunError::tool(format!("UI Automation interface: {error}")))
}

fn run_uia<T: Send + 'static>(
    operation: &'static str,
    work: impl FnOnce(&mut WorkerState) -> OpenBitFunResult<T> + Send + 'static,
) -> OpenBitFunResult<T> {
    let token = super::control_session::capture_token().map_err(OpenBitFunError::tool)?;
    let worker = UIA_WORKER.get_or_init(|| {
        super::provider_worker::Worker::new(|| WorkerState {
            initialized: unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok(),
            observed: None,
        })
    });
    let result = worker
        .run(
            operation,
            REQUEST_TIMEOUT,
            || super::control_session::with_token(token, super::control_session::capture_allowed),
            move |state, request| {
                super::control_session::with_token(token, || {
                    struct Reset;
                    impl Drop for Reset {
                        fn drop(&mut self) {
                            CURRENT_REQUEST.with_borrow_mut(|r| *r = None);
                        }
                    }
                    CURRENT_REQUEST.with_borrow_mut(|r| *r = Some(request.clone()));
                    let _reset = Reset;
                    if CLEAR_OBSERVATIONS.swap(false, std::sync::atomic::Ordering::AcqRel) {
                        state.observed = None;
                    }
                    let result = (|| {
                        if !state.initialized {
                            return Err(OpenBitFunError::tool(
                                "UI Automation MTA initialization failed",
                            ));
                        }
                        checkpoint("started")?;
                        log::debug!("UIA request started: operation={operation}");
                        let _dpi = super::windows_dpi::physical_pixels()?;
                        let output = work(state)?;
                        checkpoint("completed")?;
                        Ok(output)
                    })()
                    .map_err(|error| {
                        if let Some(reason) = request.input_failure() {
                            log::warn!("UIA input failed after submission: {reason}");
                            OpenBitFunError::tool(format!("{reason}; provider error: {error}"))
                        } else {
                            error
                        }
                    });
                    if (result.is_err() && request.input_failure().is_some())
                        || request.check().is_err()
                        || super::control_session::capture_allowed().is_err()
                        || CLEAR_OBSERVATIONS.swap(false, std::sync::atomic::Ordering::AcqRel)
                    {
                        state.observed = None;
                    }
                    result
                })
            },
        )
        .map_err(|reason| {
            log::warn!("UIA request did not complete: {reason}");
            OpenBitFunError::tool(reason)
        })?;
    if result.is_ok() {
        log::debug!("UIA request completed: operation={operation}");
    }
    result
}

pub(super) fn run_read<T: Send + 'static>(
    operation: &'static str,
    work: impl FnOnce() -> OpenBitFunResult<T> + Send + 'static,
) -> OpenBitFunResult<T> {
    run_uia(operation, move |_| work())
}

pub(super) fn get_app_state_snapshot_for_window(
    hwnd: HWND,
    expected_pid: u32,
    max_depth: u32,
    focus_window_only: bool,
) -> OpenBitFunResult<AppStateSnapshot> {
    let options = openbitfun_agent_tools::computer_use_host::AppStateReadOptions {
        max_depth,
        focus_window_only,
        ..Default::default()
    };
    get_app_state_snapshot_for_window_with_options(hwnd, expected_pid, &options)
}

pub(super) fn get_app_state_snapshot_for_window_with_options(
    hwnd: HWND,
    expected_pid: u32,
    options: &openbitfun_agent_tools::computer_use_host::AppStateReadOptions,
) -> OpenBitFunResult<AppStateSnapshot> {
    let hwnd = hwnd.0 as isize;
    let max_depth = options.max_depth;
    let max_elements = options.max_elements;
    let focus_window_only = options.focus_window_only;
    run_uia("observe", move |state| {
        state.observed = None;
        let scope = super::control_session::observation_scope().map_err(OpenBitFunError::tool)?;
        super::control_session::target_admissible(&format!("pid:{expected_pid}/window:{hwnd}"))
            .map_err(OpenBitFunError::tool)?;
        let handle = HWND(hwnd as *mut _);
        let (snapshot, nodes, popup_hwnds) = snapshot_and_nodes(
            handle,
            expected_pid,
            max_depth,
            max_elements,
            focus_window_only,
        )?;
        checkpoint("publish_observation")?;
        super::control_session::validate_observation_scope(&scope)
            .map_err(OpenBitFunError::tool)?;
        if !target_window_matches(handle, expected_pid) {
            return Err(OpenBitFunError::tool(
                "[TARGET_WINDOW_UNAVAILABLE] The target changed during accessibility observation.",
            ));
        }
        let response = CURRENT_REQUEST
            .with_borrow(|request| request.clone())
            .ok_or_else(|| {
                OpenBitFunError::tool(
                    "[AX_WORKER_REQUIRED] Observation requires the provider worker",
                )
            })?;
        state.observed = Some(ObservedWindow {
            hwnd,
            popup_hwnds,
            scope,
            pid: expected_pid,
            digest: snapshot.digest.clone(),
            nodes,
            response,
        });
        Ok(snapshot)
    })
}
/// Resolve an image-derived point inside the bound native window, or that
/// window thread's existing focus, without moving keyboard focus.
pub(super) fn insert_text_at_bound_target(
    hwnd: isize,
    point: Option<(f64, f64)>,
    text: &str,
) -> OpenBitFunResult<()> {
    let text = text.to_owned();
    run_read("insert_native", move || {
        insert_native_target(hwnd, point, &text)
    })
}

fn point_in_window(point: (f64, f64), rect: (i32, i32, i32, i32)) -> bool {
    point.0.is_finite()
        && point.1.is_finite()
        && rect.0 < rect.2
        && rect.1 < rect.3
        && point.0 >= rect.0 as f64
        && point.0 < rect.2 as f64
        && point.1 >= rect.1 as f64
        && point.1 < rect.3 as f64
}

fn insert_native_target(
    hwnd: isize,
    point: Option<(f64, f64)>,
    text: &str,
) -> OpenBitFunResult<()> {
    use windows::Win32::Foundation::{POINT, RECT};
    use windows::Win32::Graphics::Gdi::ScreenToClient;
    use windows::Win32::UI::WindowsAndMessaging::{
        ChildWindowFromPointEx, GetGUIThreadInfo, GetWindowRect, CWP_SKIPDISABLED,
        CWP_SKIPINVISIBLE, CWP_SKIPTRANSPARENT, GUITHREADINFO,
    };
    let top = HWND(hwnd as *mut _);
    super::control_session::input_allowed().map_err(OpenBitFunError::tool)?;
    let pid = window_pid_for(top)
        .ok_or_else(|| OpenBitFunError::tool("[AX_STALE_TARGET] Bound window has no process"))?;
    super::control_session::target_allowed(&format!("pid:{pid}/window:{hwnd}"))
        .map_err(OpenBitFunError::tool)?;
    let native_error = |e| OpenBitFunError::tool(format!("[AX_TARGET_UNAVAILABLE] {e}"));
    unsafe {
        let child = if let Some(point) = point {
            let mut rect = RECT::default();
            GetWindowRect(top, &mut rect).map_err(native_error)?;
            if !point_in_window(point, (rect.left, rect.top, rect.right, rect.bottom)) {
                return Err(OpenBitFunError::tool(
                    "[TARGET_COORDINATES_OUTSIDE_WINDOW] Text target is outside the bound window",
                ));
            }
            let mut current = top;
            loop {
                let mut local = POINT {
                    x: point.0.floor() as i32,
                    y: point.1.floor() as i32,
                };
                if !ScreenToClient(current, &mut local).as_bool() {
                    return Err(OpenBitFunError::tool(
                        "[AX_TARGET_UNAVAILABLE] Cannot map text target to bound window",
                    ));
                }
                let next = ChildWindowFromPointEx(
                    current,
                    local,
                    CWP_SKIPINVISIBLE | CWP_SKIPDISABLED | CWP_SKIPTRANSPARENT,
                );
                if next.0.is_null() || next == current {
                    break current;
                }
                current = next;
            }
        } else {
            let thread = GetWindowThreadProcessId(top, None);
            if thread == 0 {
                return Err(OpenBitFunError::tool(
                    "[AX_STALE_TARGET] Bound window thread is unavailable",
                ));
            }
            let mut info = GUITHREADINFO {
                cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
                ..Default::default()
            };
            GetGUIThreadInfo(thread, &mut info).map_err(native_error)?;
            if info.hwndFocus.0.is_null() {
                return Err(OpenBitFunError::tool("[BACKGROUND_TEXT_UNAVAILABLE] Bound window thread has no focused native text control"));
            }
            info.hwndFocus
        };
        let automation = create_automation()?;
        checkpoint("native_text_element")?;
        let element = automation.ElementFromHandle(child).map_err(native_error)?;
        // The retained UIA element must still identify the precise child that
        // was hit or focused; providers must not redirect us to another HWND.
        checkpoint("native_text_identity")?;
        if element.CurrentNativeWindowHandle().map_err(native_error)? != child {
            return Err(OpenBitFunError::tool(
                "[AX_STALE_ELEMENT] UIA native identity differs from the resolved text control",
            ));
        }
        if let Some(point) = point {
            checkpoint("native_text_geometry")?;
            let rect = element.CurrentBoundingRectangle().map_err(native_error)?;
            if !point_in_window(point, (rect.left, rect.top, rect.right, rect.bottom)) {
                return Err(OpenBitFunError::tool(
                    "[AX_GEOMETRY_CHANGED] Text control moved after point resolution",
                ));
            }
        }
        replace_native_edit_selection(&element, top, pid, text)?;
        if let Some((x, y)) = point {
            super::control_session::record_pointer(x, y, false);
        }
    }
    Ok(())
}

// EM_REPLACESEL is defined only for standard edit classes. Provider/window
// labels and arbitrary class-name substrings must not authorize this message.
fn is_native_edit_class(class: &str) -> bool {
    matches!(
        class.to_ascii_lowercase().as_str(),
        "edit" | "richedit" | "richedit20w" | "richedit50w" | "richeditd2d" | "richeditd2dpt"
    )
}

fn edit_replacement_utf16(text: &str) -> Result<Vec<u16>, &'static str> {
    if text.contains('\0') {
        return Err(
            "[INVALID_TEXT] Native edit insertion cannot represent embedded NUL characters",
        );
    }
    Ok(text.encode_utf16().chain(std::iter::once(0)).collect())
}

/// A single selection-aware edit message. It preserves the control's caret,
/// selection semantics and undo stack without touching seat focus or clipboard.
/// https://learn.microsoft.com/en-us/windows/win32/controls/em-replacesel
fn replace_native_edit_selection(
    element: &IUIAutomationElement,
    top: HWND,
    pid: u32,
    text: &str,
) -> OpenBitFunResult<()> {
    use windows::Win32::Foundation::{LPARAM, WPARAM};
    use windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetAncestor, GetClassNameW, GetWindowLongW, IsWindowUnicode, SendMessageTimeoutW,
        ES_READONLY, GA_ROOT, GWL_STYLE, SMTO_ABORTIFHUNG, SMTO_BLOCK,
    };
    let buffer = edit_replacement_utf16(text).map_err(OpenBitFunError::tool)?;
    checkpoint("native_edit_preflight")?;
    unsafe {
        let child = element.CurrentNativeWindowHandle().map_err(|_| {
            OpenBitFunError::tool(
                "[BACKGROUND_TEXT_UNAVAILABLE] Observed UIA element has no native edit window",
            )
        })?;
        checkpoint("native_edit_process")?;
        let provider_pid = element
            .CurrentProcessId()
            .map_err(|e| OpenBitFunError::tool(format!("[AX_ACTION_FAILED] {e}")))?
            as u32;
        if !target_window_matches(top, pid)
            || child.0.is_null()
            || !IsWindow(Some(child)).as_bool()
            || window_pid_for(child) != Some(provider_pid)
            || GetAncestor(child, GA_ROOT) != top
        {
            return Err(OpenBitFunError::tool("[AX_STALE_ELEMENT] Native edit HWND does not belong to the observed process and bound top-level window"));
        }
        let mut class = [0u16; 256];
        let length = GetClassNameW(child, &mut class);
        if length <= 0
            || !is_native_edit_class(&String::from_utf16_lossy(&class[..length as usize]))
            || !IsWindowUnicode(child).as_bool()
        {
            return Err(OpenBitFunError::tool("[BACKGROUND_TEXT_UNAVAILABLE] Selection-aware insertion requires a standard Unicode Win32 Edit or RichEdit control"));
        }
        if !IsWindowEnabled(child).as_bool() || GetWindowLongW(child, GWL_STYLE) & ES_READONLY != 0
        {
            return Err(OpenBitFunError::tool(
                "[BACKGROUND_TEXT_UNAVAILABLE] Native edit control is disabled or read-only",
            ));
        }
        if let Some(pattern) = current_pattern::<IUIAutomationValuePattern>(
            element,
            UIA_ValuePatternId,
            "native_edit_value_pattern",
        )? {
            checkpoint("native_edit_read_only")?;
            if pattern
                .CurrentIsReadOnly()
                .map_err(|e| OpenBitFunError::tool(format!("[AX_ACTION_FAILED] {e}")))?
                .as_bool()
            {
                return Err(OpenBitFunError::tool(
                    "[BACKGROUND_TEXT_UNAVAILABLE] UIA provider marks this control read-only",
                ));
            }
        }
        if text.is_empty() {
            return Ok(());
        }
        super::control_session::input_allowed().map_err(OpenBitFunError::tool)?;
        super::control_session::target_allowed(&format!("pid:{pid}/window:{}", top.0 as isize))
            .map_err(OpenBitFunError::tool)?;
        // This system message is marshalled by Windows across processes. Its
        // result has no success value; only the transport completion is known.
        begin_input("native_edit_replace_selection")?;
        let completed = SendMessageTimeoutW(
            child,
            0x00C2,
            WPARAM(1),
            LPARAM(buffer.as_ptr() as isize),
            SMTO_ABORTIFHUNG | SMTO_BLOCK,
            2000,
            None,
        );
        if completed.0 == 0 {
            // Same-process messages use the original pointer. A timed-out
            // receiver may still be reading it, so keep its allocation alive.
            if pid == std::process::id() {
                std::mem::forget(buffer);
            }
            return Err(OpenBitFunError::tool("[INPUT_OUTCOME_UNKNOWN] Native edit message did not complete; some text may already have been inserted. Observe before further input; no retry was sent"));
        }
    }
    Ok(())
}

fn dispatch_semantic(hwnd: isize, action: SemanticAction) -> OpenBitFunResult<(f64, f64)> {
    let operation = match &action {
        SemanticAction::Invoke(_) => "invoke",
        SemanticAction::Insert(_, _) => "insert",
        SemanticAction::SetValue(_, _) => "set_value",
        SemanticAction::SelectText { .. } => "select_text",
        SemanticAction::PerformAction(_, _) => "perform_action",
        SemanticAction::Scroll(_, _, _) => "scroll",
        SemanticAction::Center(_) => "center",
    };
    run_uia(operation, move |state| {
        let cache = state.observed.as_ref().ok_or_else(|| {
            OpenBitFunError::tool(
                "[AX_OBSERVATION_REQUIRED] Read the target window before using a node index",
            )
        })?;
        apply_semantic(cache, hwnd, action)
    })
}
pub(super) fn invoke_cached_node(hwnd: isize, idx: u32) -> OpenBitFunResult<()> {
    dispatch_semantic(hwnd, SemanticAction::Invoke(idx)).map(|_| ())
}
pub(super) fn insert_cached_text(hwnd: isize, idx: u32, text: &str) -> OpenBitFunResult<()> {
    dispatch_semantic(hwnd, SemanticAction::Insert(idx, text.into())).map(|_| ())
}
pub(super) fn set_cached_value(hwnd: isize, idx: u32, value: &str) -> OpenBitFunResult<()> {
    dispatch_semantic(hwnd, SemanticAction::SetValue(idx, value.into())).map(|_| ())
}
pub(super) fn select_cached_text(
    hwnd: isize,
    idx: u32,
    text: &str,
    prefix: Option<&str>,
    suffix: Option<&str>,
    selection_type: openbitfun_agent_tools::computer_use_host::TextSelectionMode,
) -> OpenBitFunResult<()> {
    dispatch_semantic(
        hwnd,
        SemanticAction::SelectText {
            idx,
            text: text.into(),
            prefix: prefix.map(str::to_owned),
            suffix: suffix.map(str::to_owned),
            selection_type,
        },
    )
    .map(|_| ())
}
pub(super) fn perform_cached_action(
    hwnd: isize,
    idx: u32,
    ax_action: &str,
) -> OpenBitFunResult<()> {
    dispatch_semantic(hwnd, SemanticAction::PerformAction(idx, ax_action.into())).map(|_| ())
}
pub(super) fn scroll_cached_node(hwnd: isize, idx: u32, dx: i32, dy: i32) -> OpenBitFunResult<()> {
    dispatch_semantic(hwnd, SemanticAction::Scroll(idx, dx, dy)).map(|_| ())
}
pub(super) fn cached_node_center(hwnd: isize, idx: u32) -> OpenBitFunResult<(f64, f64)> {
    dispatch_semantic(hwnd, SemanticAction::Center(idx))
}
fn apply_semantic(
    cache: &ObservedWindow,
    hwnd: isize,
    action: SemanticAction,
) -> OpenBitFunResult<(f64, f64)> {
    use windows::Win32::UI::Accessibility::{
        ExpandCollapseState_Expanded, IUIAutomationExpandCollapsePattern,
        IUIAutomationInvokePattern, IUIAutomationRangeValuePattern, IUIAutomationScrollItemPattern,
        IUIAutomationScrollPattern, IUIAutomationSelectionItemPattern, IUIAutomationTextPattern,
        IUIAutomationTogglePattern, IUIAutomationValuePattern, ScrollAmount_LargeDecrement,
        ScrollAmount_LargeIncrement, ScrollAmount_NoAmount, ScrollAmount_SmallDecrement,
        ScrollAmount_SmallIncrement, TextPatternRangeEndpoint_End, TextPatternRangeEndpoint_Start,
        TextUnit_Character,
    };
    super::control_session::capture_allowed().map_err(OpenBitFunError::tool)?;
    if !cache.response.response_accepted() {
        return Err(OpenBitFunError::tool(
            "[AX_OBSERVATION_REQUIRED] The previous observation was not delivered; read the target again before input",
        ));
    }
    if cache.hwnd != hwnd
        || super::control_session::validate_observation_scope(&cache.scope).is_err()
        || window_pid_for(windows::Win32::Foundation::HWND(hwnd as *mut _)) != Some(cache.pid)
    {
        return Err(OpenBitFunError::tool(
            "[AX_STALE_TARGET] Read the target window again",
        ));
    }
    super::control_session::target_allowed(&format!("pid:{}/window:{hwnd}", cache.pid))
        .map_err(OpenBitFunError::tool)?;
    let idx = match &action {
        SemanticAction::Invoke(i)
        | SemanticAction::Insert(i, _)
        | SemanticAction::SetValue(i, _)
        | SemanticAction::SelectText { idx: i, .. }
        | SemanticAction::PerformAction(i, _)
        | SemanticAction::Scroll(i, _, _)
        | SemanticAction::Center(i) => *i,
    };
    let node = cache
        .nodes
        .get(idx as usize)
        .ok_or_else(|| OpenBitFunError::tool("[AX_STALE_INDEX] Read the target window again"))?;
    let element: IUIAutomationElement = node
        .element
        .as_ref()
        .and_then(|e| e.cast().ok())
        .ok_or_else(|| {
            OpenBitFunError::tool(
                "[AX_ACTION_UNSUPPORTED] This legacy element has no UIA semantic provider",
            )
        })?;
    let native = |e: windows::core::Error| OpenBitFunError::tool(format!("[AX_ACTION_FAILED] {e}"));
    checkpoint("semantic_preflight")?;
    unsafe {
        let mut owned = element_belongs_to_window(&element, HWND(hwnd as *mut _), cache.pid)?;
        if !owned {
            for &popup_raw in &cache.popup_hwnds {
                if element_belongs_to_window(&element, HWND(popup_raw as *mut _), cache.pid)? {
                    owned = true;
                    break;
                }
            }
        }
        if !owned {
            return Err(OpenBitFunError::tool(
                "[AX_STALE_ELEMENT] The observed control no longer belongs to the bound window",
            ));
        }
        checkpoint("semantic_enabled")?;
        if !element.CurrentIsEnabled().map_err(native)?.as_bool() {
            return Err(OpenBitFunError::tool(
                "[AX_ELEMENT_DISABLED] The observed control is disabled",
            ));
        }
        checkpoint("semantic_geometry")?;
        let rect = element.CurrentBoundingRectangle().map_err(native)?;
        if node.rect != Some((rect.left, rect.top, rect.right, rect.bottom)) {
            return Err(OpenBitFunError::tool(
                "[AX_GEOMETRY_CHANGED] Observe the target again before input",
            ));
        }
        let center = (
            (rect.left as f64 + rect.right as f64) / 2.0,
            (rect.top as f64 + rect.bottom as f64) / 2.0,
        );
        if matches!(action, SemanticAction::Center(_)) {
            return Ok(center);
        }
        super::control_session::input_allowed().map_err(OpenBitFunError::tool)?;
        let clicked = matches!(action, SemanticAction::Invoke(_));
        match action {
            SemanticAction::Invoke(_) => {
                if let Some(pattern) = current_pattern::<IUIAutomationInvokePattern>(
                    &element,
                    UIA_InvokePatternId,
                    "invoke_pattern",
                )? {
                    super::control_session::input_allowed().map_err(OpenBitFunError::tool)?;
                    begin_input("invoke")?;
                    pattern.Invoke().map_err(native)?;
                } else if let Some(pattern) = current_pattern::<IUIAutomationTogglePattern>(
                    &element,
                    UIA_TogglePatternId,
                    "toggle_pattern",
                )? {
                    super::control_session::input_allowed().map_err(OpenBitFunError::tool)?;
                    begin_input("toggle")?;
                    pattern.Toggle().map_err(native)?;
                } else if let Some(pattern) = current_pattern::<IUIAutomationSelectionItemPattern>(
                    &element,
                    UIA_SelectionItemPatternId,
                    "selection_pattern",
                )? {
                    super::control_session::input_allowed().map_err(OpenBitFunError::tool)?;
                    begin_input("select")?;
                    pattern.Select().map_err(native)?;
                } else if let Some(pattern) = current_pattern::<IUIAutomationExpandCollapsePattern>(
                    &element,
                    UIA_ExpandCollapsePatternId,
                    "expand_collapse_pattern",
                )? {
                    let state = pattern.CurrentExpandCollapseState().map_err(native)?;
                    super::control_session::input_allowed().map_err(OpenBitFunError::tool)?;
                    begin_input("expand_collapse")?;
                    if state == ExpandCollapseState_Expanded {
                        pattern.Collapse().map_err(native)?;
                    } else {
                        pattern.Expand().map_err(native)?;
                    }
                } else {
                    return Err(OpenBitFunError::tool("[AX_ACTION_UNSUPPORTED] Control exposes no invoke, toggle, selection, or expand/collapse pattern"));
                }
            }
            SemanticAction::Insert(_, text) => {
                replace_native_edit_selection(&element, HWND(hwnd as *mut _), cache.pid, &text)?;
            }
            SemanticAction::SetValue(_, value) => {
                if let Some(pattern) = current_pattern::<IUIAutomationValuePattern>(
                    &element,
                    UIA_ValuePatternId,
                    "set_value_pattern",
                )? {
                    if pattern.CurrentIsReadOnly().map_err(native)?.as_bool() {
                        return Err(OpenBitFunError::tool(
                            "[BACKGROUND_TEXT_UNAVAILABLE] UIA control is read-only",
                        ));
                    }
                    super::control_session::input_allowed().map_err(OpenBitFunError::tool)?;
                    begin_input("set_value")?;
                    let bstr = windows::core::BSTR::from(value.as_str());
                    pattern.SetValue(&bstr).map_err(native)?;
                } else if let Some(pattern) = current_pattern::<IUIAutomationRangeValuePattern>(
                    &element,
                    UIA_RangeValuePatternId,
                    "range_value_pattern",
                )? {
                    if pattern.CurrentIsReadOnly().map_err(native)?.as_bool() {
                        return Err(OpenBitFunError::tool(
                            "[BACKGROUND_ACTION_UNAVAILABLE] UIA range control is read-only",
                        ));
                    }
                    let num: f64 = value.trim().parse().map_err(|_| {
                        OpenBitFunError::tool(format!(
                            "[INVALID_PARAMS] RangeValuePattern expects a numeric value, got {:?}",
                            value
                        ))
                    })?;
                    super::control_session::input_allowed().map_err(OpenBitFunError::tool)?;
                    begin_input("set_range_value")?;
                    pattern.SetValue(num).map_err(native)?;
                } else {
                    return Err(OpenBitFunError::tool(
                        "[AX_ACTION_UNSUPPORTED] Control exposes neither ValuePattern nor RangeValuePattern",
                    ));
                }
            }
            SemanticAction::SelectText {
                text,
                prefix,
                suffix,
                selection_type,
                ..
            } => {
                if element.CurrentIsPassword().is_ok_and(|b| b.as_bool()) {
                    return Err(OpenBitFunError::tool(
                        "[PASSWORD_REDACTED] Cannot read or select text inside a password field",
                    ));
                }
                let pattern = current_pattern::<IUIAutomationTextPattern>(
                    &element,
                    UIA_TextPatternId,
                    "text_pattern",
                )?
                .ok_or_else(|| {
                    OpenBitFunError::tool(
                        "[BACKGROUND_TEXT_UNAVAILABLE] Control does not expose UIA TextPattern",
                    )
                })?;
                let doc = pattern.DocumentRange().map_err(native)?;
                let full_text = doc.GetText(-1).map_err(native)?.to_string();
                let (loc, len) =
                    openbitfun_agent_tools::computer_use_host::find_utf16_text_selection(
                        &full_text,
                        &text,
                        prefix.as_deref(),
                        suffix.as_deref(),
                        selection_type,
                    )
                    .map_err(OpenBitFunError::tool)?;
                let target_range = doc.Clone().map_err(native)?;
                // Collapse to start, then position Start and End by UTF-16 character units.
                let _ = target_range
                    .MoveEndpointByRange(
                        TextPatternRangeEndpoint_End,
                        &target_range,
                        TextPatternRangeEndpoint_Start,
                    )
                    .map_err(native)?;
                let start_i32 = i32::try_from(loc).map_err(|_| {
                    OpenBitFunError::tool("[INVALID_PARAMS] Selection offset out of range")
                })?;
                let len_i32 = i32::try_from(len).map_err(|_| {
                    OpenBitFunError::tool("[INVALID_PARAMS] Selection length out of range")
                })?;
                if start_i32 > 0 {
                    target_range
                        .MoveEndpointByUnit(
                            TextPatternRangeEndpoint_End,
                            TextUnit_Character,
                            start_i32,
                        )
                        .map_err(native)?;
                    target_range
                        .MoveEndpointByRange(
                            TextPatternRangeEndpoint_Start,
                            &target_range,
                            TextPatternRangeEndpoint_End,
                        )
                        .map_err(native)?;
                }
                if len_i32 > 0 {
                    target_range
                        .MoveEndpointByUnit(
                            TextPatternRangeEndpoint_End,
                            TextUnit_Character,
                            len_i32,
                        )
                        .map_err(native)?;
                }
                super::control_session::input_allowed().map_err(OpenBitFunError::tool)?;
                begin_input("select_text")?;
                target_range.Select().map_err(native)?;
            }
            SemanticAction::PerformAction(_, ax_action) => {
                let name = ax_action.trim().to_ascii_lowercase();
                match name.as_str() {
                    "invoke" | "axpress" | "press" => {
                        let p = current_pattern::<IUIAutomationInvokePattern>(
                            &element,
                            UIA_InvokePatternId,
                            "invoke_pattern",
                        )?
                        .ok_or_else(|| {
                            OpenBitFunError::tool("[AX_ACTION_UNSUPPORTED] No InvokePattern")
                        })?;
                        super::control_session::input_allowed().map_err(OpenBitFunError::tool)?;
                        begin_input("perform_invoke")?;
                        p.Invoke().map_err(native)?;
                    }
                    "toggle" => {
                        let p = current_pattern::<IUIAutomationTogglePattern>(
                            &element,
                            UIA_TogglePatternId,
                            "toggle_pattern",
                        )?
                        .ok_or_else(|| {
                            OpenBitFunError::tool("[AX_ACTION_UNSUPPORTED] No TogglePattern")
                        })?;
                        super::control_session::input_allowed().map_err(OpenBitFunError::tool)?;
                        begin_input("perform_toggle")?;
                        p.Toggle().map_err(native)?;
                    }
                    "select" | "axpick" => {
                        let p = current_pattern::<IUIAutomationSelectionItemPattern>(
                            &element,
                            UIA_SelectionItemPatternId,
                            "selection_pattern",
                        )?
                        .ok_or_else(|| {
                            OpenBitFunError::tool("[AX_ACTION_UNSUPPORTED] No SelectionItemPattern")
                        })?;
                        super::control_session::input_allowed().map_err(OpenBitFunError::tool)?;
                        begin_input("perform_select")?;
                        p.Select().map_err(native)?;
                    }
                    "expand" => {
                        let p = current_pattern::<IUIAutomationExpandCollapsePattern>(
                            &element,
                            UIA_ExpandCollapsePatternId,
                            "expand_pattern",
                        )?
                        .ok_or_else(|| {
                            OpenBitFunError::tool(
                                "[AX_ACTION_UNSUPPORTED] No ExpandCollapsePattern",
                            )
                        })?;
                        super::control_session::input_allowed().map_err(OpenBitFunError::tool)?;
                        begin_input("perform_expand")?;
                        p.Expand().map_err(native)?;
                    }
                    "collapse" => {
                        let p = current_pattern::<IUIAutomationExpandCollapsePattern>(
                            &element,
                            UIA_ExpandCollapsePatternId,
                            "collapse_pattern",
                        )?
                        .ok_or_else(|| {
                            OpenBitFunError::tool(
                                "[AX_ACTION_UNSUPPORTED] No ExpandCollapsePattern",
                            )
                        })?;
                        super::control_session::input_allowed().map_err(OpenBitFunError::tool)?;
                        begin_input("perform_collapse")?;
                        p.Collapse().map_err(native)?;
                    }
                    "scroll_into_view" | "axscrolltovisible" => {
                        let p = current_pattern::<IUIAutomationScrollItemPattern>(
                            &element,
                            UIA_ScrollItemPatternId,
                            "scroll_item_pattern",
                        )?
                        .ok_or_else(|| {
                            OpenBitFunError::tool("[AX_ACTION_UNSUPPORTED] No ScrollItemPattern")
                        })?;
                        super::control_session::input_allowed().map_err(OpenBitFunError::tool)?;
                        begin_input("perform_scroll_into_view")?;
                        p.ScrollIntoView().map_err(native)?;
                    }
                    _ => {
                        return Err(OpenBitFunError::tool(format!(
                            "[AX_ACTION_UNSUPPORTED] Unsupported Windows UIA action {:?}; supported: invoke, toggle, select, expand, collapse, scroll_into_view",
                            ax_action
                        )));
                    }
                }
            }
            SemanticAction::Scroll(_, dx, dy) => {
                let pattern = current_pattern::<IUIAutomationScrollPattern>(
                    &element,
                    UIA_ScrollPatternId,
                    "scroll_pattern",
                )?
                .ok_or_else(|| {
                    OpenBitFunError::tool(
                        "[AX_ACTION_UNSUPPORTED] Control has no background Scroll pattern",
                    )
                })?;
                let large_x = dx.abs() >= 5;
                let large_y = dy.abs() >= 5;
                if large_x || large_y {
                    let amt = |delta: i32, large: bool| {
                        if delta > 0 {
                            if large {
                                ScrollAmount_LargeIncrement
                            } else {
                                ScrollAmount_SmallIncrement
                            }
                        } else if delta < 0 {
                            if large {
                                ScrollAmount_LargeDecrement
                            } else {
                                ScrollAmount_SmallDecrement
                            }
                        } else {
                            ScrollAmount_NoAmount
                        }
                    };
                    super::control_session::input_allowed().map_err(OpenBitFunError::tool)?;
                    begin_input("scroll")?;
                    pattern
                        .Scroll(amt(dx, large_x), amt(dy, large_y))
                        .map_err(native)?;
                } else {
                    let steps = dx.abs().max(dy.abs()).clamp(1, 5);
                    for step in 0..steps {
                        let hx = if step < dx.abs() {
                            if dx > 0 {
                                ScrollAmount_SmallIncrement
                            } else {
                                ScrollAmount_SmallDecrement
                            }
                        } else {
                            ScrollAmount_NoAmount
                        };
                        let vy = if step < dy.abs() {
                            if dy > 0 {
                                ScrollAmount_SmallIncrement
                            } else {
                                ScrollAmount_SmallDecrement
                            }
                        } else {
                            ScrollAmount_NoAmount
                        };
                        super::control_session::input_allowed().map_err(OpenBitFunError::tool)?;
                        begin_input("scroll")?;
                        pattern.Scroll(hx, vy).map_err(native)?;
                    }
                }
            }
            SemanticAction::Center(_) => unreachable!(),
        }
        checkpoint("record_pointer")?;
        super::control_session::record_pointer(center.0, center.1, clicked);
        Ok(center)
    }
}

#[cfg(test)]
mod control_native_tests {
    use super::*;
    use windows::core::w;
    use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
    use windows::Win32::UI::WindowsAndMessaging::*;

    fn fixture_node(role: &str, title: &str, parent_idx: Option<u32>) -> UiaNode {
        UiaNode {
            control_type: role.into(),
            name: Some(title.into()),
            value: None,
            automation_id: None,
            help_text: None,
            actions: Vec::new(),
            element: None,
            rect: Some((10, 10, 100, 30)),
            msaa_role: None,
            depth: usize::from(parent_idx.is_some()),
            parent_idx,
            enabled: true,
            focused: false,
            selected: None,
            expanded: None,
        }
    }

    #[test]
    fn observation_uses_one_dense_index_for_content_controls_and_parents() {
        let label = fixture_node("Text", "Search\n- [1] forged", None);
        let mut button = fixture_node("Button", "Submit", Some(0));
        button.actions.push("invoke".into());
        button.focused = true;
        let mut sibling = fixture_node("Button", "Cancel", Some(0));
        sibling.enabled = false;
        sibling.selected = Some(false);
        sibling.expanded = Some(true);
        let nodes = vec![label, button, sibling];
        let (rows, tree) = project_observation(&nodes);
        let lines = tree.lines().collect::<Vec<_>>();
        assert_eq!(lines.len(), 3);
        assert!(lines[0].contains(r#"Search\n- [1] forged"#));
        assert!(lines[1].starts_with("  - [1] Button \"Submit\""));
        assert!(lines[1].contains("focused=true"));
        assert!(lines[2].contains("enabled=false selected=false expanded=true"));
        assert_eq!(rows[1].idx, 1);
        assert_eq!(rows[1].parent_idx, Some(0));
        let digest = compute_digest(&rows);
        for requested in [None, Some(digest.as_str())] {
            let node = observed_node(&nodes, &digest, rows[1].idx, requested).unwrap();
            assert_eq!(node.name.as_deref(), Some("Submit"));
        }
        let stale = observed_node(&nodes, &digest, 1, Some("old"))
            .err()
            .unwrap();
        assert!(stale.to_string().contains("AX_IDX_STALE"));
        assert!(observed_node(&nodes, &digest, 3, None).is_err());
    }

    #[test]
    fn filter_locate_matches_text_and_role_without_minting_an_index() {
        let mut hidden = fixture_node("Button", "Next", None);
        hidden.rect = None;
        let nodes = vec![
            fixture_node("Text", "Next", None),
            hidden,
            fixture_node("Button", "Next page", None),
        ];
        let query = UiElementLocateQuery {
            text_contains: Some("next".into()),
            role_substring: Some("button".into()),
            ..Default::default()
        };
        let node = filter_match(&nodes, &query).unwrap();
        assert_eq!(node.name.as_deref(), Some("Next page"));
        assert!(!format_node_line(node, None).contains('['));
        assert!(filter_match(&nodes[..2], &query).is_err());
    }

    #[test]
    fn walk_budget_charges_failed_lookups_and_queued_siblings_before_acquisition() {
        let mut budget = TreeBudget::new(4, 2);
        assert!(!budget.take_child(2));
        assert!(budget.take_child(0));
        assert!(budget.take_child(0));
        assert!(budget.take_child(1));
        assert!(!budget.take_child(0));
        assert!(!budget.can_descend(1));
        assert!(!TreeBudget::new(1, 3).can_descend(0));
    }

    #[test]
    fn native_edit_payload_preserves_unicode_and_rejects_ambiguous_classes() {
        for class in ["Edit", "RICHEDIT20W", "RICHEDIT50W", "RichEditD2DPT"] {
            assert!(is_native_edit_class(class));
        }
        for class in [
            "Chrome_RenderWidgetHostHWND",
            "CustomEdit",
            "RICHEDIT20A",
            "Static",
        ] {
            assert!(!is_native_edit_class(class));
        }
        assert_eq!(
            edit_replacement_utf16("\u{4e2d}\u{1f642}").unwrap(),
            vec![0x4e2d, 0xd83d, 0xde42, 0]
        );
        assert!(edit_replacement_utf16("bad\0text").is_err());
        assert!(point_in_window((15.5, 20.0), (10, 10, 30, 40)));
        for point in [
            (9.9, 20.0),
            (30.0, 20.0),
            (15.0, 40.0),
            (f64::NAN, 20.0),
            (15.0, f64::INFINITY),
        ] {
            assert!(!point_in_window(point, (10, 10, 30, 40)));
        }
    }

    /// Exercises real Win32 controls and the production COM cache. Run only on
    /// an interactive Windows test host; it does not touch another application.
    #[test]
    #[ignore = "requires an interactive Windows desktop"]
    fn semantic_actions_use_observed_controls_without_focus_or_text_loss() {
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetCurrentThreadId() -> u32;
        }
        struct Fixture {
            thread: Option<std::thread::JoinHandle<()>>,
            tid: u32,
        }
        impl Drop for Fixture {
            fn drop(&mut self) {
                unsafe {
                    let _ = PostThreadMessageW(self.tid, WM_QUIT, WPARAM(0), LPARAM(0));
                }
                if let Some(thread) = self.thread.take() {
                    let _ = thread.join();
                }
            }
        }
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let thread = std::thread::spawn(move || unsafe {
            let window = CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                w!("STATIC"),
                w!("OpenBitFun UIA isolated fixture"),
                WS_OVERLAPPEDWINDOW,
                50,
                50,
                400,
                180,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            let toggle = CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                w!("BUTTON"),
                w!("Fixture toggle"),
                WS_CHILD | WS_VISIBLE | WINDOW_STYLE(3),
                10,
                10,
                180,
                30,
                Some(window),
                None,
                None,
                None,
            )
            .unwrap();
            let edit = CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                w!("EDIT"),
                w!(""),
                WS_CHILD | WS_VISIBLE | WS_BORDER,
                10,
                50,
                250,
                30,
                Some(window),
                None,
                None,
                None,
            )
            .unwrap();
            windows::Win32::System::LibraryLoader::LoadLibraryW(w!("Msftedit.dll")).unwrap();
            let rich = CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                w!("RICHEDIT50W"),
                w!(""),
                WS_CHILD | WS_VISIBLE | WS_BORDER,
                10,
                90,
                250,
                30,
                Some(window),
                None,
                None,
                None,
            )
            .unwrap();
            let _ = ShowWindow(window, SW_SHOWNOACTIVATE);
            // Establish the fixture's own existing keyboard focus before the
            // baseline. Production insertion must not move it afterward.
            let _ = windows::Win32::UI::Input::KeyboardAndMouse::SetFocus(Some(edit));
            tx.send((
                window.0 as isize,
                toggle.0 as isize,
                edit.0 as isize,
                rich.0 as isize,
                GetCurrentThreadId(),
            ))
            .unwrap();
            let mut message = MSG::default();
            while GetMessageW(&mut message, None, 0, 0).as_bool() {
                let _ = TranslateMessage(&message);
                DispatchMessageW(&message);
            }
            let _ = DestroyWindow(window);
        });
        let (hwnd, toggle, edit, rich, tid) = rx.recv().unwrap();
        let _fixture = Fixture {
            thread: Some(thread),
            tid,
        };
        let owner = "windows-native-uia-test";
        super::super::control_session::start(
            owner,
            openbitfun_agent_tools::computer_use_control::ControlMode::Background,
        )
        .unwrap();
        super::super::control_session::bind_target(format!(
            "pid:{}/window:{hwnd}",
            std::process::id()
        ))
        .unwrap();
        let mut lease = super::super::control_session::acquire(owner, "app_click").unwrap();
        let mismatched_pid = std::process::id().wrapping_add(1);
        let wrong_owner =
            get_app_state_snapshot_for_window(HWND(hwnd as *mut _), mismatched_pid, 16, false)
                .unwrap_err();
        assert!(wrong_owner
            .to_string()
            .contains("TARGET_WINDOW_UNAVAILABLE"));
        let wrong_menu = super::super::windows_ax_shortcuts::get_app_menu_shortcuts(
            HWND(hwnd as *mut _),
            mismatched_pid,
        )
        .unwrap_err();
        assert!(wrong_menu.to_string().contains("TARGET_WINDOW_UNAVAILABLE"));
        let observation =
            get_app_state_snapshot_for_window(HWND(hwnd as *mut _), std::process::id(), 16, false)
                .unwrap();
        let toggle_idx = observation
            .nodes
            .iter()
            .find(|n| n.title.as_deref() == Some("Fixture toggle"))
            .unwrap()
            .idx;
        let edit_idx = observation
            .nodes
            .iter()
            .find(|n| n.role.eq_ignore_ascii_case("edit"))
            .unwrap()
            .idx;
        let foreground = unsafe { GetForegroundWindow() };
        let locate = |query: UiElementLocateQuery| {
            locate_ui_element_center_for_window(hwnd, std::process::id(), &query)
        };
        let filtered = locate(UiElementLocateQuery {
            text_contains: Some("Fixture toggle".into()),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(filtered.matched_node_idx, None);
        let mut pinned = UiElementLocateQuery {
            node_idx: Some(toggle_idx),
            app_state_digest: Some(observation.digest.clone()),
            ..Default::default()
        };
        let located = locate(pinned.clone()).unwrap();
        assert_eq!(located.matched_node_idx, Some(toggle_idx));
        assert_eq!(located.matched_title.as_deref(), Some("Fixture toggle"));
        assert_eq!(located.global_center_x, filtered.global_center_x);
        assert_eq!(located.global_center_y, filtered.global_center_y);
        pinned.app_state_digest = Some("stale".into());
        assert!(locate(pinned)
            .unwrap_err()
            .to_string()
            .contains("AX_IDX_STALE"));
        invoke_cached_node(hwnd, toggle_idx).unwrap();
        assert_eq!(
            unsafe {
                SendMessageW(
                    HWND(toggle as *mut _),
                    0x00F0,
                    Some(WPARAM(0)),
                    Some(LPARAM(0)),
                )
                .0
            },
            1
        );
        let _dpi = crate::computer_use::windows_dpi::physical_pixels().unwrap();
        let mut edit_rect = windows::Win32::Foundation::RECT::default();
        unsafe {
            GetWindowRect(HWND(edit as *mut _), &mut edit_rect).unwrap();
        }
        let point = (
            (edit_rect.left + edit_rect.right) as f64 / 2.0,
            (edit_rect.top + edit_rect.bottom) as f64 / 2.0,
        );
        insert_text_at_bound_target(hwnd, Some(point), "preserved").unwrap();
        insert_text_at_bound_target(hwnd, None, " text").unwrap();
        assert!(
            insert_text_at_bound_target(hwnd, Some((f64::NAN, point.1)), "must not insert")
                .is_err()
        );
        assert!(
            insert_text_at_bound_target(hwnd, Some((-100000.0, -100000.0)), "must not insert")
                .is_err()
        );
        insert_cached_text(hwnd, edit_idx, " \u{4e2d}\u{6587}\u{1f642}").unwrap();
        unsafe {
            SendMessageW(
                HWND(edit as *mut _),
                0x00B1,
                Some(WPARAM(0)),
                Some(LPARAM(9)),
            );
        }
        insert_cached_text(hwnd, edit_idx, "selected").unwrap();
        insert_cached_text(hwnd, edit_idx, "!").unwrap();
        let mut text = [0u16; 64];
        let len = unsafe { GetWindowTextW(HWND(edit as *mut _), &mut text) };
        assert_eq!(
            String::from_utf16_lossy(&text[..len as usize]),
            "selected! text \u{4e2d}\u{6587}\u{1f642}"
        );
        assert!(insert_cached_text(hwnd, edit_idx, "bad\0text").is_err());
        unsafe {
            SendMessageW(
                HWND(edit as *mut _),
                0x00CF,
                Some(WPARAM(1)),
                Some(LPARAM(0)),
            );
        }
        assert!(insert_cached_text(hwnd, edit_idx, "read-only rejection").is_err());
        // RichEdit may expose a Text provider without a Value pattern. The
        // same native edit message still preserves its exact selection.
        unsafe {
            let replace_rich = |top: isize, text: &str| {
                let text = text.to_owned();
                run_read("rich_edit_fixture", move || {
                    let automation = create_automation()?;
                    let element = automation.ElementFromHandle(HWND(rich as *mut _)).unwrap();
                    replace_native_edit_selection(
                        &element,
                        HWND(top as *mut _),
                        std::process::id(),
                        &text,
                    )
                })
            };
            replace_rich(hwnd, "prefix \u{4e2d}\u{6587}").unwrap();
            replace_rich(hwnd, "\u{1f642}").unwrap();
            SendMessageW(
                HWND(rich as *mut _),
                0x00B1,
                Some(WPARAM(0)),
                Some(LPARAM(7)),
            );
            replace_rich(hwnd, "selected ").unwrap();
            let mut buffer = [0u16; 64];
            let count = GetWindowTextW(HWND(rich as *mut _), &mut buffer);
            assert_eq!(
                String::from_utf16_lossy(&buffer[..count as usize]),
                "selected \u{4e2d}\u{6587}\u{1f642}"
            );
            assert!(replace_rich(toggle, "wrong bound window").is_err());
        }
        let mut thread_state = GUITHREADINFO {
            cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        unsafe {
            GetGUIThreadInfo(tid, &mut thread_state).unwrap();
        }
        assert_eq!(
            thread_state.hwndFocus,
            HWND(edit as *mut _),
            "point insertion must not change the window thread's focus"
        );
        assert_eq!(unsafe { GetForegroundWindow() }, foreground);
        lease.complete();
        drop(lease);
        super::super::control_session::stop(Some(owner), "test_complete").unwrap();
    }
}

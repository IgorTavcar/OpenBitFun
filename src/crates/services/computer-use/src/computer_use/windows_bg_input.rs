//! Window-directed pointer messages for the authorized Win32 surface.
//! A successful post establishes submission only. The host observes the effect.
//! This path never changes focus, drives the system cursor or sends global keys.

use std::mem::size_of;
use std::thread::sleep;
use std::time::{Duration, Instant};

use openbitfun_agent_tools::computer_use_host::error::{OpenBitFunError, OpenBitFunResult};
use windows::core::Owned;
use windows::Win32::Foundation::{HANDLE, HWND, LPARAM, POINT, RECT, STILL_ACTIVE, WPARAM};
use windows::Win32::Graphics::Gdi::ScreenToClient;
use windows::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel,
    TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
};
use windows::Win32::System::SystemServices::{
    MK_CONTROL, MK_LBUTTON, MK_MBUTTON, MK_RBUTTON, MK_SHIFT,
};
use windows::Win32::System::Threading::{
    GetCurrentProcess, GetExitCodeProcess, OpenProcess, OpenProcessToken,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
use windows::Win32::UI::WindowsAndMessaging::{
    ChildWindowFromPointEx, GetAncestor, GetClassLongW, GetClientRect, GetGUIThreadInfo,
    GetWindowThreadProcessId, IsChild, IsIconic, IsWindowVisible, PostMessageW, WindowFromPoint,
    CS_DBLCLKS, CWP_SKIPDISABLED, CWP_SKIPINVISIBLE, CWP_SKIPTRANSPARENT, GA_ROOT, GCL_STYLE,
    GUITHREADINFO, HWND_BROADCAST, WHEEL_DELTA, WM_CHAR, WM_LBUTTONDBLCLK, WM_LBUTTONDOWN,
    WM_LBUTTONUP, WM_MBUTTONDBLCLK, WM_MBUTTONDOWN, WM_MBUTTONUP, WM_MOUSEHWHEEL, WM_MOUSEMOVE,
    WM_MOUSEWHEEL, WM_RBUTTONDBLCLK, WM_RBUTTONDOWN, WM_RBUTTONUP,
};

use super::{control_session, overlay_windows, windows_capture, windows_overlay};

const CLICK_DELAY_MS: u64 = 35;
const MULTI_CLICK_DELAY_MS: u64 = 80;
const DEEPEST_CHILD_MAX_DEPTH: usize = 16;

/// Get the last sub-authority of the mandatory integrity label. All real
/// process and token handles use the Windows bindings' owned handle type.
fn process_integrity_rid(process: HANDLE) -> Option<u32> {
    let mut token = HANDLE::default();
    unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) }.ok()?;
    // SAFETY: OpenProcessToken returned a new handle belonging to the caller.
    let token = unsafe { Owned::new(token) };
    let mut needed = 0;
    let _ = unsafe { GetTokenInformation(*token, TokenIntegrityLevel, None, 0, &mut needed) };
    if (needed as usize) < size_of::<TOKEN_MANDATORY_LABEL>() {
        return None;
    }
    let mut buffer = vec![0usize; (needed as usize).div_ceil(size_of::<usize>())];
    unsafe {
        GetTokenInformation(
            *token,
            TokenIntegrityLevel,
            Some(buffer.as_mut_ptr().cast()),
            needed,
            &mut needed,
        )
    }
    .ok()?;
    // SAFETY: TokenIntegrityLevel fills the aligned buffer with a mandatory
    // label followed by its SID. Both stay live until the RID has been copied.
    unsafe {
        let sid = (*buffer.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()).Label.Sid;
        let last = (*GetSidSubAuthorityCount(sid).as_ref()?).checked_sub(1)?;
        GetSidSubAuthority(sid, u32::from(last)).as_ref().copied()
    }
}

fn check_integrity(pid: u32) -> OpenBitFunResult<Owned<HANDLE>> {
    let process =
        unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.map_err(|e| {
            OpenBitFunError::service(format!(
                "[TARGET_WINDOW_UNAVAILABLE] Cannot verify process {pid}: {e}"
            ))
        })?;
    // SAFETY: OpenProcess succeeded. The pseudo-handle from GetCurrentProcess is borrowed.
    let process = unsafe { Owned::new(process) };
    if let (Some(own), Some(target)) = (
        process_integrity_rid(unsafe { GetCurrentProcess() }),
        process_integrity_rid(*process),
    ) {
        if target > own {
            return Err(OpenBitFunError::service(
                "[UIPI] Windows blocks input to a higher-integrity process",
            ));
        }
    }
    Ok(process)
}

fn target_changed() -> OpenBitFunError {
    OpenBitFunError::service("[CONTROL_TARGET_CHANGED] The bound window, popup or receiving control changed during pointer input")
}

fn pointer_error(error: OpenBitFunError, submitted: bool) -> OpenBitFunError {
    if submitted {
        OpenBitFunError::tool(format!(
            "[INPUT_OUTCOME_UNKNOWN] Part of this gesture was already submitted. Observe the target before continuing. {error}"
        ))
    } else {
        error
    }
}

fn screen_to_client(hwnd: HWND, mut point: POINT) -> OpenBitFunResult<POINT> {
    if !unsafe { ScreenToClient(hwnd, &mut point) }.as_bool() {
        return Err(OpenBitFunError::service(
            "[CAPTURE_GEOMETRY_UNAVAILABLE] Cannot convert the screen point to client coordinates",
        ));
    }
    Ok(point)
}

/// Mouse messages encode signed 16-bit coordinates. Never redirect an
/// unrepresentable point to the nearest representable edge.
fn make_lparam(point: POINT) -> OpenBitFunResult<LPARAM> {
    let (Ok(x), Ok(y)) = (i16::try_from(point.x), i16::try_from(point.y)) else {
        return Err(OpenBitFunError::tool(
            "[TARGET_COORDINATES_OUTSIDE_WINDOW] Point exceeds the Win32 message coordinate range",
        ));
    };
    Ok(LPARAM(
        ((u32::from(y as u16) << 16) | u32::from(x as u16)) as isize,
    ))
}

fn require_in_bounds(bounds: [f64; 4], point: POINT) -> OpenBitFunResult<()> {
    if !overlay_windows::contains(bounds, f64::from(point.x), f64::from(point.y)) {
        return Err(OpenBitFunError::tool(
            "[TARGET_COORDINATES_OUTSIDE_WINDOW] Pointer input must be inside the bound window",
        ));
    }
    Ok(())
}

/// An unrelated, occluding application must never become the recipient. When
/// occluded, descend from the approved surface instead of the desktop hit.
fn deepest_child(surface: HWND, screen: POINT) -> OpenBitFunResult<(HWND, POINT)> {
    let hit = unsafe { WindowFromPoint(screen) };
    let mut current = if !hit.is_invalid() && unsafe { IsChild(surface, hit) }.as_bool() {
        hit
    } else {
        surface
    };
    for _ in 0..DEEPEST_CHILD_MAX_DEPTH {
        let client = screen_to_client(current, screen)?;
        let child = unsafe {
            ChildWindowFromPointEx(
                current,
                client,
                CWP_SKIPINVISIBLE | CWP_SKIPDISABLED | CWP_SKIPTRANSPARENT,
            )
        };
        if child.is_invalid() || child == current {
            let mut rect = RECT::default();
            unsafe { GetClientRect(current, &mut rect) }.map_err(|_| target_changed())?;
            if !(rect.left..rect.right).contains(&client.x)
                || !(rect.top..rect.bottom).contains(&client.y)
            {
                return Err(OpenBitFunError::tool(
                    "[BACKGROUND_ACTION_UNAVAILABLE] The point is outside the receiving window's client area",
                ));
            }
            return Ok((current, client));
        }
        current = child;
    }
    Err(OpenBitFunError::service(
        "[BACKGROUND_ACTION_UNAVAILABLE] Cannot resolve the receiving child window",
    ))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Window {
    hwnd: HWND,
    pid: u32,
    thread: u32,
}

impl Window {
    fn read(hwnd: HWND) -> OpenBitFunResult<Self> {
        if hwnd.is_invalid() || hwnd == HWND_BROADCAST {
            return Err(target_changed());
        }
        let mut pid = 0;
        let thread = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        if pid == 0 || thread == 0 {
            return Err(target_changed());
        }
        Ok(Self { hwnd, pid, thread })
    }

    fn authorize(self) -> OpenBitFunResult<()> {
        control_session::input_allowed().map_err(OpenBitFunError::service)?;
        control_session::target_allowed(&self.control_id()).map_err(OpenBitFunError::service)
    }

    fn control_id(self) -> String {
        format!("pid:{}/window:{}", self.pid, self.hwnd.0 as isize)
    }
}

/// The session authorizes the bound window. A live popup may receive the
/// message, and a child may receive it for that popup. These are distinct HWNDs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Route {
    bound: Window,
    surface: Window,
    recipient: Window,
}

impl Route {
    fn validate(
        self,
        live: Self,
        recipient_root: HWND,
        surface_allowed: bool,
    ) -> OpenBitFunResult<()> {
        // IsChild alone also accepts a hosted HWND from another process.
        if self != live
            || self.bound.pid != self.surface.pid
            || self.bound.pid != self.recipient.pid
            || recipient_root != self.surface.hwnd
            || !surface_allowed
        {
            return Err(target_changed());
        }
        Ok(())
    }

    fn recheck(self, surface_allowed: bool) -> OpenBitFunResult<()> {
        if unsafe { GetAncestor(self.bound.hwnd, GA_ROOT) } != self.bound.hwnd {
            return Err(target_changed());
        }
        let current = Self {
            bound: Window::read(self.bound.hwnd)?,
            surface: Window::read(self.surface.hwnd)?,
            recipient: Window::read(self.recipient.hwnd)?,
        };
        let root = unsafe { GetAncestor(self.recipient.hwnd, GA_ROOT) };
        self.validate(current, root, surface_allowed)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    AtPoint,
    Drag,
    Release,
}

struct PointerTarget {
    route: Route,
    screen: POINT,
    client: POINT,
    bound_bounds: [f64; 4],
    popup_bounds: Option<[f64; 4]>,
    process: Owned<HANDLE>,
}

impl PointerTarget {
    /// Hit testing and window validation stay in physical pixels. The packed
    /// message must instead use the receiving HWND's DPI coordinate space.
    fn message_point(&self, physical: POINT, screen: bool) -> OpenBitFunResult<LPARAM> {
        make_lparam(super::windows_dpi::recipient_coordinates(
            self.route.recipient.hwnd,
            physical,
            screen,
        )?)
    }

    fn resolve(root: HWND, screen: POINT) -> OpenBitFunResult<Self> {
        let bound = Window::read(root)?;
        bound.authorize()?;
        let bound_bounds = windows_capture::window_bounds(root)?;
        require_in_bounds(bound_bounds, screen)?;
        let surface = windows_overlay::pointer_root(root, screen.x, screen.y);
        let popup_bounds = (surface != root)
            .then(|| windows_capture::window_bounds(surface))
            .transpose()?;
        let (recipient, client) = deepest_child(surface, screen)?;
        let route = Route {
            bound,
            surface: Window::read(surface)?,
            recipient: Window::read(recipient)?,
        };
        route.recheck(true)?;
        Ok(Self {
            route,
            screen,
            client,
            bound_bounds,
            popup_bounds,
            process: check_integrity(bound.pid)?,
        })
    }

    /// Recheck every message, including button-up. Once pressed, a drag
    /// remains with its original control even when passing over another one.
    fn post(&self, phase: Phase, msg: u32, wparam: WPARAM, lparam: LPARAM) -> OpenBitFunResult<()> {
        let Route {
            bound,
            surface,
            recipient,
        } = self.route;
        if phase != Phase::Release {
            if windows_capture::window_bounds(bound.hwnd)? != self.bound_bounds
                || !unsafe { IsWindowVisible(bound.hwnd) }.as_bool()
                || unsafe { IsIconic(bound.hwnd) }.as_bool()
                || !unsafe { IsWindowVisible(recipient.hwnd) }.as_bool()
                || !unsafe { IsWindowEnabled(recipient.hwnd) }.as_bool()
                || screen_to_client(recipient.hwnd, self.screen)? != self.client
            {
                return Err(target_changed());
            }
            if phase == Phase::AtPoint
                && (windows_overlay::pointer_root(bound.hwnd, self.screen.x, self.screen.y)
                    != surface.hwnd
                    || deepest_child(surface.hwnd, self.screen)? != (recipient.hwnd, self.client))
            {
                return Err(target_changed());
            }
        }
        let surface_allowed = match self.popup_bounds {
            None => surface.hwnd == bound.hwnd,
            Some(bounds) => windows_overlay::popup_at_bounds(
                bound.hwnd,
                self.bound_bounds,
                surface.hwnd,
                bounds,
                bound.pid,
            ),
        };
        self.route.recheck(surface_allowed)?;
        // The original process handle also protects cleanup against PID reuse.
        let mut status = 0;
        unsafe { GetExitCodeProcess(*self.process, &mut status) }.map_err(|_| target_changed())?;
        if status != STILL_ACTIVE.0 as u32 {
            return Err(target_changed());
        }
        // Only a guard created by a successful button-down can clean up after
        // cancellation. Never send that release to a replacement window.
        if phase != Phase::Release {
            bound.authorize()?;
        }
        unsafe { PostMessageW(Some(recipient.hwnd), msg, wparam, lparam) }
            .map_err(|e| OpenBitFunError::service(format!("PostMessageW(0x{msg:x}) failed: {e}")))
    }
}

/// Only these modifiers have a corresponding flag on Win32 pointer messages.
fn modifier_flags(modifiers: &[String]) -> OpenBitFunResult<u32> {
    let mut flags = 0;
    for modifier in modifiers {
        flags |= match modifier.to_ascii_lowercase().as_str() {
            "shift" => MK_SHIFT.0,
            "ctrl" | "control" => MK_CONTROL.0,
            _ => return Err(OpenBitFunError::tool(
                "[BACKGROUND_ACTION_UNAVAILABLE] Windows background clicks support only Shift and Control modifiers",
            )),
        };
    }
    Ok(flags)
}

#[derive(Clone, Copy)]
struct Button {
    down: u32,
    double: u32,
    up: u32,
    flag: u32,
}

impl Button {
    fn parse(name: &str) -> OpenBitFunResult<Self> {
        let (down, double, up, flag) = match name {
            "left" => (WM_LBUTTONDOWN, WM_LBUTTONDBLCLK, WM_LBUTTONUP, MK_LBUTTON),
            "right" => (WM_RBUTTONDOWN, WM_RBUTTONDBLCLK, WM_RBUTTONUP, MK_RBUTTON),
            "middle" => (WM_MBUTTONDOWN, WM_MBUTTONDBLCLK, WM_MBUTTONUP, MK_MBUTTON),
            _ => {
                return Err(OpenBitFunError::tool(
                    "[INVALID_PARAMS] Unknown mouse button",
                ))
            }
        };
        Ok(Self {
            down,
            double,
            up,
            flag: flag.0,
        })
    }

    /// PostMessageW bypasses the system's double-click synthesis. The second
    /// press replaces DOWN with DBLCLK only for classes requesting it.
    fn press_message(self, index: usize, style: u32) -> u32 {
        if index == 1 && style & CS_DBLCLKS.0 != 0 {
            self.double
        } else {
            self.down
        }
    }
}

struct Press<'a> {
    target: &'a PointerTarget,
    button: Button,
    mods: u32,
    last: LPARAM,
    armed: bool,
}

impl<'a> Press<'a> {
    fn begin(
        target: &'a PointerTarget,
        button: Button,
        mods: u32,
        index: usize,
    ) -> OpenBitFunResult<Self> {
        let point = target.message_point(target.screen, false)?;
        target.post(Phase::AtPoint, WM_MOUSEMOVE, WPARAM(mods as usize), point)?;
        let style = unsafe { GetClassLongW(target.route.recipient.hwnd, GCL_STYLE) };
        target.post(
            Phase::AtPoint,
            button.press_message(index, style),
            WPARAM((button.flag | mods) as usize),
            point,
        )?;
        Ok(Self {
            target,
            button,
            mods,
            last: point,
            armed: true,
        })
    }

    fn move_to(&mut self, point: POINT) -> OpenBitFunResult<()> {
        let point = self.target.message_point(point, false)?;
        self.target.post(
            Phase::Drag,
            WM_MOUSEMOVE,
            WPARAM(self.button.flag as usize),
            point,
        )?;
        self.last = point;
        Ok(())
    }

    fn release(&mut self) -> OpenBitFunResult<()> {
        // Disarm before posting. A failed or uncertain release is never replayed.
        self.armed = false;
        self.target.post(
            Phase::Release,
            self.button.up,
            WPARAM(self.mods as usize),
            self.last,
        )
    }
}

impl Drop for Press<'_> {
    fn drop(&mut self) {
        if self.armed {
            let _ = self.release();
        }
    }
}

pub(super) fn post_click_screen(
    root: HWND,
    sx: i32,
    sy: i32,
    button: &str,
    click_count: usize,
    modifier_keys: &[String],
) -> OpenBitFunResult<()> {
    post_click_screen_with_hold(root, sx, sy, button, click_count, modifier_keys, None)
}

pub(super) fn post_click_screen_with_hold(
    root: HWND,
    sx: i32,
    sy: i32,
    button: &str,
    click_count: usize,
    modifier_keys: &[String],
    hold_ms: Option<u32>,
) -> OpenBitFunResult<()> {
    if !(1..=3).contains(&click_count) {
        return Err(OpenBitFunError::tool(
            "[INVALID_PARAMS] click_count must be between 1 and 3",
        ));
    }
    let button = Button::parse(button)?;
    let mods = modifier_flags(modifier_keys)?;
    let _dpi = super::windows_dpi::physical_pixels()?;
    let target = PointerTarget::resolve(root, POINT { x: sx, y: sy })?;
    let hold_delay = hold_ms
        .filter(|&ms| ms > 0)
        .map(|ms| u64::from(ms.min(5_000)))
        .unwrap_or(CLICK_DELAY_MS);
    for index in 0..click_count {
        if index != 0 {
            sleep(Duration::from_millis(MULTI_CLICK_DELAY_MS));
        }
        let mut press = Press::begin(&target, button, mods, index)
            .map_err(|error| pointer_error(error, index != 0))?;
        sleep(Duration::from_millis(hold_delay));
        press
            .release()
            .map_err(|error| pointer_error(error, true))?;
    }
    Ok(())
}

/// Directed background hover via `WM_MOUSEMOVE` without moving the user's
/// physical cursor or raising the window.
pub(super) fn post_hover_screen(root: HWND, sx: i32, sy: i32) -> OpenBitFunResult<()> {
    let _dpi = super::windows_dpi::physical_pixels()?;
    let target = PointerTarget::resolve(root, POINT { x: sx, y: sy })?;
    let point = target.message_point(target.screen, false)?;
    target.post(Phase::AtPoint, WM_MOUSEMOVE, WPARAM(0), point)
}

/// Background UTF-16 `WM_CHAR` typing fallback for Win32 / Chromium / Electron
/// / WebView2 windows where `EM_REPLACESEL` is unavailable (inspired by
/// `dsh-cua-windows/Input.cs`). Never steals foreground focus or falls back to
/// global `SendInput`.
pub(super) fn post_type_text_wm_char(root: HWND, text: &str) -> OpenBitFunResult<()> {
    if text.is_empty() {
        return Ok(());
    }
    let bound = Window::read(root)?;
    bound.authorize()?;
    let _process = check_integrity(bound.pid)?;
    if !unsafe { IsWindowVisible(root) }.as_bool() || unsafe { IsIconic(root) }.as_bool() {
        return Err(target_changed());
    }

    let mut gti = GUITHREADINFO {
        cbSize: size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    let focused = if unsafe { GetGUIThreadInfo(bound.thread, &mut gti) }.is_ok()
        && !gti.hwndFocus.is_invalid()
        && (gti.hwndFocus == root || unsafe { IsChild(root, gti.hwndFocus) }.as_bool())
    {
        gti.hwndFocus
    } else {
        root
    };
    let recipient = Window::read(focused)?;
    if recipient.pid != bound.pid {
        return Err(target_changed());
    }
    if !unsafe { IsWindowEnabled(recipient.hwnd) }.as_bool() {
        return Err(OpenBitFunError::tool(
            "[BACKGROUND_TEXT_UNAVAILABLE] Target window is disabled",
        ));
    }

    let mut submitted = false;
    for unit in text.encode_utf16() {
        let code = if unit == b'\n' as u16 {
            b'\r' as u16
        } else {
            unit
        };
        bound.authorize().map_err(|e| pointer_error(e, submitted))?;
        unsafe {
            PostMessageW(
                Some(recipient.hwnd),
                WM_CHAR,
                WPARAM(usize::from(code)),
                LPARAM(1),
            )
        }
        .map_err(|e| {
            pointer_error(
                OpenBitFunError::service(format!("PostMessageW(WM_CHAR) failed: {e}")),
                submitted,
            )
        })?;
        submitted = true;
    }
    Ok(())
}

/// A vertical wheel tick is positive upward, a horizontal one positive
/// rightward. Match app_scroll's positive down/right convention. Keep a
/// nonzero fine scroll observable even in controls that ignore partial ticks.
fn wheel_wparam(delta: i32, vertical: bool) -> WPARAM {
    let ticks = ((delta.unsigned_abs() + WHEEL_DELTA / 2) / WHEEL_DELTA).clamp(1, 50);
    let direction = if vertical {
        -delta.signum()
    } else {
        delta.signum()
    };
    let units = direction * (ticks * WHEEL_DELTA) as i32;
    WPARAM((units as u16 as usize) << 16)
}

/// Wheel messages carry screen coordinates, unlike clicks and drags. Send
/// directly to the observed control without a focus click or global scroll.
pub(super) fn post_scroll_screen(
    root: HWND,
    sx: i32,
    sy: i32,
    dx: i32,
    dy: i32,
) -> OpenBitFunResult<()> {
    if dx == 0 && dy == 0 {
        return Err(OpenBitFunError::tool(
            "[INVALID_PARAMS] Scroll requires a nonzero delta",
        ));
    }
    let _dpi = super::windows_dpi::physical_pixels()?;
    let screen = POINT { x: sx, y: sy };
    let target = PointerTarget::resolve(root, screen)?;
    let point = target.message_point(screen, true)?;
    if dy != 0 {
        target.post(Phase::AtPoint, WM_MOUSEWHEEL, wheel_wparam(dy, true), point)?;
    }
    if dx != 0 {
        target
            .post(
                Phase::AtPoint,
                WM_MOUSEHWHEEL,
                wheel_wparam(dx, false),
                point,
            )
            .map_err(|error| pointer_error(error, dy != 0))?;
    }
    Ok(())
}

// A caller can request an arbitrarily slow drag. Bound the time a blocking
// worker holds the button after revocation, independently of the sample rate.
fn wait_drag_interval(delay: Duration) -> OpenBitFunResult<()> {
    let start = Instant::now();
    loop {
        control_session::input_allowed().map_err(OpenBitFunError::tool)?;
        let remaining = delay.saturating_sub(start.elapsed());
        if remaining.is_zero() {
            return Ok(());
        }
        sleep(remaining.min(Duration::from_millis(20)));
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn post_drag_screen(
    root: HWND,
    sx_from: i32,
    sy_from: i32,
    sx_to: i32,
    sy_to: i32,
    duration_ms: u64,
    steps: usize,
    button: &str,
) -> OpenBitFunResult<()> {
    let button = Button::parse(button)?;
    let _dpi = super::windows_dpi::physical_pixels()?;
    let target = PointerTarget::resolve(
        root,
        POINT {
            x: sx_from,
            y: sy_from,
        },
    )?;
    let end = POINT { x: sx_to, y: sy_to };
    require_in_bounds(target.bound_bounds, end)?;
    // Validate the destination before sending DOWN. Each move may still fail
    // its own conversion, in which case Press releases at the last posted point.
    target.message_point(end, false)?;
    let start = target.screen;
    let mut press = Press::begin(&target, button, 0, 0)?;
    wait_drag_interval(Duration::from_millis(CLICK_DELAY_MS))
        .map_err(|error| pointer_error(error, true))?;
    let steps = steps.max(1);
    let delay = Duration::from_millis(duration_ms).div_f64(steps as f64);
    for i in 1..=steps {
        wait_drag_interval(delay).map_err(|error| pointer_error(error, true))?;
        let t = i as f64 / steps as f64;
        let interpolate = |from: i32, to: i32| {
            (f64::from(from) + (f64::from(to) - f64::from(from)) * t).round() as i32
        };
        press
            .move_to(POINT {
                x: interpolate(start.x, end.x),
                y: interpolate(start.y, end.y),
            })
            .map_err(|error| pointer_error(error, true))?;
    }
    press.release().map_err(|error| pointer_error(error, true))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Synthetic IDs exercise the route policy without posting real messages.
    fn window(id: usize) -> Window {
        Window {
            hwnd: HWND(id as *mut _),
            pid: 51,
            thread: 52,
        }
    }

    fn popup_route() -> Route {
        Route {
            bound: window(1),
            surface: window(2),
            recipient: window(3),
        }
    }

    #[test]
    fn authorized_identity_stays_with_the_bound_window_when_a_popup_receives_input() {
        let route = popup_route();
        assert_eq!(route.bound.control_id(), "pid:51/window:1");
        assert_ne!(route.bound.control_id(), route.surface.control_id());
        assert!(route.validate(route, route.surface.hwnd, true).is_ok());
        let direct = Route {
            surface: route.bound,
            ..route
        };
        assert!(direct.validate(direct, route.bound.hwnd, true).is_ok());
        assert!(route.validate(route, route.surface.hwnd, false).is_err());
        assert!(route.validate(route, route.bound.hwnd, true).is_err());
    }

    #[test]
    fn foreign_children_and_popups_are_rejected_even_on_initial_resolution() {
        let route = popup_route();
        let foreign = Window {
            pid: 64,
            ..route.recipient
        };
        let child = Route {
            recipient: foreign,
            ..route
        };
        assert!(child.validate(child, route.surface.hwnd, true).is_err());
        let popup = Route {
            surface: foreign,
            ..route
        };
        assert!(popup.validate(popup, foreign.hwnd, true).is_err());
    }

    #[test]
    fn a_held_press_cannot_be_retargeted_or_released_to_a_reused_hwnd() {
        let route = popup_route();
        let replacement = Route {
            recipient: window(7),
            ..route
        };
        assert!(route
            .validate(replacement, route.surface.hwnd, true)
            .is_err());
        let mut live = route;
        live.recipient.thread += 1;
        assert!(route.validate(live, route.surface.hwnd, true).is_err());
        let mut live = route;
        live.bound.pid += 1;
        assert!(route.validate(live, route.surface.hwnd, true).is_err());
        let sibling = Route {
            surface: window(9),
            ..route
        };
        assert!(route.validate(sibling, sibling.surface.hwnd, true).is_err());
    }

    #[test]
    fn invalid_click_options_never_degrade_to_an_unmodified_left_click() {
        assert!(Button::parse("auxiliary").is_err());
        assert_eq!(
            modifier_flags(&["SHIFT".into(), "ctrl".into(), "Control".into()]).unwrap(),
            MK_SHIFT.0 | MK_CONTROL.0
        );
        for invalid in ["ALT", "command", "win", "other"] {
            assert!(modifier_flags(&["ctrl".into(), invalid.into()]).is_err());
        }
        for count in [0, 4] {
            let err = post_click_screen(HWND::default(), 0, 0, "left", count, &[]).unwrap_err();
            assert!(err.to_string().contains("INVALID_PARAMS"));
        }
    }

    #[test]
    fn second_press_uses_the_requested_buttons_double_click_message_when_supported() {
        for (name, down, double) in [
            ("left", WM_LBUTTONDOWN, WM_LBUTTONDBLCLK),
            ("middle", WM_MBUTTONDOWN, WM_MBUTTONDBLCLK),
            ("right", WM_RBUTTONDOWN, WM_RBUTTONDBLCLK),
        ] {
            let button = Button::parse(name).unwrap();
            assert_eq!(button.press_message(0, CS_DBLCLKS.0), down);
            assert_eq!(button.press_message(1, CS_DBLCLKS.0), double);
            assert_eq!(button.press_message(2, CS_DBLCLKS.0), down);
            assert_eq!(button.press_message(1, 0), down);
        }
    }

    #[test]
    fn signed_points_preserve_negative_monitors_and_never_clamp_to_edges() {
        let p = make_lparam(POINT {
            x: -32768,
            y: 32767,
        })
        .unwrap();
        assert_eq!(p.0 as u32, 0x7fff_8000);
        assert_eq!(
            make_lparam(POINT { x: 16, y: -2 }).unwrap().0 as u32,
            0xfffe_0010
        );
        for outside in [i32::MIN, -32769, 32768, i32::MAX] {
            assert!(make_lparam(POINT { x: outside, y: 0 }).is_err());
            assert!(make_lparam(POINT { x: 0, y: outside }).is_err());
        }
        let frame = [-1920.0, -10.0, 1920.0, 800.0];
        assert!(require_in_bounds(frame, POINT { x: -1920, y: -10 }).is_ok());
        assert!(require_in_bounds(frame, POINT { x: 0, y: 0 }).is_err());
        assert!(require_in_bounds(frame, POINT { x: -10, y: 790 }).is_err());
    }

    #[test]
    fn wheel_delta_is_signed_in_the_high_word_and_keeps_the_modifier_word_clear() {
        let delta = |value, vertical| {
            let wp = wheel_wparam(value, vertical).0;
            assert_eq!(wp & 0xffff, 0);
            (wp >> 16) as i16
        };
        assert_eq!(delta(120, true), -120);
        assert_eq!(delta(-240, true), 240);
        assert_eq!(delta(1, false), 120);
        assert_eq!(delta(-120, false), -120);
        assert_eq!(delta(i32::MIN, true), 6000);
        assert_eq!(delta(i32::MAX, true), -6000);
    }

    #[test]
    fn failures_after_submission_keep_the_original_cause_and_warn_against_replay() {
        let early = pointer_error(target_changed(), false).to_string();
        assert!(!early.contains("INPUT_OUTCOME_UNKNOWN"));
        assert!(early.contains("CONTROL_TARGET_CHANGED"));
        let interrupted = pointer_error(target_changed(), true).to_string();
        assert!(interrupted.contains("INPUT_OUTCOME_UNKNOWN"));
        assert!(interrupted.contains("CONTROL_TARGET_CHANGED"));
    }
}

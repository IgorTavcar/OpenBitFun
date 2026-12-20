//! Low-level pointer (mouse) and keyboard input primitives for the desktop
//! Computer Use host: `enigo` dispatch plumbing, smooth cursor-path motion,
//! button/key name mapping, image/normalized coordinate → global-pointer
//! mapping, and the [`ComputerUseHost`] trait methods for mouse move/click/
//! drag/scroll/key-chord/type-text.
//!
//! Extracted from `desktop_host/mod.rs` (no behavior change) so the input
//! subsystem has a single, independently reviewable home instead of living
//! inline inside the multi-thousand-line host file.

#[cfg(target_os = "macos")]
use super::macos;
#[cfg(target_os = "windows")]
use super::windows_input;
use super::{InputReadiness, NativeComputerUseHost, PointerMap};
#[cfg(not(target_os = "windows"))]
use enigo::Coordinate;
use enigo::{Axis, Button, Direction, Enigo, Key, Keyboard, Mouse, Settings};
use log::debug;
use openbitfun_agent_tools::computer_use_host::error::{OpenBitFunError, OpenBitFunResult};
#[cfg(target_os = "windows")]
use openbitfun_agent_tools::computer_use_host::AppSelector;
#[cfg(any(target_os = "macos", target_os = "windows"))]
use openbitfun_agent_tools::computer_use_host::ClickTarget;
use openbitfun_agent_tools::computer_use_host::{ComputerUseHost, ComputerUseLastMutationKind};
use std::time::Duration;

/// Always release the keys that were pressed, including on cancellation or
/// focus loss while the OS registers modifiers. Keep the first failure.
fn send_chord(
    modifiers: &[Key],
    main: Key,
    before_main: impl FnOnce() -> OpenBitFunResult<()>,
    mut send: impl FnMut(Key, Direction) -> OpenBitFunResult<()>,
) -> OpenBitFunResult<()> {
    let mut pressed = 0;
    let mut result = (|| {
        for &key in modifiers {
            send(key, Direction::Press)?;
            pressed += 1;
        }
        before_main()?;
        send(main, Direction::Click)
    })();
    for &key in modifiers[..pressed].iter().rev() {
        result = result.and(send(key, Direction::Release));
    }
    result
}

impl NativeComputerUseHost {
    /// Validate the decision that led to a global input, including pointer
    /// movement before an AX/OCR click. Never hold the state lock while waiting.
    /// Native providers still check the actual foreground window at dispatch.
    async fn guard_foreground_input(&self) -> OpenBitFunResult<()> {
        use super::state::ForegroundObservation;
        use crate::computer_use::{control_session, input_gap};
        let scope = control_session::observation_scope().map_err(OpenBitFunError::tool)?;
        let observation = self.state_for_scope(&scope)?.foreground_observation;
        let at = match observation {
            ForegroundObservation::Interrupted => {
                return Err(OpenBitFunError::tool(input_gap::USER_INTERVENED))
            }
            ForegroundObservation::Observed(at) => at,
            ForegroundObservation::Unobserved => std::time::Instant::now(),
        };
        let result =
            input_gap::wait_for_quiet_period(input_gap::InputGapKind::ForegroundInput, Some(at))
                .await;
        let mut state = self.state_for_scope(&scope)?;
        if state.foreground_observation != observation {
            return Err(OpenBitFunError::tool("[STALE_CAPTURE] The observation changed before input. Use the latest window state."));
        }
        if let Err(reason) = result {
            state.interrupt_foreground_input();
            return Err(OpenBitFunError::tool(reason));
        }
        Ok(())
    }

    pub(super) fn ensure_input_automation_allowed() -> OpenBitFunResult<()> {
        Self::ensure_foreground_target()?;
        #[cfg(target_os = "macos")]
        {
            if macos::ax_trusted() {
                return Ok(());
            }
            let exe = std::env::current_exe()
                .map(|p| p.display().to_string())
                .unwrap_or_else(|_| "(unknown path)".to_string());
            Err(OpenBitFunError::tool(format!(
                "macOS Accessibility is not enabled for this executable. System Settings > Privacy & Security > Accessibility: add and enable OpenBitFun. Development builds use the debug binary at: {}",
                exe
            )))
        }
        #[cfg(not(target_os = "macos"))]
        {
            Ok(())
        }
    }

    fn with_enigo<F, T>(f: F) -> OpenBitFunResult<T>
    where
        F: FnOnce(&mut Enigo) -> OpenBitFunResult<T>,
    {
        Self::ensure_input_automation_allowed()?;
        #[cfg(target_os = "linux")]
        crate::computer_use::linux_control::require_legacy_x11().map_err(OpenBitFunError::tool)?;
        let settings = Settings::default();
        let mut enigo = Enigo::new(&settings)
            .map_err(|e| OpenBitFunError::tool(format!("enigo init: {}", e)))?;
        f(&mut enigo)
    }

    /// Enigo on macOS uses Text Input Source / AppKit paths that must run on the main queue.
    /// Tokio `spawn_blocking` threads are not main; dispatch there hits `dispatch_assert_queue_fail`.
    ///
    /// On macOS, the main-queue dispatch is also wrapped in an Objective-C
    /// `@try/@catch` (via `objc2::exception::catch`) so that an `NSException`
    /// thrown by TSM / HIToolbox / AppKit during keyboard or text input is
    /// converted into a Rust error instead of propagating across the FFI
    /// boundary as a "foreign exception" — which would otherwise cause Rust's
    /// `catch_unwind` to abort the whole process (`SIGABRT`).
    pub(super) fn run_enigo_job<F, T>(job: F) -> OpenBitFunResult<T>
    where
        F: FnOnce(&mut Enigo) -> OpenBitFunResult<T> + Send,
        T: Send,
    {
        #[cfg(target_os = "macos")]
        {
            macos::run_on_main_for_enigo(move || Self::with_enigo(job))
        }
        #[cfg(not(target_os = "macos"))]
        {
            Self::with_enigo(job)
        }
    }

    /// Absolute pointer move in Quartz global **points** with full float precision (avoids enigo integer truncation).
    #[cfg(target_os = "macos")]
    fn post_mouse_moved_cg_global(x: f64, y: f64) -> OpenBitFunResult<()> {
        crate::computer_use::control_session::foreground_allowed()
            .map_err(OpenBitFunError::tool)?;
        crate::computer_use::control_session::record_pointer(x, y, false);
        use core_graphics::event::{CGEvent, CGEventTapLocation, CGEventType, CGMouseButton};
        use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
        use core_graphics::geometry::CGPoint;

        let source =
            CGEventSource::new(CGEventSourceStateID::CombinedSessionState).map_err(|_| {
                OpenBitFunError::tool("CGEventSource create failed (mouse_move)".to_string())
            })?;
        let pt = CGPoint { x, y };
        let ev = CGEvent::new_mouse_event(source, CGEventType::MouseMoved, pt, CGMouseButton::Left)
            .map_err(|_| OpenBitFunError::tool("CGEvent MouseMoved failed".to_string()))?;
        ev.post(CGEventTapLocation::HID);
        Ok(())
    }

    #[cfg(any(test, not(target_os = "windows")))]
    fn smoothstep01(t: f64) -> f64 {
        let t = t.clamp(0.0, 1.0);
        t * t * (3.0 - 2.0 * t)
    }

    /// Keep a short visible trajectory. Points have deadlines relative to the
    /// start, so native post time does not accumulate into a longer animation.
    #[cfg(any(test, not(target_os = "windows")))]
    fn pointer_path(
        from: (f64, f64),
        to: (f64, f64),
    ) -> impl Iterator<Item = (Duration, (f64, f64))> {
        let (dx, dy) = (to.0 - from.0, to.1 - from.1);
        let distance = dx.hypot(dy);
        let intervals = if distance < 2.5 {
            0
        } else {
            ((distance / 120.0).ceil() as u64).clamp(1, 6)
        };
        (0..=intervals).map(move |i| {
            let due = Duration::from_millis(i * 8);
            if i == intervals {
                return (due, to); // Always post the exact destination.
            }
            let t = (i + 1) as f64 / (intervals + 1) as f64;
            let progress = Self::smoothstep01(t);
            (due, (from.0 + dx * progress, from.1 + dy * progress))
        })
    }

    #[cfg(any(test, not(target_os = "windows")))]
    fn move_pointer(
        from: (f64, f64),
        to: (f64, f64),
        mut post: impl FnMut(f64, f64) -> OpenBitFunResult<()>,
    ) -> OpenBitFunResult<()> {
        let started = std::time::Instant::now();
        let mut path = Self::pointer_path(from, to).peekable();
        while let Some((due, (x, y))) = path.next() {
            if let Some(wait) = due.checked_sub(started.elapsed()) {
                std::thread::sleep(wait);
            }
            if path
                .peek()
                .is_some_and(|(next, _)| *next <= started.elapsed())
            {
                continue; // Drop expired intermediate samples after a stall.
            }
            post(x, y)?;
        }
        Ok(())
    }

    #[cfg(target_os = "macos")]
    fn smooth_mouse_move_cg_global(x: f64, y: f64) -> OpenBitFunResult<()> {
        // Only the focus check needs AppKit. Quartz events and the trajectory
        // run on the token-bound worker, without creating an Enigo/TSM session.
        Self::ensure_input_automation_allowed()?;
        let from = macos::quartz_mouse_location().unwrap_or((x, y));
        Self::move_pointer(from, (x, y), Self::post_mouse_moved_cg_global)
    }

    #[cfg(target_os = "linux")]
    fn smooth_mouse_move_enigo_abs(x: f64, y: f64) -> OpenBitFunResult<()> {
        Self::run_enigo_job(|e| {
            let (cx, cy) = e.location().map_err(|err| {
                OpenBitFunError::tool(format!("smooth_mouse_move: pointer location: {}", err))
            })?;
            Self::move_pointer((cx.into(), cy.into()), (x, y), |px, py| {
                crate::computer_use::control_session::foreground_allowed()
                    .map_err(OpenBitFunError::tool)?;
                e.move_mouse(px.round() as i32, py.round() as i32, Coordinate::Abs)
                    .map_err(|err| OpenBitFunError::tool(format!("mouse_move: {}", err)))
            })
        })
    }

    fn map_button(s: &str) -> OpenBitFunResult<Button> {
        match s.to_lowercase().as_str() {
            "left" => Ok(Button::Left),
            "right" => Ok(Button::Right),
            "middle" => Ok(Button::Middle),
            _ => Err(OpenBitFunError::tool(format!(
                "Unknown mouse button: {}",
                s
            ))),
        }
    }

    fn map_key(name: &str) -> OpenBitFunResult<Key> {
        let n = name.to_lowercase();
        Ok(match n.as_str() {
            "command" | "meta" | "super" | "win" => Key::Meta,
            "control" | "ctrl" => Key::Control,
            "shift" => Key::Shift,
            "alt" | "option" => Key::Alt,
            "return" | "enter" | "kp_enter" | "\n" | "\r" => Key::Return,
            "tab" => Key::Tab,
            "escape" | "esc" => Key::Escape,
            "space" => Key::Space,
            "backspace" => Key::Backspace,
            "delete" => Key::Delete,
            "up" | "arrow_up" | "arrowup" => Key::UpArrow,
            "down" | "arrow_down" | "arrowdown" => Key::DownArrow,
            "left" | "arrow_left" | "arrowleft" => Key::LeftArrow,
            "right" | "arrow_right" | "arrowright" => Key::RightArrow,
            "home" => Key::Home,
            "end" => Key::End,
            "pageup" | "page_up" => Key::PageUp,
            "pagedown" | "page_down" => Key::PageDown,
            "capslock" | "caps_lock" => Key::CapsLock,
            "f1" => Key::F1,
            "f2" => Key::F2,
            "f3" => Key::F3,
            "f4" => Key::F4,
            "f5" => Key::F5,
            "f6" => Key::F6,
            "f7" => Key::F7,
            "f8" => Key::F8,
            "f9" => Key::F9,
            "f10" => Key::F10,
            "f11" => Key::F11,
            "f12" => Key::F12,
            s if s.len() == 1 => {
                let c = s.chars().next().unwrap();
                Key::Unicode(c)
            }
            _ => {
                return Err(OpenBitFunError::tool(format!("Unknown key name: {}", name)));
            }
        })
    }

    fn is_enter_key(key: &str) -> bool {
        matches!(
            key.to_ascii_lowercase().as_str(),
            "return" | "enter" | "kp_enter" | "\n" | "\r"
        )
    }

    fn guard_enter(&self) -> OpenBitFunResult<()> {
        let scope = crate::computer_use::control_session::observation_scope()
            .map_err(OpenBitFunError::tool)?;
        let readiness = self.state_for_scope(&scope)?.take_enter_readiness();
        match readiness {
            InputReadiness::NeedsObservation => Err(OpenBitFunError::tool(
                "[STALE_CAPTURE] Enter was not sent. Observe the authorized window with screenshot or describe_screen (text-only). Verify focus and whether the previous action already submitted. Do not repeat the click.",
            )),
            InputReadiness::Ready => Ok(()),
            InputReadiness::AfterPrimaryClick => {
                // Recheck live geometry without taking another screenshot. The
                // provider still validates foreground ownership at dispatch.
                self.observed_pointer_map(None, None, false)?;
                crate::computer_use::control_session::validate_observation_scope(&scope)
                    .map_err(OpenBitFunError::tool)
            }
        }
    }

    pub(super) fn record_native_click(&self, button: &str) {
        if let Ok(mut state) = self.state.lock() {
            state.transition_after_click(button.eq_ignore_ascii_case("left"));
        }
    }
}

impl NativeComputerUseHost {
    #[cfg(target_os = "windows")]
    fn expected_pointer(&self) -> OpenBitFunResult<Option<windows_input::Destination>> {
        let scope = crate::computer_use::control_session::observation_scope()
            .map_err(OpenBitFunError::tool)?;
        Ok(self.state_for_scope(&scope)?.moved_to)
    }

    /// Perform a physical click at the current pointer without running [`ComputerUseHost::computer_use_guard_click_allowed`].
    /// Used after `mouse_move_global_f64` when coordinates came from AX or OCR (not from vision model image coords).
    async fn mouse_click_at_current_pointer(&self, button: &str) -> OpenBitFunResult<()> {
        self.guard_foreground_input().await?;
        // A global press can move focus away from a field clicked earlier.
        // This includes click_target and other authoritative click routes.
        #[cfg(target_os = "macos")]
        crate::computer_use::macos_input_focus::forget_web_text_focus();
        #[cfg(target_os = "linux")]
        if let Some(session) =
            crate::computer_use::linux_control::session().map_err(OpenBitFunError::tool)?
        {
            let code = crate::computer_use::linux_control::button_code(button)
                .map_err(OpenBitFunError::tool)?;
            session
                .button(code, true)
                .await
                .map_err(OpenBitFunError::tool)?;
            session
                .button(code, false)
                .await
                .map_err(OpenBitFunError::tool)?;
            self.record_native_click(button);
            return Ok(());
        }
        #[cfg(target_os = "windows")]
        let expected = self.expected_pointer()?;
        let name = button.to_string();
        crate::computer_use::control_session::spawn_blocking(move || {
            Self::run_enigo_job(|e| {
                let b = Self::map_button(&name)?;
                #[cfg(target_os = "windows")]
                let (x, y) = windows_input::at_cursor(expected)?.point;
                e.button(b, Direction::Click)
                    .map_err(|err| OpenBitFunError::tool(format!("click: {}", err)))?;
                #[cfg(target_os = "windows")]
                crate::computer_use::control_session::record_pointer(x.into(), y.into(), true);
                Ok(())
            })
        })
        .await
        .map_err(|e| OpenBitFunError::tool(e.to_string()))??;

        crate::computer_use::input_gap::record_agent_foreground_input();
        // Flash a click highlight at current pointer (macOS only, non-blocking).
        #[cfg(target_os = "macos")]
        {
            if let Ok((mx, my)) = macos::quartz_mouse_location() {
                std::thread::spawn(move || {
                    flash_click_highlight_cg(mx, my);
                });
            }
        }

        self.record_native_click(button);
        Ok(())
    }

    /// Resolve image/normalized input against the observation scope and live
    /// native bounds, including legacy foreground actions. Inputs that accept
    /// a screenshot_id set `zoom_needs_id`; legacy actions without one keep
    /// addressing the latest image, zoomed or not.
    pub(super) fn observed_pointer_map(
        &self,
        expected_pid: Option<i32>,
        screenshot_id: Option<&str>,
        zoom_needs_id: bool,
    ) -> OpenBitFunResult<PointerMap> {
        let scope = crate::computer_use::control_session::observation_scope()
            .map_err(OpenBitFunError::tool)?;
        if expected_pid.is_some_and(|pid| {
            !scope
                .target
                .as_deref()
                .is_some_and(|target| target.starts_with(&format!("pid:{pid}/window:")))
        }) {
            return Err(OpenBitFunError::tool(
                "[STALE_CAPTURE] Target window changed; observe it again",
            ));
        }
        let map = {
            let state = self.state_for_scope(&scope)?;
            let selected = state
                .observations
                .image(screenshot_id)
                .map_err(OpenBitFunError::tool)?;
            PointerMap::for_coordinates(
                selected,
                state.observations.latest_image(),
                zoom_needs_id && screenshot_id.is_none(),
            )?
        };
        #[cfg(target_os = "macos")]
        let map = {
            let pid = scope
                .target
                .as_deref()
                .and_then(|target| target.strip_prefix("pid:"))
                .and_then(|target| target.split('/').next())
                .and_then(|id| id.parse::<i32>().ok())
                .ok_or_else(|| OpenBitFunError::tool("[STALE_CAPTURE] Missing process identity"))?;
            let window = crate::computer_use::macos_capture::bound_window_id(pid)
                .map_err(OpenBitFunError::tool)?;
            map.at_window_bounds(
                crate::computer_use::macos_capture::window_bounds(pid, window)
                    .map_err(OpenBitFunError::tool)?,
            )?
        };
        #[cfg(target_os = "windows")]
        let map = {
            let hwnd = scope
                .target
                .as_deref()
                .and_then(|target| target.split("/window:").nth(1))
                .and_then(|id| id.parse::<isize>().ok())
                .ok_or_else(|| OpenBitFunError::tool("[STALE_CAPTURE] Missing window identity"))?;
            map.at_window_bounds(crate::computer_use::windows_capture::window_bounds(
                windows::Win32::Foundation::HWND(hwnd as *mut _),
            )?)?
        };
        crate::computer_use::control_session::validate_observation_scope(&scope)
            .map_err(OpenBitFunError::tool)?;
        Ok(map)
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    pub(super) fn map_app_image_coords_to_pointer_f64(
        &self,
        pid: i32,
        x: i32,
        y: i32,
        screenshot_id: Option<&str>,
    ) -> OpenBitFunResult<(f64, f64)> {
        self.observed_pointer_map(Some(pid), screenshot_id, true)?
            .map_image_to_global_f64(x, y)
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    pub(super) fn image_grid_target_to_xy(
        target: &ClickTarget,
    ) -> OpenBitFunResult<Option<(i32, i32)>> {
        let ClickTarget::ImageGrid {
            x0,
            y0,
            width,
            height,
            rows,
            cols,
            row,
            col,
            intersections,
            ..
        } = target
        else {
            return Ok(None);
        };

        if *width == 0 || *height == 0 || *rows == 0 || *cols == 0 {
            return Err(OpenBitFunError::tool(
                "image_grid requires positive width, height, rows, and cols.".to_string(),
            ));
        }
        if row >= rows || col >= cols {
            return Err(OpenBitFunError::tool(format!(
                "image_grid row/col out of range: row={} col={} for rows={} cols={}",
                row, col, rows, cols
            )));
        }

        let (fx, fy) = if *intersections {
            let denom_x = cols.saturating_sub(1).max(1) as f64;
            let denom_y = rows.saturating_sub(1).max(1) as f64;
            (
                *x0 as f64 + (*col as f64 * width.saturating_sub(1) as f64 / denom_x),
                *y0 as f64 + (*row as f64 * height.saturating_sub(1) as f64 / denom_y),
            )
        } else {
            (
                *x0 as f64 + ((*col as f64 + 0.5) * *width as f64 / *cols as f64),
                *y0 as f64 + ((*row as f64 + 0.5) * *height as f64 / *rows as f64),
            )
        };

        Ok(Some((fx.round() as i32, fy.round() as i32)))
    }
}

/// Draw a transient red highlight circle at `(gx, gy)` in CoreGraphics global coordinates (macOS).
/// Uses a CGContext overlay window approach: draws into a temporary image and posts via overlay.
/// Runs synchronously on its own thread; caller should `std::thread::spawn`.
#[cfg(target_os = "macos")]
fn flash_click_highlight_cg(gx: f64, gy: f64) {
    crate::computer_use::control_session::record_pointer(gx, gy, true);
}

impl NativeComputerUseHost {
    #[cfg(target_os = "windows")]
    pub(super) async fn windows_target(&self, app: &AppSelector) -> OpenBitFunResult<(i32, isize)> {
        app.validate_window_target()
            .map_err(OpenBitFunError::tool)?;
        let control = crate::computer_use::control_session::snapshot();
        // An implicit first target means the exact foreground HWND, including
        // a dialog or utility, not a higher-ranked sibling of its process.
        let first_foreground = if app.is_empty()
            && control.target.is_none()
            && control.sharing.is_none()
        {
            use windows::Win32::UI::WindowsAndMessaging::{
                GetForegroundWindow, GetWindowThreadProcessId,
            };
            let hwnd = unsafe { GetForegroundWindow() };
            let mut pid = 0;
            if hwnd.is_invalid()
                || unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) } == 0
                || pid == 0
            {
                return Err(OpenBitFunError::tool("[TARGET_WINDOW_UNAVAILABLE] No foreground window. Select an exact pid and window_id from list_windows."));
            }
            Some((pid as i32, hwnd.0 as isize))
        } else {
            None
        };
        let pid = match first_foreground {
            Some((pid, _)) => pid,
            None => super::resolve_pid(self, app).await?,
        };
        // A sharing indicator or newly opened utility window must not replace
        // the window already owned by the control session.
        let prefix = format!("pid:{pid}/window:");
        let bound = control
            .target
            .as_deref()
            .and_then(|target| target.strip_prefix(&prefix))
            .and_then(|window| window.parse::<isize>().ok());
        let requested = app
            .window_id
            .map(isize::try_from)
            .transpose()
            .map_err(|_| {
                OpenBitFunError::tool(
                    "[INVALID_PARAMS] window_id exceeds the native window handle range",
                )
            })?;
        if control.sharing.is_some()
            && (bound.is_none() || requested.is_some_and(|id| Some(id) != bound))
        {
            return Err(OpenBitFunError::tool(
                "[SHARED_TARGET_ONLY] Window was not shared by the user",
            ));
        }
        if let Some(window) = requested
            .or(bound)
            .or(first_foreground.map(|(_, hwnd)| hwnd))
        {
            use windows::Win32::Foundation::HWND;
            use windows::Win32::UI::WindowsAndMessaging::{GetWindowThreadProcessId, IsWindow};
            let hwnd = HWND(window as *mut std::ffi::c_void);
            let mut actual_pid = 0;
            unsafe {
                GetWindowThreadProcessId(hwnd, Some(&mut actual_pid));
            }
            if !unsafe { IsWindow(Some(hwnd)) }.as_bool() || actual_pid != pid as u32 {
                return Err(OpenBitFunError::tool("[TARGET_WINDOW_UNAVAILABLE] The requested window no longer belongs to this process; refresh list_windows and select the intended window"));
            }
            return Ok((pid, window));
        }
        if crate::computer_use::control_session::snapshot()
            .sharing
            .is_some()
        {
            return Err(OpenBitFunError::tool(
                "[SHARED_TARGET_ONLY] Application was not shared by the user",
            ));
        }
        let hwnd = crate::computer_use::windows_list_apps::find_default_window_for_pid(pid as u32)
            .ok_or_else(|| {
                match crate::computer_use::windows_list_apps::minimized_window_for_pid(pid as u32) {
                    Some(handle) => OpenBitFunError::tool(
                        crate::computer_use::windows_window_target::CaptureUnavailable::Minimized
                            .error(pid as u32, handle),
                    ),
                    None => OpenBitFunError::tool(
                        "[TARGET_UNAVAILABLE] Target has no eligible visible window; inspect list_windows and select an explicit window_id",
                    ),
                }
            })?;
        Ok((pid, hwnd.0 as isize))
    }

    /// Owning pid of the current foreground window (Windows), `0` when unknown.
    /// Used to key pointer maps / element caches for the foreground-targeted
    /// `app_*` actions.
    #[cfg(target_os = "windows")]
    pub(super) fn windows_foreground_pid() -> i32 {
        crate::computer_use::windows_ax_ui::foreground_window_pid()
            .map(|p| p as i32)
            .unwrap_or(0)
    }

    /// Resolve a [`ClickTarget`] into a **global screen** `(x, y)` on Windows.
    ///
    /// Always use the same exact target for image, node and OCR coordinates.
    #[cfg(target_os = "windows")]
    pub(super) async fn resolve_click_target_windows(
        &self,
        target: &ClickTarget,
        pid: i32,
        hwnd_raw: isize,
    ) -> OpenBitFunResult<(f64, f64)> {
        match target {
            ClickTarget::ScreenXy { x, y } => Ok((*x, *y)),
            ClickTarget::ImageXy {
                x,
                y,
                screenshot_id,
            } => self.map_app_image_coords_to_pointer_f64(pid, *x, *y, screenshot_id.as_deref()),
            ClickTarget::ImageGrid { screenshot_id, .. } => {
                let (ix, iy) = Self::image_grid_target_to_xy(target)?.ok_or_else(|| {
                    OpenBitFunError::tool("invalid image_grid target".to_string())
                })?;
                self.map_app_image_coords_to_pointer_f64(pid, ix, iy, screenshot_id.as_deref())
            }
            ClickTarget::VisualGrid {
                rows,
                cols,
                row,
                col,
                intersections,
                wait_ms_after_detection,
            } => {
                let shot = self.screenshot_for_foreground_window(pid, hwnd_raw).await?;
                let (x0, y0, width, height) =
                    super::ax_orchestration::detect_regular_grid_rect_from_screenshot(
                        &shot, *rows, *cols,
                    )?;
                let detected = ClickTarget::ImageGrid {
                    x0,
                    y0,
                    width,
                    height,
                    rows: *rows,
                    cols: *cols,
                    row: *row,
                    col: *col,
                    intersections: *intersections,
                    screenshot_id: shot.screenshot_id.clone(),
                };
                let (ix, iy) = Self::image_grid_target_to_xy(&detected)?.ok_or_else(|| {
                    OpenBitFunError::tool("invalid detected visual_grid target".to_string())
                })?;
                if let Some(wait) = wait_ms_after_detection {
                    if *wait > 0 {
                        crate::computer_use::control_session::wait(*wait as u64)
                            .await
                            .map_err(OpenBitFunError::tool)?;
                    }
                }
                self.map_app_image_coords_to_pointer_f64(pid, ix, iy, shot.screenshot_id.as_deref())
            }
            ClickTarget::NodeIdx { idx } => {
                let native_idx = self.resolve_native_node_idx(pid, *idx)?;
                crate::computer_use::control_session::spawn_blocking(move || {
                    crate::computer_use::windows_ax_ui::cached_node_center(hwnd_raw, native_idx)
                })
                .await
                .map_err(|e| OpenBitFunError::tool(e.to_string()))?
            }
            ClickTarget::RelXy { x, y } => {
                let [wx, wy, ww, wh] = crate::computer_use::windows_capture::window_bounds(
                    windows::Win32::Foundation::HWND(hwnd_raw as *mut std::ffi::c_void),
                )?;
                openbitfun_agent_tools::computer_use_geometry::relative_thousandths_in_bounds(
                    &openbitfun_agent_tools::computer_use_host::ComputerUseImageGlobalBounds {
                        left: wx,
                        top: wy,
                        width: ww,
                        height: wh,
                    },
                    *x,
                    *y,
                )
                .map_err(OpenBitFunError::tool)
            }
            ClickTarget::OcrText { needle } => {
                let matches = self.ocr_find_text_matches(needle, None).await?;
                let best = matches.into_iter().max_by(|a, b| {
                    a.confidence
                        .partial_cmp(&b.confidence)
                        .unwrap_or(std::cmp::Ordering::Equal)
                });
                let m = best.ok_or_else(|| {
                    OpenBitFunError::tool(format!(
                        "NOT_FOUND: no OCR match for needle {:?}",
                        needle
                    ))
                })?;
                Ok((m.center_x, m.center_y))
            }
        }
    }
}

/// Inherent implementations backing the [`ComputerUseHost`] trait's pointer,
/// keyboard, and coordinate-mapping methods (see `mod.rs`'s thin trait-method
/// delegators).
impl NativeComputerUseHost {
    pub(super) fn map_image_coords_to_pointer_f64_impl(
        &self,
        x: i32,
        y: i32,
    ) -> OpenBitFunResult<(f64, f64)> {
        self.observed_pointer_map(None, None, false)?
            .map_image_to_global_f64(x, y)
    }

    pub(super) fn map_normalized_coords_to_pointer_f64_impl(
        &self,
        x: i32,
        y: i32,
    ) -> OpenBitFunResult<(f64, f64)> {
        self.observed_pointer_map(None, None, false)?
            .map_normalized_to_global_f64(x, y)
    }

    pub(super) async fn mouse_move_global_f64_impl(
        &self,
        gx: f64,
        gy: f64,
    ) -> OpenBitFunResult<()> {
        self.guard_foreground_input().await?;
        #[cfg(target_os = "linux")]
        if let Some(session) =
            crate::computer_use::linux_control::session().map_err(OpenBitFunError::tool)?
        {
            session
                .move_pointer(gx, gy)
                .await
                .map_err(OpenBitFunError::tool)?;
            ComputerUseHost::computer_use_after_pointer_mutation(self);
            return Ok(());
        }
        debug!(
            "computer_use: mouse_move_global_f64 smooth target ({:.2}, {:.2})",
            gx, gy
        );
        #[cfg(target_os = "windows")]
        {
            let scope = crate::computer_use::control_session::observation_scope()
                .map_err(OpenBitFunError::tool)?;
            let actual = crate::computer_use::control_session::spawn_blocking(move || {
                windows_input::move_to(gx, gy)
            })
            .await
            .map_err(|e| OpenBitFunError::tool(e.to_string()))??;
            self.state_for_scope(&scope)?.moved_to = Some(actual);
        }
        #[cfg(not(target_os = "windows"))]
        crate::computer_use::control_session::spawn_blocking(move || {
            #[cfg(target_os = "macos")]
            {
                macos::catch_objc_local(|| Self::smooth_mouse_move_cg_global(gx, gy))
            }
            #[cfg(target_os = "linux")]
            {
                Self::smooth_mouse_move_enigo_abs(gx, gy)
            }
        })
        .await
        .map_err(|e| OpenBitFunError::tool(e.to_string()))??;
        crate::computer_use::input_gap::record_agent_foreground_input();
        ComputerUseHost::computer_use_after_pointer_mutation(self);
        Ok(())
    }

    pub(super) async fn pointer_move_relative_impl(
        &self,
        dx: i32,
        dy: i32,
    ) -> OpenBitFunResult<()> {
        if dx == 0 && dy == 0 {
            return Ok(());
        }

        #[cfg(target_os = "linux")]
        if let Some(session) =
            crate::computer_use::linux_control::session().map_err(OpenBitFunError::tool)?
        {
            session
                .move_relative(dx, dy)
                .await
                .map_err(OpenBitFunError::tool)?;
            ComputerUseHost::computer_use_after_pointer_mutation(self);
            return Ok(());
        }

        #[cfg(target_os = "macos")]
        {
            self.guard_foreground_input().await?;
            // enigo `Coordinate::Rel` uses `location()` on macOS, which mixes NSEvent + main-display
            // pixel height — not the same space as `CGEvent` / our screenshot mapping. Use Quartz
            // position + scale from the last capture (display points per screenshot pixel).
            let (dpt_x, dpt_y) = self
                .observed_pointer_map(None, None, false)?
                .image_delta_to_global(dx, dy)?;

            crate::computer_use::control_session::spawn_blocking(move || {
                Self::run_enigo_job(|e| {
                    let (cx, cy) = macos::quartz_mouse_location().map_err(|err| {
                        OpenBitFunError::tool(format!("quartz pointer (relative move): {}", err))
                    })?;
                    let nx = (cx + dpt_x).round() as i32;
                    let ny = (cy + dpt_y).round() as i32;
                    e.move_mouse(nx, ny, Coordinate::Abs).map_err(|err| {
                        OpenBitFunError::tool(format!("pointer_move_relative: {}", err))
                    })
                })
            })
            .await
            .map_err(|e| OpenBitFunError::tool(e.to_string()))??;
            crate::computer_use::input_gap::record_agent_foreground_input();
            ComputerUseHost::computer_use_after_pointer_mutation(self);
            Ok(())
        }

        #[cfg(target_os = "windows")]
        {
            Self::ensure_foreground_target()?;
            let (px, py) = self
                .observed_pointer_map(None, None, false)?
                .image_delta_to_global(dx, dy)?;
            let (cx, cy) = windows_input::cursor()?;
            self.mouse_move_global_f64_impl(f64::from(cx) + px, f64::from(cy) + py)
                .await
        }
        #[cfg(target_os = "linux")]
        {
            crate::computer_use::control_session::spawn_blocking(move || {
                Self::run_enigo_job(|e| {
                    e.move_mouse(dx, dy, Coordinate::Rel).map_err(|err| {
                        OpenBitFunError::tool(format!("pointer_move_relative: {}", err))
                    })
                })
            })
            .await
            .map_err(|e| OpenBitFunError::tool(e.to_string()))??;
            ComputerUseHost::computer_use_after_pointer_mutation(self);
            Ok(())
        }
    }

    pub(super) async fn mouse_click_impl(&self, button: &str) -> OpenBitFunResult<()> {
        debug!("computer_use: mouse_click button={}", button);
        ComputerUseHost::computer_use_guard_click_allowed(self)?;
        self.mouse_click_at_current_pointer(button).await
    }

    pub(super) async fn mouse_click_authoritative_impl(
        &self,
        button: &str,
    ) -> OpenBitFunResult<()> {
        debug!("computer_use: mouse_click_authoritative button={}", button);
        self.mouse_click_at_current_pointer(button).await
    }

    pub(super) async fn mouse_down_impl(&self, button: &str) -> OpenBitFunResult<()> {
        self.guard_foreground_input().await?;
        // A global press can move focus away from a field clicked earlier.
        #[cfg(target_os = "macos")]
        crate::computer_use::macos_input_focus::forget_web_text_focus();
        #[cfg(target_os = "linux")]
        if let Some(session) =
            crate::computer_use::linux_control::session().map_err(OpenBitFunError::tool)?
        {
            let code = crate::computer_use::linux_control::button_code(button)
                .map_err(OpenBitFunError::tool)?;
            session
                .button(code, true)
                .await
                .map_err(OpenBitFunError::tool)?;
            ComputerUseHost::computer_use_after_pointer_mutation(self);
            return Ok(());
        }
        debug!("computer_use: mouse_down button={}", button);
        #[cfg(target_os = "windows")]
        let expected = self.expected_pointer()?;
        let button = button.to_string();
        crate::computer_use::control_session::spawn_blocking(move || {
            Self::run_enigo_job(|e| {
                let b = Self::map_button(&button)?;
                #[cfg(target_os = "windows")]
                windows_input::at_cursor(expected)?;
                e.button(b, Direction::Press)
                    .map_err(|err| OpenBitFunError::tool(format!("mouse_down: {}", err)))
            })
        })
        .await
        .map_err(|e| OpenBitFunError::tool(e.to_string()))??;
        crate::computer_use::input_gap::record_agent_foreground_input();
        ComputerUseHost::computer_use_after_pointer_mutation(self);
        Ok(())
    }

    pub(super) async fn mouse_up_impl(&self, button: &str) -> OpenBitFunResult<()> {
        #[cfg(target_os = "linux")]
        if let Some(session) =
            crate::computer_use::linux_control::session().map_err(OpenBitFunError::tool)?
        {
            let code = crate::computer_use::linux_control::button_code(button)
                .map_err(OpenBitFunError::tool)?;
            session
                .button(code, false)
                .await
                .map_err(OpenBitFunError::tool)?;
            ComputerUseHost::computer_use_after_pointer_mutation(self);
            return Ok(());
        }
        debug!("computer_use: mouse_up button={}", button);
        let button = button.to_string();
        crate::computer_use::control_session::spawn_blocking(move || {
            Self::run_enigo_job(|e| {
                let b = Self::map_button(&button)?;
                e.button(b, Direction::Release)
                    .map_err(|err| OpenBitFunError::tool(format!("mouse_up: {}", err)))
            })
        })
        .await
        .map_err(|e| OpenBitFunError::tool(e.to_string()))??;
        crate::computer_use::input_gap::record_agent_foreground_input();
        ComputerUseHost::computer_use_after_pointer_mutation(self);
        Ok(())
    }

    /// Press-drag-release gesture. The desktop host performs a **background**
    /// (non-disruptive) drag where supported: macOS posts `bg_drag` to the
    /// frontmost app's pid, Windows posts `post_drag_screen` to the foreground
    /// window. Never switch from a directed Windows drag to global input if
    /// the observed target becomes unavailable.
    pub(super) async fn drag_impl(
        &self,
        from: (f64, f64),
        to: (f64, f64),
        button: &str,
        duration_ms: u64,
    ) -> OpenBitFunResult<()> {
        self.guard_foreground_input().await?;
        Self::ensure_foreground_target()?;
        debug!(
            "computer_use: drag from=({:.1},{:.1}) to=({:.1},{:.1}) button={} dur={}ms",
            from.0, from.1, to.0, to.1, button, duration_ms
        );
        #[cfg(target_os = "linux")]
        if let Some(session) =
            crate::computer_use::linux_control::session().map_err(OpenBitFunError::tool)?
        {
            let code = crate::computer_use::linux_control::button_code(button)
                .map_err(OpenBitFunError::tool)?;
            session
                .move_pointer(from.0, from.1)
                .await
                .map_err(OpenBitFunError::tool)?;
            session
                .button(code, true)
                .await
                .map_err(OpenBitFunError::tool)?;
            let mut result = Ok(());
            for step in 1..=24 {
                let fraction = Self::smoothstep01(step as f64 / 24.0);
                if let Err(error) = session
                    .move_pointer(
                        from.0 + (to.0 - from.0) * fraction,
                        from.1 + (to.1 - from.1) * fraction,
                    )
                    .await
                {
                    result = Err(error);
                    break;
                }
                if step < 24 {
                    let step_ms = duration_ms.min(10_000) / 24;
                    if step_ms > 0 {
                        if let Err(err) = crate::computer_use::control_session::wait(step_ms).await
                        {
                            result = Err(err);
                            break;
                        }
                    }
                }
            }
            let release = session.button(code, false).await;
            result.and(release).map_err(OpenBitFunError::tool)?;
            crate::computer_use::input_gap::record_agent_foreground_input();
            ComputerUseHost::computer_use_after_pointer_mutation(self);
            ComputerUseHost::computer_use_after_committed_ui_action(self);
            return Ok(());
        }
        // Number of intermediate move samples for a smooth drag path.
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        const DRAG_STEPS: usize = 24;

        #[cfg(target_os = "macos")]
        {
            crate::computer_use::control_session::foreground_allowed()
                .map_err(OpenBitFunError::tool)?;
            if crate::computer_use::macos_bg_input::supports_background_input() {
                // Use the bound control target PID, never a drifted frontmost PID.
                let bound_pid = crate::computer_use::control_session::snapshot()
                    .target
                    .as_deref()
                    .and_then(super::foreground::parse_native_target)
                    .map(|(pid, _)| pid);
                if let Some(pid) = bound_pid {
                    let bg_button = match button {
                        "right" => crate::computer_use::macos_bg_input::BgDragButton::Right,
                        "middle" => crate::computer_use::macos_bg_input::BgDragButton::Middle,
                        _ => crate::computer_use::macos_bg_input::BgDragButton::Left,
                    };
                    let (fx, fy) = from;
                    let (tx, ty) = to;
                    crate::computer_use::control_session::spawn_blocking(move || {
                        macos::catch_objc(|| {
                            let wid = crate::computer_use::macos_capture::bound_window_id(pid)
                                .map_err(OpenBitFunError::tool)?;
                            crate::computer_use::macos_bg_input::bg_drag(
                                pid,
                                fx,
                                fy,
                                tx,
                                ty,
                                None,
                                None,
                                Some(wid),
                                duration_ms,
                                DRAG_STEPS,
                                &[],
                                bg_button,
                            )
                        })
                    })
                    .await
                    .map_err(|e| OpenBitFunError::tool(e.to_string()))??;
                    crate::computer_use::input_gap::record_agent_foreground_input();
                    return Ok(());
                }
            }
        }

        #[cfg(target_os = "windows")]
        {
            let (_, hwnd_raw) = self.windows_target(&AppSelector::default()).await?;
            let button = button.to_owned();
            let (fx, fy) = windows_input::physical_point(from.0, from.1)?;
            let (tx, ty) = windows_input::physical_point(to.0, to.1)?;
            crate::computer_use::control_session::spawn_blocking(move || {
                Self::ensure_foreground_target()?;
                let hwnd = windows::Win32::Foundation::HWND(hwnd_raw as *mut _);
                crate::computer_use::windows_bg_input::post_drag_screen(
                    hwnd,
                    fx,
                    fy,
                    tx,
                    ty,
                    duration_ms,
                    DRAG_STEPS,
                    &button,
                )
            })
            .await
            .map_err(|e| OpenBitFunError::tool(e.to_string()))??;
            crate::computer_use::control_session::record_pointer(
                f64::from(tx),
                f64::from(ty),
                false,
            );
            ComputerUseHost::computer_use_after_pointer_mutation(self);
            ComputerUseHost::computer_use_after_committed_ui_action(self);
            Ok(())
        }

        #[cfg(not(target_os = "windows"))]
        {
            // Foreground fallback: visible composite gesture.
            self.mouse_move_global_f64(from.0, from.1).await?;
            self.mouse_down(button).await?;
            let motion = async {
                let half = (duration_ms / 2).min(2_000);
                if half > 0 {
                    self.wait_ms(half).await?;
                }
                self.mouse_move_global_f64(to.0, to.1).await?;
                if half > 0 {
                    self.wait_ms(half).await?;
                }
                Ok(())
            }
            .await;
            // A rejected move must still attempt the matching release.
            motion.and(self.mouse_up(button).await)
        }
    }

    pub(super) async fn scroll_impl(&self, delta_x: i32, delta_y: i32) -> OpenBitFunResult<()> {
        if delta_x == 0 && delta_y == 0 {
            return Ok(());
        }
        self.guard_foreground_input().await?;
        #[cfg(target_os = "linux")]
        if let Some(session) =
            crate::computer_use::linux_control::session().map_err(OpenBitFunError::tool)?
        {
            session
                .scroll(f64::from(delta_x), f64::from(delta_y))
                .await
                .map_err(OpenBitFunError::tool)?;
            ComputerUseHost::computer_use_after_pointer_mutation(self);
            ComputerUseHost::computer_use_after_committed_ui_action(self);
            ComputerUseHost::computer_use_record_mutation(
                self,
                ComputerUseLastMutationKind::Scroll,
            );
            return Ok(());
        }
        #[cfg(target_os = "windows")]
        let expected = {
            windows_input::validate_scroll(delta_x, delta_y)?;
            self.expected_pointer()?
        };
        crate::computer_use::control_session::spawn_blocking(move || {
            Self::run_enigo_job(|e| {
                if delta_x != 0 {
                    #[cfg(target_os = "windows")]
                    windows_input::at_cursor(expected)?;
                    e.scroll(delta_x, Axis::Horizontal).map_err(|err| {
                        OpenBitFunError::tool(format!("scroll horizontal: {}", err))
                    })?;
                }
                if delta_y != 0 {
                    #[cfg(target_os = "windows")]
                    windows_input::at_cursor(expected)?;
                    e.scroll(delta_y, Axis::Vertical).map_err(|err| {
                        OpenBitFunError::tool(format!("scroll vertical: {}", err))
                    })?;
                }
                Ok(())
            })
        })
        .await
        .map_err(|e| OpenBitFunError::tool(e.to_string()))??;
        crate::computer_use::input_gap::record_agent_foreground_input();
        ComputerUseHost::computer_use_after_pointer_mutation(self);
        ComputerUseHost::computer_use_after_committed_ui_action(self);
        ComputerUseHost::computer_use_record_mutation(self, ComputerUseLastMutationKind::Scroll);
        Ok(())
    }

    pub(super) async fn key_chord_impl(&self, keys: Vec<String>) -> OpenBitFunResult<()> {
        let Some((main, modifiers)) = keys.split_last() else {
            return Ok(());
        };
        if modifiers.iter().any(|key| Self::is_enter_key(key)) {
            return Err(OpenBitFunError::tool(
                "[INVALID_PARAMS] Return/Enter must be the final key of a single chord.",
            ));
        }
        self.guard_foreground_input().await?;
        debug!("computer_use: key_chord keys={:?}", keys);
        if Self::is_enter_key(main) {
            self.guard_enter()?;
        } else if let Ok(mut state) = self.state.lock() {
            state.forget_click_focus();
        }
        #[cfg(target_os = "linux")]
        if let Some(session) =
            crate::computer_use::linux_control::session().map_err(OpenBitFunError::tool)?
        {
            session
                .key_chord(&keys)
                .await
                .map_err(OpenBitFunError::tool)?;
            ComputerUseHost::computer_use_after_pointer_mutation(self);
            ComputerUseHost::computer_use_after_committed_ui_action(self);
            ComputerUseHost::computer_use_record_mutation(
                self,
                ComputerUseLastMutationKind::KeyChord,
            );
            return Ok(());
        }
        let mapped = keys
            .iter()
            .map(|key| Self::map_key(key))
            .collect::<OpenBitFunResult<Vec<_>>>()?;
        crate::computer_use::control_session::spawn_blocking(move || {
            Self::run_enigo_job(|e| {
                let (&main, modifiers) = mapped.split_last().expect("nonempty chord");
                let has_modifier = modifiers
                    .iter()
                    .any(|k| matches!(k, Key::Meta | Key::Control | Key::Shift | Key::Alt));
                send_chord(
                    modifiers,
                    main,
                    || {
                        if has_modifier {
                            // Brief settle so OS/IME registers modifiers before main key
                            // without stalling foreground responsiveness.
                            std::thread::sleep(Duration::from_millis(16));
                        }
                        // Focus may have changed during the modifier delay.
                        if !modifiers.is_empty() {
                            Self::ensure_foreground_target()?;
                        }
                        Ok(())
                    },
                    |key, direction| {
                        e.key(key, direction).map_err(|err| {
                            OpenBitFunError::tool(format!("key {direction:?}: {err}"))
                        })
                    },
                )?;
                if has_modifier {
                    std::thread::sleep(Duration::from_millis(16));
                }
                Ok(())
            })
        })
        .await
        .map_err(|e| OpenBitFunError::tool(e.to_string()))??;
        crate::computer_use::input_gap::record_agent_foreground_input();
        ComputerUseHost::computer_use_after_pointer_mutation(self);
        ComputerUseHost::computer_use_after_committed_ui_action(self);
        ComputerUseHost::computer_use_record_mutation(self, ComputerUseLastMutationKind::KeyChord);
        Ok(())
    }

    pub(super) async fn type_text_impl(&self, text: &str) -> OpenBitFunResult<()> {
        if text.is_empty() {
            return Ok(());
        }
        self.guard_foreground_input().await?;
        Self::ensure_foreground_target()?;
        #[cfg(target_os = "linux")]
        if let Some(session) =
            crate::computer_use::linux_control::session().map_err(OpenBitFunError::tool)?
        {
            session
                .type_text(text)
                .await
                .map_err(OpenBitFunError::tool)?;
            ComputerUseHost::computer_use_after_committed_ui_action(self);
            ComputerUseHost::computer_use_trust_pointer_after_text_input(self);
            ComputerUseHost::computer_use_record_mutation(
                self,
                ComputerUseLastMutationKind::TypeText,
            );
            return Ok(());
        }
        // On macOS, route through background input when the frontmost app
        // is a terminal emulator — enigo.text() uses Unicode string
        // injection which terminal emulators (Ghostty, iTerm2, Terminal.app)
        // silently drop. bg_type_text_auto detects this and switches to
        // per-keystroke key-event synthesis.
        #[cfg(target_os = "macos")]
        {
            crate::computer_use::control_session::foreground_allowed()
                .map_err(OpenBitFunError::tool)?;
            if crate::computer_use::macos_bg_input::supports_background_input() {
                let frontmost = crate::computer_use::macos_bg_input::frontmost_pid_macos();
                if let Some(pid) = frontmost {
                    if crate::computer_use::macos_bg_input::is_terminal_emulator(pid) {
                        let txt = text.to_string();
                        crate::computer_use::control_session::spawn_blocking(move || {
                            macos::catch_objc(|| {
                                crate::computer_use::macos_bg_input::bg_type_text_auto(pid, &txt)
                            })
                        })
                        .await
                        .map_err(|e| OpenBitFunError::tool(e.to_string()))??;
                        crate::computer_use::input_gap::record_agent_foreground_input();
                        ComputerUseHost::computer_use_after_committed_ui_action(self);
                        ComputerUseHost::computer_use_trust_pointer_after_text_input(self);
                        ComputerUseHost::computer_use_record_mutation(
                            self,
                            ComputerUseLastMutationKind::TypeText,
                        );
                        return Ok(());
                    }
                }
            }
        }
        let owned = text.to_string();
        crate::computer_use::control_session::spawn_blocking(move || {
            #[cfg(target_os = "windows")]
            return windows_input::type_text(&owned);
            #[cfg(not(target_os = "windows"))]
            Self::run_enigo_job(|e| {
                e.text(&owned)
                    .map_err(|err| OpenBitFunError::tool(format!("type_text: {}", err)))
            })
        })
        .await
        .map_err(|e| OpenBitFunError::tool(e.to_string()))??;
        crate::computer_use::input_gap::record_agent_foreground_input();
        // Typing does not move the pointer; do not set click_needs (would block Enter after search).
        ComputerUseHost::computer_use_after_committed_ui_action(self);
        ComputerUseHost::computer_use_trust_pointer_after_text_input(self);
        ComputerUseHost::computer_use_record_mutation(self, ComputerUseLastMutationKind::TypeText);
        Ok(())
    }
}

#[cfg(test)]
mod pointer_path_tests {
    use super::*;

    #[test]
    fn pointer_motion_is_bounded_monotone_and_keeps_subpixel_destination() {
        let origin = (10.5, 1.0);
        let dest = (-3210.25, 881.75);
        let path: Vec<_> = NativeComputerUseHost::pointer_path(origin, dest).collect();
        assert_eq!(path.first().unwrap().0, Duration::ZERO);
        assert_eq!(path.last(), Some(&(Duration::from_millis(48), dest)));
        for pair in path.windows(2) {
            let [(t1, (x1, y1)), (t2, (x2, y2))] = pair else {
                unreachable!()
            };
            assert!(t1 < t2 && x1 > x2 && y1 < y2);
        }
        let near = (11.0, 1.5);
        assert_eq!(
            NativeComputerUseHost::pointer_path(origin, near).collect::<Vec<_>>(),
            [(Duration::ZERO, near)]
        );
    }

    #[test]
    fn pointer_motion_stops_after_rejected_post() {
        let mut posts = 0;
        let result = NativeComputerUseHost::move_pointer((0.0, 0.0), (3024.0, 1964.0), |_, _| {
            posts += 1;
            Err(OpenBitFunError::tool("control stopped"))
        });
        assert!(result.is_err());
        assert_eq!(posts, 1);
    }
}

#[cfg(test)]
mod keyboard_tests {
    use super::*;

    #[tokio::test]
    async fn enter_cannot_be_used_as_a_modifier_to_submit_twice() {
        let host = NativeComputerUseHost::new();
        for key in ["ENTER", "Return", "kp_enter", "\n", "\r"] {
            let error = host
                .key_chord(vec![key.into(), "return".into()])
                .await
                .unwrap_err();
            assert!(error.to_string().contains("INVALID_PARAMS"), "{error}");
        }
    }

    #[test]
    fn focus_loss_releases_all_modifiers_without_submitting_or_masking_the_error() {
        let mut events = Vec::new();
        let result = send_chord(
            &[Key::Control, Key::Shift],
            Key::Return,
            || Err(OpenBitFunError::tool("[FOREGROUND_TARGET_MISMATCH]")),
            |key, direction| {
                events.push((key, direction));
                if (key, direction) == (Key::Shift, Direction::Release) {
                    return Err(OpenBitFunError::tool("release failed"));
                }
                Ok(())
            },
        );
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("FOREGROUND_TARGET_MISMATCH"));
        assert_eq!(
            events,
            [
                (Key::Control, Direction::Press),
                (Key::Shift, Direction::Press),
                (Key::Shift, Direction::Release),
                (Key::Control, Direction::Release),
            ]
        );
    }

    #[test]
    fn partial_modifier_failure_releases_only_successfully_pressed_keys() {
        let mut events = Vec::new();
        let result = send_chord(
            &[Key::Control, Key::Shift],
            Key::Return,
            || panic!("main key must not run"),
            |key, direction| {
                events.push((key, direction));
                if key == Key::Shift {
                    return Err(OpenBitFunError::tool("press failed"));
                }
                Ok(())
            },
        );
        assert!(result.is_err());
        assert_eq!(
            events,
            [
                (Key::Control, Direction::Press),
                (Key::Shift, Direction::Press),
                (Key::Control, Direction::Release),
            ]
        );
    }
}

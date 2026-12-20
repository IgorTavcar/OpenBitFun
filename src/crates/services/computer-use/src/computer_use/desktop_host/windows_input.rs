//! Foreground-only input. WGC, DWM and UIA all use physical desktop pixels.
//! Keep the encoding and geometry checks testable without a Windows desktop.
use openbitfun_agent_tools::computer_use_host::error::{OpenBitFunError, OpenBitFunResult};

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Destination {
    pub point: (i32, i32),
    bounds: [f64; 4],
}

impl Destination {
    fn checked(
        point: (i32, i32),
        bounds: [f64; 4],
        expected: Option<Self>,
    ) -> OpenBitFunResult<Self> {
        let [left, top, width, height] = bounds;
        let (x, y) = (f64::from(point.0), f64::from(point.1));
        if !(x >= left && y >= top && x < left + width && y < top + height) {
            return Err(OpenBitFunError::tool(
                "[TARGET_COORDINATES_OUTSIDE_WINDOW] The physical pointer must be inside the observed window",
            ));
        }
        let actual = Self { point, bounds };
        if expected.is_some_and(|previous| previous != actual) {
            return Err(OpenBitFunError::tool(
                "[STALE_CAPTURE] The pointer or window moved. Observe the target again before clicking or scrolling.",
            ));
        }
        Ok(actual)
    }
}

pub(super) fn physical_point(x: f64, y: f64) -> OpenBitFunResult<(i32, i32)> {
    let coordinate = |v: f64| {
        let rounded = v.round();
        if !(f64::from(i32::MIN)..=f64::from(i32::MAX)).contains(&rounded) {
            return Err(OpenBitFunError::tool(
                "[INVALID_PARAMS] Invalid physical pointer coordinate",
            ));
        }
        Ok(rounded as i32)
    };
    Ok((coordinate(x)?, coordinate(y)?))
}

// Enigo converts ticks to signed Win32 wheel units. Validate both axes
// before the first event so overflow cannot leave half a scroll submitted.
pub(super) fn validate_scroll(dx: i32, dy: i32) -> OpenBitFunResult<()> {
    const WHEEL_DELTA: i32 = 120;
    if dx.checked_mul(WHEEL_DELTA).is_none() || dy.checked_mul(-WHEEL_DELTA).is_none() {
        return Err(OpenBitFunError::tool(
            "[INVALID_PARAMS] Scroll exceeds the Windows wheel range",
        ));
    }
    Ok(())
}

// SendInput accepts UTF-16 code units. Keep each scalar in one submission,
// including both halves of a surrogate pair. Never turn text into an Enter
// or Tab shortcut, which may submit a form or change the keyboard destination.
fn send_text(
    text: &str,
    mut submit: impl FnMut(&[u16]) -> OpenBitFunResult<()>,
) -> OpenBitFunResult<()> {
    if text.contains('\0') {
        return Err(OpenBitFunError::tool(
            "[INVALID_PARAMS] Text contains a null character",
        ));
    }
    let mut units = [0u16; 128];
    let mut used = 0;
    let mut sent = false;
    let mut flush = |part: &[u16]| {
        submit(part).map_err(|error| {
            if sent {
                OpenBitFunError::tool(format!(
                    "[INPUT_OUTCOME_UNKNOWN] Part of the text was already submitted. Verify the field before continuing. {error}"
                ))
            } else {
                error
            }
        })?;
        sent = true;
        Ok::<_, OpenBitFunError>(())
    };
    for ch in text.chars() {
        if used + ch.len_utf16() > units.len() {
            flush(&units[..used])?;
            used = 0;
        }
        used += ch.encode_utf16(&mut units[used..]).len();
    }
    if used > 0 {
        flush(&units[..used])?;
    }
    Ok(())
}

#[cfg(target_os = "windows")]
mod native {
    use super::super::NativeComputerUseHost as Host;
    use super::*;
    use crate::computer_use::{control_session, windows_capture, windows_overlay};
    use windows::Win32::Foundation::{HWND, POINT};
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetAncestor, GetPhysicalCursorPos, GetWindowThreadProcessId, SetPhysicalCursorPos,
        WindowFromPhysicalPoint, GA_ROOT,
    };

    pub(in super::super) fn type_text(text: &str) -> OpenBitFunResult<()> {
        let mut events = Vec::new();
        send_text(text, |units| {
            events.clear();
            for &unit in units {
                for flags in [KEYEVENTF_UNICODE, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP] {
                    events.push(INPUT {
                        r#type: INPUT_KEYBOARD,
                        Anonymous: INPUT_0 {
                            ki: KEYBDINPUT {
                                wScan: unit,
                                dwFlags: flags,
                                ..Default::default()
                            },
                        },
                    });
                }
            }
            Host::ensure_foreground_target()?;
            let count = unsafe { SendInput(&events, std::mem::size_of::<INPUT>() as i32) } as usize;
            if count != events.len() {
                return Err(OpenBitFunError::tool(format!(
                    "[INPUT_OUTCOME_UNKNOWN] Windows accepted {count} of {} keyboard events. Verify the field and target permissions before continuing.",
                    events.len()
                )));
            }
            Ok(())
        })
    }

    pub(in super::super) fn cursor() -> OpenBitFunResult<(i32, i32)> {
        let mut pt = POINT::default();
        unsafe { GetPhysicalCursorPos(&mut pt) }
            .map_err(|e| OpenBitFunError::tool(format!("[POINTER_UNAVAILABLE] {e}")))?;
        Ok((pt.x, pt.y))
    }

    // An always-on-top window may cover the requested point without owning
    // foreground focus. A hit on a hosted child must resolve to the same root.
    fn destination(
        point: (i32, i32),
        expected: Option<Destination>,
    ) -> OpenBitFunResult<Destination> {
        Host::ensure_foreground_target()?;
        let (pid, window) = control_session::snapshot()
            .target
            .as_deref()
            .and_then(super::super::foreground::parse_native_target)
            .ok_or_else(|| {
                OpenBitFunError::tool("[FOREGROUND_TARGET_REQUIRED] No observed window")
            })?;
        let bound = HWND(window as usize as *mut _);
        let destination =
            Destination::checked(point, windows_capture::window_bounds(bound)?, expected)?;
        let (x, y) = point;
        let hit = unsafe { WindowFromPhysicalPoint(POINT { x, y }) };
        let root = unsafe { GetAncestor(hit, GA_ROOT) };
        let mut owner = 0;
        unsafe { GetWindowThreadProcessId(root, Some(&mut owner)) };
        if root.is_invalid()
            || owner != pid as u32
            || (root != bound && root != windows_overlay::pointer_root(bound, x, y))
        {
            return Err(OpenBitFunError::tool(
                "[FOREGROUND_TARGET_MISMATCH] The requested point is covered or outside the active window. Observe the target again.",
            ));
        }
        Host::ensure_foreground_target()?;
        Ok(destination)
    }

    pub(in super::super) fn at_cursor(
        expected: Option<Destination>,
    ) -> OpenBitFunResult<Destination> {
        let checked = destination(cursor()?, expected)?;
        Destination::checked(cursor()?, checked.bounds, Some(checked))
    }

    pub(in super::super) fn move_to(x: f64, y: f64) -> OpenBitFunResult<Destination> {
        let point = physical_point(x, y)?;
        let target = destination(point, None)?;
        // Absolute Enigo coordinates are scaled to the primary display only.
        // Physical coordinates preserve negative origins and mixed-DPI displays.
        unsafe { SetPhysicalCursorPos(point.0, point.1) }
            .map_err(|e| OpenBitFunError::tool(format!("[POINTER_UNAVAILABLE] {e}")))?;
        let actual = at_cursor(Some(target))?;
        control_session::record_pointer(f64::from(point.0), f64::from(point.1), false);
        Ok(actual)
    }
}

#[cfg(target_os = "windows")]
pub(super) use native::{at_cursor, cursor, move_to, type_text};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secondary_display_preserves_signed_pixels_and_rejects_drift() {
        let bounds = [-1920., -200., 1200., 800.];
        let point = physical_point(-1900.6, -30.8).unwrap();
        assert_eq!(point, (-1901, -31));
        let target = Destination::checked(point, bounds, None).unwrap();
        assert_eq!(
            Destination::checked(point, bounds, Some(target)).unwrap(),
            target
        );
        assert!(Destination::checked((-1900, -31), bounds, Some(target)).is_err());
        assert!(Destination::checked(point, [-1919., -200., 1200., 800.], Some(target)).is_err());
        assert!(Destination::checked((-720, 0), bounds, None).is_err());
        assert!(Destination::checked((-1900, 600), bounds, None).is_err());
        for invalid in [f64::NAN, f64::INFINITY, f64::from(i32::MAX) + 1.] {
            assert!(physical_point(1., invalid).is_err());
        }
    }

    #[test]
    fn wheel_conversion_rejects_overflow_on_either_axis() {
        let max = i32::MAX / 120;
        assert!(validate_scroll(-max, max).is_ok());
        for delta in [i32::MIN, -max - 1, max + 1, i32::MAX] {
            assert!(validate_scroll(delta, 1).is_err());
            assert!(validate_scroll(-1, delta).is_err());
        }
    }

    #[test]
    fn exact_text_including_line_breaks_tabs_and_surrogate_pairs() {
        let source = format!("{}🧪中文\r\nsecond\tcolumn\nend", "a".repeat(127));
        let mut chunks = Vec::new();
        send_text(&source, |units| {
            chunks.push(String::from_utf16(units).unwrap());
            Ok(())
        })
        .unwrap();
        assert_eq!(chunks.len(), 2);
        assert_eq!(chunks.concat(), source);
        assert!(send_text(&format!("{source}\0"), |_| panic!("partial submit")).is_err());
    }

    #[test]
    fn partial_text_is_never_replayed_after_focus_loss() {
        let mut calls = 0;
        let error = send_text(&"x".repeat(400), |_| {
            calls += 1;
            if calls == 1 {
                Ok(())
            } else {
                Err(OpenBitFunError::tool("focus changed"))
            }
        })
        .unwrap_err();
        assert_eq!(calls, 2);
        assert!(error.to_string().contains("INPUT_OUTCOME_UNKNOWN"));
        assert!(error.to_string().contains("focus changed"));
    }
}

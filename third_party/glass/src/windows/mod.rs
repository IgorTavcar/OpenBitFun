mod audio;
pub use audio::unavailable as audio_unavailable;
pub mod clock;
mod convert;
pub mod input;
mod keymap;
pub mod video;

/// While someone views or records: keeps the screens on (capture wakes them). Off again, they
/// sleep as the user set. A power request, not `SetThreadExecutionState`, since this runs on
/// whichever thread changes capture.
pub fn screens_awake(on: bool) {
    use windows::Win32::System::Power::{PowerClearRequest, PowerCreateRequest, PowerRequestDisplayRequired, PowerSetRequest};
    use windows::Win32::System::Threading::{POWER_REQUEST_CONTEXT_SIMPLE_STRING, REASON_CONTEXT, REASON_CONTEXT_0};
    // The request's HANDLE, as an integer (a HANDLE isn't Send).
    static HELD: std::sync::Mutex<Option<isize>> = std::sync::Mutex::new(None);
    let mut held = HELD.lock().unwrap();
    if on && held.is_none() {
        let mut why: Vec<u16> = "Someone is viewing this screen\0".encode_utf16().collect();
        let context = REASON_CONTEXT {
            Version: 0, // POWER_REQUEST_CONTEXT_VERSION
            Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
            Reason: REASON_CONTEXT_0 { SimpleReasonString: windows::core::PWSTR(why.as_mut_ptr()) },
        };
        // SAFETY: `context` and its string outlive the call.
        match unsafe { PowerCreateRequest(&context) } {
            Ok(request) => {
                // SAFETY: a request just made.
                if let Err(e) = unsafe { PowerSetRequest(request, PowerRequestDisplayRequired) } {
                    tracing::warn!("couldn't keep the screens on: {e}");
                }
                *held = Some(request.0 as isize);
            }
            Err(e) => tracing::warn!("couldn't keep the screens on: {e}"),
        }
    } else if !on && let Some(raw) = held.take() {
        let request = windows::Win32::Foundation::HANDLE(raw as *mut std::ffi::c_void);
        // SAFETY: the request made above, closed once.
        unsafe {
            let _ = PowerClearRequest(request, PowerRequestDisplayRequired);
            let _ = windows::Win32::Foundation::CloseHandle(request);
        }
    }
}

/// A tiny pointer nudge counts as input and turns displays back on.
pub fn wake_displays() {
    input::nudge();
}
/// Desktop coordinates in physical pixels, matching what duplication captures and what
/// SendInput expects, on every display whatever its scaling.
pub fn dpi_aware() {
    use windows::Win32::UI::HiDpi::{DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext};
    // SAFETY: no preconditions; fails harmlessly if already set.
    let _ = unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
}

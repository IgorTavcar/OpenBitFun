use objc2_core_foundation::{CFBoolean, CFDictionary, CFString};

pub fn has_screen_recording() -> bool {
    objc2_core_graphics::CGPreflightScreenCaptureAccess()
}

// Deliberate local setup actions only. Capture and --probe remain passive.
pub fn request_screen_recording() {
    if !has_screen_recording() {
        let _ = objc2_core_graphics::CGRequestScreenCaptureAccess();
    }
}

pub fn request_accessibility() {
    if super::input::has_accessibility() {
        return;
    }
    #[link(name = "ApplicationServices", kind = "framework")]
    unsafe extern "C" {
        static kAXTrustedCheckOptionPrompt: *const CFString;
        fn AXIsProcessTrustedWithOptions(options: *const std::ffi::c_void) -> bool;
    }
    // SAFETY: ApplicationServices exports a static CFString. The dictionary
    // and its values outlive this synchronous call. The prompt is asynchronous.
    unsafe {
        let options = CFDictionary::from_slices(&[&*kAXTrustedCheckOptionPrompt], &[CFBoolean::new(true)]);
        AXIsProcessTrustedWithOptions((&*options as *const CFDictionary<_, _>).cast());
    }
}

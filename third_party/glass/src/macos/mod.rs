mod audio;
mod capture;
pub mod clock;
mod encode;
pub use encode::supports_hevc;
pub mod input;
pub mod permissions;
pub mod video;


#[link(name = "IOKit", kind = "framework")]
unsafe extern "C" {
    fn IOPMAssertionCreateWithName(kind: *const std::ffi::c_void, level: u32, name: *const std::ffi::c_void, id: *mut u32) -> i32;
    fn IOPMAssertionRelease(id: u32) -> i32;
}

/// While someone views or records: wakes the screens and keeps them on (sleeping displays
/// vanish from ScreenCaptureKit). Off again, they sleep as the user set.
pub fn screens_awake(on: bool) {
    use std::sync::Mutex;
    static HELD: Mutex<Option<u32>> = Mutex::new(None);
    let mut held = HELD.lock().unwrap();
    match (on, *held) {
        (true, None) => {
            input::declare_user_active();
            let kind = objc2_core_foundation::CFString::from_str("PreventUserIdleDisplaySleep");
            let name = objc2_core_foundation::CFString::from_str("OpenBitFun: someone is viewing this screen");
            let mut id = 0;
            // SAFETY: valid CFStrings; 255 is kIOPMAssertionLevelOn.
            let r = unsafe {
                IOPMAssertionCreateWithName(
                    (&*kind as *const objc2_core_foundation::CFString).cast(),
                    255,
                    (&*name as *const objc2_core_foundation::CFString).cast(),
                    &mut id,
                )
            };
            if r == 0 {
                *held = Some(id);
            } else {
                tracing::warn!("couldn't keep the screens on: IOPMAssertionCreateWithName {r:#x}");
            }
        }
        (false, Some(id)) => {
            // SAFETY: an assertion this process made.
            unsafe { IOPMAssertionRelease(id) };
            *held = None;
        }
        _ => {}
    }
}


pub fn wake_displays() { input::declare_user_active(); }

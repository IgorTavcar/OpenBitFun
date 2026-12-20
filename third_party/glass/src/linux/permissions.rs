//! Wayland grants only live as long as the portal session. Closing one
//! invalidates this helper, even if it closed between two permission polls.
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};

const WAITING: u8 = 0;
const GRANTED: u8 = 1;
const ENDED: u8 = 2;

static SCREEN: AtomicU8 = AtomicU8::new(WAITING);
static INPUT_FAILED: AtomicBool = AtomicBool::new(false);

pub fn has_screen_recording() -> bool {
    SCREEN.load(Ordering::Acquire) == GRANTED
}

pub fn screen_cast_ended() -> bool {
    SCREEN.load(Ordering::Acquire) == ENDED
}

pub(crate) fn set_screen_cast_granted(granted: bool) {
    SCREEN.store(if granted { GRANTED } else { ENDED }, Ordering::Release);
}

pub(super) fn input_active() -> bool {
    !INPUT_FAILED.load(Ordering::Acquire)
}

pub(super) fn input_ended() {
    INPUT_FAILED.store(true, Ordering::Release);
}

/// The portal asks when capture starts. No up-front prompt.
pub fn request_missing() {}

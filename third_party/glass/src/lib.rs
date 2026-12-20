//! Media primitives from Glass. See OPENBITFUN-PATCH.md for provenance and scope.
//! Keeping the upstream protocol name here makes its wire tests and the platform code portable.
extern crate self as glass_proto;

mod protocol;
pub use protocol::*;

pub mod flow;
pub mod lossless;
pub mod media;
pub mod opus_audio;
pub mod rate;
mod thumbs;
pub use thumbs::downscale;

#[cfg(not(target_os = "macos"))]
mod mailbox;
#[cfg(not(target_os = "macos"))]
mod soft_encode;
#[cfg(any(target_os = "linux", windows))]
mod scale;
#[cfg(target_os = "linux")]
mod h264_vui;
#[cfg(windows)]
mod pcm;
#[cfg(windows)]
mod win_capture;
#[cfg(any(windows, test))]
mod annex_b;

#[cfg_attr(target_os = "macos", path = "macos/mod.rs")]
#[cfg_attr(target_os = "linux", path = "linux/mod.rs")]
#[cfg_attr(windows, path = "windows/mod.rs")]
pub mod platform;

pub use platform::{clock, input, video};

mod refresh {
    pub const DEFAULT: u32 = 60;
}

// Only use conventional 4:2:0 profiles understood by WebCodecs across platforms.
mod sharp {
    pub fn active() -> bool {
        false
    }
}

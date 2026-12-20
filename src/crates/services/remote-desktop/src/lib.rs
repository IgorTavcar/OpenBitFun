//! Multi-device Remote Desktop orchestration built on Sunshine (host) and Moonlight-Web
//! (viewer) tunneled over OpenBitFun Link (EasyTier virtual TCP/UDP).
//!
//! - Feature `host`: manages isolated Sunshine sidecar process, EasyTier TCP/UDP forwarding,
//!   and OBP-authenticated zero-PIN auto-pairing.
//! - Feature `viewer`: manages EasyTier TCP/UDP loopback proxy and local `moonlight-web`
//!   sidecar serving the hardware-accelerated stream into OpenBitFun's standalone NSH window.

pub mod binaries;
pub mod ports;
pub mod tunnel;

#[cfg(any(feature = "viewer", feature = "host"))]
pub mod clipboard;
#[cfg(any(feature = "viewer", feature = "host"))]
pub mod clipboard_channel;
#[cfg(feature = "host")]
pub mod sunshine_host;
#[cfg(feature = "host")]
pub use sunshine_host as host;
#[cfg(feature = "host")]
pub mod system_service;
#[cfg(feature = "host")]
pub mod unlock;

#[cfg(any(feature = "viewer", feature = "host"))]
pub mod moonlight_viewer;

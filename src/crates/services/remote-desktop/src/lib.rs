//! Multi-device Remote Desktop. The host supervises one media process per authenticated
//! Link session. Controllers expose its private viewer only through an ephemeral
//! loopback tunnel. Mixed-version peers retain the Sunshine and Moonlight adapters.

pub mod binaries;
mod burst;
pub mod ports;
pub mod tunnel;
pub mod viewer_tunnel;

#[cfg(feature = "host")]
mod stream_host;
#[cfg(feature = "host")]
pub use stream_host::local_setup;
#[cfg(feature = "viewer")]
pub mod stream_viewer;

#[cfg(any(feature = "viewer", feature = "host"))]
pub mod clipboard;
#[cfg(any(feature = "viewer", feature = "host"))]
pub mod clipboard_channel;
#[cfg(feature = "sandbox-viewer")]
pub mod sandbox_transfer;
#[cfg(feature = "host")]
pub mod sunshine_host;
#[cfg(feature = "file-io")]
mod transfer;
#[cfg(feature = "file-io")]
mod transfer_files;
#[cfg(feature = "host")]
mod transfer_host;
#[cfg(any(feature = "viewer", feature = "sandbox-viewer"))]
mod transfer_viewer;
#[cfg(feature = "host")]
pub use sunshine_host as host;
#[cfg(feature = "host")]
pub mod system_service;
#[cfg(feature = "host")]
pub mod unlock;

#[cfg(any(feature = "viewer", feature = "host"))]
pub mod moonlight_viewer;

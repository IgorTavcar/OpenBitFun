//! Explicit availability for Flashgrep operations on remote workspaces.

#[cfg(not(feature = "remote-ssh-concrete"))]
pub mod disabled;
mod service;

pub use service::RemoteWorkspaceSearchService;

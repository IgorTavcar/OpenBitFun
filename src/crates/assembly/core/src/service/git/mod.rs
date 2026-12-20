/**
 * Git service module
 */
pub mod git_service;
pub mod git_types;
pub mod git_utils;
pub mod graph;

pub use git_service::GitService;
pub use git_types::*;
pub use git_utils::*;
pub use graph::*;
pub use openbitfun_services_integrations::git::compound;
#[cfg(feature = "file-watch")]
pub use openbitfun_services_integrations::git::status_watch;
pub use openbitfun_services_integrations::git::trust;

#[cfg(all(
    feature = "file-watch",
    feature = "ssh-remote",
    feature = "agent-runtime"
))]
pub mod operations;

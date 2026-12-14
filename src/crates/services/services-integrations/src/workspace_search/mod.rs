//! Workspace search integration owner.
//!
//! This module owns the local Flashgrep session lifecycle and shared
//! indexed-search DTOs. Product/runtime crates may wrap it to provide product
//! config, bootstrap hooks, and legacy error mapping.

mod auto_index;
pub(crate) mod flashgrep;
mod index_budget;
mod index_queue;
pub(crate) mod line_hydration;
pub(crate) mod remote_protocol;
pub(crate) mod result_mapping;
mod service;
mod types;

pub use auto_index::workspace_search_supports_local_root;
pub use index_queue::WorkspaceSearchAutoIndexPriority;
pub use remote_protocol::{serve_workspace_search_stdio, WORKSPACE_SEARCH_STDIO_COMMAND};
pub use service::{
    WorkspaceSearchRepoConfig, WorkspaceSearchResult, WorkspaceSearchRuntimeHooks,
    WorkspaceSearchService,
};
pub use types::{
    ContentSearchOutputMode, ContentSearchRequest, ContentSearchResult, GlobSearchRequest,
    GlobSearchResult, IndexTaskHandle, WorkspaceIndexStatus, WorkspaceIndexStorage,
    WorkspaceSearchAutoIndexDecision, WorkspaceSearchAutoIndexStatus, WorkspaceSearchBackend,
    WorkspaceSearchContextLine, WorkspaceSearchDirtyFiles, WorkspaceSearchFileCount,
    WorkspaceSearchHit, WorkspaceSearchLine, WorkspaceSearchMatch, WorkspaceSearchMatchLocation,
    WorkspaceSearchOverlayStatus, WorkspaceSearchRepoPhase, WorkspaceSearchRepoStatus,
    WorkspaceSearchTaskKind, WorkspaceSearchTaskPhase, WorkspaceSearchTaskState,
    WorkspaceSearchTaskStatus,
};

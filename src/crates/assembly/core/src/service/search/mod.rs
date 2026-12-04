#[cfg(feature = "ssh-remote")]
mod remote;
mod remote_content;
#[cfg(not(feature = "ssh-remote"))]
mod remote_disabled;
pub mod service;

pub use openbitfun_services_integrations::workspace_search::{
    ContentSearchOutputMode, ContentSearchRequest, ContentSearchResult, GlobSearchRequest,
    GlobSearchResult, IndexTaskHandle, WorkspaceIndexStatus, WorkspaceSearchAutoIndexDecision,
    WorkspaceSearchAutoIndexPriority, WorkspaceSearchAutoIndexStatus, WorkspaceSearchBackend,
    WorkspaceSearchContextLine, WorkspaceSearchDirtyFiles, WorkspaceSearchFileCount,
    WorkspaceSearchHit, WorkspaceSearchLine, WorkspaceSearchMatch, WorkspaceSearchMatchLocation,
    WorkspaceSearchOverlayStatus, WorkspaceSearchRepoPhase, WorkspaceSearchRepoStatus,
    WorkspaceSearchTaskKind, WorkspaceSearchTaskPhase, WorkspaceSearchTaskState,
    WorkspaceSearchTaskStatus,
};
#[cfg(feature = "ssh-remote")]
pub use remote::{remote_workspace_search_service_for_workspace, RemoteWorkspaceSearchService};
pub use remote_content::{search_remote_workspace_contents, RemoteContentSearch};
#[cfg(not(feature = "ssh-remote"))]
pub use remote_disabled::{
    remote_workspace_search_service_for_workspace, RemoteWorkspaceSearchService,
};
pub use service::{
    get_global_workspace_search_service, set_global_workspace_search_service,
    workspace_search_feature_enabled, workspace_search_runtime_available, WorkspaceSearchService,
};

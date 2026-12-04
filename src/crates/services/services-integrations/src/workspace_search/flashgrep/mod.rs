mod client;
mod repo_session;
mod types;

pub(crate) const FLASHGREP_LOG_TARGET: &str = "flashgrep";

pub(crate) use client::{EmbeddedClient, RepoSession};
pub(crate) use repo_session::FlashgrepRepoSession;
pub(crate) use types::{
    DirtyFileStats, FileCount, GlobRequest, OpenRepoParams, PathScope, QuerySpec,
    RefreshPolicyConfig, RepoConfig, RepoPhase, RepoStatus, SearchBackend, SearchModeConfig,
    SearchRequest, SearchResults, TaskKind, TaskPhase, TaskState, TaskStatus,
    WorkspaceOverlayStatus,
};

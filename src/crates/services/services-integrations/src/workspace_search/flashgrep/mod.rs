mod client;
#[cfg(feature = "remote-ssh")]
pub(crate) use flashgrep::error;
#[cfg(feature = "remote-ssh")]
pub(crate) mod protocol;
mod repo_session;
#[cfg(feature = "remote-ssh")]
mod rpc_client;
pub(crate) mod types;

pub(crate) const FLASHGREP_LOG_TARGET: &str = "flashgrep";

#[cfg(feature = "remote-ssh")]
pub(crate) fn log_flashgrep_stderr_line_with_context(context: Option<&str>, line: &str) {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return;
    }

    if let Some(rest) = trimmed.strip_prefix("flashgrep[") {
        if let Some((area, rest)) = rest.split_once("][") {
            if let Some((level, message)) = rest.split_once("] ") {
                let formatted = match context {
                    Some(context) => format!("flashgrep[{area}] {context} {message}"),
                    None => format!("flashgrep[{area}] {message}"),
                };
                match level {
                    "error" => log::error!(target: FLASHGREP_LOG_TARGET, "{formatted}"),
                    "warn" => log::warn!(target: FLASHGREP_LOG_TARGET, "{formatted}"),
                    "info" => log::info!(target: FLASHGREP_LOG_TARGET, "{formatted}"),
                    "debug" => log::debug!(target: FLASHGREP_LOG_TARGET, "{formatted}"),
                    "trace" => log::trace!(target: FLASHGREP_LOG_TARGET, "{formatted}"),
                    _ => log::debug!(target: FLASHGREP_LOG_TARGET, "{trimmed}"),
                }
                return;
            }
        }
    }

    match context {
        Some(context) => log::debug!(target: FLASHGREP_LOG_TARGET, "{context} {trimmed}"),
        None => log::debug!(target: FLASHGREP_LOG_TARGET, "{trimmed}"),
    }
}

pub(crate) use client::{EmbeddedClient, RepoSession};
#[cfg(feature = "remote-ssh")]
pub(crate) use flashgrep::daemon::protocol::{GlobParams, Response, SearchParams};
#[cfg(feature = "remote-ssh")]
pub(crate) use protocol::{
    ClientCapabilities, ClientInfo, InitializeParams, RepoRef, Request, TaskRef,
};
pub(crate) use repo_session::FlashgrepRepoSession;
#[cfg(feature = "remote-ssh")]
pub(crate) use rpc_client::{drain_content_length_messages, ProtocolClient};
pub(crate) use types::{
    DirtyFileStats, FileCount, GlobRequest, OpenRepoParams, PathScope, QuerySpec,
    RefreshPolicyConfig, RepoConfig, RepoPhase, RepoStatus, SearchBackend, SearchModeConfig,
    SearchRequest, SearchResults, TaskKind, TaskPhase, TaskState, TaskStatus,
    WorkspaceOverlayStatus,
};

#[cfg(feature = "remote-ssh")]
pub(crate) use types::{GlobOutcome, GroupedLineMatchResults, SearchOutcome};

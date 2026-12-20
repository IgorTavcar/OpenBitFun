//! Workspace file, content, and index search HostInvoke handlers for CLI Peer Host.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use openbitfun_core::infrastructure::{
    BatchedFileSearchProgressSink, FileSearchOutcome, FileSearchProgressSink,
};
use openbitfun_core::service::filesystem::FileSearchOptions;
use openbitfun_core::service::remote_ssh::{
    search_remote_file_names, workspace_state::ensure_saved_connection_services,
    RemoteFileNameSearch,
};
use openbitfun_core::service::search::{
    progress::{
        count_search_result_groups, group_search_results, serialize_search_result_groups,
        serialize_search_results,
    },
    remote_workspace_search_service_for_workspace, search_remote_workspace_contents,
    workspace_search_feature_enabled, ContentSearchOutputMode, ContentSearchRequest,
    ContentSearchResult, RemoteContentSearch, WorkspaceSearchBackend, WorkspaceSearchRepoPhase,
};
use openbitfun_core::service::workspace::{WorkspaceInfo, WorkspaceKind};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::peer_host::args::request_value;
use crate::peer_host::state::PeerHostState;

const DEFAULT_FILENAME_SEARCH_RESULTS: usize = 512;
const DEFAULT_CONTENT_SEARCH_RESULTS: usize = 1_000;
const HARD_MAX_SEARCH_RESULTS: usize = 2_000;
const NON_GIT_WORKSPACE_MESSAGE: &str =
    "Workspace search requires a Git worktree with a HEAD commit";

fn default_include_directories() -> bool {
    true
}

fn resolve_search_limit(requested: Option<usize>, fallback: usize) -> usize {
    requested
        .unwrap_or(fallback)
        .clamp(1, HARD_MAX_SEARCH_RESULTS)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchFilesRequest {
    #[serde(default)]
    workspace_id: Option<String>,
    #[serde(default)]
    root_path: String,
    pattern: String,
    #[serde(default)]
    search_content: bool,
    #[serde(default)]
    remote_connection_id: Option<String>,
    #[serde(default)]
    search_id: Option<String>,
    #[serde(default)]
    case_sensitive: bool,
    #[serde(default)]
    use_regex: bool,
    #[serde(default)]
    whole_word: bool,
    #[serde(default)]
    max_results: Option<usize>,
    #[serde(default = "default_include_directories")]
    include_directories: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CancelSearchRequest {
    search_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchRepoIndexRequest {
    #[serde(default)]
    include_storage: bool,
    #[serde(default)]
    workspace_id: Option<String>,
    #[serde(default)]
    root_path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchMetadataResponse {
    backend: WorkspaceSearchBackend,
    repo_phase: WorkspaceSearchRepoPhase,
    base_advance_in_progress: bool,
    workspace_probe_pending: bool,
    candidate_docs: usize,
    matched_lines: usize,
    matched_occurrences: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchCommandResponse {
    results: Vec<Value>,
    limit: usize,
    truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    search_metadata: Option<SearchMetadataResponse>,
}

fn serialize_search_response(
    outcome: FileSearchOutcome,
    limit: usize,
    search_metadata: Option<SearchMetadataResponse>,
) -> Value {
    serde_json::to_value(SearchCommandResponse {
        results: serialize_search_results(outcome.results),
        limit,
        truncated: outcome.truncated,
        search_metadata,
    })
    .unwrap_or_else(
        |_| json!({ "results": [], "limit": limit, "truncated": false, "searchMetadata": null }),
    )
}

fn search_metadata_from_content_result(result: &ContentSearchResult) -> SearchMetadataResponse {
    SearchMetadataResponse {
        backend: result.backend,
        repo_phase: result.repo_status.phase,
        base_advance_in_progress: result.repo_status.base_advance_in_progress,
        workspace_probe_pending: result.repo_status.workspace_probe_pending,
        candidate_docs: result.candidate_docs,
        matched_lines: result.matched_lines,
        matched_occurrences: result.matched_occurrences,
    }
}

type ActiveSearches = Arc<std::sync::Mutex<std::collections::HashMap<String, Arc<AtomicBool>>>>;

// A replacement request with the same id must stay cancellable after the old task exits.
struct SearchRegistration {
    searches: ActiveSearches,
    id: String,
    flag: Arc<AtomicBool>,
}

impl SearchRegistration {
    fn new(active: &ActiveSearches, id: String) -> Self {
        let flag = Arc::new(AtomicBool::new(false));
        let mut searches = active.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(previous) = searches.insert(id.to_string(), flag.clone()) {
            previous.store(true, Ordering::Relaxed);
        }
        Self {
            searches: active.clone(),
            id,
            flag,
        }
    }
}

impl Drop for SearchRegistration {
    fn drop(&mut self) {
        let mut searches = self.searches.lock().unwrap_or_else(|e| e.into_inner());
        if searches
            .get(&self.id)
            .is_some_and(|f| Arc::ptr_eq(f, &self.flag))
        {
            searches.remove(&self.id);
        }
    }
}

async fn resolve_search_workspace_in(
    workspace_service: &openbitfun_core::service::workspace::WorkspaceService,
    workspace_id: Option<&str>,
    legacy_root: &str,
    legacy_connection: Option<&str>,
) -> Result<WorkspaceInfo, String> {
    let workspace = if let Some(id) = workspace_id.map(str::trim).filter(|id| !id.is_empty()) {
        workspace_service
            .require_workspace(id)
            .await
            .map_err(|error| error.to_string())?
    } else {
        workspace_service
            .resolve_legacy_workspace_reference(None, legacy_root, legacy_connection, None)
            .await
            .map_err(|error| error.to_string())?
            .ok_or_else(|| {
                "Legacy search workspace cannot be resolved; select its ID".to_string()
            })?
    };
    Ok(workspace)
}

fn repo_status_error_message(error: impl std::fmt::Display) -> String {
    let message = error.to_string();
    if message.contains("requires a Git worktree with a HEAD commit") {
        return NON_GIT_WORKSPACE_MESSAGE.to_string();
    }
    format!("Failed to get search repository status: {message}")
}

async fn require_workspace_search(
    state: &PeerHostState,
    request: &SearchRepoIndexRequest,
) -> Result<WorkspaceInfo, String> {
    let workspace = resolve_search_workspace_in(
        &state.workspace_service,
        request.workspace_id.as_deref(),
        &request.root_path,
        None,
    )
    .await?;
    if !workspace_search_feature_enabled().await {
        return Err(
            "Workspace search is disabled. Enable it in Settings > Workspace to use accelerated workspace search."
                .to_string(),
        );
    }
    Ok(workspace)
}

async fn try_workspace_content_search(
    state: &PeerHostState,
    root_path: &str,
    pattern: &str,
    case_sensitive: bool,
    use_regex: bool,
    whole_word: bool,
    max_results: usize,
) -> Option<Result<ContentSearchResult, String>> {
    if !workspace_search_feature_enabled().await {
        return None;
    }
    let request = ContentSearchRequest {
        repo_root: root_path.into(),
        search_path: None,
        pattern: pattern.to_string(),
        output_mode: ContentSearchOutputMode::Content,
        case_sensitive,
        use_regex,
        whole_word,
        multiline: false,
        max_results: Some(max_results),
        globs: Vec::new(),
        file_types: Vec::new(),
        exclude_file_types: Vec::new(),
    };
    match state.workspace_search_service.search_content(request).await {
        Ok(result) => Some(Ok(result)),
        Err(error)
            if error
                .to_string()
                .contains("requires a Git worktree with a HEAD commit") =>
        {
            None
        }
        Err(error) => Some(Err(format!(
            "Failed to search file contents via workspace search: {error}"
        ))),
    }
}

struct Search {
    request: SearchFilesRequest,
    root: String,
    connection_id: Option<String>,
    registration: SearchRegistration,
    limit: usize,
}

type SearchResult = (FileSearchOutcome, Option<SearchMetadataResponse>);
type Progress = Option<Arc<dyn FileSearchProgressSink>>;

impl Search {
    async fn prepare(
        state: &PeerHostState,
        args: &Value,
        content: Option<bool>,
    ) -> Result<Self, String> {
        let request = SearchFilesRequest::deserialize(request_value(args))
            .map_err(|e| format!("Invalid search request: {e}"))?;
        let workspace = resolve_search_workspace_in(
            &state.workspace_service,
            request.workspace_id.as_deref(),
            &request.root_path,
            request.remote_connection_id.as_deref(),
        )
        .await?;
        let connection_id = workspace.filesystem_connection_id()?.map(str::to_owned);
        let root = workspace.root_path.to_string_lossy().into_owned();
        let limit = resolve_search_limit(
            request.max_results,
            if content.unwrap_or(request.search_content) {
                DEFAULT_CONTENT_SEARCH_RESULTS
            } else {
                DEFAULT_FILENAME_SEARCH_RESULTS
            },
        );
        let id = request
            .search_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let registration = SearchRegistration::new(&state.active_searches, id);
        Ok(Self {
            request,
            root,
            connection_id,
            registration,
            limit,
        })
    }

    async fn run(
        &self,
        state: &PeerHostState,
        content: bool,
        limit: usize,
        sink: Progress,
    ) -> Result<SearchResult, String> {
        let req = &self.request;
        let cancel_flag = Some(self.registration.flag.clone());
        let options = FileSearchOptions {
            include_content: content,
            case_sensitive: req.case_sensitive,
            use_regex: req.use_regex,
            whole_word: req.whole_word,
            max_results: Some(limit),
            file_extensions: None,
            include_directories: !content && req.include_directories,
        };
        if !content {
            let outcome = if let Some(id) = &self.connection_id {
                let services = ensure_saved_connection_services().await?;
                let workspace = services
                    .lookup_scoped_connection(&self.root, id)
                    .await
                    .ok_or("Remote search workspace is disconnected")?;
                let remote_fs = services
                    .get_file_service()
                    .await
                    .ok_or("Remote file service is unavailable")?;
                search_remote_file_names(RemoteFileNameSearch {
                    remote_fs,
                    workspace,
                    root_path: self.root.clone(),
                    pattern: req.pattern.clone(),
                    case_sensitive: req.case_sensitive,
                    use_regex: req.use_regex,
                    whole_word: req.whole_word,
                    include_directories: req.include_directories,
                    limit,
                    cancel_flag,
                    progress_sink: sink,
                })
                .await?
            } else {
                state
                    .filesystem_service
                    .search_file_names_with_progress(
                        &self.root,
                        &req.pattern,
                        options,
                        cancel_flag,
                        sink,
                    )
                    .await
                    .map_err(|e| e.to_string())?
            };
            return Ok((outcome, None));
        }
        let (outcome, metadata) = if let Some(id) = &self.connection_id {
            let result = search_remote_workspace_contents(RemoteContentSearch {
                connection_id: id.clone(),
                root_path: self.root.clone(),
                pattern: req.pattern.clone(),
                case_sensitive: req.case_sensitive,
                use_regex: req.use_regex,
                whole_word: req.whole_word,
                limit,
                cancel_flag,
            })
            .await?;
            (result, None)
        } else if let Some(result) = try_workspace_content_search(
            state,
            &self.root,
            &req.pattern,
            req.case_sensitive,
            req.use_regex,
            req.whole_word,
            limit,
        )
        .await
        {
            let result = result?;
            let metadata = search_metadata_from_content_result(&result);
            (result.outcome, Some(metadata))
        } else {
            return state
                .filesystem_service
                .search_file_contents_with_progress(
                    &self.root,
                    &req.pattern,
                    options,
                    cancel_flag,
                    sink,
                )
                .await
                .map(|outcome| (outcome, None))
                .map_err(|e| e.to_string());
        };
        if let Some(sink) = sink {
            for group in group_search_results(outcome.results.clone()) {
                if self.registration.flag.load(Ordering::Relaxed) {
                    break;
                }
                sink.report(group);
            }
            sink.flush();
        }
        Ok((outcome, metadata))
    }
}

pub(crate) async fn search_files(state: &PeerHostState, args: &Value) -> Result<Value, String> {
    let search = Search::prepare(state, args, None).await?;
    let mut results = search
        .run(state, false, search.limit, None)
        .await?
        .0
        .results;
    if search.request.search_content
        && results.len() < search.limit
        && !search.registration.flag.load(Ordering::Relaxed)
    {
        let remaining = search.limit - results.len();
        results.extend(search.run(state, true, remaining, None).await?.0.results);
    }
    Ok(json!(serialize_search_results(results)))
}

pub(crate) async fn search(
    state: &PeerHostState,
    args: &Value,
    content: bool,
) -> Result<Value, String> {
    let search = Search::prepare(state, args, Some(content)).await?;
    let (outcome, meta) = search.run(state, content, search.limit, None).await?;
    Ok(serialize_search_response(outcome, search.limit, meta))
}

pub(super) async fn start_stream(
    command: &str,
    args: &Value,
    state: &PeerHostState,
) -> Result<Value, String> {
    use crate::peer_host::fanout::publish_host_event;
    let content = command == "start_search_file_contents_stream";
    let kind = if content { "content" } else { "filenames" };
    let search = Search::prepare(state, args, Some(content)).await?;
    let id = search.registration.id.clone();
    let limit = search.limit;
    let response = json!({"searchId":id, "limit":limit});
    let progress_id = id.clone();
    let flag = search.registration.flag.clone();
    let sink = Arc::new(BatchedFileSearchProgressSink::new(
        32,
        std::time::Duration::from_millis(40),
        move |results| {
            if !flag.load(Ordering::Relaxed) {
                publish_host_event(
                    "file-search://progress",
                    &json!({
                        "searchId":progress_id,"searchKind":kind,"results":serialize_search_result_groups(results),
                    }),
                );
            }
        },
    ));
    let state = state.clone();
    tokio::spawn(async move {
        let result = search.run(&state, content, limit, Some(sink)).await;
        if search.registration.flag.load(Ordering::Relaxed) {
            return;
        }
        match result {
            Ok((outcome, meta)) => {
                let mut event = json!({"searchId":id,"searchKind":kind,"limit":limit,"truncated":outcome.truncated,"totalResults":count_search_result_groups(&outcome.results)});
                if let Some(meta) = meta {
                    event["searchMetadata"] = json!(meta);
                }
                publish_host_event("file-search://complete", &event);
            }
            Err(error) => publish_host_event(
                "file-search://error",
                &json!({"searchId":id,"searchKind":kind,"error":error}),
            ),
        }
    });
    Ok(response)
}

pub(crate) fn cancel_search(state: &PeerHostState, args: &Value) -> Result<Value, String> {
    let request: CancelSearchRequest = serde_json::from_value(request_value(args).clone())
        .map_err(|error| format!("Invalid cancel_search request: {error}"))?;
    let cancelled = state
        .active_searches
        .lock()
        .ok()
        .and_then(|mut searches| searches.remove(&request.search_id))
        .map(|flag| {
            flag.store(true, Ordering::Relaxed);
            true
        })
        .unwrap_or(false);
    Ok(json!(cancelled))
}

pub(crate) async fn search_get_repo_status(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request: SearchRepoIndexRequest = serde_json::from_value(request_value(args).clone())
        .map_err(|error| format!("Invalid search_get_repo_status request: {error}"))?;
    let workspace = require_workspace_search(state, &request).await?;
    let result = if workspace.workspace_kind == WorkspaceKind::Remote {
        remote_workspace_search_service_for_workspace(&workspace.id)
            .await?
            .get_index_status(&workspace.root_path.to_string_lossy())
            .await
    } else {
        state
            .workspace_search_service
            .local_index_status(
                &workspace.root_path,
                &state.workspace_service,
                request.include_storage,
            )
            .await
    };
    result
        .map(|status| serde_json::to_value(status).unwrap_or_else(|_| json!({})))
        .map_err(repo_status_error_message)
}

pub(crate) async fn search_clear_index(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request: SearchRepoIndexRequest = serde_json::from_value(request_value(args).clone())
        .map_err(|error| format!("Invalid search_clear_index request: {error}"))?;
    let id = request
        .workspace_id
        .as_deref()
        .ok_or("A workspace ID is required")?;
    let workspace = state
        .workspace_service
        .require_workspace(id)
        .await
        .map_err(|e| e.to_string())?;
    if workspace.workspace_kind == WorkspaceKind::Remote {
        return Err("Clearing a remote workspace index is unsupported".into());
    }
    state
        .workspace_search_service
        .remove_workspace_index(&workspace.root_path)
        .await?;
    Ok(Value::Null)
}

pub(crate) async fn search_build_index(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request: SearchRepoIndexRequest = serde_json::from_value(request_value(args).clone())
        .map_err(|error| format!("Invalid search_build_index request: {error}"))?;
    let workspace = require_workspace_search(state, &request).await?;
    let result = if workspace.workspace_kind == WorkspaceKind::Remote {
        remote_workspace_search_service_for_workspace(&workspace.id)
            .await?
            .build_index(&workspace.root_path.to_string_lossy())
            .await
    } else {
        state
            .workspace_search_service
            .build_index(&workspace.root_path)
            .await
            .map_err(|error| error.to_string())
    };
    result
        .map(|task| serde_json::to_value(task).unwrap_or_else(|_| json!({})))
        .map_err(|error| format!("Failed to build workspace index: {error}"))
}

pub(crate) async fn search_rebuild_index(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request: SearchRepoIndexRequest = serde_json::from_value(request_value(args).clone())
        .map_err(|error| format!("Invalid search_rebuild_index request: {error}"))?;
    let workspace = require_workspace_search(state, &request).await?;
    let result = if workspace.workspace_kind == WorkspaceKind::Remote {
        remote_workspace_search_service_for_workspace(&workspace.id)
            .await?
            .rebuild_index(&workspace.root_path.to_string_lossy())
            .await
    } else {
        state
            .workspace_search_service
            .rebuild_index(&workspace.root_path)
            .await
            .map_err(|error| error.to_string())
    };
    result
        .map(|task| serde_json::to_value(task).unwrap_or_else(|_| json!({})))
        .map_err(|error| format!("Failed to rebuild workspace index: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use openbitfun_core::service::workspace::WorkspaceInfoRuntimeExt;

    #[test]
    fn a_replaced_search_cannot_unregister_the_new_request() {
        let active = ActiveSearches::default();
        let old = SearchRegistration::new(&active, "search".into());
        let new = SearchRegistration::new(&active, "search".into());
        assert!(old.flag.load(Ordering::Relaxed));
        drop(old);
        assert!(Arc::ptr_eq(&active.lock().unwrap()["search"], &new.flag));
        drop(new);
        assert!(active.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn remote_search_refuses_missing_connection_without_local_fallback() {
        let temp = tempfile::tempdir().unwrap();
        let mut remote =
            WorkspaceInfo::new_without_worktree(temp.path().to_path_buf(), Default::default())
                .await
                .unwrap();
        remote.workspace_kind = WorkspaceKind::Remote;
        assert!(remote.filesystem_connection_id().is_err());
    }

    #[tokio::test]
    async fn local_filename_and_content_search_return_matching_paths() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("project");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("src/hello.rs"), "pub fn needle_token() {}\n").unwrap();

        let fs = openbitfun_core::service::filesystem::FileSystemService::default();
        let names = fs
            .search_file_names(
                &root.to_string_lossy(),
                "hello",
                FileSearchOptions {
                    include_content: false,
                    include_directories: true,
                    case_sensitive: false,
                    use_regex: false,
                    whole_word: false,
                    max_results: Some(20),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(names.results.len(), 1);
        assert!(names.results[0].path.ends_with("hello.rs"));

        let contents = fs
            .search_file_contents(
                &root.to_string_lossy(),
                "needle_token",
                FileSearchOptions {
                    include_content: true,
                    include_directories: false,
                    case_sensitive: false,
                    use_regex: false,
                    whole_word: false,
                    max_results: Some(20),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(contents.results.len(), 1);
        assert_eq!(contents.results[0].line_number, Some(1));
    }
}

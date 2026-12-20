use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};

use super::{
    auto_index, index_budget, ContentSearchRequest, ContentSearchResult, GlobSearchRequest,
    GlobSearchResult, IndexTaskHandle, WorkspaceIndexStatus, WorkspaceSearchService,
};

pub const WORKSPACE_SEARCH_STDIO_COMMAND: &str = "workspace-search-stdio-v1";
const MAX_REQUEST_BYTES: usize = 256 * 1024;
// WorkspaceShell::exec_with_stdin captures at most 1 MiB per stream.
const MAX_RESPONSE_BYTES: usize = 1024 * 1024;

#[derive(Deserialize, Serialize)]
#[serde(tag = "operation", content = "request", rename_all = "snake_case")]
pub(crate) enum Request {
    Status,
    Build,
    Rebuild,
    Content(ContentSearchRequest),
    Glob(GlobSearchRequest),
}

#[derive(Deserialize, Serialize)]
#[serde(
    tag = "workspace_search_v1",
    content = "result",
    rename_all = "snake_case"
)]
pub(crate) enum Response {
    Status(Box<WorkspaceIndexStatus>),
    Index(Box<IndexTaskHandle>),
    Content(Box<ContentSearchResult>),
    Glob(Box<GlobSearchResult>),
    Unsupported(String),
    Error(String),
}

/// Execute one indexed-search request within the CLI process's working tree.
/// The request never selects a repository outside the working directory.
pub async fn serve_workspace_search_stdio(
    mut input: impl Read,
    mut output: impl Write,
) -> Result<(), String> {
    let root = std::env::current_dir().map_err(|error| error.to_string())?;
    serve_workspace_search_in(&root, &mut input, &mut output).await
}

pub(crate) async fn serve_workspace_search_in(
    root: &Path,
    mut input: impl Read,
    mut output: impl Write,
) -> Result<(), String> {
    let mut payload = Vec::new();
    input
        .by_ref()
        .take((MAX_REQUEST_BYTES + 1) as u64)
        .read_to_end(&mut payload)
        .map_err(|error| error.to_string())?;
    let response = if payload.len() > MAX_REQUEST_BYTES {
        Response::Error("Workspace search request is too large".into())
    } else {
        match serde_json::from_slice(&payload) {
            Ok(request) => execute(root.to_path_buf(), request).await,
            Err(error) => Response::Error(format!("Invalid workspace search request: {error}")),
        }
    };
    let mut payload = serde_json::to_vec(&response).map_err(|error| error.to_string())?;
    if payload.len() > MAX_RESPONSE_BYTES {
        payload = serde_json::to_vec(&Response::Error(
            "Remote indexed search response exceeds 1 MiB; narrow the query or lower the result limit".into(),
        )).map_err(|error| error.to_string())?;
    }
    output
        .write_all(&payload)
        .and_then(|()| output.flush())
        .map_err(|error| error.to_string())
}

fn storage_root(root: &Path) -> PathBuf {
    index_budget::storage_root(root).with_file_name("remote-flashgrep-index")
}

async fn execute(cwd: PathBuf, request: Request) -> Response {
    let root = match tokio::task::spawn_blocking(move || {
        let cwd = dunce::canonicalize(cwd).map_err(|error| error.to_string())?;
        let root = auto_index::git_worktree_root(&cwd)?;
        if root != cwd {
            return Err(
                "Indexed search requires the remote workspace to open at its Git worktree root"
                    .into(),
            );
        }
        Ok(root)
    })
    .await
    {
        Ok(Ok(root)) => root,
        Ok(Err(error)) => return Response::Unsupported(error),
        Err(error) => return Response::Error(error.to_string()),
    };

    // Each invocation uses its own process. Keep one Flashgrep writer for the
    // persisted remote cache, including while the overlay is being closed.
    let lock_root = storage_root(&root);
    let lock = tokio::task::spawn_blocking(move || {
        fs::create_dir_all(&lock_root)?;
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(lock_root.join("worker.lock"))?;
        file.lock()?;
        Ok::<_, std::io::Error>(file)
    })
    .await;
    let _lock = match lock {
        Ok(Ok(lock)) => lock,
        Ok(Err(error)) => {
            return Response::Error(format!("Cannot lock the remote search index: {error}"))
        }
        Err(error) => return Response::Error(error.to_string()),
    };
    let service = WorkspaceSearchService::for_remote_worker(storage_root);
    let result = execute_request(&service, &root, request).await;
    service.shutdown().await;
    result.unwrap_or_else(Response::Error)
}

async fn execute_request(
    service: &WorkspaceSearchService,
    root: &Path,
    request: Request,
) -> Result<Response, String> {
    match request {
        Request::Status => service
            .get_index_status(root)
            .await
            .map(|status| Response::Status(Box::new(status))),
        Request::Build | Request::Rebuild => {
            let task = match request {
                Request::Build => service.build_index(root).await?,
                _ => service.rebuild_index(root).await?,
            };
            service
                .finish_index_task(root, task)
                .await
                .map(|task| Response::Index(Box::new(task)))
        }
        Request::Content(mut request) => {
            request.repo_root = root.to_path_buf();
            request.max_results = Some(request.max_results.unwrap_or(2000).clamp(1, 2000));
            let status = service.get_index_status(root).await?;
            if status.repo_status.snapshot_key.is_none() {
                service.auto_index_repo(root).await?;
            } else {
                service.refresh_remote_snapshot(root).await?;
            }
            service
                .search_content(request)
                .await
                .map(|result| Response::Content(Box::new(result)))
        }
        Request::Glob(mut request) => {
            request.repo_root = root.to_path_buf();
            request.limit = request.limit.min(2000);
            if service
                .get_index_status(root)
                .await?
                .repo_status
                .snapshot_key
                .is_some()
            {
                service.refresh_remote_snapshot(root).await?;
            }
            service
                .glob(request)
                .await
                .map(|result| Response::Glob(Box::new(result)))
        }
    }
}

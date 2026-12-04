use std::{fmt, sync::Arc};

use async_trait::async_trait;
use flashgrep::{
    daemon::{
        protocol::{GlobParams, OpenRepoParams, RepoRef, Request, Response, SearchParams, TaskRef},
        EmbeddedSearch,
    },
    AppError, Result,
};
use tokio::{sync::RwLock, task};

use super::{
    repo_session::FlashgrepRepoSession,
    types::{
        GlobOutcome, GlobRequest, GroupedLineMatchOutcome, RepoStatus, SearchOutcome,
        SearchRequest, TaskStatus,
    },
};

#[derive(Clone, Default)]
pub(crate) struct EmbeddedClient {
    backend: Arc<RwLock<Backend>>,
}

#[derive(Default)]
struct Backend {
    search: EmbeddedSearch,
    generation: u64,
    shut_down: bool,
}

#[derive(Clone)]
pub(crate) struct RepoSession {
    repo_id: String,
    generation: u64,
    client: EmbeddedClient,
}

impl fmt::Debug for RepoSession {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RepoSession")
            .field("repo_id", &self.repo_id)
            .field("generation", &self.generation)
            .finish_non_exhaustive()
    }
}

impl EmbeddedClient {
    pub(crate) async fn open_repo(&self, params: OpenRepoParams) -> Result<RepoSession> {
        let (generation, response) = self.request(None, Request::OpenRepo { params }).await?;
        match response {
            Response::RepoOpened { repo_id, .. } => Ok(RepoSession {
                repo_id,
                generation,
                client: self.clone(),
            }),
            other => unexpected_response("open_repo", other),
        }
    }

    pub(crate) async fn stop(&self, shut_down: bool) -> Result<()> {
        let mut backend = self.backend.clone().write_owned().await;
        task::spawn_blocking(move || {
            backend.generation += 1;
            backend.shut_down |= shut_down;
            backend.search.shutdown();
        })
        .await
        .map_err(worker_error)
    }

    async fn request(
        &self,
        expected_generation: Option<u64>,
        request: Request,
    ) -> Result<(u64, Response)> {
        let backend = self.backend.clone().read_owned().await;
        if backend.shut_down {
            return Err(AppError::Protocol("workspace search has shut down".into()));
        }
        if expected_generation.is_some_and(|generation| generation != backend.generation) {
            return Err(AppError::Protocol(
                "workspace search session has expired".into(),
            ));
        }
        task::spawn_blocking(move || backend.request(request))
            .await
            .map_err(worker_error)?
    }
}

impl Backend {
    fn request(&self, request: Request) -> Result<(u64, Response)> {
        Ok((self.generation, self.search.request(request)?))
    }
}

fn worker_error(error: task::JoinError) -> AppError {
    AppError::Protocol(format!("workspace search worker failed: {error}"))
}

fn unexpected_response<T>(method: &str, response: Response) -> Result<T> {
    Err(AppError::Protocol(format!(
        "unexpected response to {method}: {response:?}"
    )))
}

impl RepoSession {
    pub(crate) async fn status(&self) -> Result<RepoStatus> {
        self.send_repo_request(
            Request::GetRepoStatus {
                params: self.repo_ref(),
            },
            |response| match response {
                Response::RepoStatus { status } => Ok(status),
                other => unexpected_response("get_repo_status", other),
            },
        )
        .await
    }

    pub(crate) async fn refresh(&self) -> Result<()> {
        self.send_repo_request(
            Request::RefreshRepo {
                params: flashgrep::daemon::protocol::RefreshRepoParams {
                    repo_id: self.repo_id.clone(),
                    force: true,
                },
            },
            |response| match response {
                Response::RepoStatus { .. } => Ok(()),
                other => unexpected_response("refresh_repo", other),
            },
        )
        .await
    }

    pub(crate) async fn search(&self, request: SearchRequest) -> Result<SearchOutcome> {
        self.send_repo_request(
            Request::Search {
                params: SearchParams {
                    repo_id: self.repo_id.clone(),
                    query: request.query,
                    scope: request.scope,
                },
            },
            |response| match response {
                Response::SearchCompleted {
                    backend,
                    status,
                    results,
                    ..
                } => Ok(SearchOutcome {
                    backend,
                    status,
                    results,
                }),
                other => unexpected_response("search", other),
            },
        )
        .await
    }

    /// Runs a line-match search that returns matches grouped per file.
    ///
    /// Preferred over `search` for content output: the caller has to open every
    /// matched file to hydrate line text, and grouping guarantees one open per
    /// file. The response still carries `backend` and `status`, unlike
    /// `search/line_matches_compact`, so callers can keep reporting which
    /// backend served the query.
    pub(crate) async fn search_grouped_line_matches(
        &self,
        request: SearchRequest,
    ) -> Result<GroupedLineMatchOutcome> {
        self.send_repo_request(
            Request::SearchGroupedLineMatches {
                params: SearchParams {
                    repo_id: self.repo_id.clone(),
                    query: request.query,
                    scope: request.scope,
                },
            },
            |response| match response {
                Response::SearchGroupedLineMatchesCompleted {
                    backend,
                    status,
                    results,
                    ..
                } => Ok(GroupedLineMatchOutcome {
                    backend,
                    status,
                    results,
                }),
                other => unexpected_response("search/grouped_line_matches", other),
            },
        )
        .await
    }

    pub(crate) async fn glob(&self, request: GlobRequest) -> Result<GlobOutcome> {
        self.send_repo_request(
            Request::Glob {
                params: GlobParams {
                    repo_id: self.repo_id.clone(),
                    scope: request.scope,
                },
            },
            |response| match response {
                Response::GlobCompleted { status, paths, .. } => Ok(GlobOutcome { status, paths }),
                other => unexpected_response("glob", other),
            },
        )
        .await
    }

    pub(crate) async fn index_build(&self) -> Result<TaskStatus> {
        self.send_repo_request(
            Request::BaseSnapshotBuild {
                params: self.repo_ref(),
            },
            |response| match response {
                Response::TaskStarted { task } => Ok(task),
                other => unexpected_response("base_snapshot/build", other),
            },
        )
        .await
    }

    pub(crate) async fn index_rebuild(&self) -> Result<TaskStatus> {
        self.send_repo_request(
            Request::BaseSnapshotRebuild {
                params: self.repo_ref(),
            },
            |response| match response {
                Response::TaskStarted { task } => Ok(task),
                other => unexpected_response("base_snapshot/rebuild", other),
            },
        )
        .await
    }

    pub(crate) async fn task_status(&self, task_id: impl Into<String>) -> Result<TaskStatus> {
        self.send_repo_request(
            Request::TaskStatus {
                params: TaskRef {
                    task_id: task_id.into(),
                },
            },
            |response| match response {
                Response::TaskStatus { task } => Ok(task),
                other => unexpected_response("task/status", other),
            },
        )
        .await
    }

    pub(crate) async fn close(&self) -> Result<()> {
        self.send_repo_request(
            Request::CloseRepo {
                params: self.repo_ref(),
            },
            |response| match response {
                Response::RepoClosed { .. } => Ok(()),
                other => unexpected_response("close_repo", other),
            },
        )
        .await
    }

    fn repo_ref(&self) -> RepoRef {
        RepoRef {
            repo_id: self.repo_id.clone(),
        }
    }

    async fn send_repo_request<T>(
        &self,
        request: Request,
        decode: impl FnOnce(Response) -> Result<T>,
    ) -> Result<T> {
        decode(self.client.request(Some(self.generation), request).await?.1)
    }
}

#[async_trait]
impl FlashgrepRepoSession for RepoSession {
    async fn status(&self) -> Result<RepoStatus> {
        RepoSession::status(self).await
    }

    async fn task_status(&self, task_id: String) -> Result<TaskStatus> {
        RepoSession::task_status(self, task_id).await
    }

    async fn build_index(&self) -> Result<TaskStatus> {
        RepoSession::index_build(self).await
    }

    async fn rebuild_index(&self) -> Result<TaskStatus> {
        RepoSession::index_rebuild(self).await
    }

    async fn search(&self, request: SearchRequest) -> Result<SearchOutcome> {
        RepoSession::search(self, request).await
    }

    async fn glob(&self, request: GlobRequest) -> Result<GlobOutcome> {
        RepoSession::glob(self, request).await
    }

    async fn close(&self) -> Result<()> {
        RepoSession::close(self).await
    }
}

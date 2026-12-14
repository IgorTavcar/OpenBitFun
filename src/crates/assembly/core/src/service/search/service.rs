use crate::service::bootstrap::ensure_project_gitignore;
use crate::service::config::{get_global_config_service, types::WorkspaceConfig};
use crate::service::workspace::{WorkspaceKind, WorkspaceService};
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use async_trait::async_trait;
use openbitfun_services_integrations::workspace_search as owner;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex as StdMutex, Weak};

static GLOBAL_WORKSPACE_SEARCH_SERVICE: LazyLock<StdMutex<Weak<WorkspaceSearchService>>> =
    LazyLock::new(|| StdMutex::new(Weak::new()));

pub struct WorkspaceSearchService {
    inner: Arc<owner::WorkspaceSearchService>,
}

impl WorkspaceSearchService {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(owner::WorkspaceSearchService::new_with_hooks(Arc::new(
                CoreWorkspaceSearchRuntimeHooks,
            ))),
        }
    }

    pub async fn open_repo(
        &self,
        repo_root: impl AsRef<Path>,
    ) -> OpenBitFunResult<owner::WorkspaceIndexStatus> {
        self.inner
            .open_repo(repo_root)
            .await
            .map_err(map_workspace_search_error)
    }

    pub async fn get_index_status(
        &self,
        repo_root: impl AsRef<Path>,
    ) -> OpenBitFunResult<owner::WorkspaceIndexStatus> {
        self.inner
            .get_index_status(repo_root)
            .await
            .map_err(map_workspace_search_error)
    }

    pub async fn build_index(
        &self,
        repo_root: impl AsRef<Path>,
    ) -> OpenBitFunResult<owner::IndexTaskHandle> {
        self.inner
            .build_index(repo_root)
            .await
            .map_err(map_workspace_search_error)
    }

    pub async fn rebuild_index(
        &self,
        repo_root: impl AsRef<Path>,
    ) -> OpenBitFunResult<owner::IndexTaskHandle> {
        self.inner
            .rebuild_index(repo_root)
            .await
            .map_err(map_workspace_search_error)
    }

    pub async fn search_content(
        &self,
        request: owner::ContentSearchRequest,
    ) -> OpenBitFunResult<owner::ContentSearchResult> {
        self.inner
            .search_content(request)
            .await
            .map_err(map_workspace_search_error)
    }

    pub async fn glob(
        &self,
        request: owner::GlobSearchRequest,
    ) -> OpenBitFunResult<owner::GlobSearchResult> {
        self.inner
            .glob(request)
            .await
            .map_err(map_workspace_search_error)
    }

    pub fn schedule_repo_release(self: &Arc<Self>, repo_root: impl AsRef<Path>) {
        self.inner.schedule_repo_release(repo_root);
    }

    pub async fn schedule_auto_index(
        self: &Arc<Self>,
        repo_root: impl AsRef<Path>,
        priority: owner::WorkspaceSearchAutoIndexPriority,
    ) {
        self.inner.schedule_auto_index(repo_root, priority).await;
    }

    pub async fn enforce_index_disk_budget(
        &self,
        workspace_roots: Vec<PathBuf>,
        protected_roots: Vec<PathBuf>,
    ) {
        self.inner
            .enforce_index_disk_budget(workspace_roots, protected_roots)
            .await;
    }

    pub async fn local_index_status(
        &self,
        root: &Path,
        workspaces: &WorkspaceService,
        include_storage: bool,
    ) -> Result<owner::WorkspaceIndexStatus, String> {
        let mut status = self.inner.get_index_status(root).await?;
        if include_storage {
            let roots = workspaces
                .list_workspace_infos()
                .await
                .into_iter()
                .filter(|workspace| workspace.workspace_kind != WorkspaceKind::Remote)
                .map(|workspace| workspace.root_path)
                .collect();
            status.storage = Some(self.inner.index_usage(root, roots).await?);
        }
        Ok(status)
    }

    pub async fn remove_workspace_index(&self, repo_root: impl AsRef<Path>) -> Result<(), String> {
        self.inner.remove_workspace_index(repo_root).await
    }

    pub async fn shutdown(&self) {
        self.inner.shutdown().await;
    }

    pub async fn stop(&self) {
        self.inner.stop().await;
    }

    pub fn shutdown_blocking(self: &Arc<Self>) {
        self.inner.shutdown_blocking();
    }
}

impl Default for WorkspaceSearchService {
    fn default() -> Self {
        Self::new()
    }
}

struct CoreWorkspaceSearchRuntimeHooks;

#[async_trait]
impl owner::WorkspaceSearchRuntimeHooks for CoreWorkspaceSearchRuntimeHooks {
    async fn repo_config(&self) -> owner::WorkspaceSearchRepoConfig {
        let max_file_size = match get_global_config_service().await {
            Ok(config_service) => match config_service
                .get_config::<WorkspaceConfig>(Some("workspace"))
                .await
            {
                Ok(workspace_config) => workspace_config.max_file_size,
                Err(error) => {
                    log::warn!(
                        "Failed to read workspace config for flashgrep repo open, using default max_file_size: {}",
                        error
                    );
                    WorkspaceConfig::default().max_file_size
                }
            },
            Err(error) => {
                log::warn!(
                    "Global config service unavailable for flashgrep repo open, using default max_file_size: {}",
                    error
                );
                WorkspaceConfig::default().max_file_size
            }
        };

        owner::WorkspaceSearchRepoConfig { max_file_size }
    }

    async fn index_budget_bytes(&self) -> u64 {
        let gib = match get_global_config_service().await {
            Ok(config) => config
                .get_config::<u32>(Some("app.ai_experience.workspace_search_budget_gib"))
                .await
                .ok()
                .filter(|value| *value > 0),
            Err(_) => None,
        };
        u64::from(gib.unwrap_or_else(|| {
            crate::service::config::types::AIExperienceConfig::default()
                .workspace_search_budget_gib
                .get()
        })) << 30
    }

    async fn ensure_workspace_ready(&self, repo_root: &Path) -> owner::WorkspaceSearchResult<()> {
        ensure_project_gitignore(repo_root)
            .await
            .map(|_| ())
            .map_err(|error| error.to_string())
    }
}

pub fn set_global_workspace_search_service(service: Arc<WorkspaceSearchService>) {
    let mut global = match GLOBAL_WORKSPACE_SEARCH_SERVICE.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    *global = Arc::downgrade(&service);
}

pub fn get_global_workspace_search_service() -> Option<Arc<WorkspaceSearchService>> {
    let global = match GLOBAL_WORKSPACE_SEARCH_SERVICE.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    global.upgrade()
}

pub async fn workspace_search_feature_enabled() -> bool {
    match get_global_config_service().await {
        Ok(config_service) => config_service
            .get_config::<bool>(Some("app.ai_experience.enable_workspace_search"))
            .await
            .unwrap_or(false),
        Err(_) => false,
    }
}

pub async fn workspace_search_runtime_available() -> bool {
    workspace_search_feature_enabled().await
}

fn map_workspace_search_error(error: String) -> OpenBitFunError {
    OpenBitFunError::service(error)
}

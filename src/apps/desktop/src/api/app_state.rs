//! Application state management

use crate::api::workspace_activation::{
    spawn_restored_workspace_auto_index, spawn_workspace_background_warmup,
};
use openbitfun_core::agentic::side_question::SideQuestionRuntime;
use openbitfun_core::agentic::{agents, tools};
use openbitfun_core::infrastructure::ai::{AIClient, AIClientFactory};
use openbitfun_core::miniapp::{
    initialize_global_miniapp_manager, seed_builtin_miniapps, JsWorkerPool, MiniAppManager,
};
use openbitfun_core::service::remote_ssh::{
    global_port_forward_manager, init_remote_workspace_manager, PortForwardManager,
    RemoteFileService, RemoteTerminalManager, SSHConnectionManager,
};
use openbitfun_core::service::{config, filesystem, mcp, search, token_usage, workspace};
use openbitfun_core::util::errors::*;
use openbitfun_services_integrations::speech::SpeechService;

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use thiserror::Error;
use tokio::sync::RwLock;

/// Errors that can occur when accessing SSH remote services
#[derive(Error, Debug)]
pub enum SSHServiceError {
    #[error("SSH manager not initialized")]
    ManagerNotInitialized,
    #[error("Remote file service not initialized")]
    FileServiceNotInitialized,
    #[error("Remote terminal manager not initialized")]
    TerminalManagerNotInitialized,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HealthStatus {
    pub status: String,
    pub message: String,
    pub services: HashMap<String, bool>,
    pub uptime_seconds: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppStatistics {
    pub sessions_created: u64,
    pub messages_processed: u64,
    pub tools_executed: u64,
    pub uptime_seconds: u64,
}

pub use openbitfun_core::service::remote_ssh::RemoteWorkspace;

pub struct AppState {
    pub ai_client: Arc<RwLock<Option<AIClient>>>,
    pub ai_client_factory: Arc<AIClientFactory>,
    pub side_question_runtime: Arc<SideQuestionRuntime>,
    pub tool_registry: Arc<Vec<Arc<dyn tools::framework::Tool>>>,
    pub workspace_service: Arc<workspace::WorkspaceService>,
    pub workspace_identity_watch_service: Arc<workspace::WorkspaceIdentityWatchService>,
    pub workspace_id: Arc<RwLock<Option<String>>>,
    pub config_service: Arc<config::ConfigService>,
    pub filesystem_service: Arc<filesystem::FileSystemService>,
    pub workspace_search_service: Arc<search::WorkspaceSearchService>,
    pub speech_service: Arc<SpeechService>,
    pub agent_registry: Arc<agents::AgentRegistry>,
    pub mcp_service: Option<Arc<mcp::MCPService>>,
    pub acp_client_service: Option<Arc<openbitfun_acp::AcpClientService>>,
    pub token_usage_service: Arc<token_usage::TokenUsageService>,
    pub miniapp_manager: Arc<MiniAppManager>,
    pub js_worker_pool: Option<Arc<JsWorkerPool>>,
    pub statistics: Arc<RwLock<AppStatistics>>,
    pub start_time: std::time::Instant,
    // SSH Remote connection state
    pub ssh_manager: Arc<RwLock<Option<SSHConnectionManager>>>,
    pub remote_file_service: Arc<RwLock<Option<RemoteFileService>>>,
    pub remote_terminal_manager: Arc<RwLock<Option<RemoteTerminalManager>>>,
    /// Local (`-L`) port forwards. Unlike the services above this needs no
    /// `Option`: it is useful before any connection exists, and its own entry
    /// points report a missing SSH manager.
    pub port_forward_manager: PortForwardManager,
    pub remote_workspace: Arc<RwLock<Option<RemoteWorkspace>>>,
    pub active_searches: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    /// Cancellation flags for active file transfers (download/upload), keyed by transfer_id.
    pub active_transfers: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
}

impl AppState {
    pub async fn new_async(
        token_usage_service: Arc<token_usage::TokenUsageService>,
    ) -> OpenBitFunResult<Self> {
        let start_time = std::time::Instant::now();

        let config_service = config::get_global_config_service().await.map_err(|e| {
            OpenBitFunError::config(format!("Failed to get global config service: {}", e))
        })?;

        let ai_client = Arc::new(RwLock::new(None));
        let ai_client_factory = AIClientFactory::get_global().await.map_err(|e| {
            OpenBitFunError::service(format!("Failed to get global AIClientFactory: {}", e))
        })?;
        let side_question_runtime = Arc::new(SideQuestionRuntime::new());

        let tool_registry = {
            let registry = tools::registry::get_global_tool_registry();
            let lock = registry.read().await;
            Arc::new(lock.get_all_tools())
        };

        let workspace_service = Arc::new(workspace::WorkspaceService::new().await?);
        let workspace_identity_watch_service = Arc::new(
            workspace::WorkspaceIdentityWatchService::new(workspace_service.clone()),
        );
        workspace::set_global_workspace_service(workspace_service.clone());
        let filesystem_service = Arc::new(filesystem::FileSystemServiceFactory::create_default());
        let workspace_search_service = Arc::new(search::WorkspaceSearchService::new());
        search::set_global_workspace_search_service(workspace_search_service.clone());

        let agent_registry = agents::get_agent_registry();

        let mcp_service = match mcp::MCPService::new(config_service.clone()) {
            Ok(service) => {
                log::info!("MCP service initialized successfully");
                let service = Arc::new(service);
                mcp::set_global_mcp_service(service.clone());
                Some(service)
            }
            Err(e) => {
                log::warn!("Failed to initialize MCP service: {}", e);
                None
            }
        };
        let path_manager = workspace_service.path_manager().clone();
        let acp_client_service = Some(
            openbitfun_acp::AcpClientService::new(config_service.clone(), path_manager.clone())
                .map_err(|e| {
                    OpenBitFunError::service(format!(
                        "Failed to initialize ACP client service: {}",
                        e
                    ))
                })?,
        );
        if let Some(acp_service) = acp_client_service.as_ref() {
            let weak_acp = Arc::downgrade(acp_service);
            openbitfun_core::product_runtime::register_external_session_execution_probe(Arc::new(
                move |session_id| {
                    weak_acp
                        .upgrade()
                        .and_then(|service| service.running_turn_id(session_id))
                },
            ));
        }

        openbitfun_core::product_runtime::register_whiteboard_runtime_provider(Arc::new(|| {
            let mermaid = crate::backend_protocol::ws::read_bundled_vendor_asset(
                "assets/vendor/mermaid-11.17.2/mermaid.min.js",
            )?;
            let whiteboard = crate::backend_protocol::ws::read_bundled_vendor_asset(
                "assets/vendor/session-whiteboard.js",
            )?;
            Ok(openbitfun_core::product_runtime::combine_whiteboard_runtime(&mermaid, &whiteboard))
        }));

        let miniapp_manager = Arc::new(MiniAppManager::new(path_manager.clone()));
        initialize_global_miniapp_manager(miniapp_manager.clone());
        match miniapp_manager.mark_stale_drafts_for_cleanup().await {
            Ok(cleanup_targets) if !cleanup_targets.is_empty() => {
                let cleanup_manager = miniapp_manager.clone();
                tokio::spawn(async move {
                    if let Err(e) = cleanup_manager.cleanup_marked_drafts(cleanup_targets).await {
                        log::warn!("Failed to clean marked miniapp drafts: {}", e);
                    }
                });
            }
            Ok(_) => {}
            Err(e) => {
                log::warn!("Failed to mark stale miniapp drafts for cleanup: {}", e);
            }
        }
        if let Err(e) = seed_builtin_miniapps(&miniapp_manager).await {
            log::warn!("Failed to seed built-in miniapps: {}", e);
        }

        let worker_host_path = match resolve_worker_host_path() {
            Some(p) => {
                log::info!("Resolved worker_host.js at: {}", p.display());
                p
            }
            None => {
                log::warn!(
                    "worker_host.js not found in any candidate location; \
                     MiniApp Workers will not start"
                );
                std::path::PathBuf::from("worker_host.js")
            }
        };
        let speech_service = Arc::new(SpeechService::new());
        let js_worker_pool = JsWorkerPool::new(path_manager, worker_host_path)
            .ok()
            .map(Arc::new);
        if js_worker_pool.is_none() {
            log::warn!("JsWorkerPool not initialized (missing worker_host.js or no Bun/Node)");
        }

        let statistics = Arc::new(RwLock::new(AppStatistics {
            sessions_created: 0,
            messages_processed: 0,
            tools_executed: 0,
            uptime_seconds: 0,
        }));

        let initial_workspace = workspace_service.get_current_workspace().await;
        let mut restored_workspaces = workspace_service.get_opened_workspaces().await;
        if let Some(initial_workspace) = initial_workspace.as_ref() {
            if !restored_workspaces
                .iter()
                .any(|workspace| workspace.id == initial_workspace.id)
            {
                restored_workspaces.push(initial_workspace.clone());
            }
        }
        let initial_workspace_id = initial_workspace
            .as_ref()
            .map(|workspace| workspace.id.clone());
        let mut index_budget_roots = workspace_service
            .get_recent_workspaces()
            .await
            .into_iter()
            .filter(|workspace| workspace.workspace_kind != workspace::WorkspaceKind::Remote)
            .map(|workspace| workspace.root_path)
            .collect::<Vec<_>>();
        let mut known_index_roots = index_budget_roots.iter().cloned().collect::<HashSet<_>>();
        for workspace in workspace_service.list_workspace_infos().await {
            if workspace.workspace_kind != workspace::WorkspaceKind::Remote
                && known_index_roots.insert(workspace.root_path.clone())
            {
                index_budget_roots.push(workspace.root_path);
            }
        }

        // Initialize SSH Remote services synchronously so they're ready before app starts
        let ssh_data_dir = if crate::e2e_storage_guard_enabled() {
            workspace_service.path_manager().user_data_dir().join("ssh")
        } else {
            dirs::data_local_dir()
                .unwrap_or_else(|| std::path::PathBuf::from("."))
                .join("OpenBitFun")
                .join("ssh")
        };
        let ssh_manager = Arc::new(RwLock::new(None));
        let ssh_manager_clone = ssh_manager.clone();
        let remote_file_service = Arc::new(RwLock::new(None));
        let remote_file_service_clone = remote_file_service.clone();
        let remote_terminal_manager = Arc::new(RwLock::new(None));
        let remote_terminal_manager_clone = remote_terminal_manager.clone();
        // Create remote_workspace before spawn so we can pass it in
        let remote_workspace = Arc::new(RwLock::new(None));
        let remote_workspace_clone = remote_workspace.clone();

        // Initialize SSH services synchronously (not spawned) so they're ready before app starts
        let manager = SSHConnectionManager::new(ssh_data_dir.clone());
        if let Err(e) = manager.load_saved_connections().await {
            log::error!("Failed to load saved SSH connections: {}", e);
        } else {
            log::info!("SSH connections loaded successfully");
        }
        if let Err(e) = manager.load_known_hosts().await {
            log::error!("Failed to load known hosts: {}", e);
        }

        // Load persisted remote workspaces (may be multiple)
        match manager.load_remote_workspace().await {
            Ok(_) => {
                // Do not prune restore metadata on startup. A saved connection
                // may be temporarily unavailable because an older profile needs
                // migration, its password vault cannot be decrypted, or its
                // config failed to load. Explicit connection deletion already
                // removes the corresponding workspace records.
                let workspaces = manager.get_remote_workspaces().await;
                if !workspaces.is_empty() {
                    log::info!("Loaded {} persisted remote workspace(s)", workspaces.len());
                    // Use the first one for the legacy single-workspace field
                    let first = &workspaces[0];
                    let app_workspace = first.clone();
                    *remote_workspace_clone.write().await = Some(app_workspace);
                }
            }
            Err(e) => {
                log::warn!("Failed to load remote workspace: {}", e);
            }
        }

        let manager_arc = Arc::new(manager);
        let manager_for_fs = Arc::new(tokio::sync::RwLock::new(Some(manager_arc.as_ref().clone())));
        let fs = RemoteFileService::new(manager_for_fs.clone());
        let tm = RemoteTerminalManager::new(manager_arc.as_ref().clone());
        // Share the process-wide registry rather than owning a private one: the
        // Agent tool reaches forwards through the same global, and a mapping
        // made in the UI has to be visible to the Agent and vice versa.
        let port_forward_manager = global_port_forward_manager();
        port_forward_manager
            .set_ssh_manager(manager_arc.as_ref().clone())
            .await;

        // Clone for storing in AppState
        let fs_for_state = fs.clone();
        let tm_for_state = tm.clone();

        *ssh_manager_clone.write().await = Some((*manager_arc).clone());
        *remote_file_service_clone.write().await = Some(fs_for_state);
        *remote_terminal_manager_clone.write().await = Some(tm_for_state);

        // Bind the shared SSH providers into the process-wide remote workspace
        // manager at startup without registering unverified workspace entries.
        // This guarantees coordinator/tool/remote-control/split-pane callers
        // never fail with "remote workspace state is not initialized" and share
        // AppState's single SSHConnectionManager (which auto-reconnects on use).
        let state_manager = init_remote_workspace_manager();
        state_manager.set_ssh_manager((*manager_arc).clone()).await;
        state_manager.set_file_service(fs.clone()).await;
        state_manager.set_terminal_manager(tm.clone()).await;

        log::info!("SSH Remote services initialized with SFTP, PTY, and known hosts support");

        let app_state = Self {
            ai_client,
            ai_client_factory,
            side_question_runtime,
            tool_registry,
            workspace_service,
            workspace_identity_watch_service,
            workspace_id: Arc::new(RwLock::new(initial_workspace_id)),
            config_service,
            filesystem_service,
            workspace_search_service,
            speech_service,
            agent_registry,
            mcp_service,
            acp_client_service,
            token_usage_service,
            miniapp_manager,
            js_worker_pool,
            statistics,
            start_time,
            // SSH Remote connection state
            ssh_manager,
            remote_file_service,
            remote_terminal_manager,
            port_forward_manager,
            remote_workspace,
            active_searches: Arc::new(Mutex::new(HashMap::new())),
            active_transfers: Arc::new(Mutex::new(HashMap::new())),
        };

        if let Some(workspace_info) = initial_workspace {
            spawn_workspace_background_warmup(&app_state, workspace_info);
        }
        spawn_restored_workspace_auto_index(&app_state, restored_workspaces, index_budget_roots);

        log::info!("AppState initialized successfully");
        Ok(app_state)
    }

    pub async fn get_health_status(&self) -> HealthStatus {
        let mut services = HashMap::new();
        services.insert(
            "ai_client".to_string(),
            self.ai_client.read().await.is_some(),
        );
        services.insert("workspace_service".to_string(), true);
        services.insert("config_service".to_string(), true);
        services.insert("filesystem_service".to_string(), true);
        services.insert("workspace_search_service".to_string(), true);

        let all_healthy = services.values().all(|&status| status);

        HealthStatus {
            status: if all_healthy {
                "healthy".to_string()
            } else {
                "degraded".to_string()
            },
            message: if all_healthy {
                "All services are running normally".to_string()
            } else {
                "Some services are unavailable".to_string()
            },
            services,
            uptime_seconds: self.start_time.elapsed().as_secs(),
        }
    }

    pub async fn get_statistics(&self) -> AppStatistics {
        let mut stats = self.statistics.read().await.clone();
        stats.uptime_seconds = self.start_time.elapsed().as_secs();
        stats
    }

    pub fn get_tool_names(&self) -> Vec<String> {
        self.tool_registry
            .iter()
            .map(|tool| tool.name().to_string())
            .collect()
    }

    // SSH Remote connection methods

    /// Get SSH connection manager synchronously (must be called within async context)
    pub async fn get_ssh_manager_async(&self) -> Result<SSHConnectionManager, SSHServiceError> {
        self.ssh_manager
            .read()
            .await
            .clone()
            .ok_or(SSHServiceError::ManagerNotInitialized)
    }

    /// Get remote file service synchronously (must be called within async context)
    pub async fn get_remote_file_service_async(
        &self,
    ) -> Result<RemoteFileService, SSHServiceError> {
        self.remote_file_service
            .read()
            .await
            .clone()
            .ok_or(SSHServiceError::FileServiceNotInitialized)
    }

    /// Get remote terminal manager synchronously (must be called within async context)
    pub async fn get_remote_terminal_manager_async(
        &self,
    ) -> Result<RemoteTerminalManager, SSHServiceError> {
        self.remote_terminal_manager
            .read()
            .await
            .clone()
            .ok_or(SSHServiceError::TerminalManagerNotInitialized)
    }

    /// Set current remote workspace
    pub async fn set_remote_workspace(
        &self,
        workspace: RemoteWorkspace,
    ) -> Result<(), SSHServiceError> {
        let manager = self.get_ssh_manager_async().await?;
        self.remote_host().register(&manager, workspace).await;
        Ok(())
    }

    pub(super) fn remote_host(
        &self,
    ) -> openbitfun_core::service::remote_ssh::host::RemoteWorkspaceHost {
        openbitfun_core::service::remote_ssh::host::RemoteWorkspaceHost::new(
            init_remote_workspace_manager(),
            self.remote_workspace.clone(),
        )
    }

    /// Get current remote workspace
    pub async fn get_remote_workspace_async(&self) -> Option<RemoteWorkspace> {
        self.remote_workspace.read().await.clone()
    }

    /// Remove one remote workspace from persistence + registry (`connection_id` + `remote_path`).
    pub async fn unregister_remote_workspace_entry(&self, connection_id: &str, remote_path: &str) {
        if let Err(error) = self.remote_host().remove(connection_id, remote_path).await {
            log::warn!("Failed to remove remote workspace: {error}");
        }
    }

    /// Check if currently in a remote workspace
    pub async fn is_remote_workspace(&self) -> bool {
        self.remote_workspace.read().await.is_some()
    }
}

/// Try every layout we know about for `worker_host.js`, bundled first and
/// source-tree fallback only in debug builds:
///   1. `<exe_dir>/resources/worker_host.js` — generic side-by-side bundle.
///   2. `<exe_dir>/../Resources/resources/worker_host.js` — macOS `.app` bundle.
///   3. `<exe_dir>/../Resources/worker_host.js` — flat macOS layout fallback.
///   4. `<exe_dir>/../lib/<bin>/resources/worker_host.js` — typical Linux deb/package.
///   5. `<exe_dir>/../share/<bin>/resources/worker_host.js` — alt Linux layout.
///   6. `CARGO_MANIFEST_DIR/resources/worker_host.js` — debug dev builds only.
fn resolve_worker_host_path() -> Option<std::path::PathBuf> {
    let mut candidates: Vec<std::path::PathBuf> = Vec::new();

    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            candidates.push(exe_dir.join("resources").join("worker_host.js"));
            if let Some(parent) = exe_dir.parent() {
                candidates.push(
                    parent
                        .join("Resources")
                        .join("resources")
                        .join("worker_host.js"),
                );
                candidates.push(parent.join("Resources").join("worker_host.js"));
                if let Some(bin_name) = exe.file_name().and_then(|s| s.to_str()) {
                    candidates.push(
                        parent
                            .join("lib")
                            .join(bin_name)
                            .join("resources")
                            .join("worker_host.js"),
                    );
                    candidates.push(
                        parent
                            .join("share")
                            .join(bin_name)
                            .join("resources")
                            .join("worker_host.js"),
                    );
                }
            }
        }
    }

    if cfg!(debug_assertions) {
        candidates.push(
            std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("resources")
                .join("worker_host.js"),
        );
    }

    candidates.into_iter().find(|p| p.exists())
}

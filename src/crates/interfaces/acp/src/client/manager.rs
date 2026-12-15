mod delegation;
mod replay;
mod steering;
use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::{Duration, Instant};

use agent_client_protocol::schema::{
    AgentCapabilities, CancelNotification, ClientCapabilities, CloseSessionRequest, ErrorCode,
    Implementation, InitializeRequest, LoadSessionResponse, NewSessionRequest, NewSessionResponse,
    PermissionOption, PermissionOptionKind, ProtocolVersion, RequestPermissionOutcome,
    RequestPermissionRequest, RequestPermissionResponse, ResumeSessionRequest,
    ResumeSessionResponse, SelectedPermissionOutcome, SessionConfigOption,
    SessionConfigOptionValue, SessionModelState, SetSessionConfigOptionRequest,
    SetSessionModelRequest, StopReason,
};
use agent_client_protocol::{
    ActiveSession, Agent, ByteStreams, Client, ConnectionTo, Error, SessionMessage,
};
use dashmap::mapref::entry::Entry;
use dashmap::DashMap;
use futures::io::{AsyncRead as FuturesAsyncRead, AsyncWrite as FuturesAsyncWrite};
use futures::FutureExt;
use log::{debug, info, warn};
use openbitfun_agent_tools::ACP_TOOL_PREFIX;
use openbitfun_core::agentic::tools::registry::get_global_tool_registry;
use openbitfun_core::infrastructure::events::{emit_global_event, BackendEvent};
use openbitfun_core::infrastructure::PathManager;
use openbitfun_core::service::config::ConfigService;
use openbitfun_core::service::remote_ssh::workspace_state::get_remote_workspace_manager;
use openbitfun_core::util::elapsed_ms_u64;
use openbitfun_core::util::errors::{OpenBitFunError, OpenBitFunResult};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::process::{Child, Command};
use tokio::sync::{oneshot, watch, Mutex, OwnedMutexGuard, RwLock};
use tokio_util::compat::{TokioAsyncReadCompatExt, TokioAsyncWriteCompatExt};

use super::builtin_clients::{
    builtin_acp_client_preset, builtin_client_ids, default_config_for_builtin_client,
    default_config_for_remote_client, migrate_legacy_builtin_client_configs,
};
use super::config::{
    AcpClientConfig, AcpClientConfigFile, AcpClientInfo, AcpClientPermissionMode,
    AcpClientRequirementProbe, AcpClientStatus, RemoteAcpClientRequirementSnapshot,
};
use super::dsh_profile::{ensure_bundled_profile, ensure_bundled_profile_remote};
use super::execution::{AcpExecutionSnapshot, AcpExecutions};
use super::prompt::{AcpCancelHandle, AcpPrompt};
use super::remote_capability_store::RemoteAcpCapabilityStore;
use super::remote_session::{preferred_resume_strategies, AcpRemoteSessionStrategy};
use super::remote_shell::{remote_user_shell_command, render_remote_env_assignments, shell_escape};
use super::requirements::{
    acp_requirement_spec, apply_command_environment, apply_fallback_proxy_environment,
    detect_os_proxy_env, has_explicit_proxy_env, install_npm_cli_package,
    install_remote_npm_cli_package, predownload_npm_adapter, probe_executable, probe_npm_adapter,
    probe_remote_executable, probe_remote_npx_adapter, proxy_env_from_config,
    resolve_configured_command, ResolvedProxyEnv,
};
use super::session_options::{
    model_config_id, session_options_from_state, AcpAvailableCommand, AcpSessionContextUsage,
    AcpSessionOptions,
};
use super::session_persistence::AcpSessionPersistence;
pub use super::session_persistence::CreateAcpFlowSessionRecordResponse;
use super::stream::{
    acp_dispatch_to_stream_events_with_tracker, AcpClientStreamEvent, AcpStreamRoundTracker,
    AcpToolCallTracker,
};
use super::tool::AcpAgentTool;
use super::transport::{handle_transport_closed, AcpTransport};

const CONFIG_PATH: &str = "acp_clients";
const CLIENT_STARTUP_TIMEOUT_SECS: u64 = 60;
const CLIENT_STARTUP_TIMEOUT: Duration = Duration::from_secs(CLIENT_STARTUP_TIMEOUT_SECS);
// A full history can span multiple idle timeouts while the agent is still sending updates.
const SESSION_LOAD_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const PERMISSION_TIMEOUT: Duration = Duration::from_secs(600);
const SESSION_CLOSE_TIMEOUT: Duration = Duration::from_secs(5);
const SESSION_METADATA_DRAIN_QUIET_WINDOW: Duration = Duration::from_millis(250);
const SESSION_METADATA_DRAIN_MAX_DURATION: Duration = Duration::from_secs(2);
const TURN_COMPLETION_DRAIN_QUIET_WINDOW: Duration = Duration::from_millis(250);
const TURN_COMPLETION_DRAIN_MAX_DURATION: Duration = Duration::from_secs(2);

type AcpOutgoingStream = Pin<Box<dyn FuturesAsyncWrite + Send>>;
type AcpIncomingStream = Pin<Box<dyn FuturesAsyncRead + Send>>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitAcpPermissionResponseRequest {
    pub permission_id: String,
    pub approve: bool,
    #[serde(default)]
    pub option_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpClientPermissionResponse {
    pub permission_id: String,
    pub resolved: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetAcpSessionModelRequest {
    pub client_id: String,
    pub session_id: String,
    /// Workspace identity; authoritative when present.
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
    pub model_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetAcpSessionConfigOptionRequest {
    pub client_id: String,
    pub session_id: String,
    /// Workspace identity; authoritative when present.
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
    pub config_id: String,
    pub value: AcpSessionConfigValue,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum AcpSessionConfigValue {
    Select { value: String },
    Boolean { value: bool },
}

impl AcpSessionConfigValue {
    fn into_protocol_value(self) -> SessionConfigOptionValue {
        match self {
            Self::Select { value } => SessionConfigOptionValue::value_id(value),
            Self::Boolean { value } => SessionConfigOptionValue::boolean(value),
        }
    }
}

pub struct AcpClientService {
    delegation: delegation::Bridge,
    executions: AcpExecutions,
    config_refresh: Mutex<()>,
    turn_writes: DashMap<String, Arc<Mutex<()>>>,
    required_restores: DashMap<String, String>,
    config_service: Arc<ConfigService>,
    pub(super) session_persistence: AcpSessionPersistence,
    remote_capability_store: RemoteAcpCapabilityStore,
    local_requirement_probes: RwLock<Option<Vec<AcpClientRequirementProbe>>>,
    clients: DashMap<String, Arc<AcpClientConnection>>,
    pending_permissions: DashMap<String, PendingPermission>,
    // Agent-issued session IDs may collide across active ACP connections.
    session_permission_modes: DashMap<(String, String), AcpClientPermissionMode>,
    remote_session_contexts: DashMap<(String, String), AcpRemoteSessionContext>,
}

#[derive(Debug, Clone)]
struct AcpRemoteSessionContext {
    openbitfun_session_id: String,
    client_id: String,
    connection_id: String,
    cwd: PathBuf,
}

struct PendingPermission {
    sender: oneshot::Sender<RequestPermissionResponse>,
    options: Vec<PermissionOption>,
    openbitfun_session_id: String,
    remote_session_id: String,
    dialog_turn_id: Option<String>,
    connection_id: Option<String>,
}

struct AcpPendingPermissionGuard {
    service: Arc<AcpClientService>,
    permission_id: String,
}

impl Drop for AcpPendingPermissionGuard {
    fn drop(&mut self) {
        self.service.pending_permissions.remove(&self.permission_id);
    }
}

struct AcpClientConnection {
    supports_steering: AtomicBool,
    remote: bool,
    detached_after_stop: AtomicBool,
    id: String,
    client_id: String,
    config: AcpClientConfig,
    status: RwLock<AcpClientStatus>,
    connection: RwLock<Option<ConnectionTo<Agent>>>,
    agent_capabilities: RwLock<Option<AgentCapabilities>>,
    sessions: DashMap<String, AcpSessionHandle>,
    cancel_handles: DashMap<String, AcpCancelHandle>,
    shutdown_tx: Mutex<Option<oneshot::Sender<()>>>,
    child: Mutex<Option<Child>>,
}

struct AcpRemoteSession {
    delegation: Option<delegation::Binding>,
    metadata: watch::Sender<Option<AcpSessionOptions>>,
    active: Option<ActiveSession<'static, Agent>>,
    models: Option<SessionModelState>,
    legacy_model_selected: bool,
    config_options: Vec<SessionConfigOption>,
    context_usage: Option<AcpSessionContextUsage>,
    available_commands: Vec<AcpAvailableCommand>,
    stop_requested: watch::Sender<()>,
}

#[derive(Clone)]
struct ResolvedClientSession {
    client: Arc<AcpClientConnection>,
    cwd: PathBuf,
    session_key: String,
    session: AcpSessionHandle,
}

struct StartClientConfig {
    remote_connection_id: Option<String>,
    config: AcpClientConfig,
}

impl AcpRemoteSession {
    fn new(metadata: watch::Sender<Option<AcpSessionOptions>>) -> Self {
        Self {
            metadata,
            delegation: None,
            active: None,
            stop_requested: watch::channel(()).0,
            models: None,
            legacy_model_selected: false,
            config_options: Vec::new(),
            context_usage: None,
            available_commands: Vec::new(),
        }
    }
}

// The protocol receiver has exactly one owner at a time. Metadata observers
// never take that receiver from a running prompt. An uninitialized observer
// waits for either its first published snapshot or the initialization lock.
#[derive(Clone)]
struct AcpSessionHandle {
    protocol: Arc<Mutex<AcpRemoteSession>>,
    metadata: watch::Receiver<Option<AcpSessionOptions>>,
    released: Arc<AtomicBool>,
}

enum AcpMetadataRead {
    Snapshot(AcpSessionOptions),
    Protocol(OwnedMutexGuard<AcpRemoteSession>),
}

impl AcpSessionHandle {
    fn new() -> Self {
        let (sender, metadata) = watch::channel(None);
        Self {
            protocol: Arc::new(Mutex::new(AcpRemoteSession::new(sender))),
            metadata,
            released: Arc::new(AtomicBool::new(false)),
        }
    }

    async fn metadata_or_lock(&self) -> AcpMetadataRead {
        if let Ok(session) = self.protocol.clone().try_lock_owned() {
            return AcpMetadataRead::Protocol(session);
        }
        let mut metadata = self.metadata.clone();
        loop {
            if let Some(snapshot) = metadata.borrow_and_update().clone() {
                return AcpMetadataRead::Snapshot(snapshot);
            }
            tokio::select! {
                session = self.protocol.clone().lock_owned() => return AcpMetadataRead::Protocol(session),
                changed = metadata.changed() => {
                    // The sender is retained by this handle's protocol state.
                    changed.expect("ACP session owns its metadata sender");
                }
            }
        }
    }
}

impl AcpRemoteSession {
    fn set_config_options(&mut self, options: Vec<SessionConfigOption>) {
        self.config_options = options;
        self.legacy_model_selected = false;
    }

    fn publish_metadata(&self) -> AcpSessionOptions {
        let mut options = session_options_from_state(
            self.models.as_ref(),
            &self.config_options,
            self.context_usage.as_ref(),
            self.legacy_model_selected,
        );
        options.supports_agent_handoff = true;
        options.available_commands = Some(self.available_commands.clone());
        options.agent_disconnected = self.active.is_none();
        self.metadata.send_replace(Some(options.clone()));
        options
    }
}

impl AcpClientService {
    pub fn new(
        config_service: Arc<ConfigService>,
        path_manager: Arc<PathManager>,
    ) -> OpenBitFunResult<Arc<Self>> {
        Ok(Arc::new(Self {
            delegation: Default::default(),
            executions: AcpExecutions::default(),
            config_refresh: Mutex::new(()),
            turn_writes: DashMap::new(),
            required_restores: DashMap::new(),
            config_service,
            session_persistence: AcpSessionPersistence::new(path_manager.clone())?,
            remote_capability_store: RemoteAcpCapabilityStore::new(
                path_manager
                    .user_data_dir()
                    .join("ssh_acp_capabilities.json"),
            ),
            local_requirement_probes: RwLock::new(None),
            clients: DashMap::new(),
            pending_permissions: DashMap::new(),
            session_permission_modes: DashMap::new(),
            remote_session_contexts: DashMap::new(),
        }))
    }

    pub fn configure_execution_journal(
        &self,
        journal: Arc<dyn super::execution::AcpProjectionJournal>,
    ) -> Result<(), String> {
        self.executions.configure_journal(journal)
    }

    /// Serializes history writes of one session. Lock order is the session
    /// protocol lock, then this gate, then the execution table; nothing holding
    /// this gate waits for the protocol lock.
    fn turn_gate(&self, session: &str) -> Arc<Mutex<()>> {
        self.turn_writes
            .entry(session.to_owned())
            .or_default()
            .clone()
    }

    pub async fn admit_dialog_turn(
        &self,
        session: &str,
        turn: &str,
        client: &str,
        input: &str,
        original_input: &str,
        metadata: Option<serde_json::Value>,
        storage: Option<&Path>,
    ) -> Result<Option<serde_json::Value>, String> {
        let gate = self.turn_gate(session);
        let _write = gate.lock().await;
        if storage.is_none()
            && metadata
                .as_ref()
                .is_some_and(|v| v.get("acpHandoff").is_some())
        {
            return Err("An ACP agent handoff requires a workspace-backed conversation.".into());
        }
        if self
            .executions
            .already_admitted(session, turn, client, input, original_input)?
        {
            if let Some(path) = storage {
                self.checkpoint_completed_turn(path, session)
                    .await
                    .map_err(|e| e.to_string())?;
            }
            return Ok(None);
        }
        let journal = self.executions.journal()?;
        let transcript = if let Some(path) = storage {
            self.recover_dialog_turn(path, session, &*journal)
                .await
                .map_err(|e| e.to_string())?;
            // The first request after a restart may itself be a retry, including
            // a steering id which never had an independent turn file.
            if self
                .executions
                .already_admitted(session, turn, client, input, original_input)?
            {
                return Ok(None);
            }
            if self.executions.is_running(session) {
                return self
                    .executions
                    .admit(session, turn, client, input, original_input, None);
            }
            let Some((data, pending)) = self
                .session_persistence
                .prepare_dialog_turn(path, session, turn, client, input, original_input, metadata)
                .await
                .map_err(|e| e.to_string())?
            else {
                return Ok(None);
            };
            Some((data, pending, path.to_owned()))
        } else {
            None
        };
        self.executions
            .admit(session, turn, client, input, original_input, transcript)
    }

    pub async fn finish_dialog_turn(
        &self,
        session: &str,
        storage: Option<&Path>,
        name: &str,
        payload: &mut serde_json::Value,
    ) -> OpenBitFunResult<()> {
        let gate = self.turn_gate(session);
        let _write = gate.lock().await;
        self.executions
            .record(name, payload)
            .map_err(OpenBitFunError::service)?;
        if let Some(path) = storage {
            if let Err(error) = self.checkpoint_completed_turn(path, session).await {
                // The journal owns the observed outcome until the history write can be retried.
                // Publish that outcome with the storage error so a view can settle the turn.
                log::error!("Failed to save ACP turn history: session_id={session} error={error}");
                self.executions.finish_turn(session, false);
                payload["acpHistorySaveError"] = error.to_string().into();
            }
        } else {
            self.executions.finish_turn(session, true);
        }
        Ok(())
    }

    pub async fn recover_stored_dialog_turn(
        &self,
        path: &Path,
        session: &str,
    ) -> OpenBitFunResult<()> {
        let gate = self.turn_gate(session);
        let _write = gate.lock().await;
        let journal = self
            .executions
            .journal()
            .map_err(OpenBitFunError::service)?;
        self.recover_dialog_turn(path, session, &*journal).await
    }

    // The caller holds the session write gate. No protocol I/O takes place here.
    async fn checkpoint_completed_turn(
        &self,
        path: &Path,
        session: &str,
    ) -> OpenBitFunResult<bool> {
        let Some((mut data, pending)) = self.executions.completed_transcript(session) else {
            return Ok(false);
        };
        if pending {
            self.session_persistence
                .place_pending_turn(path, &mut data)
                .await?;
        } else {
            self.session_persistence
                .commit_dialog_turn(path, &data)
                .await?;
        }
        self.executions.finish_turn(session, true);
        Ok(true)
    }

    async fn recover_dialog_turn(
        &self,
        path: &Path,
        session: &str,
        journal: &dyn super::execution::AcpProjectionJournal,
    ) -> OpenBitFunResult<()> {
        use openbitfun_core::service::session::TurnStatus;
        if self.checkpoint_completed_turn(path, session).await? {
            return Ok(());
        }
        if self.executions.is_running(session) {
            return Ok(());
        }
        let store = &self.session_persistence.manager;
        let Some(record) = store.load_session_metadata(path, session).await? else {
            return Ok(());
        };
        let cold = !self.executions.has_session(session);
        if cold {
            if let Some(receipts) = record
                .custom_metadata
                .as_ref()
                .and_then(|m| m.get(super::session_persistence::STEERING_RECEIPTS_KEY))
            {
                self.executions
                    .restore_receipts(session, serde_json::from_value(receipts.clone())?);
            }
        }
        if let Some(pending) = record
            .custom_metadata
            .as_ref()
            .and_then(|v| v.get(super::session_persistence::PENDING_TURN_KEY))
        {
            let mut data: openbitfun_core::service::session::DialogTurnData =
                serde_json::from_value(pending.clone())?;
            // The original agent cannot have received this prompt: its storage
            // position and receipt are committed before session/prompt is issued.
            let terminal = journal
                .pending_checkpoint(session)
                .into_iter()
                .rev()
                .find(|event| {
                    event.turn_id() == Some(&data.turn_id)
                        && matches!(
                            event,
                            openbitfun_events::AgenticEvent::DialogTurnFailed { .. }
                                | openbitfun_events::AgenticEvent::DialogTurnCancelled { .. }
                        )
                })
                .unwrap_or_else(|| openbitfun_events::AgenticEvent::DialogTurnFailed {
                    session_id: session.into(),
                    turn_id: data.turn_id.clone(),
                    error: "Session recovery was interrupted before the ACP prompt was sent."
                        .into(),
                    error_category: None,
                    error_detail: None,
                });
            super::transcript::apply_event(&mut data, &terminal, super::transcript::now_ms());
            self.session_persistence
                .place_pending_turn(path, &mut data)
                .await?;
            journal.checkpoint_saved(session);
            return Ok(());
        }
        let first = record
            .custom_metadata
            .as_ref()
            .and_then(|v| v.get("acpRuntimeFromTurn"))
            .and_then(serde_json::Value::as_u64);
        let Some(last) = record.last_turn else {
            return Ok(());
        };
        let owned = first.is_some_and(|from| last.turn_index as u64 >= from);
        // A completed legacy turn is already durable. Its admission path will
        // recognize the existing turn and avoid creating another record.
        if !owned && last.status != TurnStatus::InProgress {
            return Ok(());
        }
        if last.status != TurnStatus::InProgress {
            // A previous host may have exited between the history commit and the journal acknowledgement.
            if cold {
                journal.checkpoint_saved(session);
            }
            return Ok(());
        }
        let Some(mut data) = store
            .load_dialog_turn(path, session, last.turn_index)
            .await?
        else {
            return Ok(());
        };
        let time = super::transcript::now_ms();
        let events = journal.pending_checkpoint(session);
        if !owned
            && data.model_rounds.is_empty()
            && !events
                .iter()
                .any(|event| event.turn_id() == Some(last.turn_id.as_str()))
        {
            // Legacy hosts persisted the optimistic input before sending it.
            // Keep that record reusable when no output has been observed.
            return Ok(());
        }
        if owned {
            for event in events
                .iter()
                .filter(|e| e.turn_id() == Some(last.turn_id.as_str()))
            {
                super::transcript::apply_event(&mut data, event, time);
            }
        } else if !events.is_empty() {
            // Older views checkpointed a prefix of the same journal. Replay
            // onto an empty transcript first so that prefix is never doubled.
            let mut replayed = data.clone();
            replayed.model_rounds.clear();
            for event in events
                .iter()
                .filter(|e| e.turn_id() == Some(last.turn_id.as_str()))
            {
                super::transcript::apply_event(&mut replayed, event, time);
            }
            let mut merged = data.clone();
            if replay::merge_rounds(&mut merged, &replayed.model_rounds) {
                data = merged;
            }
            if let Some(terminal) = events.iter().rev().find(|e| {
                e.turn_id() == Some(last.turn_id.as_str())
                    && matches!(
                        e,
                        openbitfun_events::AgenticEvent::DialogTurnCompleted { .. }
                            | openbitfun_events::AgenticEvent::DialogTurnCancelled { .. }
                            | openbitfun_events::AgenticEvent::DialogTurnFailed { .. }
                    )
            }) {
                super::transcript::apply_event(&mut data, terminal, time);
            }
        }
        if data.status == TurnStatus::InProgress {
            let error = OpenBitFunError::OutcomeUnknown(
                "The ACP connection ended before the agent confirmed the result.".into(),
            );
            let mut detail = error.error_detail();
            detail.recovery_constraint = Some("acp_stop_unconfirmed".into());
            detail.retryable = Some(false);
            let terminal = openbitfun_events::AgenticEvent::DialogTurnFailed {
                session_id: session.into(),
                turn_id: data.turn_id.clone(),
                error: error.to_string(),
                error_category: Some(detail.category.clone()),
                error_detail: Some(detail),
            };
            super::transcript::apply_event(&mut data, &terminal, time);
        }
        self.session_persistence
            .commit_dialog_turn(path, &data)
            .await?;
        journal.checkpoint_saved(session);
        Ok(())
    }

    pub fn record_dialog_event(
        &self,
        name: &str,
        payload: &mut serde_json::Value,
    ) -> Result<(), String> {
        self.executions.record(name, payload)
    }

    pub fn running_turn_id(&self, session: &str) -> Option<String> {
        self.executions.running_turn_id(session)
    }

    pub fn execution_snapshot(&self, session: &str) -> Option<AcpExecutionSnapshot> {
        self.executions.snapshot(session)
    }

    /// `workspace_id` is the persisted identity of the owning workspace;
    /// `workspace_path` is its execution root recorded as an IO projection.
    pub async fn create_flow_session_record(
        &self,
        session_storage_path: &Path,
        workspace_id: &str,
        workspace_path: &str,
        client_id: &str,
        session_name: Option<String>,
    ) -> OpenBitFunResult<CreateAcpFlowSessionRecordResponse> {
        let started_at = Instant::now();
        let result = self
            .session_persistence
            .create_flow_session_record(
                session_storage_path,
                workspace_id,
                workspace_path,
                client_id,
                session_name,
            )
            .await;
        debug!(
            "ACP startup phase completed: client_id={} phase=persist_session duration_ms={} succeeded={}",
            client_id, elapsed_ms_u64(started_at), result.is_ok()
        );
        result
    }

    pub async fn initialize_all(self: &Arc<Self>) -> OpenBitFunResult<()> {
        // Startup and saves can overlap. Apply the latest config under one lock
        // so an older snapshot cannot register tools after their removal.
        let _refresh = self.config_refresh.lock().await;
        let configs = self.load_configs().await?;
        self.register_configured_tools(&configs).await;

        let configured_ids = configs
            .keys()
            .cloned()
            .collect::<std::collections::HashSet<_>>();
        let running_connections = self
            .clients
            .iter()
            .map(|entry| (entry.key().clone(), entry.value().client_id.clone()))
            .collect::<Vec<_>>();
        for (connection_id, client_id) in running_connections {
            let should_stop = !configured_ids.contains(&client_id)
                || configs
                    .get(&client_id)
                    .map(|config| !config.enabled)
                    .unwrap_or(true);
            if should_stop {
                let _ = self.stop_connection(&connection_id).await;
            }
        }

        Ok(())
    }

    pub async fn list_clients(self: &Arc<Self>) -> OpenBitFunResult<Vec<AcpClientInfo>> {
        let configs = self.load_configs().await?;
        let mut infos = Vec::with_capacity(configs.len());
        for (id, config) in configs {
            let clients = self
                .clients
                .iter()
                .filter(|entry| entry.value().client_id == id)
                .map(|entry| entry.value().clone())
                .collect::<Vec<_>>();
            let mut statuses = Vec::with_capacity(clients.len());
            let mut session_count = 0usize;
            for client in &clients {
                statuses.push(*client.status.read().await);
                session_count += client.sessions.len();
            }
            let status = aggregate_client_status(&statuses);
            infos.push(AcpClientInfo {
                tool_name: AcpAgentTool::tool_name_for(&id),
                name: config.name.clone().unwrap_or_else(|| id.clone()),
                command: config.command.clone(),
                args: config.args.clone(),
                enabled: config.enabled,
                readonly: config.readonly,
                subagent: config.subagent.clone(),
                permission_mode: config.permission_mode,
                id,
                status,
                session_count,
            });
        }
        infos.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(infos)
    }

    pub async fn probe_client_requirements(
        self: &Arc<Self>,
        remote_connection_id: Option<&str>,
        force_refresh: bool,
    ) -> OpenBitFunResult<Vec<AcpClientRequirementProbe>> {
        if let Some(remote_connection_id) = remote_connection_id
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            return if force_refresh {
                self.refresh_remote_client_requirements(remote_connection_id)
                    .await
            } else {
                Ok(self
                    .remote_capability_store
                    .get(remote_connection_id)
                    .await
                    .map(|snapshot| snapshot.probes)
                    .unwrap_or_default())
            };
        }

        let configs = self.load_configs().await?;
        let mut ids = configs.keys().cloned().collect::<Vec<_>>();
        for id in builtin_client_ids() {
            if !ids.iter().any(|candidate| candidate == id) {
                ids.push(id.to_string());
            }
        }
        ids.sort();

        let mut probes = Vec::with_capacity(ids.len());
        for id in ids {
            let spec = acp_requirement_spec(&id, configs.get(&id));
            let tool = probe_executable(spec.tool_command).await;
            let adapter = match spec.adapter {
                Some(adapter) => Some(probe_npm_adapter(adapter.package, adapter.bin).await),
                None => None,
            };
            let runnable = tool.installed
                && adapter
                    .as_ref()
                    .map(|adapter| adapter.installed)
                    .unwrap_or(true);
            let mut notes = Vec::new();
            if !tool.installed {
                notes.push(format!("{} is not available on PATH", spec.tool_command));
            }
            if let Some(adapter) = adapter.as_ref() {
                if !adapter.installed {
                    notes.push(format!(
                        "{} is not installed in npm global or offline cache",
                        adapter.name
                    ));
                }
            }

            debug!(
                "ACP requirement probe: id={} tool_installed={} adapter_installed={} runnable={} notes={:?}",
                id,
                tool.installed,
                adapter.as_ref().map(|adapter| adapter.installed).unwrap_or(true),
                runnable,
                notes
            );

            probes.push(AcpClientRequirementProbe {
                preset_name: builtin_acp_client_preset(&id).map(|preset| preset.name.to_owned()),
                cli_installable: spec.install_package.is_some(),
                id,
                tool,
                adapter,
                runnable,
                notes,
            });
        }

        *self.local_requirement_probes.write().await = Some(probes.clone());
        Ok(probes)
    }

    /// Returns fast, non-blocking external ACP entries for `get_session_mode_catalog`.
    /// For SSH remote workspaces (`remote_connection_id: Some(..)`), returns only
    /// cached remote probes so local binaries are never misrepresented as remote.
    /// For local workspaces, reads configured enabled clients and annotates them
    /// with cached local probes (warming the cache in the background when cold).
    pub async fn mode_catalog_sources(
        self: &Arc<Self>,
        remote_connection_id: Option<&str>,
    ) -> Vec<openbitfun_core::agentic::session_policy::SessionModeSource> {
        use openbitfun_core::agentic::session_policy::{SessionModeSource, ACP_MODE_PREFIX};

        if let Some(conn_id) = remote_connection_id
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            let Some(snapshot) = self.remote_capability_store.get(conn_id).await else {
                return Vec::new();
            };
            return snapshot
                .probes
                .into_iter()
                .map(|probe| {
                    let name = probe
                        .preset_name
                        .clone()
                        .unwrap_or_else(|| probe.id.clone());
                    let availability = if probe.runnable {
                        "ready"
                    } else {
                        "needs_setup"
                    };
                    let status_hint = if probe.runnable {
                        None
                    } else {
                        probe
                            .notes
                            .first()
                            .cloned()
                            .or_else(|| Some("Setup required on remote host".to_string()))
                    };
                    SessionModeSource {
                        id: format!("{ACP_MODE_PREFIX}{}", probe.id),
                        name,
                        description: probe.tool.path.unwrap_or_default(),
                        runtime_kind: Some("acp".to_string()),
                        client_id: Some(probe.id),
                        availability: Some(availability.to_string()),
                        status_hint,
                    }
                })
                .collect();
        }

        let Ok(clients) = self.list_clients().await else {
            return Vec::new();
        };
        let cached_probes = self.local_requirement_probes.read().await.clone();
        if cached_probes.is_none() {
            let service = self.clone();
            tokio::spawn(async move {
                let _ = service.probe_client_requirements(None, false).await;
            });
        }
        let probe_map: HashMap<String, AcpClientRequirementProbe> = cached_probes
            .unwrap_or_default()
            .into_iter()
            .map(|probe| (probe.id.clone(), probe))
            .collect();

        clients
            .into_iter()
            .filter(|client| client.enabled)
            .map(|client| {
                let probe = probe_map.get(&client.id);
                let (availability, status_hint) = match probe {
                    Some(probe) if !probe.runnable => (
                        "needs_setup",
                        probe
                            .notes
                            .first()
                            .cloned()
                            .or_else(|| Some("Setup required".to_string())),
                    ),
                    _ => (
                        "ready",
                        if client.status == AcpClientStatus::Running {
                            Some("running".to_string())
                        } else {
                            None
                        },
                    ),
                };
                let description = std::iter::once(client.command.as_str())
                    .chain(client.args.iter().map(String::as_str))
                    .filter(|part| !part.is_empty())
                    .collect::<Vec<_>>()
                    .join(" ");
                SessionModeSource {
                    id: format!("{ACP_MODE_PREFIX}{}", client.id),
                    name: client.name,
                    description,
                    runtime_kind: Some("acp".to_string()),
                    client_id: Some(client.id),
                    availability: Some(availability.to_string()),
                    status_hint,
                }
            })
            .collect()
    }

    pub async fn ensure_flow_session_record(
        &self,
        session_storage_path: &Path,
        workspace_id: &str,
        workspace_path: &str,
        openbitfun_session_id: &str,
        client_id: &str,
        session_name: Option<String>,
    ) -> OpenBitFunResult<()> {
        self.session_persistence
            .ensure_flow_session_record(
                session_storage_path,
                workspace_id,
                workspace_path,
                openbitfun_session_id,
                client_id,
                session_name,
            )
            .await
    }

    pub async fn attach_external_branch_to_acp(
        &self,
        session_storage_path: &Path,
        openbitfun_session_id: &str,
        client_id: &str,
    ) -> OpenBitFunResult<String> {
        self.session_persistence
            .attach_external_branch_to_acp(session_storage_path, openbitfun_session_id, client_id)
            .await
    }

    pub async fn refresh_remote_client_requirements(
        &self,
        remote_connection_id: &str,
    ) -> OpenBitFunResult<Vec<AcpClientRequirementProbe>> {
        let probes = self
            .probe_remote_client_requirements(remote_connection_id)
            .await?;
        self.remote_capability_store
            .set(RemoteAcpClientRequirementSnapshot {
                connection_id: remote_connection_id.to_string(),
                last_probed_at: current_unix_timestamp_ms(),
                probes: probes.clone(),
            })
            .await?;
        Ok(probes)
    }

    async fn probe_remote_client_requirements(
        &self,
        remote_connection_id: &str,
    ) -> OpenBitFunResult<Vec<AcpClientRequirementProbe>> {
        let remote_manager = get_remote_workspace_manager().ok_or_else(|| {
            OpenBitFunError::service("Remote workspace manager is not initialized".to_string())
        })?;
        let ssh_manager = remote_manager.get_ssh_manager().await.ok_or_else(|| {
            OpenBitFunError::service("SSH manager is not available for remote ACP".to_string())
        })?;

        let config_file = self.load_config_file().await?;
        let mut ids = config_file.acp_clients.keys().cloned().collect::<Vec<_>>();
        for id in builtin_client_ids() {
            if !ids.iter().any(|candidate| candidate == id) {
                ids.push(id.to_string());
            }
        }
        ids.sort();

        let mut probes = Vec::with_capacity(ids.len());
        for id in ids {
            let config = resolve_config_for_client(&config_file, &id, Some(remote_connection_id));
            let spec = acp_requirement_spec(&id, config.as_ref());
            let tool = probe_remote_executable(
                &ssh_manager,
                remote_connection_id,
                spec.tool_command,
                config.as_ref().map(|config| &config.env),
            )
            .await;
            let adapter = match spec.adapter {
                Some(adapter) => Some(
                    probe_remote_npx_adapter(
                        &ssh_manager,
                        remote_connection_id,
                        adapter.package,
                        config.as_ref().map(|config| &config.env),
                    )
                    .await,
                ),
                None => None,
            };
            let runnable = tool.installed
                && adapter
                    .as_ref()
                    .map(|adapter| adapter.installed)
                    .unwrap_or(true);
            let mut notes = Vec::new();
            if !tool.installed {
                notes.push(format!(
                    "{} is not available on remote PATH",
                    spec.tool_command
                ));
            }
            if let Some(adapter) = adapter.as_ref() {
                if !adapter.installed {
                    notes.push("npx is not available on remote PATH".to_string());
                }
            }

            debug!(
                "Remote ACP requirement probe: id={} tool_installed={} adapter_installed={} runnable={} notes={:?}",
                id,
                tool.installed,
                adapter.as_ref().map(|adapter| adapter.installed).unwrap_or(true),
                runnable,
                notes
            );

            probes.push(AcpClientRequirementProbe {
                preset_name: builtin_acp_client_preset(&id).map(|preset| preset.name.to_owned()),
                cli_installable: spec.install_package.is_some(),
                id,
                tool,
                adapter,
                runnable,
                notes,
            });
        }

        Ok(probes)
    }

    pub async fn predownload_client_adapter(
        self: &Arc<Self>,
        client_id: &str,
    ) -> OpenBitFunResult<()> {
        let configs = self.load_configs().await?;
        let spec = acp_requirement_spec(client_id, configs.get(client_id));
        let adapter = spec.adapter.ok_or_else(|| {
            OpenBitFunError::config(format!(
                "ACP client '{}' does not use a downloadable adapter",
                client_id
            ))
        })?;

        let result = predownload_npm_adapter(adapter.package, adapter.bin).await;
        if result.is_ok() {
            *self.local_requirement_probes.write().await = None;
        }
        result
    }

    pub async fn install_client_cli(
        self: &Arc<Self>,
        client_id: &str,
        remote_connection_id: Option<&str>,
    ) -> OpenBitFunResult<()> {
        let remote_connection_id = remote_connection_id
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let config_file = self.load_config_file().await?;
        let config = resolve_config_for_client(&config_file, client_id, remote_connection_id);
        let spec = acp_requirement_spec(client_id, config.as_ref());
        let package = spec.install_package.ok_or_else(|| {
            OpenBitFunError::config(format!(
                "ACP client '{}' does not have a known CLI installer",
                client_id
            ))
        })?;

        if let Some(remote_connection_id) = remote_connection_id {
            let remote_manager = get_remote_workspace_manager().ok_or_else(|| {
                OpenBitFunError::service("Remote workspace manager is not initialized".to_string())
            })?;
            let ssh_manager = remote_manager.get_ssh_manager().await.ok_or_else(|| {
                OpenBitFunError::service("SSH manager is not available for remote ACP".to_string())
            })?;
            install_remote_npm_cli_package(&ssh_manager, remote_connection_id, package).await
        } else {
            let result = install_npm_cli_package(package).await;
            if result.is_ok() {
                *self.local_requirement_probes.write().await = None;
            }
            result
        }
    }

    pub async fn start_client_for_session(
        self: &Arc<Self>,
        client_id: &str,
        openbitfun_session_id: &str,
        workspace_path: Option<&str>,
        remote_connection_id: Option<&str>,
    ) -> OpenBitFunResult<()> {
        let connection_id = session_client_connection_id(client_id, openbitfun_session_id);
        self.start_client_connection(
            &connection_id,
            client_id,
            workspace_path,
            remote_connection_id,
        )
        .await
    }

    async fn start_client_connection(
        self: &Arc<Self>,
        connection_id: &str,
        client_id: &str,
        workspace_path: Option<&str>,
        remote_connection_id: Option<&str>,
    ) -> OpenBitFunResult<()> {
        let started_at = Instant::now();
        let (connection, remote_connection_id) = loop {
            if let Some(existing) = self.clients.get(connection_id).map(|entry| entry.clone()) {
                let status = *existing.status.read().await;
                match status {
                    AcpClientStatus::Running => return Ok(()),
                    AcpClientStatus::Starting => {
                        return wait_for_client_connection(existing, connection_id).await;
                    }
                    AcpClientStatus::Configured
                    | AcpClientStatus::Stopped
                    | AcpClientStatus::Failed => {
                        self.clients
                            .remove_if(connection_id, |_, current| Arc::ptr_eq(current, &existing));
                    }
                }
            }

            let StartClientConfig {
                remote_connection_id,
                config,
            } = self
                .resolve_start_client_config(client_id, workspace_path, remote_connection_id)
                .await?;
            let mut candidate =
                AcpClientConnection::new(connection_id.to_string(), client_id.to_string(), config);
            candidate.remote = remote_connection_id.is_some();
            let candidate = Arc::new(candidate);

            match claim_client_start(&self.clients, connection_id, candidate) {
                ClientStartClaim::Owned(connection) => {
                    break (connection, remote_connection_id);
                }
                ClientStartClaim::Existing(existing) => {
                    let status = *existing.status.read().await;
                    match status {
                        AcpClientStatus::Running => return Ok(()),
                        AcpClientStatus::Starting => {
                            return wait_for_client_connection(existing, connection_id).await;
                        }
                        AcpClientStatus::Configured
                        | AcpClientStatus::Stopped
                        | AcpClientStatus::Failed => {
                            self.clients.remove_if(connection_id, |_, current| {
                                Arc::ptr_eq(current, &existing)
                            });
                        }
                    }
                }
            }
        };

        let transport_started_at = Instant::now();
        let transport_result = match remote_connection_id {
            Some(ref remote_connection_id) => {
                self.open_transport_for_connection(
                    client_id,
                    connection_id,
                    &connection.config,
                    workspace_path,
                    Some(remote_connection_id.as_str()),
                )
                .await
            }
            None => {
                self.open_transport_for_connection(
                    client_id,
                    connection_id,
                    &connection.config,
                    workspace_path,
                    None,
                )
                .await
            }
        };
        debug!(
            "ACP startup phase completed: client_id={} connection_id={} phase=transport remote={} duration_ms={} succeeded={}",
            client_id, connection_id, remote_connection_id.is_some(),
            elapsed_ms_u64(transport_started_at), transport_result.is_ok()
        );
        let (transport, child, stderr_tail) = match transport_result {
            Ok(result) => result,
            Err(error) => {
                *connection.status.write().await = AcpClientStatus::Failed;
                self.clients.remove_if(connection_id, |_, current| {
                    Arc::ptr_eq(current, &connection)
                });
                return Err(error);
            }
        };
        let transport = AcpTransport::new(transport);
        let status = connection.status.read().await;
        if *status != AcpClientStatus::Starting {
            drop(status);
            if let Some(child) = child {
                terminate_child_process_tree(connection_id, child).await;
            }
            return Err(OpenBitFunError::cancelled(
                "ACP client stopped during startup",
            ));
        }
        *connection.child.lock().await = child;
        let service = self.clone();
        let connection_for_task = connection.clone();
        let (cx_tx, cx_rx) = oneshot::channel();
        let (shutdown_tx, shutdown_rx) = oneshot::channel();
        *connection.shutdown_tx.lock().await = Some(shutdown_tx);
        drop(status);

        let service_for_task = service.clone();
        let connect_task = tokio::spawn(async move {
            let result = Client
                .builder()
                .name("openbitfun-acp-client")
                .on_receive_notification(
                    handle_transport_closed,
                    agent_client_protocol::on_receive_notification!(),
                )
                .on_receive_request(
                    {
                        let service = service.clone();
                        let connection_id = connection_for_task.id.clone();
                        async move |request: RequestPermissionRequest, responder, cx| {
                            let service = service.clone();
                            let connection_id = connection_id.clone();
                            cx.spawn(async move {
                                responder.respond_with_result(
                                    service
                                        .handle_permission_request(request, &connection_id)
                                        .await,
                                )
                            })?;
                            Ok(())
                        }
                    },
                    agent_client_protocol::on_receive_request!(),
                )
                .connect_with(transport, async move |cx| {
                    let init = InitializeRequest::new(ProtocolVersion::V1)
                        .client_capabilities(ClientCapabilities::new())
                        .client_info(Implementation::new(
                            "openbitfun-desktop",
                            env!("CARGO_PKG_VERSION"),
                        ));
                    let initialize_response = cx.send_request(init).block_task().await?;
                    let steering = initialize_response
                        .meta
                        .as_ref()
                        .and_then(|meta| meta.get("steering"))
                        .and_then(|s| s.get("supported"))
                        .and_then(serde_json::Value::as_bool)
                        == Some(true);
                    let _ = cx_tx.send((cx, initialize_response.agent_capabilities, steering));
                    let _ = shutdown_rx.await;
                    Ok(())
                })
                .await;

            if let Err(error) = result {
                warn!(
                    "ACP client connection ended with error: id={} error={:?}",
                    connection_for_task.id, error
                );
                *connection_for_task.status.write().await = AcpClientStatus::Failed;
            } else {
                *connection_for_task.status.write().await = AcpClientStatus::Stopped;
            }
            *connection_for_task.connection.write().await = None;
            *connection_for_task.agent_capabilities.write().await = None;
            connection_for_task.sessions.clear();
            service_for_task.cancel_pending_permissions_for_connection(&connection_for_task.id);
        });

        let initialize_started_at = Instant::now();
        let initialized = tokio::time::timeout(CLIENT_STARTUP_TIMEOUT, cx_rx).await;
        debug!(
            "ACP startup phase completed: client_id={} connection_id={} phase=initialize duration_ms={} succeeded={}",
            client_id, connection_id, elapsed_ms_u64(initialize_started_at), matches!(&initialized, Ok(Ok(_)))
        );
        let (cx, agent_capabilities, steering) = match initialized {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => {
                connect_task.abort();
                self.stop_connection_instance(&connection).await;
                // The agent is gone; whatever it managed to say on the way out
                // is all anyone has to go on, so put it in front of the user
                // rather than only in the log.
                return Err(OpenBitFunError::service(startup_exit_error_message(
                    client_id,
                    &stderr_tail.drained_detail().await,
                )));
            }
            Err(_) => {
                warn!(
                        "ACP client startup timed out during initialize: id={} connection_id={} timeout_secs={}",
                        client_id,
                        connection_id,
                        CLIENT_STARTUP_TIMEOUT_SECS
                    );
                connect_task.abort();
                self.stop_connection_instance(&connection).await;
                return Err(startup_timeout_error(client_id, "initialize"));
            }
        };
        let mut status = connection.status.write().await;
        if *status != AcpClientStatus::Starting {
            drop(status);
            self.stop_connection_instance(&connection).await;
            return Err(OpenBitFunError::cancelled(
                "ACP client stopped during initialization",
            ));
        }
        *connection.connection.write().await = Some(cx);
        connection
            .supports_steering
            .store(steering, Ordering::Release);
        *connection.agent_capabilities.write().await = Some(agent_capabilities);
        *status = AcpClientStatus::Running;
        info!(
            "ACP client started: id={} remote_connection_id={} duration_ms={}",
            client_id,
            remote_connection_id.as_deref().unwrap_or(""),
            elapsed_ms_u64(started_at)
        );
        Ok(())
    }

    pub async fn stop_client(self: &Arc<Self>, client_id: &str) -> OpenBitFunResult<()> {
        let connection_ids = self
            .clients
            .iter()
            .filter(|entry| entry.value().client_id == client_id)
            .map(|entry| entry.key().clone())
            .collect::<Vec<_>>();
        for connection_id in connection_ids {
            self.stop_connection(&connection_id).await?;
        }
        Ok(())
    }

    async fn stop_connection(self: &Arc<Self>, connection_id: &str) -> OpenBitFunResult<()> {
        let Some(client) = self.clients.get(connection_id).map(|entry| entry.clone()) else {
            return Ok(());
        };

        self.stop_connection_instance(&client).await;
        Ok(())
    }

    async fn stop_connection_instance(&self, client: &Arc<AcpClientConnection>) {
        // A concurrent startup must wait until this instance is out of the registry.
        let mut status = client.status.write().await;
        if let Some(tx) = client.shutdown_tx.lock().await.take() {
            let _ = tx.send(());
        }
        if let Some(child) = client.child.lock().await.take() {
            terminate_child_process_tree(&client.id, child).await;
        }
        *client.connection.write().await = None;
        *client.agent_capabilities.write().await = None;
        for session in client.sessions.iter() {
            session.released.store(true, Ordering::Release);
        }
        client.sessions.clear();
        for handle in client.cancel_handles.iter() {
            let key = (client.id.clone(), handle.session_id.clone());
            self.session_permission_modes.remove(&key);
            self.remote_session_contexts.remove(&key);
        }
        client.cancel_handles.clear();
        self.cancel_pending_permissions_for_connection(&client.id);
        *status = AcpClientStatus::Stopped;
        self.clients
            .remove_if(&client.id, |_, current| Arc::ptr_eq(current, client));
        info!(
            "ACP client stopped: id={} client_id={}",
            client.id, client.client_id
        );
    }

    pub async fn release_openbitfun_session(self: &Arc<Self>, openbitfun_session_id: &str) -> bool {
        // Session setup holds the protocol lock and may hand it straight to the
        // prompt. Retire its pending send before waiting for that lock.
        self.executions
            .cancel_pending(openbitfun_session_id, None, None);
        self.cancel_pending_permissions_for_openbitfun_session(openbitfun_session_id);
        let session_key_prefix = format!("{}:", openbitfun_session_id);
        let clients = self
            .clients
            .iter()
            .map(|entry| entry.value().clone())
            .collect::<Vec<_>>();
        let mut released = false;
        let mut idle_clients = Vec::new();

        for client in clients {
            let session_keys = client
                .sessions
                .iter()
                .filter(|entry| entry.key().starts_with(&session_key_prefix))
                .map(|entry| entry.key().clone())
                .collect::<Vec<_>>();
            if session_keys.is_empty() {
                if client.id
                    == session_client_connection_id(&client.client_id, openbitfun_session_id)
                {
                    released = true;
                    idle_clients.push(client);
                }
                continue;
            }

            released = true;
            let supports_close = client
                .agent_capabilities
                .read()
                .await
                .as_ref()
                .and_then(|capabilities| capabilities.session_capabilities.close.as_ref())
                .is_some();

            for session_key in session_keys {
                let active_session_id =
                    if let Some((_, session)) = client.sessions.remove(&session_key) {
                        session.released.store(true, Ordering::Release);
                        // A prompt owns the protocol mutex until it finishes. Wake it
                        // before waiting, including when the agent ignores cancellation.
                        let mut session = match session.protocol.try_lock() {
                            Ok(guard) => guard,
                            Err(_) => {
                                if let Some(handle) = client.cancel_handles.get(&session_key) {
                                    let _ = handle.cancel();
                                }
                                session.protocol.lock().await
                            }
                        };
                        let session_id = session
                            .active
                            .as_ref()
                            .map(|active| active.session_id().to_string());
                        session.active = None;
                        session_id
                    } else {
                        None
                    };
                let cancel_handle = client
                    .cancel_handles
                    .remove(&session_key)
                    .map(|(_, handle)| handle);
                let remote_session_id = cancel_handle
                    .as_ref()
                    .map(|handle| handle.session_id.clone())
                    .or(active_session_id);

                let Some(remote_session_id) = remote_session_id else {
                    continue;
                };

                let key = (client.id.clone(), remote_session_id.clone());
                self.session_permission_modes.remove(&key);
                self.remote_session_contexts.remove(&key);
                let connection = cancel_handle
                    .as_ref()
                    .map(|handle| handle.connection.clone());
                close_or_cancel_remote_session(
                    &client,
                    connection,
                    &remote_session_id,
                    supports_close,
                )
                .await;
            }

            if client.id != client.client_id
                && client.sessions.is_empty()
                && client.cancel_handles.is_empty()
            {
                idle_clients.push(client);
            }
        }

        for client in idle_clients {
            self.stop_connection_instance(&client).await;
        }

        self.executions.release(openbitfun_session_id);
        self.turn_writes.remove(openbitfun_session_id);
        released
    }

    pub async fn delete_flow_session_record(
        &self,
        session_storage_path: &Path,
        openbitfun_session_id: &str,
    ) -> OpenBitFunResult<()> {
        self.session_persistence
            .delete_flow_session_record(session_storage_path, openbitfun_session_id)
            .await?;
        self.forget_session_recovery(openbitfun_session_id);
        Ok(())
    }

    pub fn forget_session_recovery(&self, openbitfun_session_id: &str) {
        let prefix = format!("{openbitfun_session_id}:");
        self.required_restores
            .retain(|key, _| !key.starts_with(&prefix));
    }

    pub async fn load_json_config(&self) -> OpenBitFunResult<String> {
        // The editor must be able to open a stored document that needs repair.
        let document = config_document(self.load_config_value().await?);
        serde_json::to_string_pretty(&document).map_err(|error| {
            OpenBitFunError::config(format!("Failed to render ACP config: {}", error))
        })
    }

    pub async fn save_json_config(self: &Arc<Self>, json_config: &str) -> OpenBitFunResult<()> {
        let value: serde_json::Value = serde_json::from_str(json_config).map_err(|error| {
            OpenBitFunError::config(format!("Invalid ACP client JSON config: {}", error))
        })?;
        let document = config_document(value);
        parse_config_value(document.clone())?;
        self.config_service
            .set_config(CONFIG_PATH, document)
            .await?;
        self.initialize_all().await?;
        *self.local_requirement_probes.write().await = None;
        self.remote_capability_store.clear().await
    }

    /// Add a preset without replacing an existing user configuration.
    pub async fn add_client_preset(self: &Arc<Self>, client_id: &str) -> OpenBitFunResult<()> {
        let preset = default_config_for_builtin_client(client_id)
            .ok_or_else(|| OpenBitFunError::NotFound(format!("Unknown ACP preset: {client_id}")))?;
        self.config_service
            .update_config_or_insert(
                CONFIG_PATH,
                Some(json!({ "acpClients": {} })),
                |value: &mut serde_json::Value| {
                    let config = parse_config_value(value.clone())?;
                    if !config.acp_clients.contains_key(client_id) {
                        *value = config_document(value.take());
                        value["acpClients"][client_id] = serde_json::to_value(&preset)?;
                    }
                    Ok(())
                },
            )
            .await?;
        self.initialize_all().await?;
        *self.local_requirement_probes.write().await = None;
        self.remote_capability_store.clear().await
    }

    /// Updates the named client's stored mode and refreshes configured tools.
    pub async fn set_client_permission_mode(
        self: &Arc<Self>,
        client_id: &str,
        mode: AcpClientPermissionMode,
    ) -> OpenBitFunResult<Vec<AcpClientInfo>> {
        let changed = self
            .config_service
            .update_config(CONFIG_PATH, |value: &mut serde_json::Value| {
                set_permission_mode_in_config(value, client_id, mode)
            })
            .await?;
        if changed {
            self.initialize_all().await?;
        }
        self.list_clients().await
    }

    pub async fn submit_permission_response(
        &self,
        request: SubmitAcpPermissionResponseRequest,
    ) -> OpenBitFunResult<AcpClientPermissionResponse> {
        let Some((_, pending)) = self.pending_permissions.remove(&request.permission_id) else {
            return Err(OpenBitFunError::NotFound(format!(
                "ACP permission request not found: {}",
                request.permission_id
            )));
        };
        if let Some(turn) = &pending.dialog_turn_id {
            let session = &pending.openbitfun_session_id;
            if !self
                .executions
                .running_turn(session)
                .is_some_and(|(_, current)| current == *turn)
            {
                // Dropping the sender cancels the original request.
                return Err(OpenBitFunError::validation(
                    "This ACP permission belongs to a retired turn.",
                ));
            }
        }

        let option_id = request
            .option_id
            .or_else(|| select_permission_option_id(&pending.options, request.approve));
        let response = permission_response(option_id);
        let _ = pending.sender.send(response);
        Ok(AcpClientPermissionResponse {
            permission_id: request.permission_id,
            resolved: true,
        })
    }

    /// Observing a view never spawns an agent or waits for its protocol lock.
    pub async fn observe_session_options(
        &self,
        client_id: &str,
        session_id: &str,
        cwd: Option<&str>,
        storage: Option<&Path>,
    ) -> OpenBitFunResult<AcpSessionOptions> {
        let connection_id = session_client_connection_id(client_id, session_id);
        let directory = cwd
            .map(PathBuf::from)
            .or_else(|| std::env::current_dir().ok());
        if let (Some(directory), Some(client)) = (directory, self.clients.get(&connection_id)) {
            if let Some(handle) = client
                .sessions
                .get(&build_session_key(session_id, client_id, &directory))
            {
                if let Some(options) = handle.metadata.borrow().clone() {
                    return Ok(options);
                }
            }
        }
        let mut options = match storage {
            Some(path) => {
                self.session_persistence
                    .saved_options(path, session_id, client_id)
                    .await?
            }
            None => AcpSessionOptions::before_first_snapshot(),
        };
        options.supports_agent_handoff = true;
        options.agent_disconnected = true;
        options.available_commands.get_or_insert_with(Vec::new);
        Ok(options)
    }

    pub async fn get_session_options(
        self: &Arc<Self>,
        client_id: &str,
        workspace_path: Option<String>,
        remote_connection_id: Option<String>,
        session_storage_path: Option<PathBuf>,
        openbitfun_session_id: String,
    ) -> OpenBitFunResult<AcpSessionOptions> {
        let started_at = Instant::now();
        let (resolved, mut session) = loop {
            let resolved = self
                .resolve_or_create_client_session(
                    client_id,
                    workspace_path.clone(),
                    remote_connection_id.as_deref(),
                    &openbitfun_session_id,
                )
                .await?;
            let metadata = resolved.session.metadata_or_lock().await;
            if resolved.client.detached_after_stop.load(Ordering::Acquire) {
                continue;
            }
            match metadata {
                AcpMetadataRead::Snapshot(options) => return Ok(options),
                AcpMetadataRead::Protocol(session) => break (resolved, session),
            }
        };
        self.ensure_remote_session(
            &resolved.client,
            &resolved.session_key,
            &resolved.cwd,
            &openbitfun_session_id,
            session_storage_path.as_deref(),
            &mut session,
        )
        .await?;
        let updated = drain_pending_session_metadata_updates(&mut session, false).await?;
        let options = session.publish_metadata();
        if updated {
            if let Some(path) = session_storage_path.as_deref() {
                self.session_persistence
                    .save_options(path, &openbitfun_session_id, client_id, &options)
                    .await?;
            }
        }
        debug!(
            "ACP session metadata loaded: client_id={} session_id={} duration_ms={}",
            client_id,
            openbitfun_session_id,
            elapsed_ms_u64(started_at)
        );
        Ok(options)
    }

    pub async fn get_session_commands(
        self: &Arc<Self>,
        client_id: &str,
        workspace_path: Option<String>,
        remote_connection_id: Option<String>,
        session_storage_path: Option<PathBuf>,
        openbitfun_session_id: String,
    ) -> OpenBitFunResult<Vec<AcpAvailableCommand>> {
        let options = self
            .get_session_options(
                client_id,
                workspace_path,
                remote_connection_id,
                session_storage_path,
                openbitfun_session_id,
            )
            .await?;
        Ok(options.available_commands.unwrap_or_default())
    }

    pub async fn set_session_model(
        self: &Arc<Self>,
        request: SetAcpSessionModelRequest,
        session_storage_path: Option<PathBuf>,
    ) -> OpenBitFunResult<AcpSessionOptions> {
        let mut resolved = self
            .resolve_or_create_client_session(
                &request.client_id,
                request.workspace_path,
                request.remote_connection_id.as_deref(),
                &request.session_id,
            )
            .await?;

        let mut session = self
            .lock_current_session(
                &mut resolved,
                &request.session_id,
                request.remote_connection_id.as_deref(),
            )
            .await?;
        self.ensure_remote_session(
            &resolved.client,
            &resolved.session_key,
            &resolved.cwd,
            &request.session_id,
            session_storage_path.as_deref(),
            &mut session,
        )
        .await?;
        session.publish_metadata();
        let model_options = session_options_from_state(
            session.models.as_ref(),
            &session.config_options,
            session.context_usage.as_ref(),
            false,
        );
        // Saved catalogs may still contain legacy IDs. Keep those requests on
        // the legacy setter instead of translating them into config values.
        let prefers_config_models = model_options.model_config_id.is_some();
        let mut selected_config_id = model_options.model_config_id.filter(|_| {
            model_options
                .available_models
                .iter()
                .any(|model| model.id == request.model_id)
                || !session.models.as_ref().is_some_and(|models| {
                    models
                        .available_models
                        .iter()
                        .any(|model| model.model_id.to_string() == request.model_id)
                })
        });
        let active = session
            .active
            .as_ref()
            .ok_or_else(|| OpenBitFunError::service("ACP session was not initialized"))?;
        let remote_session_id = active.session_id().to_string();
        let connection = active.connection();

        if selected_config_id.is_none() {
            if session.models.is_none() {
                return Err(OpenBitFunError::NotFound(
                    "ACP session does not expose selectable models".to_string(),
                ));
            }
            match connection
                .send_request(SetSessionModelRequest::new(
                    remote_session_id.clone(),
                    request.model_id.clone(),
                ))
                .block_task()
                .await
                .map_err(protocol_error)
            {
                Ok(_) => {
                    if let Some(models) = session.models.as_mut() {
                        models.current_model_id = request.model_id.clone().into();
                    }
                    session.legacy_model_selected = true;
                }
                Err(error) => {
                    // Preserve the existing fallback for agents without a declared
                    // model config; declared configs must not receive legacy-only IDs.
                    selected_config_id =
                        model_config_id(&session.config_options).filter(|_| !prefers_config_models);
                    if selected_config_id.is_none() {
                        return Err(error);
                    }
                }
            }
        }

        if let Some(config_id) = selected_config_id {
            let response = connection
                .send_request(SetSessionConfigOptionRequest::new(
                    remote_session_id,
                    config_id,
                    SessionConfigOptionValue::value_id(request.model_id.clone()),
                ))
                .block_task()
                .await
                .map_err(protocol_error)?;
            session.set_config_options(response.config_options);
        }

        let options = session.publish_metadata();
        if let Some(path) = session_storage_path.as_deref() {
            self.session_persistence
                .save_options(path, &request.session_id, &request.client_id, &options)
                .await?;
        }
        Ok(options)
    }

    pub async fn set_session_config_option(
        self: &Arc<Self>,
        request: SetAcpSessionConfigOptionRequest,
        session_storage_path: Option<PathBuf>,
    ) -> OpenBitFunResult<AcpSessionOptions> {
        let mut resolved = self
            .resolve_or_create_client_session(
                &request.client_id,
                request.workspace_path,
                request.remote_connection_id.as_deref(),
                &request.session_id,
            )
            .await?;

        let mut session = self
            .lock_current_session(
                &mut resolved,
                &request.session_id,
                request.remote_connection_id.as_deref(),
            )
            .await?;
        self.ensure_remote_session(
            &resolved.client,
            &resolved.session_key,
            &resolved.cwd,
            &request.session_id,
            session_storage_path.as_deref(),
            &mut session,
        )
        .await?;
        session.publish_metadata();
        let active = session
            .active
            .as_ref()
            .ok_or_else(|| OpenBitFunError::service("ACP session was not initialized"))?;
        let remote_session_id = active.session_id().to_string();
        let connection = active.connection();

        if !session
            .config_options
            .iter()
            .any(|option| option.id.to_string() == request.config_id)
        {
            return Err(OpenBitFunError::NotFound(format!(
                "ACP session config option not found: {}",
                request.config_id
            )));
        }

        let response = connection
            .send_request(SetSessionConfigOptionRequest::new(
                remote_session_id,
                request.config_id,
                request.value.into_protocol_value(),
            ))
            .block_task()
            .await
            .map_err(protocol_error)?;
        session.set_config_options(response.config_options);
        let options = session.publish_metadata();
        if let Some(path) = session_storage_path.as_deref() {
            self.session_persistence
                .save_options(path, &request.session_id, &request.client_id, &options)
                .await?;
        }
        Ok(options)
    }

    async fn prepare_prompt_session(
        self: &Arc<Self>,
        resolved: &mut ResolvedClientSession,
        session_id: &str,
        remote_connection: Option<&str>,
        storage: Option<&Path>,
        timeout_seconds: Option<u64>,
    ) -> OpenBitFunResult<(
        OwnedMutexGuard<AcpRemoteSession>,
        watch::Receiver<()>,
        Option<tokio::time::Instant>,
    )> {
        let prepare = async {
            let mut session = self
                .lock_current_session(resolved, session_id, remote_connection)
                .await?;
            let stop = session.stop_requested.subscribe();
            if resolved.session.released.load(Ordering::Acquire) {
                return Err(OpenBitFunError::cancelled(
                    "ACP prompt was released during session setup",
                ));
            }
            self.ensure_remote_session(
                &resolved.client,
                &resolved.session_key,
                &resolved.cwd,
                session_id,
                storage,
                &mut session,
            )
            .await?;
            session.publish_metadata();
            Ok::<_, OpenBitFunError>((session, stop))
        };
        // A setup timeout has no execution side effects. Once submitted, only
        // the prompt owner can expire its deadline and retire the connection.
        if let Some(seconds) = timeout_seconds.filter(|seconds| *seconds > 0) {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(seconds);
            let (session, stop) =
                tokio::time::timeout_at(deadline, prepare)
                    .await
                    .map_err(|_| {
                        OpenBitFunError::tool(format!(
                            "ACP session setup timed out after {seconds}s"
                        ))
                    })??;
            Ok((session, stop, Some(deadline)))
        } else {
            let (session, stop) = prepare.await?;
            Ok((session, stop, None))
        }
    }

    pub async fn prompt_agent(
        self: &Arc<Self>,
        client_id: &str,
        prompt: String,
        workspace_path: Option<String>,
        remote_connection_id: Option<String>,
        openbitfun_session_id: String,
        session_storage_path: Option<PathBuf>,
        timeout_seconds: Option<u64>,
    ) -> OpenBitFunResult<String> {
        self.prompt_with_origin(
            client_id,
            prompt,
            workspace_path,
            remote_connection_id,
            openbitfun_session_id,
            session_storage_path,
            timeout_seconds,
            None,
        )
        .await
    }

    async fn prompt_with_origin(
        self: &Arc<Self>,
        client_id: &str,
        prompt: String,
        workspace_path: Option<String>,
        remote_connection_id: Option<String>,
        openbitfun_session_id: String,
        session_storage_path: Option<PathBuf>,
        timeout_seconds: Option<u64>,
        origin: Option<delegation::Origin>,
    ) -> OpenBitFunResult<String> {
        let mut resolved = self
            .resolve_or_create_client_session(
                client_id,
                workspace_path,
                remote_connection_id.as_deref(),
                &openbitfun_session_id,
            )
            .await?;

        let mut unconfirmed = None;
        let run = async {
            let (mut session, stop_requested, deadline) = self
                .prepare_prompt_session(
                    &mut resolved,
                    &openbitfun_session_id,
                    remote_connection_id.as_deref(),
                    session_storage_path.as_deref(),
                    timeout_seconds,
                )
                .await?;
            if stop_requested.has_changed().unwrap_or(false) {
                return Err(OpenBitFunError::cancelled(
                    "ACP prompt cancelled before submission",
                ));
            }
            let active = session
                .active
                .as_ref()
                .ok_or_else(|| OpenBitFunError::service("ACP session was not initialized"))?;
            let remote_session_id = active.session_id().to_string();
            let _turn =
                delegation::activate(self, &session, &resolved, &openbitfun_session_id, origin)
                    .await?;
            let prompt = delegation::wire_prompt(&_turn, prompt);
            let mut prompt = AcpPrompt::start(active, prompt, None, deadline, stop_requested);
            let result = read_turn_to_string(&mut session, &mut prompt).await;
            if matches!(result, Err(OpenBitFunError::OutcomeUnknown(_))) {
                unconfirmed = Some((session, remote_session_id));
            }
            result
        };

        let result = run.await;
        if let Some((_session_guard, remote_id)) = unconfirmed {
            self.detach_unconfirmed_prompt(
                &resolved,
                &openbitfun_session_id,
                session_storage_path.as_deref(),
                &remote_id,
            )
            .await?;
        }
        result
    }

    pub async fn prompt_agent_stream<F>(
        self: &Arc<Self>,
        client_id: &str,
        prompt: String,
        workspace_path: Option<String>,
        remote_connection_id: Option<String>,
        openbitfun_session_id: String,
        admitted_turn: Option<&str>,
        session_storage_path: Option<PathBuf>,
        timeout_seconds: Option<u64>,
        mut on_event: F,
    ) -> OpenBitFunResult<()>
    where
        F: FnMut(AcpClientStreamEvent) -> OpenBitFunResult<()> + Send,
    {
        if self.executions.is_cancelling(&openbitfun_session_id) {
            return on_event(AcpClientStreamEvent::Cancelled);
        }
        // Starting the agent and its handshake can take a minute, and so can the
        // session setup below. Both run on their own tasks so a stop settles this
        // turn at once; released handles fence detached setup from reattaching.
        let mut cancel = match admitted_turn {
            Some(turn) => {
                let Some(receiver) =
                    self.executions
                        .pending_cancellation(&openbitfun_session_id, turn, client_id)
                else {
                    return on_event(AcpClientStreamEvent::Cancelled);
                };
                Some(receiver)
            }
            None => None,
        };
        let admission_required = admitted_turn.is_some();
        let delegation_origin = admitted_turn
            .filter(|_| {
                remote_connection_id.is_none()
                    && workspace_path
                        .as_deref()
                        .is_some_and(|path| Path::new(path).is_absolute())
            })
            .map(|turn| delegation::Origin::root(turn, client_id));
        let resolving = tokio::spawn({
            let service = self.clone();
            let client_id = client_id.to_owned();
            let session_id = openbitfun_session_id.clone();
            let remote_connection = remote_connection_id.clone();
            async move {
                let result = service
                    .resolve_or_create_client_session(
                        &client_id,
                        workspace_path,
                        remote_connection.as_deref(),
                        &session_id,
                    )
                    .await;
                if let Ok(resolved) = &result {
                    if admission_required && !service.executions.has_session(&session_id) {
                        resolved.client.sessions.remove(&resolved.session_key);
                        return Err(OpenBitFunError::cancelled(
                            "ACP prompt was released during session setup",
                        ));
                    }
                }
                result
            }
        });
        let resolved = tokio::select! {
            joined = resolving => joined.map_err(|error| {
                OpenBitFunError::service(format!("ACP client startup task failed: {error}"))
            })?,
            () = stopped(&mut cancel) => return on_event(AcpClientStreamEvent::Cancelled),
        };
        if self.executions.is_cancelling(&openbitfun_session_id) {
            return on_event(AcpClientStreamEvent::Cancelled);
        }
        let mut resolved = resolved?;

        let mut unconfirmed = None;
        let run = async {
            // Setup can wait behind another restore or replay a long history. It
            // runs on its own task so a stop settles this turn immediately. The
            // session handle remains fenced while release retires the restore.
            let setup = tokio::spawn({
                let service = self.clone();
                let mut working = resolved.clone();
                let session_id = openbitfun_session_id.clone();
                let remote_connection = remote_connection_id.clone();
                let storage = session_storage_path.clone();
                async move {
                    if (admission_required && !service.executions.has_session(&session_id))
                        || working.session.released.load(Ordering::Acquire)
                    {
                        return (
                            working,
                            Err(OpenBitFunError::cancelled(
                                "ACP prompt was released during session setup",
                            )),
                        );
                    }
                    let prepared = service
                        .prepare_prompt_session(
                            &mut working,
                            &session_id,
                            remote_connection.as_deref(),
                            storage.as_deref(),
                            timeout_seconds,
                        )
                        .await;
                    (working, prepared)
                }
            });
            let (rebound, prepared) = tokio::select! {
                joined = setup => joined.map_err(|error| {
                    OpenBitFunError::service(format!("ACP session setup task failed: {error}"))
                })?,
                () = stopped(&mut cancel) => return on_event(AcpClientStreamEvent::Cancelled),
            };
            resolved = rebound;
            if self.executions.is_cancelling(&openbitfun_session_id) {
                return on_event(AcpClientStreamEvent::Cancelled);
            }
            let (mut session, stop_requested, deadline) = prepared?;
            if let (Some(path), Some(mut data)) = (
                session_storage_path.as_deref(),
                self.executions.pending_turn(&openbitfun_session_id),
            ) {
                let gate = self.turn_gate(&openbitfun_session_id);
                let _write = gate.lock().await;
                self.session_persistence
                    .place_pending_turn(path, &mut data)
                    .await?;
                self.executions
                    .placed_pending_turn(&openbitfun_session_id, data.turn_index);
            }
            if stop_requested.has_changed().unwrap_or(false) {
                return on_event(AcpClientStreamEvent::Cancelled);
            }
            let active = session
                .active
                .as_ref()
                .ok_or_else(|| OpenBitFunError::service("ACP session was not initialized"))?;
            let remote_session_id = active.session_id().to_string();
            let is_slash_command = prompt.trim_start().starts_with('/');
            let _turn = delegation::activate(
                self,
                &session,
                &resolved,
                &openbitfun_session_id,
                delegation_origin,
            )
            .await?;
            let Some(mut prompt) = self.executions.submit_prompt(
                &openbitfun_session_id,
                admitted_turn,
                |message_id, handoff| {
                    AcpPrompt::start(
                        active,
                        delegation::wire_prompt(
                            &_turn,
                            handoff.map(str::to_owned).unwrap_or(prompt),
                        ),
                        message_id,
                        deadline,
                        stop_requested,
                    )
                },
            ) else {
                return on_event(AcpClientStreamEvent::Cancelled);
            };
            if let Some(turn) = admitted_turn {
                self.executions.set_steering_target(
                    &openbitfun_session_id,
                    turn,
                    &remote_session_id,
                );
            }
            let mut round_tracker = AcpStreamRoundTracker::new();
            let mut tool_call_tracker = AcpToolCallTracker::new();

            loop {
                let message = {
                    let active = session.active.as_mut().ok_or_else(|| {
                        OpenBitFunError::service("ACP session was not initialized")
                    })?;
                    prompt
                        .read_update(active)
                        .await
                        .map_err(OpenBitFunError::from)
                };
                let message = match message {
                    Err(error @ OpenBitFunError::OutcomeUnknown(_)) => {
                        unconfirmed = Some((session, remote_session_id));
                        return Err(error);
                    }
                    result => result?,
                };

                match message {
                    SessionMessage::SessionMessage(dispatch) => {
                        let events = acp_dispatch_to_stream_events_with_tracker(
                            dispatch,
                            &mut tool_call_tracker,
                        )
                        .await?;
                        update_session_from_events(&mut session, &events);
                        if events.iter().any(|e| {
                            matches!(
                                e,
                                AcpClientStreamEvent::ConfigOptionsUpdated(_)
                                    | AcpClientStreamEvent::AvailableCommandsUpdated(_)
                            )
                        }) {
                            if let Some(path) = session_storage_path.as_deref() {
                                if let Err(error) = self
                                    .session_persistence
                                    .save_options(
                                        path,
                                        &openbitfun_session_id,
                                        client_id,
                                        &session.publish_metadata(),
                                    )
                                    .await
                                {
                                    warn!("Failed to persist ACP session options: session_id={openbitfun_session_id}, error={error}");
                                }
                            }
                        }
                        for event in events {
                            for event in round_tracker.apply(event) {
                                on_event(event)?;
                            }
                        }
                    }
                    SessionMessage::StopReason(stop_reason) => {
                        drain_pending_turn_updates(
                            &mut session,
                            &mut tool_call_tracker,
                            &mut round_tracker,
                            &mut on_event,
                        )
                        .await?;
                        let final_options = session.publish_metadata();
                        if let Some(path) = session_storage_path.as_deref() {
                            if let Err(error) = self
                                .session_persistence
                                .save_options(
                                    path,
                                    &openbitfun_session_id,
                                    client_id,
                                    &final_options,
                                )
                                .await
                            {
                                warn!("Failed to persist final ACP session options: session_id={openbitfun_session_id}, error={error}");
                            }
                        }
                        if matches!(stop_reason, StopReason::Cancelled) {
                            on_event(AcpClientStreamEvent::Cancelled)?;
                            break;
                        }
                        if let Some(error) = empty_acp_turn_error(
                            client_id,
                            final_options.current_model_id.as_deref(),
                            is_slash_command,
                            round_tracker.has_visible_output(),
                        ) {
                            warn!(
                                "ACP client finished without visible output: client_id={}, session_id={}, model={:?}, stop_reason={:?}",
                                client_id, openbitfun_session_id, final_options.current_model_id, stop_reason
                            );
                            return Err(error);
                        }
                        on_event(AcpClientStreamEvent::Completed)?;
                        break;
                    }
                    _ => {}
                }
            }
            Ok(())
        };

        let result = run.await;
        if let Some((_session_guard, remote_id)) = unconfirmed {
            self.detach_unconfirmed_prompt(
                &resolved,
                &openbitfun_session_id,
                session_storage_path.as_deref(),
                &remote_id,
            )
            .await?;
        }
        self.cancel_pending_permissions_for_openbitfun_session(&openbitfun_session_id);
        result
    }

    async fn detach_unconfirmed_prompt(
        &self,
        resolved: &ResolvedClientSession,
        openbitfun_session_id: &str,
        session_storage_path: Option<&Path>,
        remote_session_id: &str,
    ) -> OpenBitFunResult<()> {
        self.cancel_pending_permissions_for_remote_session(&resolved.client.id, remote_session_id);
        self.cancel_pending_permissions_for_openbitfun_session(openbitfun_session_id);
        self.required_restores
            .insert(resolved.session_key.clone(), remote_session_id.to_string());
        let saved = if let Some(path) = session_storage_path {
            self.session_persistence
                .require_restore(
                    path,
                    openbitfun_session_id,
                    &resolved.client.client_id,
                    remote_session_id,
                )
                .await
        } else {
            Ok(())
        };
        resolved
            .client
            .detached_after_stop
            .store(true, Ordering::Release);
        self.stop_connection_instance(&resolved.client).await;
        saved.map_err(|error| {
            warn!("Failed to persist required ACP session restore: session_id={openbitfun_session_id} error={error}");
            OpenBitFunError::OutcomeUnknown(format!(
                "The ACP agent did not confirm the stop. Recovery information could not be saved for the next app start. Check the previous work before retrying in this session: {error}"
            ))
        })
    }

    pub async fn cancel_agent_session(
        self: &Arc<Self>,
        client_id: &str,
        workspace_path: Option<String>,
        openbitfun_session_id: String,
        expected_turn_id: Option<&str>,
    ) -> OpenBitFunResult<()> {
        if self
            .executions
            .cancel_pending(&openbitfun_session_id, Some(client_id), expected_turn_id)
        {
            return Ok(());
        }
        let connection_id = session_client_connection_id(client_id, &openbitfun_session_id);
        let client = self
            .clients
            .get(&connection_id)
            .map(|entry| entry.clone())
            .ok_or_else(|| {
                OpenBitFunError::service(format!("ACP client is not running: {}", client_id))
            })?;

        let cwd = workspace_path
            .map(PathBuf::from)
            .or_else(|| std::env::current_dir().ok())
            .ok_or_else(|| OpenBitFunError::validation("Workspace path is required".to_string()))?;
        let session_key = build_session_key(&openbitfun_session_id, client_id, &cwd);
        let handle = client.cancel_handles.get(&session_key).ok_or_else(|| {
            OpenBitFunError::NotFound(format!(
                "ACP session is not active for client '{}' in workspace '{}'",
                client_id,
                cwd.display()
            ))
        })?;

        self.executions
            .cancel(&openbitfun_session_id, client_id, expected_turn_id, || {
                self.cancel_pending_permissions_for_openbitfun_session(&openbitfun_session_id);
                handle.cancel().map_err(|error| error.to_string())
            })
            .map_err(OpenBitFunError::service)
    }

    pub async fn cancel_openbitfun_session(
        self: &Arc<Self>,
        openbitfun_session_id: &str,
    ) -> OpenBitFunResult<bool> {
        self.cancel_pending_permissions_for_openbitfun_session(openbitfun_session_id);
        if self
            .executions
            .cancel_pending(openbitfun_session_id, None, None)
        {
            return Ok(true);
        }
        let running = self.executions.running_turn(openbitfun_session_id);
        if running.is_none() && self.executions.has_session(openbitfun_session_id) {
            return Ok(false);
        }
        for client in self.clients.iter().map(|entry| entry.value().clone()) {
            if running
                .as_ref()
                .is_some_and(|(owner, _)| owner != &client.client_id)
            {
                continue;
            }
            let handle = client
                .cancel_handles
                .iter()
                .find(|entry| entry.openbitfun_session_id == openbitfun_session_id)
                .map(|entry| entry.value().clone());

            if let Some(handle) = handle {
                self.executions
                    .cancel(
                        openbitfun_session_id,
                        &client.client_id,
                        running.as_ref().map(|(_, turn)| turn.as_str()),
                        || handle.cancel().map_err(|error| error.to_string()),
                    )
                    .map_err(OpenBitFunError::service)?;
                return Ok(true);
            }
        }

        Ok(false)
    }

    fn cancel_pending_permissions_matching(&self, predicate: impl Fn(&PendingPermission) -> bool) {
        let matching_ids = self
            .pending_permissions
            .iter()
            .filter(|entry| predicate(entry.value()))
            .map(|entry| entry.key().clone())
            .collect::<Vec<_>>();
        for permission_id in matching_ids {
            if let Some((_, pending)) = self.pending_permissions.remove(&permission_id) {
                let _ = pending.sender.send(RequestPermissionResponse::new(
                    RequestPermissionOutcome::Cancelled,
                ));
            }
        }
    }

    fn cancel_pending_permissions_for_remote_session(
        &self,
        connection_id: &str,
        remote_session_id: &str,
    ) {
        self.cancel_pending_permissions_matching(|pending| {
            pending.connection_id.as_deref() == Some(connection_id)
                && pending.remote_session_id == remote_session_id
        });
    }

    fn cancel_pending_permissions_for_openbitfun_session(&self, openbitfun_session_id: &str) {
        self.cancel_pending_permissions_matching(|pending| {
            pending.openbitfun_session_id == openbitfun_session_id
        });
    }

    fn cancel_pending_permissions_for_connection(&self, connection_id: &str) {
        self.cancel_pending_permissions_matching(|pending| {
            pending.connection_id.as_deref() == Some(connection_id)
        });
    }

    async fn resolve_client_session(
        self: &Arc<Self>,
        client_id: &str,
        workspace_path: Option<String>,
        remote_connection_id: Option<&str>,
        openbitfun_session_id: &str,
    ) -> OpenBitFunResult<(Arc<AcpClientConnection>, PathBuf, String)> {
        let connection_id = session_client_connection_id(client_id, openbitfun_session_id);
        self.start_client_connection(
            &connection_id,
            client_id,
            workspace_path.as_deref(),
            remote_connection_id,
        )
        .await?;
        let client = self
            .clients
            .get(&connection_id)
            .map(|entry| entry.clone())
            .ok_or_else(|| {
                OpenBitFunError::service(format!("ACP client is not running: {}", client_id))
            })?;

        let cwd = workspace_path
            .map(PathBuf::from)
            .or_else(|| std::env::current_dir().ok())
            .ok_or_else(|| OpenBitFunError::validation("Workspace path is required".to_string()))?;
        let session_key = build_session_key(openbitfun_session_id, client_id, &cwd);
        Ok((client, cwd, session_key))
    }

    async fn resolve_or_create_client_session(
        self: &Arc<Self>,
        client_id: &str,
        workspace_path: Option<String>,
        remote_connection_id: Option<&str>,
        openbitfun_session_id: &str,
    ) -> OpenBitFunResult<ResolvedClientSession> {
        let (client, cwd, session_key) = self
            .resolve_client_session(
                client_id,
                workspace_path,
                remote_connection_id,
                openbitfun_session_id,
            )
            .await?;
        let session = client
            .sessions
            .entry(session_key.clone())
            .or_insert_with(AcpSessionHandle::new)
            .clone();
        Ok(ResolvedClientSession {
            client,
            cwd,
            session_key,
            session,
        })
    }

    // A prompt or metadata request can already be waiting behind the turn
    // that retired this connection. Rebind before submitting any ACP request.
    async fn lock_current_session(
        self: &Arc<Self>,
        resolved: &mut ResolvedClientSession,
        openbitfun_session_id: &str,
        remote_connection_id: Option<&str>,
    ) -> OpenBitFunResult<OwnedMutexGuard<AcpRemoteSession>> {
        loop {
            let session = resolved.session.protocol.clone().lock_owned().await;
            if !resolved.client.detached_after_stop.load(Ordering::Acquire) {
                return Ok(session);
            }
            drop(session);
            *resolved = self
                .resolve_or_create_client_session(
                    &resolved.client.client_id,
                    Some(resolved.cwd.to_string_lossy().into_owned()),
                    remote_connection_id,
                    openbitfun_session_id,
                )
                .await?;
        }
    }

    async fn ensure_remote_session(
        self: &Arc<Self>,
        client: &Arc<AcpClientConnection>,
        session_key: &str,
        cwd: &Path,
        openbitfun_session_id: &str,
        session_storage_path: Option<&Path>,
        session: &mut AcpRemoteSession,
    ) -> OpenBitFunResult<()> {
        if session.active.is_some() {
            return Ok(());
        }
        let cx = client.connection().await?;
        let recovery_id = self.required_restores.get(session_key).map(|id| id.clone());
        let record = match session_storage_path {
            Some(path) => {
                self.session_persistence
                    .manager
                    .load_session_metadata(path, openbitfun_session_id)
                    .await?
            }
            None => None,
        };
        let (saved_id, saved_required) = record
            .as_ref()
            .map(|m| super::session_persistence::client_binding(m, &client.client_id))
            .transpose()?
            .map(super::session_persistence::read_remote_binding)
            .unwrap_or_default();
        let require_restore = recovery_id.is_some() || saved_required;
        let persisted_remote_session_id = recovery_id.or(saved_id);
        let has_history_gap = record.as_ref().is_some_and(|record| {
            super::session_persistence::active_client(record) == Some(client.client_id.as_str())
                && AcpSessionPersistence::has_history_gap(record)
        });
        // A replay that already failed to repair this gap would fail again until
        // the local history changes, so only a metadata read is needed.
        let repair_history = has_history_gap
            && !record
                .as_ref()
                .is_some_and(AcpSessionPersistence::repair_already_attempted);
        if (has_history_gap || require_restore) && persisted_remote_session_id.is_none() {
            return Err(OpenBitFunError::session("The saved ACP conversation has no original agent session ID. Its local history is available, but the agent cannot reattach to it."));
        }
        let capabilities = client.agent_capabilities.read().await;
        let mut strategies = preferred_resume_strategies(
            capabilities.as_ref(),
            persisted_remote_session_id.as_deref(),
            require_restore,
        );
        if repair_history && capabilities.as_ref().is_some_and(|caps| caps.load_session) {
            strategies.retain(|step| *step != AcpRemoteSessionStrategy::Load);
            strategies.insert(0, AcpRemoteSessionStrategy::Load);
        }
        let supports_http = capabilities
            .as_ref()
            .is_some_and(|caps| caps.mcp_capabilities.http);
        drop(capabilities);
        let binding = if client.supports_delegation(supports_http)
            && delegation::has_targets(&self.load_configs().await?, &client.client_id)
        {
            Some(self.delegation.bind().await?)
        } else {
            None
        };
        let servers = binding
            .as_ref()
            .map(|b| vec![b.server()])
            .unwrap_or_default();
        let mut strategies = strategies.into_iter().peekable();

        let mut last_resume_error = None;

        while let Some(strategy) = strategies.next() {
            // ACP v1 delivers the entire transcript before answering session/load.
            // Register the actual session receiver before sending that request.
            let mut existing = if strategy != AcpRemoteSessionStrategy::New {
                persisted_remote_session_id
                    .as_ref()
                    .map(|id| cx.attach_session(NewSessionResponse::new(id.to_owned()), Vec::new()))
                    .transpose()
                    .map_err(protocol_error)?
            } else {
                None
            };
            let mut replay = None;
            let response = match strategy {
                AcpRemoteSessionStrategy::Load | AcpRemoteSessionStrategy::Resume => {
                    let Some(remote_id) = persisted_remote_session_id.as_deref() else {
                        continue;
                    };
                    if strategy == AcpRemoteSessionStrategy::Load {
                        let receiver = existing.as_mut().expect("saved session receiver");
                        self.run_startup_step(
                            client,
                            strategy.startup_phase_name(),
                            SESSION_LOAD_TIMEOUT,
                            replay::load(
                                self,
                                client,
                                &cx,
                                remote_id,
                                cwd,
                                receiver,
                                openbitfun_session_id,
                                repair_history,
                                servers.clone(),
                            ),
                        )
                        .await
                        .map(|(response, history)| {
                            replay = Some(history);
                            new_session_response_from_load(remote_id, response)
                        })
                    } else {
                        self.run_startup_step(
                            client,
                            strategy.startup_phase_name(),
                            CLIENT_STARTUP_TIMEOUT,
                            cx.send_request(
                                ResumeSessionRequest::new(remote_id.to_owned(), cwd)
                                    .mcp_servers(servers.clone()),
                            )
                            .block_task(),
                        )
                        .await
                        .map(|response| new_session_response_from_resume(remote_id, response))
                    }
                }
                AcpRemoteSessionStrategy::New => {
                    self.run_startup_step(
                        client,
                        strategy.startup_phase_name(),
                        CLIENT_STARTUP_TIMEOUT,
                        cx.send_request(NewSessionRequest::new(cwd).mcp_servers(servers.clone()))
                            .block_task(),
                    )
                    .await
                }
            };
            let response = match response {
                Ok(response) => response,
                Err(error) => {
                    let can_try_another_method = matches!(
                        error.code,
                        ErrorCode::MethodNotFound | ErrorCode::ResourceNotFound
                    );
                    let error = protocol_error(error);
                    if require_restore {
                        last_resume_error = Some(error.to_string());
                        break;
                    }
                    if strategies.peek().is_none() || !can_try_another_method {
                        return Err(error);
                    }
                    warn!(
                        "ACP session {} failed, falling back: client_id={}, remote_session_id={:?}, error={}",
                        strategy.as_str(), client.id, persisted_remote_session_id, error
                    );
                    last_resume_error = Some(error.to_string());
                    continue;
                }
            };

            self.attach_remote_session(
                client,
                session_key,
                openbitfun_session_id,
                session_storage_path,
                session,
                response,
                existing,
                replay,
                strategy,
                last_resume_error.clone(),
                require_restore,
            )
            .await?;
            session.delegation = binding;
            if require_restore {
                self.required_restores.remove(session_key);
            }
            return Ok(());
        }

        if let Some(error) = last_resume_error {
            return Err(OpenBitFunError::session(format!(
                "Could not restore the original ACP session. Retry this chat to load its history, or start a new chat to continue separately. Reason: {error}"
            )));
        }
        let reason = if require_restore {
            "The previous ACP turn has an unknown outcome, and this agent does not support loading its saved session."
        } else {
            "This ACP agent does not support resuming or loading a saved session."
        };
        Err(OpenBitFunError::session(format!(
            "{reason} Your local history is available here. Start a new chat to continue with this agent."
        )))
    }

    async fn run_startup_step<T, F>(
        self: &Arc<Self>,
        client: &Arc<AcpClientConnection>,
        phase: &'static str,
        timeout: Duration,
        future: F,
    ) -> Result<T, Error>
    where
        F: Future<Output = Result<T, Error>>,
    {
        let started_at = Instant::now();
        let result = tokio::time::timeout(timeout, future).await;
        debug!(
            "ACP startup phase completed: client_id={} connection_id={} phase={} duration_ms={} succeeded={}",
            client.client_id, client.id, phase, elapsed_ms_u64(started_at), matches!(&result, Ok(Ok(_)))
        );
        match result {
            Ok(result) => result,
            Err(_) => Err(self
                .retire_timed_out_connection(client, phase, timeout)
                .await),
        }
    }

    async fn retire_timed_out_connection(
        &self,
        client: &Arc<AcpClientConnection>,
        phase: &str,
        timeout: Duration,
    ) -> Error {
        warn!(
            "ACP client startup timed out: id={} connection_id={} phase={} timeout_secs={}",
            client.client_id,
            client.id,
            phase,
            timeout.as_secs()
        );
        client.detached_after_stop.store(true, Ordering::Release);
        self.stop_connection_instance(client).await;
        agent_client_protocol::util::internal_error(startup_timeout_error_message(
            &client.client_id,
            phase,
            timeout,
        ))
    }

    async fn attach_remote_session(
        &self,
        client: &Arc<AcpClientConnection>,
        session_key: &str,
        openbitfun_session_id: &str,
        session_storage_path: Option<&Path>,
        session: &mut AcpRemoteSession,
        response: NewSessionResponse,
        existing: Option<ActiveSession<'static, Agent>>,
        replay: Option<replay::History>,
        strategy: AcpRemoteSessionStrategy,
        last_resume_error: Option<String>,
        require_restore: bool,
    ) -> OpenBitFunResult<()> {
        let models = response.models.clone();
        let config_options = response.config_options.clone();
        let active = match existing {
            Some(active) => active,
            None => client
                .connection()
                .await?
                .attach_session(response, Vec::new())
                .map_err(protocol_error)?,
        };
        let metadata = if let Some(mut history) = replay {
            let metadata = std::mem::take(&mut history.metadata);
            if let Some(path) = session_storage_path {
                // Writers of this session's history take the same gate.
                let gate = self.turn_gate(openbitfun_session_id);
                let _write = gate.lock().await;
                history
                    .reconcile(&self.session_persistence, path, openbitfun_session_id)
                    .await?;
            }
            metadata
        } else {
            Vec::new()
        };
        let remote_session_id = active.session_id().to_string();
        if let Some(session_storage_path) = session_storage_path {
            self.session_persistence
                .update_remote_session_state(
                    session_storage_path,
                    openbitfun_session_id,
                    &client.client_id,
                    &remote_session_id,
                    strategy.as_str(),
                    last_resume_error,
                    require_restore,
                )
                .await?;
        }
        if client.connection.read().await.is_some() {
            let key = (client.id.clone(), remote_session_id);
            self.session_permission_modes
                .insert(key.clone(), client.config.permission_mode);
            self.remote_session_contexts.insert(
                key,
                AcpRemoteSessionContext {
                    openbitfun_session_id: openbitfun_session_id.to_string(),
                    client_id: client.client_id.clone(),
                    connection_id: client.id.clone(),
                    cwd: PathBuf::from(
                        session_key
                            .split_once(':')
                            .and_then(|(_, rest)| rest.split_once(':'))
                            .map(|(_, path)| path)
                            .unwrap_or_default(),
                    ),
                },
            );
            client.cancel_handles.insert(
                session_key.to_string(),
                AcpCancelHandle::new(
                    &active,
                    openbitfun_session_id,
                    session.stop_requested.clone(),
                ),
            );
            session.active = Some(active);
        }
        update_session_from_events(session, &metadata);
        session.models = models;
        if let Some(options) = config_options {
            session.set_config_options(options);
        }
        drain_pending_session_metadata_updates(session, true).await?;
        let options = session.publish_metadata();
        if let Some(path) = session_storage_path {
            self.session_persistence
                .save_options(path, openbitfun_session_id, &client.client_id, &options)
                .await?;
        }
        Ok(())
    }

    async fn load_configs(&self) -> OpenBitFunResult<HashMap<String, AcpClientConfig>> {
        Ok(self.load_config_file().await?.acp_clients)
    }

    async fn load_config_file(&self) -> OpenBitFunResult<AcpClientConfigFile> {
        parse_config_value(self.load_config_value().await?)
    }

    async fn load_config_value(&self) -> OpenBitFunResult<serde_json::Value> {
        match self.config_service.get_config(Some(CONFIG_PATH)).await {
            Err(OpenBitFunError::NotFound(_)) => Ok(json!({ "acpClients": {} })),
            result => result,
        }
    }

    async fn register_configured_tools(
        self: &Arc<Self>,
        configs: &HashMap<String, AcpClientConfig>,
    ) {
        let registry = get_global_tool_registry();
        let mut registry = registry.write().await;
        registry.unregister_tools_by_prefix(ACP_TOOL_PREFIX);

        let tools = configs
            .iter()
            .filter(|(_, config)| config.enabled && config.subagent.enabled)
            .map(|(id, config)| {
                Arc::new(AcpAgentTool::new(
                    id.clone(),
                    config,
                    self.clone(),
                    config.permission_mode != AcpClientPermissionMode::AllowOnce
                        && delegation::has_targets(configs, id),
                )) as Arc<dyn openbitfun_core::agentic::tools::framework::Tool>
            })
            .collect::<Vec<_>>();

        for tool in tools {
            debug!("Registering ACP client tool: name={}", tool.name());
            registry.register_tool(tool);
        }
    }

    async fn handle_permission_request(
        self: Arc<Self>,
        request: RequestPermissionRequest,
        connection_id: &str,
    ) -> Result<RequestPermissionResponse, Error> {
        let session_id = request.session_id.to_string();
        let key = (connection_id.to_owned(), session_id.clone());
        let context = self
            .remote_session_contexts
            .get(&key)
            .map(|entry| entry.value().clone());
        let mut dialog_turn_id = None;
        if let Some(ctx) = &context {
            match self.executions.running_turn(&ctx.openbitfun_session_id) {
                Some((owner, turn)) if owner == ctx.client_id => dialog_turn_id = Some(turn),
                None if !self.executions.has_session(&ctx.openbitfun_session_id) => {}
                _ => {
                    return Ok(RequestPermissionResponse::new(
                        RequestPermissionOutcome::Cancelled,
                    ))
                }
            }
        }
        let permission_mode = self.permission_mode_for_session(&key);
        match permission_mode {
            AcpClientPermissionMode::AllowOnce => {
                return Ok(select_permission_by_kind(
                    &request,
                    PermissionOptionKind::AllowOnce,
                    true,
                ));
            }
            AcpClientPermissionMode::RejectOnce => {
                return Ok(select_permission_by_kind(
                    &request,
                    PermissionOptionKind::RejectOnce,
                    false,
                ));
            }
            AcpClientPermissionMode::Ask => {}
        }

        let openbitfun_session_id = context
            .as_ref()
            .map(|ctx| ctx.openbitfun_session_id.clone())
            .unwrap_or_else(|| session_id.clone());
        let connection_id = context.as_ref().map(|ctx| ctx.connection_id.clone());
        let permission_id = format!("acp_permission_{}", uuid::Uuid::new_v4());
        let (tx, rx) = oneshot::channel();
        self.pending_permissions.insert(
            permission_id.clone(),
            PendingPermission {
                sender: tx,
                options: request.options.clone(),
                openbitfun_session_id: openbitfun_session_id.clone(),
                remote_session_id: session_id.clone(),
                dialog_turn_id: dialog_turn_id.clone(),
                connection_id,
            },
        );
        let _pending_guard = AcpPendingPermissionGuard {
            service: self.clone(),
            permission_id: permission_id.clone(),
        };
        let agent_id = context
            .as_ref()
            .map(|ctx| format!("acp:{}", ctx.client_id))
            .unwrap_or_else(|| "acp".to_string());
        let project_path = context
            .as_ref()
            .map(|ctx| ctx.cwd.to_string_lossy().into_owned())
            .filter(|path| !path.is_empty());

        let (action, resources) = summarize_acp_permission_tool_call(&request.tool_call);
        let mut display_metadata = serde_json::Map::new();
        display_metadata.insert("acpPermissionId".into(), json!(permission_id));
        display_metadata.insert("acpRemoteSessionId".into(), json!(session_id));
        if let Some(turn) = &dialog_turn_id {
            display_metadata.insert("acpTurnId".into(), json!(turn));
        }
        display_metadata.insert("toolCall".into(), json!(request.tool_call));
        display_metadata.insert("options".into(), json!(request.options));

        let mut payload = json!({
            "permissionId": permission_id,
            "sessionId": openbitfun_session_id,
            "acpRemoteSessionId": session_id,
            "toolCall": request.tool_call,
            "options": request.options,
        });
        if let Some(ctx) = &context {
            payload["openbitfunSessionId"] = json!(ctx.openbitfun_session_id);
            payload["clientId"] = json!(ctx.client_id);
            if let Some(turn) = &dialog_turn_id {
                payload["turnId"] = json!(turn);
            }
        }

        // Bridge into the unified PermissionRequestManager so NSH desktop,
        // mobile, browser, Fleet Attention, and IM bots receive and answer the
        // prompt over `permission://event` + `respond_permission`.
        let unified_bridge =
            match openbitfun_core::product_runtime::register_external_permission_request(
                openbitfun_core::product_runtime::ExternalPermissionRequest {
                    request_id: permission_id.clone(),
                    tool_call_id: Some(request.tool_call.tool_call_id.to_string()),
                    project_path: project_path.clone(),
                    project_id: project_path
                        .unwrap_or_else(|| format!("acp:{openbitfun_session_id}")),
                    session_id: openbitfun_session_id.clone(),
                    dialog_turn_id,
                    agent_id,
                    action,
                    resources,
                    display_metadata,
                },
            )
            .await
            {
                Ok(registration) => Some(registration),
                Err(error) => {
                    debug!("Unified permission manager unavailable for ACP request: {error}");
                    None
                }
            };

        // Keep emitting the legacy custom event for older clients that still
        // respond via `submit_acp_permission_response`.
        if let Err(error) = emit_global_event(BackendEvent::Custom {
            event_name: "backend-event-acppermissionrequest".to_string(),
            payload,
        })
        .await
        {
            warn!("Failed to emit ACP permission request: {}", error);
        }

        let response = match unified_bridge {
            Some(mut registration) => {
                tokio::select! {
                    decision = registration.wait() => {
                        self.pending_permissions.remove(&permission_id);
                        match decision {
                            openbitfun_core::product_runtime::ExternalPermissionDecision::Once => {
                                select_permission_by_kind(
                                    &request,
                                    PermissionOptionKind::AllowOnce,
                                    true,
                                )
                            }
                            openbitfun_core::product_runtime::ExternalPermissionDecision::Always => {
                                self.session_permission_modes
                                    .insert(key, AcpClientPermissionMode::AllowOnce);
                                select_permission_by_kind(
                                    &request,
                                    PermissionOptionKind::AllowAlways,
                                    true,
                                )
                            }
                            openbitfun_core::product_runtime::ExternalPermissionDecision::Reject => {
                                select_permission_by_kind(
                                    &request,
                                    PermissionOptionKind::RejectOnce,
                                    false,
                                )
                            }
                            openbitfun_core::product_runtime::ExternalPermissionDecision::Cancelled => {
                                RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled)
                            }
                        }
                    }
                    legacy = rx => {
                        let cancel_reason = match &legacy {
                            Ok(response)
                                if matches!(
                                    response.outcome,
                                    RequestPermissionOutcome::Cancelled
                                ) =>
                            {
                                "ACP permission request cancelled"
                            }
                            Ok(_) => "Answered via legacy ACP permission endpoint",
                            Err(_) => "ACP permission request cancelled",
                        };
                        registration.cancel(cancel_reason).await;
                        match legacy {
                            Ok(response) => response,
                            Err(_) => RequestPermissionResponse::new(
                                RequestPermissionOutcome::Cancelled,
                            ),
                        }
                    }
                    _ = tokio::time::sleep(PERMISSION_TIMEOUT) => {
                        self.pending_permissions.remove(&permission_id);
                        registration
                            .cancel("ACP permission request timed out")
                            .await;
                        RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled)
                    }
                }
            }
            None => match tokio::time::timeout(PERMISSION_TIMEOUT, rx).await {
                Ok(Ok(response)) => response,
                Ok(Err(_)) => RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled),
                Err(_) => {
                    self.pending_permissions.remove(&permission_id);
                    RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled)
                }
            },
        };

        Ok(response)
    }

    fn permission_mode_for_session(&self, key: &(String, String)) -> AcpClientPermissionMode {
        self.session_permission_modes
            .get(key)
            .map(|entry| *entry.value())
            .unwrap_or(AcpClientPermissionMode::Ask)
    }

    async fn start_local_transport(
        &self,
        client_id: &str,
        connection_id: &str,
        config: &AcpClientConfig,
        workspace_path: Option<&str>,
    ) -> OpenBitFunResult<(
        ByteStreams<AcpOutgoingStream, AcpIncomingStream>,
        Child,
        StderrTail,
    )> {
        // An agent whose runtime OpenBitFun ships (dsh) needs it in place before the
        // command runs, because the command's only job is to boot it.
        if let Some(profile) = builtin_acp_client_preset(client_id).and_then(|p| p.bundled_profile)
        {
            ensure_bundled_profile(profile).await?;
        }

        let program = resolve_configured_command(&config.command, &config.env);
        let mut command = openbitfun_core::util::process_manager::create_tokio_command(&program);
        if let Some(dir) = workspace_path
            .map(str::trim)
            .filter(|dir| !dir.is_empty() && Path::new(dir).is_dir())
        {
            command.current_dir(dir);
        }
        command
            .args(&config.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            // Inheriting sent this to a terminal that a packaged app does not
            // have, so a local agent that died at startup was as silent as a
            // remote one. Read it instead: it goes to the log, and its tail
            // goes into the error the user is shown.
            .stderr(Stdio::piped());
        apply_command_environment(&mut command, Some(&config.env));
        if let Some(proxy_env) = self.resolve_local_proxy_env(&config.env).await {
            if apply_fallback_proxy_environment(&mut command, Some(&config.env), &proxy_env) {
                debug!(
                    "Injected fallback proxy environment for local ACP client '{}': {}",
                    client_id,
                    proxy_env.redacted_summary()
                );
            }
        }
        configure_process_group(&mut command);

        let mut child = command.spawn().map_err(|error| {
            OpenBitFunError::service(format!(
                "Failed to spawn ACP client '{}': {}",
                client_id, error
            ))
        })?;

        let stdout = match child.stdout.take() {
            Some(stdout) => stdout,
            None => {
                terminate_child_process_tree(connection_id, child).await;
                return Err(OpenBitFunError::service(format!(
                    "ACP client '{}' stdout is unavailable",
                    client_id
                )));
            }
        };
        let stdin = match child.stdin.take() {
            Some(stdin) => stdin,
            None => {
                terminate_child_process_tree(connection_id, child).await;
                return Err(OpenBitFunError::service(format!(
                    "ACP client '{}' stdin is unavailable",
                    client_id
                )));
            }
        };

        let stderr_tail = match child.stderr.take() {
            Some(stderr) => spawn_stderr_reader(client_id, stderr),
            None => StderrTail::default(),
        };

        Ok((
            ByteStreams::new(Box::pin(stdin.compat_write()), Box::pin(stdout.compat())),
            child,
            stderr_tail,
        ))
    }

    async fn resolve_local_proxy_env(
        &self,
        extra_env: &HashMap<String, String>,
    ) -> Option<ResolvedProxyEnv> {
        if has_explicit_proxy_env(Some(extra_env)) {
            return None;
        }
        if let Ok(ai_config) = self
            .config_service
            .get_config::<openbitfun_core::service::config::types::AIConfig>(Some("ai"))
            .await
        {
            if let Some(configured) = proxy_env_from_config(&ai_config.proxy) {
                return Some(configured);
            }
        }
        detect_os_proxy_env().await
    }

    async fn open_transport_for_connection(
        &self,
        client_id: &str,
        connection_id: &str,
        config: &AcpClientConfig,
        workspace_path: Option<&str>,
        remote_connection_id: Option<&str>,
    ) -> OpenBitFunResult<(
        ByteStreams<AcpOutgoingStream, AcpIncomingStream>,
        Option<Child>,
        StderrTail,
    )> {
        match remote_connection_id {
            Some(remote_connection_id) => self
                .start_remote_transport(client_id, config, workspace_path, remote_connection_id)
                .await
                .map(|(transport, stderr_tail)| (transport, None, stderr_tail)),
            None => self
                .start_local_transport(client_id, connection_id, config, workspace_path)
                .await
                .map(|(transport, child, stderr_tail)| (transport, Some(child), stderr_tail)),
        }
    }

    async fn start_remote_transport(
        &self,
        client_id: &str,
        config: &AcpClientConfig,
        workspace_path: Option<&str>,
        remote_connection_id: &str,
    ) -> OpenBitFunResult<(
        ByteStreams<AcpOutgoingStream, AcpIncomingStream>,
        StderrTail,
    )> {
        let command = render_remote_client_command(config, workspace_path)?;
        let remote_manager = get_remote_workspace_manager().ok_or_else(|| {
            OpenBitFunError::service("Remote workspace manager is not initialized".to_string())
        })?;
        let ssh_manager = remote_manager.get_ssh_manager().await.ok_or_else(|| {
            OpenBitFunError::service("SSH manager is not available for remote ACP".to_string())
        })?;
        // Same reason as `start_local_transport`: the command below only boots
        // the runtime OpenBitFun ships, so it has to be on that host first.
        if let Some(profile) = builtin_acp_client_preset(client_id).and_then(|p| p.bundled_profile)
        {
            ensure_bundled_profile_remote(
                profile,
                config.command.trim(),
                &config.env,
                &ssh_manager,
                remote_connection_id,
            )
            .await?;
        }
        let transport = ssh_manager
            .open_workspace_stdio(remote_connection_id, &command)
            .await
            .map_err(|error| {
                OpenBitFunError::service(format!(
                    "Failed to start remote ACP client '{}': {}",
                    client_id, error
                ))
            })?;
        let (writer, reader, stderr, _control, completion) = transport.into_parts();
        // Whatever the remote agent says on its way out is the only explanation
        // a user gets when it dies at startup; sinking it leaves nothing behind
        // but an unexplained broken pipe.
        let stderr_tail = spawn_stderr_reader(client_id, stderr);
        // An agent that dies mid-session leaves the same broken pipe behind as
        // one that never started, so record which it was.
        let exit_client_id = client_id.to_string();
        tokio::spawn(async move {
            let exit = completion.wait().await;
            log::info!(
                "Remote ACP client exited: id={exit_client_id} exit_code={:?}",
                exit.exit_code
            );
        });
        Ok((
            ByteStreams::new(Box::pin(writer.compat_write()), Box::pin(reader.compat())),
            stderr_tail,
        ))
    }

    async fn resolve_start_client_config(
        &self,
        client_id: &str,
        workspace_path: Option<&str>,
        remote_connection_id: Option<&str>,
    ) -> OpenBitFunResult<StartClientConfig> {
        let remote_connection_id = remote_connection_id
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned);
        let is_remote = remote_connection_id.is_some();
        let config_file = self.load_config_file().await?;
        let config =
            resolve_config_for_client(&config_file, client_id, remote_connection_id.as_deref())
                .ok_or_else(|| {
                    OpenBitFunError::NotFound(format!("ACP client not found: {}", client_id))
                })?;

        if config.command.trim().is_empty() {
            return Err(OpenBitFunError::config(format!(
                "ACP client command is empty: {}",
                client_id
            )));
        }
        if !config.enabled {
            return Err(OpenBitFunError::config(format!(
                "ACP client is disabled: {}",
                client_id
            )));
        }

        if is_remote {
            ensure_remote_client_supported(client_id, workspace_path)?;
        }

        Ok(StartClientConfig {
            remote_connection_id,
            config,
        })
    }
}

fn resolve_config_for_client(
    config_file: &AcpClientConfigFile,
    client_id: &str,
    remote_connection_id: Option<&str>,
) -> Option<AcpClientConfig> {
    config_file
        .acp_clients
        .get(client_id)
        .cloned()
        .or_else(|| remote_connection_id.and_then(|_| default_config_for_remote_client(client_id)))
}

fn ensure_remote_client_supported(
    _client_id: &str,
    workspace_path: Option<&str>,
) -> OpenBitFunResult<()> {
    if workspace_path
        .map(str::trim)
        .is_none_or(|workspace_path| workspace_path.is_empty())
    {
        return Err(OpenBitFunError::validation(
            "Workspace path is required for remote ACP sessions".to_string(),
        ));
    }

    Ok(())
}

fn render_remote_client_command(
    config: &AcpClientConfig,
    workspace_path: Option<&str>,
) -> OpenBitFunResult<String> {
    let command = config.command.trim();
    if command.is_empty() {
        return Err(OpenBitFunError::config(
            "ACP client command is empty".to_string(),
        ));
    }

    let mut command_parts = Vec::new();
    command_parts.push(shell_escape(command));
    command_parts.extend(config.args.iter().map(|arg| shell_escape(arg)));

    let mut parts = Vec::new();
    parts.push("exec".to_string());
    let env_assignments = render_remote_env_assignments(&config.env);
    if !env_assignments.is_empty() {
        parts.push("env".to_string());
        parts.extend(env_assignments);
    }
    parts.extend(command_parts);

    let command = parts.join(" ");
    let workspace_path = workspace_path.map(str::trim).unwrap_or_default();
    let body = if workspace_path.is_empty() {
        command
    } else {
        format!("cd {} && {}", shell_escape(workspace_path), command)
    };
    Ok(remote_user_shell_command(&body))
}

fn current_unix_timestamp_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

impl AcpClientConnection {
    fn new(id: String, client_id: String, config: AcpClientConfig) -> Self {
        Self {
            remote: false,
            supports_steering: AtomicBool::new(false),
            detached_after_stop: AtomicBool::new(false),
            id,
            client_id,
            config,
            status: RwLock::new(AcpClientStatus::Starting),
            connection: RwLock::new(None),
            agent_capabilities: RwLock::new(None),
            sessions: DashMap::new(),
            cancel_handles: DashMap::new(),
            shutdown_tx: Mutex::new(None),
            child: Mutex::new(None),
        }
    }

    async fn connection(&self) -> OpenBitFunResult<ConnectionTo<Agent>> {
        self.connection.read().await.clone().ok_or_else(|| {
            OpenBitFunError::service(format!("ACP client is not connected: {}", self.id))
        })
    }
}

enum ClientStartClaim {
    Owned(Arc<AcpClientConnection>),
    Existing(Arc<AcpClientConnection>),
}

fn claim_client_start(
    clients: &DashMap<String, Arc<AcpClientConnection>>,
    connection_id: &str,
    candidate: Arc<AcpClientConnection>,
) -> ClientStartClaim {
    match clients.entry(connection_id.to_string()) {
        Entry::Vacant(entry) => {
            entry.insert(candidate.clone());
            ClientStartClaim::Owned(candidate)
        }
        Entry::Occupied(entry) => ClientStartClaim::Existing(entry.get().clone()),
    }
}

async fn wait_for_client_connection(
    client: Arc<AcpClientConnection>,
    connection_id: &str,
) -> OpenBitFunResult<()> {
    let started_at = Instant::now();
    loop {
        if client.connection.read().await.is_some() {
            return Ok(());
        }

        let status = *client.status.read().await;
        if matches!(status, AcpClientStatus::Failed | AcpClientStatus::Stopped) {
            return Err(OpenBitFunError::service(format!(
                "ACP client '{}' is not running",
                connection_id
            )));
        }

        if started_at.elapsed() >= CLIENT_STARTUP_TIMEOUT {
            return Err(startup_timeout_error(&client.client_id, "initialize"));
        }

        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

/// Resolves once the accepted turn is stopped or released before its prompt was
/// sent. A released execution drops its sender, which is the same end for this turn.
async fn stopped(cancel: &mut Option<watch::Receiver<bool>>) {
    match cancel.as_mut() {
        Some(cancel) => {
            let _ = cancel.wait_for(|stopped| *stopped).await;
        }
        None => std::future::pending::<()>().await,
    }
}

/// Older installs stored a bare map. Keep unknown fields when editing the document.
fn config_document(value: serde_json::Value) -> serde_json::Value {
    if value.is_object() && value.get("acpClients").is_none() {
        json!({ "acpClients": value })
    } else {
        value
    }
}

fn parse_config_value(value: serde_json::Value) -> OpenBitFunResult<AcpClientConfigFile> {
    if !value.is_object() {
        return Err(OpenBitFunError::config(
            "ACP client config must be an object",
        ));
    }
    let mut config = serde_json::from_value(config_document(value)).map_err(|error| {
        OpenBitFunError::config(format!("Invalid ACP client config: {}", error))
    })?;
    migrate_legacy_builtin_client_configs(&mut config);
    Ok(config)
}

/// Returns whether the stored mode changed.
fn set_permission_mode_in_config(
    document: &mut serde_json::Value,
    client_id: &str,
    mode: AcpClientPermissionMode,
) -> OpenBitFunResult<bool> {
    let config = parse_config_value(document.clone())?;
    let entry = config.acp_clients.get(client_id).ok_or_else(|| {
        OpenBitFunError::NotFound(format!("ACP client is not configured: {client_id}"))
    })?;
    if entry.permission_mode == mode {
        return Ok(false);
    }
    *document = config_document(document.take());
    let fields = document["acpClients"][client_id]
        .as_object_mut()
        .ok_or_else(|| {
            OpenBitFunError::config(format!("ACP client config must be an object: {client_id}"))
        })?;
    fields.insert("permissionMode".into(), serde_json::to_value(mode)?);
    Ok(true)
}

fn build_session_key(openbitfun_session_id: &str, client_id: &str, cwd: &Path) -> String {
    format!(
        "{}:{}:{}",
        openbitfun_session_id,
        client_id,
        cwd.to_string_lossy()
    )
}

fn session_client_connection_id(client_id: &str, openbitfun_session_id: &str) -> String {
    format!("{}::session::{}", client_id, openbitfun_session_id)
}

fn aggregate_client_status(statuses: &[AcpClientStatus]) -> AcpClientStatus {
    if statuses.is_empty() {
        return AcpClientStatus::Configured;
    }
    if statuses
        .iter()
        .any(|status| matches!(status, AcpClientStatus::Running))
    {
        return AcpClientStatus::Running;
    }
    if statuses
        .iter()
        .any(|status| matches!(status, AcpClientStatus::Starting))
    {
        return AcpClientStatus::Starting;
    }
    if statuses
        .iter()
        .any(|status| matches!(status, AcpClientStatus::Failed))
    {
        return AcpClientStatus::Failed;
    }
    AcpClientStatus::Stopped
}

fn configure_process_group(command: &mut Command) {
    #[cfg(unix)]
    {
        command.process_group(0);
    }
    #[cfg(not(unix))]
    {
        let _ = command;
    }
}

async fn terminate_child_process_tree(client_id: &str, mut child: Child) {
    let pid = child.id();

    #[cfg(unix)]
    if let Some(pid) = pid {
        let process_group = format!("-{}", pid);
        match openbitfun_core::util::process_manager::create_tokio_command("kill")
            .arg("-TERM")
            .arg(&process_group)
            .status()
            .await
        {
            Ok(status) if status.success() => {}
            Ok(status) => {
                warn!(
                    "ACP client process group terminate exited unsuccessfully: id={} pid={} status={}",
                    client_id, pid, status
                );
            }
            Err(error) => {
                warn!(
                    "Failed to terminate ACP client process group: id={} pid={} error={}",
                    client_id, pid, error
                );
            }
        }

        match tokio::time::timeout(Duration::from_millis(750), child.wait()).await {
            Ok(Ok(_)) => return,
            Ok(Err(error)) => {
                warn!(
                    "Failed to wait for ACP client process after terminate: id={} pid={} error={}",
                    client_id, pid, error
                );
            }
            Err(_) => {}
        }

        if let Err(error) = openbitfun_core::util::process_manager::create_tokio_command("kill")
            .arg("-KILL")
            .arg(&process_group)
            .status()
            .await
        {
            warn!(
                "Failed to kill ACP client process group: id={} pid={} error={}",
                client_id, pid, error
            );
        }
        let _ = child.wait().await;
        return;
    }

    #[cfg(windows)]
    if let Some(pid) = pid {
        match openbitfun_core::util::process_manager::create_tokio_command("taskkill")
            .arg("/PID")
            .arg(pid.to_string())
            .arg("/T")
            .arg("/F")
            .status()
            .await
        {
            Ok(status) if status.success() => {
                let _ = child.wait().await;
                return;
            }
            Ok(status) => {
                warn!(
                    "ACP client process tree kill exited unsuccessfully: id={} pid={} status={}",
                    client_id, pid, status
                );
            }
            Err(error) => {
                warn!(
                    "Failed to kill ACP client process tree: id={} pid={} error={}",
                    client_id, pid, error
                );
            }
        }
    }

    if let Err(error) = child.start_kill() {
        warn!(
            "Failed to kill ACP client process: id={} error={}",
            client_id, error
        );
    }
    let _ = child.wait().await;
}

async fn close_or_cancel_remote_session(
    client: &AcpClientConnection,
    connection: Option<ConnectionTo<Agent>>,
    remote_session_id: &str,
    supports_close: bool,
) {
    let connection = match connection {
        Some(connection) => connection,
        None => match client.connection().await {
            Ok(connection) => connection,
            Err(error) => {
                warn!(
                    "Failed to release ACP session because client is disconnected: client_id={} remote_session_id={} error={}",
                    client.id, remote_session_id, error
                );
                return;
            }
        },
    };

    if supports_close {
        let close = connection
            .send_request(CloseSessionRequest::new(remote_session_id.to_string()))
            .block_task();
        match tokio::time::timeout(SESSION_CLOSE_TIMEOUT, close).await {
            Ok(Ok(_)) => {
                debug!(
                    "ACP remote session closed: client_id={} remote_session_id={}",
                    client.id, remote_session_id
                );
            }
            Ok(Err(error)) => {
                warn!(
                    "Failed to close ACP remote session: client_id={} remote_session_id={} error={}",
                    client.id, remote_session_id, error
                );
            }
            Err(_) => {
                warn!(
                    "Timed out closing ACP remote session: client_id={} remote_session_id={} timeout_ms={}",
                    client.id,
                    remote_session_id,
                    SESSION_CLOSE_TIMEOUT.as_millis()
                );
            }
        }
    } else if let Err(error) = connection
        .send_notification(CancelNotification::new(remote_session_id.to_string()))
        .map_err(protocol_error)
    {
        warn!(
            "Failed to cancel ACP remote session during release: client_id={} remote_session_id={} error={}",
            client.id, remote_session_id, error
        );
    }
}

fn new_session_response_from_load(
    remote_session_id: &str,
    response: LoadSessionResponse,
) -> NewSessionResponse {
    NewSessionResponse::new(remote_session_id.to_string())
        .modes(response.modes)
        .models(response.models)
        .config_options(response.config_options)
        .meta(response.meta)
}

fn new_session_response_from_resume(
    remote_session_id: &str,
    response: ResumeSessionResponse,
) -> NewSessionResponse {
    NewSessionResponse::new(remote_session_id.to_string())
        .modes(response.modes)
        .models(response.models)
        .config_options(response.config_options)
        .meta(response.meta)
}

async fn drain_pending_turn_updates<F>(
    session: &mut AcpRemoteSession,
    tool_call_tracker: &mut AcpToolCallTracker,
    round_tracker: &mut AcpStreamRoundTracker,
    on_event: &mut F,
) -> OpenBitFunResult<()>
where
    F: FnMut(AcpClientStreamEvent) -> OpenBitFunResult<()> + Send,
{
    let started_at = Instant::now();
    let mut drained_count = 0usize;
    while started_at.elapsed() < TURN_COMPLETION_DRAIN_MAX_DURATION {
        let update = {
            let Some(active) = session.active.as_mut() else {
                return Ok(());
            };
            tokio::time::timeout(TURN_COMPLETION_DRAIN_QUIET_WINDOW, active.read_update()).await
        };

        match update {
            Ok(Ok(SessionMessage::SessionMessage(dispatch))) => {
                let events =
                    acp_dispatch_to_stream_events_with_tracker(dispatch, tool_call_tracker).await?;
                update_session_from_events(session, &events);
                for event in events {
                    for event in round_tracker.apply(event) {
                        on_event(event)?;
                    }
                }
                drained_count += 1;
            }
            Ok(Ok(SessionMessage::StopReason(_))) => {
                drained_count += 1;
            }
            Ok(Ok(_)) => {
                drained_count += 1;
            }
            Ok(Err(error)) => return Err(protocol_error(error)),
            Err(_) => break,
        }
    }

    if drained_count > 0 {
        debug!(
            "Drained ACP turn updates after stop reason: count={}",
            drained_count
        );
    }

    Ok(())
}

async fn read_turn_to_string(
    session: &mut AcpRemoteSession,
    prompt: &mut AcpPrompt,
) -> OpenBitFunResult<String> {
    let mut output = String::new();
    let mut tool_call_tracker = AcpToolCallTracker::new();
    loop {
        let message = {
            let active = session
                .active
                .as_mut()
                .ok_or_else(|| OpenBitFunError::service("ACP session was not initialized"))?;
            prompt.read_update(active).await?
        };

        match message {
            SessionMessage::SessionMessage(dispatch) => {
                let events =
                    acp_dispatch_to_stream_events_with_tracker(dispatch, &mut tool_call_tracker)
                        .await?;
                update_session_from_events(session, &events);
                append_agent_text(&mut output, events);
            }
            SessionMessage::StopReason(reason) => {
                drain_pending_turn_text(session, &mut tool_call_tracker, &mut output).await?;
                if reason == StopReason::Cancelled {
                    return Err(OpenBitFunError::cancelled("ACP prompt cancelled"));
                }
                break;
            }
            _ => {}
        }
    }
    Ok(output)
}

async fn drain_pending_turn_text(
    session: &mut AcpRemoteSession,
    tool_call_tracker: &mut AcpToolCallTracker,
    output: &mut String,
) -> OpenBitFunResult<()> {
    let started_at = Instant::now();
    let mut drained_count = 0usize;
    while started_at.elapsed() < TURN_COMPLETION_DRAIN_MAX_DURATION {
        let update = {
            let Some(active) = session.active.as_mut() else {
                return Ok(());
            };
            tokio::time::timeout(TURN_COMPLETION_DRAIN_QUIET_WINDOW, active.read_update()).await
        };

        match update {
            Ok(Ok(SessionMessage::SessionMessage(dispatch))) => {
                let events =
                    acp_dispatch_to_stream_events_with_tracker(dispatch, tool_call_tracker).await?;
                update_session_from_events(session, &events);
                append_agent_text(output, events);
                drained_count += 1;
            }
            Ok(Ok(SessionMessage::StopReason(_))) => {
                drained_count += 1;
            }
            Ok(Ok(_)) => {
                drained_count += 1;
            }
            Ok(Err(error)) => return Err(protocol_error(error)),
            Err(_) => break,
        }
    }

    if drained_count > 0 {
        debug!(
            "Drained ACP text updates after stop reason: count={}",
            drained_count
        );
    }

    Ok(())
}

fn append_agent_text(output: &mut String, events: Vec<AcpClientStreamEvent>) {
    for event in events {
        if let AcpClientStreamEvent::AgentText(text) = event {
            output.push_str(&text);
        }
    }
}

async fn drain_pending_session_metadata_updates(
    session: &mut AcpRemoteSession,
    initial: bool,
) -> OpenBitFunResult<bool> {
    let started_at = Instant::now();
    let mut drained_count = 0usize;
    let mut tool_call_tracker = AcpToolCallTracker::new();

    while started_at.elapsed() < SESSION_METADATA_DRAIN_MAX_DURATION {
        let update = {
            let Some(active) = session.active.as_mut() else {
                break;
            };
            if initial {
                tokio::time::timeout(SESSION_METADATA_DRAIN_QUIET_WINDOW, active.read_update())
                    .await
                    .ok()
            } else {
                active.read_update().now_or_never()
            }
        };

        match update {
            Some(Ok(SessionMessage::SessionMessage(dispatch))) => {
                let events =
                    acp_dispatch_to_stream_events_with_tracker(dispatch, &mut tool_call_tracker)
                        .await?;
                update_session_from_events(session, &events);
                drained_count += 1;
            }
            Some(Ok(SessionMessage::StopReason(_))) => {
                drained_count += 1;
            }
            Some(Ok(_)) => {
                drained_count += 1;
            }
            Some(Err(_)) => {
                // A successful setup already supplied the metadata. A closed receiver
                // makes that snapshot offline and future prompts must reattach.
                session.active = None;
                break;
            }
            None => break,
        }
    }

    if drained_count > 0 {
        debug!(
            "Drained ACP session metadata updates: count={}",
            drained_count
        );
    }

    Ok(drained_count > 0)
}

fn update_session_from_events(session: &mut AcpRemoteSession, events: &[AcpClientStreamEvent]) {
    update_session_context_usage(session, events);
    update_session_available_commands(session, events);
    update_session_config_options(session, events);
    if events.iter().any(|event| {
        matches!(
            event,
            AcpClientStreamEvent::ContextUsageUpdated(_)
                | AcpClientStreamEvent::AvailableCommandsUpdated(_)
                | AcpClientStreamEvent::ConfigOptionsUpdated(_)
        )
    }) {
        session.publish_metadata();
    }
}

fn update_session_context_usage(session: &mut AcpRemoteSession, events: &[AcpClientStreamEvent]) {
    let Some(usage) = events.iter().rev().find_map(|event| match event {
        AcpClientStreamEvent::ContextUsageUpdated(usage) => Some(usage.clone()),
        _ => None,
    }) else {
        return;
    };

    session.context_usage = Some(usage);
}

fn update_session_available_commands(
    session: &mut AcpRemoteSession,
    events: &[AcpClientStreamEvent],
) {
    let Some(commands) = events.iter().rev().find_map(|event| match event {
        AcpClientStreamEvent::AvailableCommandsUpdated(commands) => Some(commands.clone()),
        _ => None,
    }) else {
        return;
    };

    session.available_commands = commands;
}

fn update_session_config_options(session: &mut AcpRemoteSession, events: &[AcpClientStreamEvent]) {
    let Some(options) = events.iter().rev().find_map(|event| match event {
        AcpClientStreamEvent::ConfigOptionsUpdated(options) => Some(options.clone()),
        _ => None,
    }) else {
        return;
    };

    session.set_config_options(options);
}

pub(super) fn protocol_error(error: impl std::fmt::Display) -> OpenBitFunError {
    let raw = error.to_string();
    let message = format_acp_protocol_error_message(&raw);
    OpenBitFunError::service(message)
}

fn empty_acp_turn_error(
    client_id: &str,
    current_model_id: Option<&str>,
    is_slash_command: bool,
    has_visible_output: bool,
) -> Option<OpenBitFunError> {
    if has_visible_output || is_slash_command {
        return None;
    }
    let model = current_model_id
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let message = match model {
        Some(model) => format!(
            "ACP client '{client_id}' finished without a response (model: {model}). Check the selected model, account sign-in, or network proxy settings."
        ),
        None => format!(
            "ACP client '{client_id}' finished without a response. Check the selected model, account sign-in, or network proxy settings."
        ),
    };
    Some(OpenBitFunError::service(message))
}

fn format_acp_protocol_error_message(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(json_start) = trimmed.find('{') {
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(&trimmed[json_start..]) {
            let prefix = trimmed[..json_start].trim().trim_end_matches(':').trim();
            let details = value
                .get("details")
                .and_then(serde_json::Value::as_str)
                .or_else(|| value.get("message").and_then(serde_json::Value::as_str))
                .or_else(|| value.get("error").and_then(serde_json::Value::as_str))
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(details) = details {
                let generic_prefix = prefix.is_empty()
                    || prefix.eq_ignore_ascii_case("internal error")
                    || prefix.eq_ignore_ascii_case("invalid request")
                    || prefix.eq_ignore_ascii_case("acp protocol error");
                if generic_prefix {
                    return format!("ACP protocol error: {details}");
                }
                return format!("ACP protocol error: {prefix}: {details}");
            }
        }
    }
    format!("ACP protocol error: {trimmed}")
}

/// The last lines an agent wrote to stderr, kept so a startup failure can say
/// why it failed rather than only that it did.
///
/// An agent that dies before answering `initialize` leaves nothing behind but a
/// closed pipe. Its stderr is the whole account of what went wrong — a missing
/// runtime, a Node too old for it, a config it refused — and a log file is not
/// where the user is looking when the dialog says the session did not start.
#[derive(Clone)]
struct StderrTail {
    lines: Arc<std::sync::Mutex<std::collections::VecDeque<String>>>,
    /// Turns true once the reader reaches EOF.
    drained: tokio::sync::watch::Receiver<bool>,
}

impl Default for StderrTail {
    fn default() -> Self {
        // Nothing will ever be written to this one, so it starts drained: the
        // wait below sees a value that already satisfies it and returns at once.
        let (_sender, drained) = tokio::sync::watch::channel(true);
        Self {
            lines: Arc::default(),
            drained,
        }
    }
}

/// How many lines to keep, and how many of those to put in an error message.
/// A stack trace is worth keeping whole in the log and worth quoting only in
/// part in a dialog.
const STDERR_TAIL_LINES: usize = 20;
const STDERR_DETAIL_LINES: usize = 8;
/// How long to let stderr finish arriving after the agent's pipes close.
const STDERR_DRAIN_GRACE: Duration = Duration::from_millis(500);

impl StderrTail {
    fn record(&self, line: &str) {
        let Ok(mut lines) = self.lines.lock() else {
            return;
        };
        if lines.len() == STDERR_TAIL_LINES {
            lines.pop_front();
        }
        lines.push_back(line.to_string());
    }

    /// Wait for the reader to reach EOF, then quote the tail.
    ///
    /// The pipe closing is what tells the connect task the agent is gone, and
    /// the last lines it wrote can still be in flight when that happens — a
    /// stack trace quoted without its final line is the one line that mattered.
    async fn drained_detail(&self) -> String {
        let mut drained = self.drained.clone();
        let _ =
            tokio::time::timeout(STDERR_DRAIN_GRACE, drained.wait_for(|drained| *drained)).await;
        self.detail()
    }

    fn detail(&self) -> String {
        let Ok(lines) = self.lines.lock() else {
            return String::new();
        };
        let start = lines.len().saturating_sub(STDERR_DETAIL_LINES);
        lines
            .iter()
            .skip(start)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n")
    }
}

/// Drain an agent's stderr into the log, keeping the tail for the error message.
fn spawn_stderr_reader<R>(client_id: &str, stderr: R) -> StderrTail
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    let (drained_tx, drained_rx) = tokio::sync::watch::channel(false);
    let tail = StderrTail {
        lines: Arc::default(),
        drained: drained_rx,
    };
    let client_id = client_id.to_string();
    let sink = tail.clone();
    tokio::spawn(async move {
        use tokio::io::AsyncBufReadExt;

        let mut lines = tokio::io::BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let line = line.trim_end();
            if line.trim().is_empty() {
                continue;
            }
            warn!("ACP client stderr: id={client_id} {line}");
            sink.record(line);
        }
        let _ = drained_tx.send(true);
    });
    tail
}

fn startup_exit_error_message(client_id: &str, stderr_detail: &str) -> String {
    let base = format!("ACP client '{client_id}' exited before initialization completed");
    if stderr_detail.trim().is_empty() {
        return base;
    }
    format!("{base}. It said:\n{stderr_detail}")
}

const STARTUP_TIMEOUT_ERROR_PREFIX: &str = "ACP startup timed out:";

fn startup_timeout_error(client_id: &str, phase: &str) -> OpenBitFunError {
    OpenBitFunError::service(startup_timeout_error_message(
        client_id,
        phase,
        CLIENT_STARTUP_TIMEOUT,
    ))
}

fn startup_timeout_error_message(client_id: &str, phase: &str, timeout: Duration) -> String {
    format!(
        "{} client '{}' exceeded {}s during {} and was terminated. Please try again after the client is ready.",
        STARTUP_TIMEOUT_ERROR_PREFIX,
        client_id,
        timeout.as_secs(),
        phase
    )
}

fn select_permission_by_kind(
    request: &RequestPermissionRequest,
    preferred: PermissionOptionKind,
    approve: bool,
) -> RequestPermissionResponse {
    let option_id = request
        .options
        .iter()
        .find(|option| option.kind == preferred)
        .map(|option| option.option_id.to_string())
        .or_else(|| select_permission_option_id(&request.options, approve));
    permission_response(option_id)
}

fn permission_response(option_id: Option<String>) -> RequestPermissionResponse {
    RequestPermissionResponse::new(match option_id {
        Some(id) => RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(id)),
        None => RequestPermissionOutcome::Cancelled,
    })
}

fn select_permission_option_id(options: &[PermissionOption], approve: bool) -> Option<String> {
    let preferred_kinds = if approve {
        [
            PermissionOptionKind::AllowOnce,
            PermissionOptionKind::AllowAlways,
        ]
    } else {
        [
            PermissionOptionKind::RejectOnce,
            PermissionOptionKind::RejectAlways,
        ]
    };

    options
        .iter()
        .find(|option| preferred_kinds.contains(&option.kind))
        .map(|option| option.option_id.to_string())
}

fn summarize_acp_permission_tool_call(
    tool_call: &agent_client_protocol::schema::ToolCallUpdate,
) -> (String, Vec<String>) {
    use agent_client_protocol::schema::ToolKind;

    let action = match tool_call.fields.kind {
        Some(ToolKind::Execute) => "execute",
        Some(ToolKind::Edit) => "edit",
        Some(ToolKind::Delete) => "delete",
        Some(ToolKind::Move) => "move",
        Some(ToolKind::Read) => "read",
        Some(ToolKind::Search) => "search",
        Some(ToolKind::Fetch) => "fetch",
        _ => "acp_tool",
    }
    .to_string();

    let mut resources = Vec::new();
    if let Some(title) = tool_call
        .fields
        .title
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        resources.push(title.to_string());
    }
    if let Some(locations) = tool_call.fields.locations.as_ref() {
        for location in locations {
            let path = location.path.to_string_lossy().trim().to_string();
            if !path.is_empty() && !resources.contains(&path) {
                resources.push(path);
            }
        }
    }
    if resources.is_empty() {
        if let Some(raw_input) = tool_call.fields.raw_input.as_ref() {
            if let Some(cmd) = raw_input
                .get("command")
                .or_else(|| raw_input.get("cmd"))
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                resources.push(cmd.to_string());
            } else if let Some(path) = raw_input
                .get("path")
                .or_else(|| raw_input.get("file_path"))
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                resources.push(path.to_string());
            }
        }
    }
    if resources.is_empty() {
        resources.push(tool_call.tool_call_id.to_string());
    }
    (action, resources)
}

#[cfg(test)]
mod recovery_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permission_mode_change_touches_only_the_named_client() {
        let mut config = json!({
            "future": 1,
            "acpClients": {
                "codex": {"command": "codex", "permissionMode": "ask", "extension": true},
                "other": {"command": "other", "args": ["--x"]}
            }
        });
        let mut expected = config.clone();
        expected["acpClients"]["codex"]["permissionMode"] = json!("allow_once");
        assert!(set_permission_mode_in_config(
            &mut config,
            "codex",
            AcpClientPermissionMode::AllowOnce
        )
        .unwrap());
        assert_eq!(config, expected);
        assert!(!set_permission_mode_in_config(
            &mut config,
            "codex",
            AcpClientPermissionMode::AllowOnce
        )
        .unwrap());
        assert!(set_permission_mode_in_config(
            &mut config,
            "missing",
            AcpClientPermissionMode::Ask
        )
        .is_err());
        // The legacy bare map shape still reads.
        let legacy = parse_config_value(json!({"codex": {"command": "codex"}})).unwrap();
        assert_eq!(
            legacy.acp_clients["codex"].permission_mode,
            AcpClientPermissionMode::Ask
        );
    }

    pub(super) fn test_client_connection(id: &str) -> Arc<AcpClientConnection> {
        Arc::new(AcpClientConnection::new(
            id.to_string(),
            "opencode".to_string(),
            AcpClientConfig {
                name: Some("OpenCode".to_string()),
                command: "opencode".to_string(),
                args: Vec::new(),
                env: HashMap::new(),
                enabled: true,
                readonly: false,
                subagent: Default::default(),
                permission_mode: AcpClientPermissionMode::Ask,
            },
        ))
    }

    async fn cached_metadata(handle: &AcpSessionHandle) -> AcpSessionOptions {
        match tokio::time::timeout(Duration::from_secs(1), handle.metadata_or_lock())
            .await
            .expect("metadata must not wait for the running prompt")
        {
            AcpMetadataRead::Snapshot(options) => options,
            AcpMetadataRead::Protocol(_) => panic!("the prompt still owns the protocol"),
        }
    }

    #[tokio::test]
    async fn metadata_reads_do_not_acquire_the_running_protocol_receiver() {
        let handle = AcpSessionHandle::new();
        let mut protocol = handle.protocol.lock().await;
        protocol.models = Some(SessionModelState::new(
            "model-a",
            vec![agent_client_protocol::schema::ModelInfo::new(
                "model-a", "Model A",
            )],
        ));
        protocol.publish_metadata();
        let snapshot = cached_metadata(&handle).await;
        assert_eq!(snapshot.current_model_id.as_deref(), Some("model-a"));
        assert_eq!(snapshot.available_commands, Some(vec![]));
        assert!(handle.protocol.try_lock().is_err());
    }

    #[tokio::test]
    async fn metadata_cold_read_wakes_on_publication_before_prompt_releases_its_lock() {
        let handle = AcpSessionHandle::new();
        let protocol = handle.protocol.lock().await;
        let mut read = Box::pin(handle.metadata_or_lock());
        assert!(tokio::time::timeout(Duration::from_millis(10), &mut read)
            .await
            .is_err());
        protocol.publish_metadata();
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(1), read)
                .await
                .unwrap(),
            AcpMetadataRead::Snapshot(_)
        ));
        assert!(handle.protocol.try_lock().is_err());
    }

    #[tokio::test]
    async fn metadata_stream_updates_publish_commands_config_and_usage_together() {
        let handle = AcpSessionHandle::new();
        let mut protocol = handle.protocol.lock().await;
        protocol.publish_metadata();
        update_session_from_events(
            &mut protocol,
            &[
                AcpClientStreamEvent::AvailableCommandsUpdated(vec![AcpAvailableCommand {
                    name: "inspect".into(),
                    description: "Inspect a path".into(),
                    input_hint: None,
                }]),
                AcpClientStreamEvent::ConfigOptionsUpdated(vec![SessionConfigOption::boolean(
                    "web-search",
                    "Web search",
                    true,
                )]),
                AcpClientStreamEvent::ContextUsageUpdated(AcpSessionContextUsage {
                    used: 19,
                    size: 1000,
                    cost: None,
                }),
            ],
        );
        let snapshot = cached_metadata(&handle).await;
        assert_eq!(snapshot.available_commands.unwrap()[0].name, "inspect");
        assert_eq!(snapshot.config_options[0].id, "web-search");
        assert_eq!(snapshot.context_usage.unwrap().used, 19);
        update_session_from_events(
            &mut protocol,
            &[AcpClientStreamEvent::AvailableCommandsUpdated(vec![])],
        );
        assert_eq!(
            cached_metadata(&handle).await.available_commands,
            Some(vec![])
        );
    }

    #[tokio::test]
    async fn metadata_idle_reads_can_drain_and_recreated_sessions_have_no_old_snapshot() {
        let old = AcpSessionHandle::new();
        old.protocol.lock().await.publish_metadata();
        assert!(matches!(
            old.metadata_or_lock().await,
            AcpMetadataRead::Protocol(_)
        ));
        let recreated = AcpSessionHandle::new();
        let initializing = recreated.protocol.lock().await;
        assert!(
            tokio::time::timeout(Duration::from_millis(10), recreated.metadata_or_lock())
                .await
                .is_err()
        );
        drop(initializing); // failed/cancelled initialization must release its waiter
        assert!(matches!(
            recreated.metadata_or_lock().await,
            AcpMetadataRead::Protocol(_)
        ));
    }

    #[test]
    fn claims_only_one_client_start_for_a_connection() {
        let clients = DashMap::new();
        let first = test_client_connection("opencode::session::s1");
        let second = test_client_connection("opencode::session::s1");

        let ClientStartClaim::Owned(owned) =
            claim_client_start(&clients, "opencode::session::s1", first.clone())
        else {
            panic!("first claimant should own startup");
        };
        let ClientStartClaim::Existing(existing) =
            claim_client_start(&clients, "opencode::session::s1", second)
        else {
            panic!("second claimant should reuse startup");
        };

        assert!(Arc::ptr_eq(&owned, &first));
        assert!(Arc::ptr_eq(&existing, &first));
        assert_eq!(clients.len(), 1);
    }

    #[test]
    fn selects_actual_permission_option_id_for_approval() {
        let options = vec![
            PermissionOption::new("deny", "Deny", PermissionOptionKind::RejectOnce),
            PermissionOption::new("yes-once", "Allow", PermissionOptionKind::AllowOnce),
        ];

        assert_eq!(
            select_permission_option_id(&options, true).as_deref(),
            Some("yes-once")
        );
    }

    #[test]
    fn selects_actual_permission_option_id_for_rejection() {
        let options = vec![
            PermissionOption::new("allow-always", "Allow", PermissionOptionKind::AllowAlways),
            PermissionOption::new("no-once", "Reject", PermissionOptionKind::RejectOnce),
        ];

        assert_eq!(
            select_permission_option_id(&options, false).as_deref(),
            Some("no-once")
        );
    }

    #[test]
    fn permission_request_is_cancelled_without_a_matching_choice() {
        use agent_client_protocol::schema::{ToolCallUpdate, ToolCallUpdateFields};

        for (preferred, approve, options) in [
            (
                PermissionOptionKind::RejectOnce,
                false,
                vec![PermissionOption::new(
                    "yes",
                    "Allow",
                    PermissionOptionKind::AllowOnce,
                )],
            ),
            (
                PermissionOptionKind::AllowOnce,
                true,
                vec![PermissionOption::new(
                    "no",
                    "Reject",
                    PermissionOptionKind::RejectOnce,
                )],
            ),
            (PermissionOptionKind::AllowOnce, true, vec![]),
        ] {
            let request = RequestPermissionRequest::new(
                "session",
                ToolCallUpdate::new("tool", ToolCallUpdateFields::new()),
                options,
            );
            assert_eq!(
                select_permission_by_kind(&request, preferred, approve).outcome,
                RequestPermissionOutcome::Cancelled,
            );
        }
    }

    #[test]
    fn formats_startup_timeout_error_message() {
        assert_eq!(
            startup_timeout_error_message("codex", "initialize", CLIENT_STARTUP_TIMEOUT),
            "ACP startup timed out: client 'codex' exceeded 60s during initialize and was terminated. Please try again after the client is ready."
        );
    }

    #[test]
    fn a_startup_failure_quotes_what_the_agent_said() {
        // Verbatim from a remote host whose Node was too old for the harness.
        // Without these lines the message is "it exited", which is the one
        // thing the user already knows.
        let said = "SyntaxError: The requested module 'node:util' does not provide an export named 'parseEnv'\nNode.js v18.19.1";
        assert_eq!(
            startup_exit_error_message("dsh", said),
            format!("ACP client 'dsh' exited before initialization completed. It said:\n{said}")
        );

        // An agent that died silently gets the plain sentence, not a dangling
        // colon over an empty quote.
        assert_eq!(
            startup_exit_error_message("dsh", "   "),
            "ACP client 'dsh' exited before initialization completed"
        );
    }

    #[tokio::test]
    async fn the_stderr_tail_keeps_the_last_lines_and_waits_for_eof() {
        let (mut writer, reader) = tokio::io::duplex(1024);
        let tail = spawn_stderr_reader("dsh", reader);

        let mut written = String::new();
        for line in 0..STDERR_TAIL_LINES + 4 {
            written.push_str(&format!("line {line}\n"));
        }
        tokio::io::AsyncWriteExt::write_all(&mut writer, written.as_bytes())
            .await
            .unwrap();
        drop(writer);

        // The wait is what makes this deterministic: the reader is still
        // draining when a dead agent's pipes close.
        let detail = tail.drained_detail().await;
        let lines = detail.lines().collect::<Vec<_>>();
        assert_eq!(lines.len(), STDERR_DETAIL_LINES);
        assert_eq!(
            lines.last().copied(),
            Some(format!("line {}", STDERR_TAIL_LINES + 3).as_str())
        );
    }

    #[test]
    fn maps_session_config_values_to_acp_protocol_values() {
        let select = AcpSessionConfigValue::Select {
            value: "on".to_string(),
        }
        .into_protocol_value();
        assert_eq!(
            select.as_value_id().map(ToString::to_string).as_deref(),
            Some("on")
        );

        let boolean = AcpSessionConfigValue::Boolean { value: true }.into_protocol_value();
        assert_eq!(boolean.as_bool(), Some(true));
    }

    #[test]
    fn renders_remote_client_command_from_config() {
        let config = AcpClientConfig {
            name: Some("Custom".to_string()),
            command: "custom-acp".to_string(),
            args: vec!["--stdio".to_string(), "with space".to_string()],
            env: HashMap::from([
                ("PATH".to_string(), "/remote/bin:/usr/bin".to_string()),
                ("INVALID-NAME".to_string(), "ignored".to_string()),
            ]),
            enabled: true,
            readonly: false,
            subagent: Default::default(),
            permission_mode: AcpClientPermissionMode::Ask,
        };

        let command = render_remote_client_command(&config, Some("/srv/my repo")).expect("command");
        assert!(command.starts_with("bash -lc "));
        assert!(command.contains(".nvm/nvm.sh"));
        assert!(command.contains(
            "cd '\\''/srv/my repo'\\'' && exec env PATH=/remote/bin:/usr/bin custom-acp --stdio '\\''with space'\\''"
        ));
    }

    #[test]
    fn resolves_remote_client_config_from_global_config() {
        let config_file = AcpClientConfigFile {
            acp_clients: HashMap::from([(
                "codex".to_string(),
                AcpClientConfig {
                    name: Some("Codex".to_string()),
                    command: "npx".to_string(),
                    args: vec![
                        "--yes".to_string(),
                        "@agentclientprotocol/codex-acp@latest".to_string(),
                    ],
                    env: HashMap::from([("BASE".to_string(), "1".to_string())]),
                    enabled: true,
                    readonly: false,
                    subagent: Default::default(),
                    permission_mode: AcpClientPermissionMode::Ask,
                },
            )]),
        };

        let resolved = resolve_config_for_client(&config_file, "codex", Some("huawei-server"))
            .expect("config");

        assert_eq!(resolved.command, "npx");
        assert_eq!(
            resolved.args,
            vec!["--yes", "@agentclientprotocol/codex-acp@latest"]
        );
        assert_eq!(resolved.env.get("BASE").map(String::as_str), Some("1"));
        assert!(resolved.enabled);
    }

    #[test]
    fn preserves_legacy_omp_config_and_remote_session_command() {
        let legacy = json!({
            "acpClients": {
                "omp": { "command": "omp", "args": ["acp", "--custom"], "enabled": false }
            }
        });
        let config = parse_config_value(legacy).expect("legacy Oh My Pi config");
        let stored = serde_json::to_value(&config).expect("serialize ACP config");
        let config = parse_config_value(stored).expect("reload ACP config");
        for remote in [None, Some("remote-host")] {
            let resolved = resolve_config_for_client(&config, "omp", remote).expect("saved config");
            assert_eq!(resolved.command, "omp");
            assert_eq!(resolved.args, vec!["acp", "--custom"]);
            assert!(!resolved.enabled);
        }

        let empty = AcpClientConfigFile::default();
        let legacy_gemini = resolve_config_for_client(&empty, "gemini", Some("remote-host"))
            .expect("legacy remote Gemini session command");
        assert_eq!(legacy_gemini.command, "gemini");
        assert_eq!(legacy_gemini.args, vec!["--acp"]);
        assert!(resolve_config_for_client(&empty, "gemini", None).is_none());

        let remote = resolve_config_for_client(&empty, "omp", Some("remote-host"))
            .expect("legacy remote session command");
        assert_eq!(remote.command, "omp");
        assert_eq!(remote.args, vec!["acp"]);
        assert!(resolve_config_for_client(&empty, "omp", None).is_none());

        let pi =
            resolve_config_for_client(&empty, "pi", Some("remote-host")).expect("Pi remote preset");
        assert_eq!(
            pi.args,
            default_config_for_builtin_client("pi").unwrap().args
        );
        let command =
            render_remote_client_command(&pi, Some("/srv/project")).expect("remote command");
        assert!(command.contains("npx --yes pi-acp@0.0.35"));
    }

    #[test]
    fn resolves_builtin_dsh_config_for_remote_workspace() {
        let resolved =
            resolve_config_for_client(&AcpClientConfigFile::default(), "dsh", Some("remote-host"))
                .expect("built-in DSH config");

        assert_eq!(resolved.command, "dsh");
        // A remote workspace resolves the same launch as a local one, and both
        // transports materialize the profile first, so the command finds it
        // there either way.
        assert_eq!(resolved.args, vec!["--profile", "openbitfun-acp"]);
        assert!(resolved.enabled);
    }

    #[tokio::test]
    async fn ensure_flow_session_record_promotes_blank_session_without_clobbering_remote_id() {
        let root = tempfile::tempdir().expect("tempdir");
        let path_manager = Arc::new(
            openbitfun_core::infrastructure::PathManager::with_user_root_for_tests(
                root.path().to_path_buf(),
            ),
        );
        let persistence = AcpSessionPersistence::new(path_manager).expect("persistence");
        let storage = root.path().join("workspace");
        tokio::fs::create_dir_all(&storage).await.expect("mkdir");

        // Simulate a blank session originally created as Standard and lazily switched to acp:claude-code.
        let mut blank = openbitfun_core::service::session::SessionMetadata::new(
            "sess-lazy-1".into(),
            "New session".into(),
            "acp:claude-code".into(),
            "primary".into(),
        );
        blank.workspace_id = Some("ws-1".into());
        blank.workspace_path = Some("/repo".into());
        persistence
            .manager
            .save_session_metadata(&storage, &blank)
            .await
            .expect("save blank");

        persistence
            .ensure_flow_session_record(
                &storage,
                "ws-1",
                "/repo",
                "sess-lazy-1",
                "claude-code",
                None,
            )
            .await
            .expect("promote blank session");

        let promoted = persistence
            .manager
            .load_session_metadata(&storage, "sess-lazy-1")
            .await
            .expect("load")
            .expect("metadata");
        assert_eq!(promoted.agent_type, "acp:claude-code");
        let custom = promoted.custom_metadata.expect("custom metadata");
        assert_eq!(custom["provider"], "acp");
        assert_eq!(custom["acpClientId"], "claude-code");

        // Existing remote session binding survives subsequent ensure_flow_session_record calls.
        persistence
            .update_remote_session_state(
                &storage,
                "sess-lazy-1",
                "claude-code",
                "remote-sess-42",
                "new",
                None,
                false,
            )
            .await
            .expect("bind remote");
        persistence
            .ensure_flow_session_record(
                &storage,
                "ws-1",
                "/repo",
                "sess-lazy-1",
                "claude-code",
                None,
            )
            .await
            .expect("idempotent promote");
        let after = persistence
            .manager
            .load_session_metadata(&storage, "sess-lazy-1")
            .await
            .expect("load")
            .expect("metadata");
        assert_eq!(
            after.custom_metadata.as_ref().unwrap()["acpRemoteSessionId"],
            "remote-sess-42"
        );
    }

    #[tokio::test]
    async fn handle_permission_request_bridges_to_unified_permission_manager() {
        let root = tempfile::tempdir().expect("tempdir");
        let path_manager = Arc::new(
            openbitfun_core::infrastructure::PathManager::with_user_root_for_tests(
                root.path().to_path_buf(),
            ),
        );
        let config_service = Arc::new(
            openbitfun_core::service::config::ConfigService::new()
                .await
                .expect("config service"),
        );
        let service = AcpClientService::new(config_service, path_manager).expect("acp service");
        let remote_id = format!("remote-perm-{}", uuid::Uuid::new_v4());
        let local_session_id = format!("sess-perm-{}", uuid::Uuid::new_v4());
        service.remote_session_contexts.insert(
            ("claude-code".into(), remote_id.clone()),
            AcpRemoteSessionContext {
                openbitfun_session_id: local_session_id.clone(),
                client_id: "claude-code".to_string(),
                connection_id: "claude-code".to_string(),
                cwd: PathBuf::from("/repo"),
            },
        );

        let request = RequestPermissionRequest::new(
            agent_client_protocol::schema::SessionId::new(remote_id.clone()),
            agent_client_protocol::schema::ToolCallUpdate::new(
                agent_client_protocol::schema::ToolCallId::new("tool-1"),
                agent_client_protocol::schema::ToolCallUpdateFields::new()
                    .title("Run cargo test")
                    .kind(agent_client_protocol::schema::ToolKind::Execute),
            ),
            vec![
                PermissionOption::new("opt-once", "Allow once", PermissionOptionKind::AllowOnce),
                PermissionOption::new(
                    "opt-always",
                    "Allow always",
                    PermissionOptionKind::AllowAlways,
                ),
                PermissionOption::new("opt-reject", "Reject", PermissionOptionKind::RejectOnce),
            ],
        );

        let svc = service.clone();
        let handle =
            tokio::spawn(
                async move { svc.handle_permission_request(request, "claude-code").await },
            );

        // Wait for the unified permission manager to register our OpenBitFun session prompt.
        let asked_id = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Ok(pending) =
                    openbitfun_core::product_runtime::list_pending_external_permissions(
                        &local_session_id,
                    )
                {
                    if let Some((request_id, agent_id, action, resources)) =
                        pending.into_iter().next()
                    {
                        assert_eq!(agent_id, "acp:claude-code");
                        assert_eq!(action, "execute");
                        assert!(resources.iter().any(|r| r == "Run cargo test"));
                        break request_id;
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("received unified permission prompt");

        openbitfun_core::product_runtime::reply_external_permission_request(
            &asked_id,
            openbitfun_core::product_runtime::ExternalPermissionDecision::Always,
        )
        .await
        .expect("reply Always");

        let response = handle
            .await
            .expect("task joined")
            .expect("permission response");
        assert_eq!(
            response.outcome,
            RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new("opt-always"))
        );
        assert_eq!(
            service.permission_mode_for_session(&("claude-code".into(), remote_id.clone())),
            AcpClientPermissionMode::AllowOnce
        );
    }

    #[tokio::test]
    async fn acp_permission_request_clears_on_session_cancel_and_task_abort() {
        let temp = tempfile::tempdir().expect("tempdir");
        let path_manager = Arc::new(
            openbitfun_core::infrastructure::PathManager::with_user_root_for_tests(
                temp.path().to_path_buf(),
            ),
        );
        let config_service = Arc::new(
            openbitfun_core::service::config::ConfigService::new()
                .await
                .expect("config service"),
        );
        let service = AcpClientService::new(config_service, path_manager).expect("acp service");

        // 1. Session cancellation immediately cancels both ACP and unified permission state.
        let remote_id_1 = format!("remote-cancel-{}", uuid::Uuid::new_v4());
        let local_session_1 = format!("sess-cancel-{}", uuid::Uuid::new_v4());
        service.remote_session_contexts.insert(
            ("antigravity-conn-1".into(), remote_id_1.clone()),
            AcpRemoteSessionContext {
                openbitfun_session_id: local_session_1.clone(),
                client_id: "antigravity".to_string(),
                connection_id: "antigravity-conn-1".to_string(),
                cwd: PathBuf::from("/repo"),
            },
        );
        let request_1 = RequestPermissionRequest::new(
            agent_client_protocol::schema::SessionId::new(remote_id_1.clone()),
            agent_client_protocol::schema::ToolCallUpdate::new(
                agent_client_protocol::schema::ToolCallId::new("tool-cancel-1"),
                agent_client_protocol::schema::ToolCallUpdateFields::new()
                    .title("echo FINAL_OK")
                    .kind(agent_client_protocol::schema::ToolKind::Execute),
            ),
            vec![PermissionOption::new(
                "opt-once",
                "Allow once",
                PermissionOptionKind::AllowOnce,
            )],
        );
        let svc = service.clone();
        let handle = tokio::spawn(async move {
            svc.handle_permission_request(request_1, "antigravity-conn-1")
                .await
        });

        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if openbitfun_core::product_runtime::list_pending_external_permissions(
                    &local_session_1,
                )
                .map(|pending| !pending.is_empty())
                .unwrap_or(false)
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("registered first ACP permission");

        service
            .cancel_openbitfun_session(&local_session_1)
            .await
            .expect("cancel session");

        let response = tokio::time::timeout(Duration::from_secs(5), handle)
            .await
            .expect("permission task resolved")
            .expect("task joined")
            .expect("permission response");
        assert_eq!(response.outcome, RequestPermissionOutcome::Cancelled);
        assert!(
            openbitfun_core::product_runtime::list_pending_external_permissions(&local_session_1)
                .expect("list pending")
                .is_empty()
        );

        // 2. Aborting the handler task (dropped connection) retires unified permission via RAII Drop.
        let remote_id_2 = format!("remote-abort-{}", uuid::Uuid::new_v4());
        let local_session_2 = format!("sess-abort-{}", uuid::Uuid::new_v4());
        service.remote_session_contexts.insert(
            ("antigravity-conn-2".into(), remote_id_2.clone()),
            AcpRemoteSessionContext {
                openbitfun_session_id: local_session_2.clone(),
                client_id: "antigravity".to_string(),
                connection_id: "antigravity-conn-2".to_string(),
                cwd: PathBuf::from("/repo"),
            },
        );
        let request_2 = RequestPermissionRequest::new(
            agent_client_protocol::schema::SessionId::new(remote_id_2.clone()),
            agent_client_protocol::schema::ToolCallUpdate::new(
                agent_client_protocol::schema::ToolCallId::new("tool-abort-2"),
                agent_client_protocol::schema::ToolCallUpdateFields::new()
                    .title("echo ABORT_TEST")
                    .kind(agent_client_protocol::schema::ToolKind::Execute),
            ),
            vec![PermissionOption::new(
                "opt-once",
                "Allow once",
                PermissionOptionKind::AllowOnce,
            )],
        );
        let svc2 = service.clone();
        let handle2 = tokio::spawn(async move {
            svc2.handle_permission_request(request_2, "antigravity-conn-2")
                .await
        });

        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if openbitfun_core::product_runtime::list_pending_external_permissions(
                    &local_session_2,
                )
                .map(|pending| !pending.is_empty())
                .unwrap_or(false)
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("registered second ACP permission");

        handle2.abort();
        let _ = handle2.await;

        assert!(
            openbitfun_core::product_runtime::list_pending_external_permissions(&local_session_2)
                .expect("list pending after abort")
                .is_empty()
        );
        assert!(service.pending_permissions.is_empty());
    }

    #[tokio::test]
    async fn attach_external_branch_to_acp_binds_native_remote_session_id_and_validates_ecosystem()
    {
        let root = tempfile::tempdir().expect("tempdir");
        let path_manager = Arc::new(
            openbitfun_core::infrastructure::PathManager::with_user_root_for_tests(
                root.path().to_path_buf(),
            ),
        );
        let persistence =
            super::super::session_persistence::AcpSessionPersistence::new(path_manager)
                .expect("persistence");
        let storage = root.path().join("workspace");
        std::fs::create_dir_all(&storage).expect("storage dir");

        let mut branched = openbitfun_core::service::session::SessionMetadata::new(
            "branch-codex-1".to_string(),
            "Codex chat".to_string(),
            "Standard".to_string(),
            "primary".to_string(),
        );
        branched.turn_count = 4;
        branched.custom_metadata = Some(json!({
            "externalBranchOf": {
                "sessionId": "external-codex-1",
                "ecosystemId": "codex",
                "sourceSessionId": "019a-codex-thread-uuid",
                "contentVersion": "v1"
            }
        }));
        persistence
            .manager
            .save_session_metadata(&storage, &branched)
            .await
            .expect("save branch");

        let mismatch = persistence
            .attach_external_branch_to_acp(&storage, "branch-codex-1", "claude-code")
            .await
            .expect_err("mismatched ACP client must be rejected");
        assert!(mismatch.to_string().contains("requires ACP client 'codex'"));

        let bound_agent = persistence
            .attach_external_branch_to_acp(&storage, "branch-codex-1", "codex")
            .await
            .expect("attach codex branch to ACP");
        assert_eq!(bound_agent, "acp:codex");

        let saved = persistence
            .manager
            .load_session_metadata(&storage, "branch-codex-1")
            .await
            .expect("load")
            .expect("metadata");
        assert_eq!(saved.agent_type, "acp:codex");
        let custom = saved.custom_metadata.as_ref().expect("custom metadata");
        assert_eq!(
            custom[super::super::session_persistence::CUSTOM_METADATA_PROVIDER_KEY],
            super::super::session_persistence::CUSTOM_METADATA_PROVIDER_VALUE
        );
        assert_eq!(custom["acpClientId"], "codex");
        assert_eq!(custom["acpRemoteSessionId"], "019a-codex-thread-uuid");
        assert_eq!(custom["acpRuntimeFromTurn"], 4);
        assert_eq!(custom["acpContinuationFromExternal"], true);
    }

    #[test]
    fn protocol_error_unwraps_json_details_payload() {
        let err = protocol_error(
            "Internal error: {\n  \"details\": \"failed to load configuration: Cannot change this thread's model provider from `openai` to `custom` on resume.\"\n}",
        );
        let text = err.to_string();
        assert!(!text.contains("\"details\""));
        assert!(text.contains(
            "Cannot change this thread's model provider from `openai` to `custom` on resume."
        ));
    }

    #[tokio::test]
    async fn saved_options_ignores_native_blank_session_model_name() {
        let root = tempfile::tempdir().expect("tempdir");
        let path_manager = Arc::new(
            openbitfun_core::infrastructure::PathManager::with_user_root_for_tests(
                root.path().to_path_buf(),
            ),
        );
        let persistence =
            super::super::session_persistence::AcpSessionPersistence::new(path_manager)
                .expect("persistence");
        let storage = root.path().join("workspace");
        std::fs::create_dir_all(&storage).expect("storage dir");

        let blank = openbitfun_core::service::session::SessionMetadata::new(
            "blank-lazy-acp".to_string(),
            "New session".to_string(),
            "acp:opencode".to_string(),
            "DeepSeek-V4.1-Flash-1017".to_string(),
        );
        persistence
            .manager
            .save_session_metadata(&storage, &blank)
            .await
            .expect("save blank");

        let opts = persistence
            .saved_options(&storage, "blank-lazy-acp", "opencode")
            .await
            .expect("saved options");
        assert_eq!(opts.current_model_id, None);
    }

    #[test]
    fn empty_acp_turn_error_flags_silent_non_slash_turns_only() {
        assert!(
            empty_acp_turn_error("opencode", Some("opencode/big-pickle"), false, true).is_none()
        );
        assert!(
            empty_acp_turn_error("opencode", Some("opencode/big-pickle"), true, false).is_none()
        );

        let with_model =
            empty_acp_turn_error("opencode", Some("opencode/big-pickle"), false, false)
                .expect("empty turn with model should error")
                .to_string();
        assert!(with_model.contains(
            "ACP client 'opencode' finished without a response (model: opencode/big-pickle)"
        ));

        let without_model = empty_acp_turn_error("opencode", None, false, false)
            .expect("empty turn without model should error")
            .to_string();
        assert!(without_model.contains("ACP client 'opencode' finished without a response."));
    }

    #[test]
    fn round_tracker_tracks_visible_output_accurately() {
        let mut tracker = AcpStreamRoundTracker::new();
        assert!(!tracker.has_visible_output());
        tracker.apply(AcpClientStreamEvent::AgentText("   \n ".to_string()));
        assert!(!tracker.has_visible_output());
        tracker.apply(AcpClientStreamEvent::AgentText("hello".to_string()));
        assert!(tracker.has_visible_output());
    }
}

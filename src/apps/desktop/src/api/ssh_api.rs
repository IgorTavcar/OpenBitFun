//! SSH Remote Connection API
//!
//! Backend commands for SSH connection management and remote file operations.

use crate::host::HostHandle;
use crate::host::State;
use serde::Serialize;
use std::sync::Arc;
use std::time::Instant;

use crate::api::app_state::SSHServiceError;
use crate::startup_trace::DesktopStartupTrace;
use crate::AppState;
use openbitfun_core::service::remote_ssh::{
    connection::{hydrate_stored_password, remove_path},
    host, list_remote_listening_ports, transfer, ConnectionTestReport, DockerContainerInfo,
    PortForward, PortForwardRequest, RemoteListeningPort, RemoteTreeNode, SSHConfigEntry,
    SSHConfigLookupResult, SSHConnectionConfig, SSHConnectionManager, SSHConnectionResult,
    SavedConnection, ServerInfo,
};
use openbitfun_services_integrations::remote_ssh::link_supervisor::{
    ReconnectError, ReconnectReadiness, RemoteLinkPolicy, RemoteLinkState, RemoteLinkSupervisor,
    RemoteLinkTransport, REMOTE_LINK_STATE_EVENT,
};

impl From<SSHServiceError> for String {
    fn from(e: SSHServiceError) -> Self {
        e.to_string()
    }
}

// === SSH Connection Management ===

// @backend-command
pub async fn ssh_list_wsl_distributions(
) -> Result<openbitfun_core::service::remote_ssh::WslDistributions, String> {
    openbitfun_services_integrations::remote_ssh::wsl::list_distributions()
        .await
        .map_err(|error| error.to_string())
}

// @backend-command
pub async fn ssh_list_saved_connections(
    state: State<'_, AppState>,
) -> Result<Vec<SavedConnection>, String> {
    let manager = state.get_ssh_manager_async().await?;
    let connections = super::account_records_ssh::visible_profiles(&manager).await;
    log::info!(
        "ssh_list_saved_connections returning {} connections",
        connections.len()
    );
    for conn in &connections {
        log::info!(
            "  - id={}, name={}, host={}:{}",
            conn.id,
            conn.name,
            conn.host,
            conn.port
        );
    }
    Ok(connections)
}

// @backend-command
pub async fn ssh_save_connection(
    state: State<'_, AppState>,
    config: SSHConnectionConfig,
) -> Result<(), String> {
    let manager = state.get_ssh_manager_async().await?;
    if host::save_profile(&manager, &state.workspace_service, &config).await? {
        crate::fleet::refresh_local_now().await;
    }
    Ok(())
}

// @backend-command
pub async fn ssh_delete_connection(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<(), String> {
    let manager = state.get_ssh_manager_async().await?;
    manager
        .delete_saved_connection(&connection_id)
        .await
        .map_err(|e| e.to_string())
}

// @backend-command
pub async fn ssh_has_stored_password(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<bool, String> {
    let manager = state.get_ssh_manager_async().await?;
    Ok(manager.has_stored_password(&connection_id).await)
}

// @backend-command
pub async fn ssh_connect(
    app: HostHandle,
    state: State<'_, AppState>,
    config: SSHConnectionConfig,
) -> Result<SSHConnectionResult, String> {
    let manager = state.get_ssh_manager_async().await?;
    let (result, changed) = host::connect(
        &manager,
        &state.workspace_service,
        remote_link_supervisor(&app, &state),
        config,
    )
    .await?;
    if changed {
        crate::fleet::refresh_local_now().await;
    }
    Ok(result)
}

// @backend-command
pub async fn ssh_test_connection(
    state: State<'_, AppState>,
    mut config: SSHConnectionConfig,
) -> Result<ConnectionTestReport, String> {
    let manager = state.get_ssh_manager_async().await?;
    hydrate_stored_password(&manager, &mut config).await?;
    Ok(manager.test_connection(&config).await)
}

// @backend-command
pub async fn ssh_list_docker_containers(
    state: State<'_, AppState>,
    mut config: SSHConnectionConfig,
) -> Result<Vec<DockerContainerInfo>, String> {
    let manager = state.get_ssh_manager_async().await?;
    hydrate_stored_password(&manager, &mut config).await?;
    manager
        .list_docker_containers_for_config(&config)
        .await
        .map_err(|error| error.to_string())
}

// @backend-command
pub async fn ssh_disconnect(
    app: HostHandle,
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<(), String> {
    let manager = state.get_ssh_manager_async().await?;
    remote_link_supervisor(&app, &state).forget(&connection_id);
    // Tear the forwards down first. They are listeners whose only meaning is
    // this session, and leaving one running would let a later connection on it
    // reconnect the host the user just closed.
    state
        .port_forward_manager
        .stop_for_connection(&connection_id)
        .await;
    manager
        .disconnect(&connection_id)
        .await
        .map_err(|e| e.to_string())
}

// @backend-command
pub async fn ssh_disconnect_all(app: HostHandle, state: State<'_, AppState>) -> Result<(), String> {
    let manager = state.get_ssh_manager_async().await?;
    remote_link_supervisor(&app, &state).forget_all();
    state.port_forward_manager.stop_all().await;
    manager.disconnect_all().await;
    Ok(())
}

// @backend-command
pub async fn ssh_is_connected(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<bool, String> {
    let manager = state.get_ssh_manager_async().await?;
    let is_connected = manager.is_connected(&connection_id).await;
    log::info!(
        "ssh_is_connected: connection_id={}, is_connected={}",
        connection_id,
        is_connected
    );
    Ok(is_connected)
}

// @backend-command
pub async fn ssh_get_server_info(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<Option<ServerInfo>, String> {
    let manager = state.get_ssh_manager_async().await?;
    Ok(manager.resolve_remote_home_if_missing(&connection_id).await)
}

// @backend-command
pub async fn ssh_get_config(
    state: State<'_, AppState>,
    host: String,
) -> Result<SSHConfigLookupResult, String> {
    let manager = state.get_ssh_manager_async().await?;
    Ok(manager.get_ssh_config(&host).await)
}

// @backend-command
pub async fn ssh_list_config_hosts(
    state: State<'_, AppState>,
) -> Result<Vec<SSHConfigEntry>, String> {
    let manager = state.get_ssh_manager_async().await?;
    Ok(manager.list_ssh_config_hosts().await)
}

// === Remote File System Operations ===

// @backend-command
pub async fn remote_read_file(
    state: State<'_, AppState>,
    connection_id: String,
    path: String,
) -> Result<String, String> {
    let remote_fs = state.get_remote_file_service_async().await?;
    let bytes = remote_fs
        .read_file(&connection_id, &path)
        .await
        .map_err(|e| e.to_string())?;
    String::from_utf8(bytes).map_err(|e| e.to_string())
}

// @backend-command
pub async fn remote_write_file(
    state: State<'_, AppState>,
    connection_id: String,
    path: String,
    content: String,
) -> Result<(), String> {
    let remote_fs = state.get_remote_file_service_async().await?;
    remote_fs
        .write_file(&connection_id, &path, content.as_bytes())
        .await
        .map_err(|e| e.to_string())
}

// @backend-command
pub async fn remote_exists(
    state: State<'_, AppState>,
    connection_id: String,
    path: String,
) -> Result<bool, String> {
    let remote_fs = state.get_remote_file_service_async().await?;
    remote_fs
        .exists(&connection_id, &path)
        .await
        .map_err(|e| e.to_string())
}

// @backend-command
pub async fn remote_read_dir(
    state: State<'_, AppState>,
    connection_id: String,
    path: String,
) -> Result<Vec<openbitfun_core::service::remote_ssh::RemoteDirEntry>, String> {
    let remote_fs = state.get_remote_file_service_async().await?;
    remote_fs
        .read_dir(&connection_id, &path)
        .await
        .map_err(|e| e.to_string())
}

// @backend-command
pub async fn remote_get_tree(
    state: State<'_, AppState>,
    connection_id: String,
    path: String,
    depth: Option<u32>,
) -> Result<RemoteTreeNode, String> {
    let remote_fs = state.get_remote_file_service_async().await?;
    remote_fs
        .build_tree(&connection_id, &path, depth)
        .await
        .map_err(|e| e.to_string())
}

// @backend-command
pub async fn remote_create_dir(
    state: State<'_, AppState>,
    connection_id: String,
    path: String,
    recursive: bool,
) -> Result<(), String> {
    let remote_fs = state.get_remote_file_service_async().await?;
    if recursive {
        remote_fs.create_dir_all(&connection_id, &path).await
    } else {
        remote_fs.create_dir(&connection_id, &path).await
    }
    .map_err(|e| e.to_string())
}

// @backend-command
pub async fn remote_remove(
    state: State<'_, AppState>,
    connection_id: String,
    path: String,
    recursive: bool,
) -> Result<(), String> {
    let fs = state.get_remote_file_service_async().await?;
    remove_path(&fs, connection_id, path, recursive).await
}

// @backend-command
pub async fn remote_rename(
    state: State<'_, AppState>,
    connection_id: String,
    old_path: String,
    new_path: String,
) -> Result<(), String> {
    let remote_fs = state.get_remote_file_service_async().await?;
    remote_fs
        .rename(&connection_id, &old_path, &new_path)
        .await
        .map_err(|e| e.to_string())
}

pub use transfer::RemoteUploadResult;
pub(crate) use transfer::{
    remote_declared_size, ActiveTransfer, TRANSFER_CANCELLED, TRANSFER_CHUNK_BYTES,
};

pub(crate) fn emit_transfer_progress(
    app_handle: &HostHandle,
    event: &str,
    payload: impl Serialize + Clone,
    last_emit: &mut Instant,
    terminal: bool,
) {
    transfer::emit_transfer_progress(
        &|name, data| {
            let _ = app_handle.emit(name, data);
        },
        event,
        payload,
        last_emit,
        terminal,
    );
}

pub(crate) fn emit_download_progress(
    app_handle: &HostHandle,
    transfer_id: &str,
    downloaded: u64,
    total: u64,
    last_emit: &mut Instant,
    terminal: bool,
) {
    transfer::emit_download_progress(
        &|name, data| {
            let _ = app_handle.emit(name, data);
        },
        transfer_id,
        downloaded,
        total,
        last_emit,
        terminal,
    );
}

// @backend-command
pub async fn remote_download_to_local_path(
    app_handle: HostHandle,
    state: State<'_, AppState>,
    connection_id: String,
    remote_path: String,
    local_path: String,
    transfer_id: String,
) -> Result<(), String> {
    let fs = state.get_remote_file_service_async().await?;
    transfer::remote_download_to_local_path(
        &|event, payload| {
            let _ = app_handle.emit(event, payload);
        },
        &state.active_transfers,
        &fs,
        connection_id,
        remote_path,
        local_path,
        transfer_id,
    )
    .await
}

// @backend-command
pub async fn remote_upload_from_local_path(
    app_handle: HostHandle,
    state: State<'_, AppState>,
    connection_id: String,
    local_path: String,
    remote_path: String,
    transfer_id: String,
) -> Result<RemoteUploadResult, String> {
    let fs = state.get_remote_file_service_async().await?;
    transfer::remote_upload_from_local_path(
        &|event, payload| {
            let _ = app_handle.emit(event, payload);
        },
        &state.active_transfers,
        &fs,
        connection_id,
        local_path,
        remote_path,
        transfer_id,
    )
    .await
}

// @backend-command
pub async fn cancel_transfer(
    state: State<'_, AppState>,
    transfer_id: String,
) -> Result<(), String> {
    transfer::cancel_transfer(&state.active_transfers, transfer_id)
}

// @backend-command
pub async fn remote_execute(
    state: State<'_, AppState>,
    connection_id: String,
    command: String,
) -> Result<(String, String, i32), String> {
    let manager = state.get_ssh_manager_async().await?;
    manager
        .execute_command(&connection_id, &command)
        .await
        .map_err(|e| e.to_string())
}

// === Remote Workspace Management ===

// @backend-command
pub async fn remote_open_workspace(
    state: State<'_, AppState>,
    connection_id: String,
    remote_path: String,
) -> Result<(), String> {
    state
        .remote_host()
        .activate(connection_id, remote_path)
        .await
}

// @backend-command
pub async fn remote_close_workspace(state: State<'_, AppState>) -> Result<(), String> {
    state.remote_host().close().await
}

// @backend-command
pub async fn remote_remove_workspace(
    state: State<'_, AppState>,
    connection_id: String,
    remote_path: String,
) -> Result<(), String> {
    state
        .remote_host()
        .remove(&connection_id, &remote_path)
        .await
}

// @backend-command
pub async fn remote_get_workspace_info(
    state: State<'_, AppState>,
    startup_trace: State<'_, DesktopStartupTrace>,
) -> Result<Option<crate::api::RemoteWorkspace>, String> {
    let trace_started = Instant::now();
    let workspace = state.get_remote_workspace_async().await;
    log::info!("remote_get_workspace_info: returning {:?}", workspace);
    startup_trace.record_command_elapsed("remote_get_workspace_info", None, trace_started);
    Ok(workspace)
}

// === Remote workspace link (logic batch 5) ===
//
// The backend owns liveness, reconnect and backoff for remote workspaces
// (`remote_ssh::link_supervisor`); clients call `remote_workspace_ensure_connected`
// and render `remote://link-state`.

/// The supervisor's view of the SSH manager, which is created after startup.
struct DesktopSshLinkTransport {
    manager: Arc<tokio::sync::RwLock<Option<SSHConnectionManager>>>,
}

impl DesktopSshLinkTransport {
    async fn manager(&self) -> Result<SSHConnectionManager, String> {
        self.manager
            .read()
            .await
            .clone()
            .ok_or_else(|| SSHServiceError::ManagerNotInitialized.to_string())
    }
}

#[async_trait::async_trait]
impl RemoteLinkTransport for DesktopSshLinkTransport {
    async fn probe(&self, connection_id: &str) -> Result<bool, String> {
        self.manager().await?.probe(connection_id).await
    }

    async fn readiness(&self, connection_id: &str) -> ReconnectReadiness {
        match self.manager().await {
            Ok(manager) => manager.readiness(connection_id).await,
            Err(_) => ReconnectReadiness::ProfileMissing,
        }
    }

    async fn reconnect(&self, connection_id: &str) -> Result<(), ReconnectError> {
        let manager = self.manager().await.map_err(|message| ReconnectError {
            message,
            needs_credentials: false,
        })?;
        manager.reconnect(connection_id).await
    }
}

static REMOTE_LINK_SUPERVISOR: std::sync::OnceLock<RemoteLinkSupervisor> =
    std::sync::OnceLock::new();

/// The process's link supervisor; its states are emitted on `remote://link-state`.
fn remote_link_supervisor(app: &HostHandle, state: &AppState) -> &'static RemoteLinkSupervisor {
    REMOTE_LINK_SUPERVISOR.get_or_init(|| {
        let emitter = app.clone();
        RemoteLinkSupervisor::new(
            Arc::new(DesktopSshLinkTransport {
                manager: state.ssh_manager.clone(),
            }),
            Arc::new(move |link: &RemoteLinkState| {
                if let Err(error) = emitter.emit(REMOTE_LINK_STATE_EVENT, link.clone()) {
                    log::warn!("Failed to emit remote link state: {}", error);
                }
            }),
            RemoteLinkPolicy::default(),
        )
    })
}

pub use host::{RemoteWorkspaceEnsureConnectedRequest, RemoteWorkspaceEnsureConnectedResponse};

/// Makes sure the transport behind a remote workspace is up: probes it,
/// reconnects from the saved profile (vault password, key or agent) within the
/// backend's budget and keeps a heartbeat on it. Progress is published on
/// `remote://link-state`; the answer is the state the call ended in. A link
/// that needs credentials ends `failed { reason: auth_required }` so the
/// client can ask the user and reconnect through `ssh_connect`.
// @backend-command
pub async fn remote_workspace_ensure_connected(
    app: HostHandle,
    state: State<'_, AppState>,
    request: RemoteWorkspaceEnsureConnectedRequest,
) -> Result<RemoteWorkspaceEnsureConnectedResponse, String> {
    state
        .remote_host()
        .ensure_connected(
            &state.workspace_service,
            remote_link_supervisor(&app, &state),
            request,
        )
        .await
}

/// The last link state of every connection this backend supervises (a client
/// re-hydrates with it after a reload or an `events-dropped`).
// @backend-command
pub async fn remote_workspace_link_states(
    app: HostHandle,
    state: State<'_, AppState>,
) -> Result<Vec<RemoteLinkState>, String> {
    Ok(remote_link_supervisor(&app, &state).states())
}

// === Port Forwarding ===

/// Start a local (`-L`) forward and return the mapping that was established.
///
/// The returned `localPort` is not always the requested one: an unavailable
/// port is replaced rather than refused, and `requestedLocalPort` carries what
/// was asked for so the UI can say so.
// @backend-command
pub async fn ssh_start_port_forward(
    state: State<'_, AppState>,
    request: PortForwardRequest,
) -> Result<PortForward, String> {
    log::info!(
        "ssh_start_port_forward: connection={}, remote={}:{}, requested local port={:?}",
        request.connection_id,
        request.effective_remote_host(),
        request.remote_port,
        request.preferred_local_port()
    );
    state
        .port_forward_manager
        .start_local_forward(&request)
        .await
        .map_err(|error| format!("{error:#}"))
}

// @backend-command
pub async fn ssh_stop_port_forward(
    state: State<'_, AppState>,
    forward_id: String,
) -> Result<(), String> {
    state
        .port_forward_manager
        .stop_forward(&forward_id)
        .await
        .map_err(|error| format!("{error:#}"))
}

/// List forwards, optionally narrowed to one connection.
// @backend-command
pub async fn ssh_list_port_forwards(
    state: State<'_, AppState>,
    connection_id: Option<String>,
) -> Result<Vec<PortForward>, String> {
    Ok(match connection_id {
        Some(connection_id) => {
            state
                .port_forward_manager
                .list_forwards_for_connection(&connection_id)
                .await
        }
        None => state.port_forward_manager.list_forwards().await,
    })
}

/// List the TCP ports currently accepting connections on the remote host.
///
/// Discovery only. Nothing is forwarded as a result of calling this; it exists
/// so users can pick a real port instead of guessing one.
// @backend-command
pub async fn ssh_list_remote_listening_ports(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<Vec<RemoteListeningPort>, String> {
    let manager = state.get_ssh_manager_async().await?;
    list_remote_listening_ports(&manager, &connection_id)
        .await
        .map_err(|error| format!("{error:#}"))
}

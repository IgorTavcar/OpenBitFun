//! Workspace and profile orchestration shared by desktop and headless SSH hosts.
use super::{
    connection::hydrate_stored_password,
    link_supervisor::{RemoteLinkFailure, RemoteLinkPhase, RemoteLinkState, RemoteLinkSupervisor},
    normalize_remote_workspace_path, RemoteWorkspace, RemoteWorkspaceStateManager,
    SSHConnectionConfig, SSHConnectionManager, SSHConnectionResult,
};
use crate::service::workspace::WorkspaceService;
use serde::Serialize;
use std::sync::Arc;
use tokio::sync::RwLock;

/// Returns whether connected workspace names changed in the fleet catalog.
pub async fn save_profile(
    manager: &SSHConnectionManager,
    workspaces: &WorkspaceService,
    config: &SSHConnectionConfig,
) -> Result<bool, String> {
    manager
        .save_connection(config)
        .await
        .map_err(|e| e.to_string())?;
    match workspaces
        .update_remote_connection_name(&config.id, &config.name)
        .await
    {
        Ok(updated) => Ok(updated > 0),
        Err(error) => {
            log::warn!("Could not synchronize remote workspace names: {error}");
            Ok(false)
        }
    }
}

pub async fn connect(
    manager: &SSHConnectionManager,
    workspaces: &WorkspaceService,
    supervisor: &RemoteLinkSupervisor,
    mut config: SSHConnectionConfig,
) -> Result<(SSHConnectionResult, bool), String> {
    hydrate_stored_password(manager, &mut config).await?;
    let connected = manager
        .connect(config.clone())
        .await
        .map_err(|e| e.to_string())?;
    if !connected.success {
        return Ok((connected, false));
    }
    let changed = save_profile(manager, workspaces, &config)
        .await
        .unwrap_or_else(|error| {
            log::warn!("Could not save connected SSH profile: {error}");
            false
        });
    supervisor.mark_connected(&config.id);
    if let Some(resolved) = connected
        .connection_id
        .as_deref()
        .filter(|id| !id.is_empty() && *id != config.id)
    {
        supervisor.mark_connected(resolved);
    }
    Ok((connected, changed))
}

fn default_true() -> bool {
    true
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkspaceEnsureConnectedRequest {
    /// The SSH connection to check. Optional when `workspace_id` names a remote workspace.
    #[serde(default)]
    pub connection_id: Option<String>,
    /// A remote workspace; its saved connection and root are used.
    #[serde(default)]
    pub workspace_id: Option<String>,
    /// POSIX root to activate once the link is up (defaults to the workspace's root).
    #[serde(default)]
    pub remote_path: Option<String>,
    /// Activate the remote workspace once connected (default true).
    #[serde(default = "default_true")]
    pub activate: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkspaceEnsureConnectedResponse {
    pub link: RemoteLinkState,
    /// Whether this call made the workspace the active remote workspace.
    pub activated: bool,
}

/// The active slot is a compatibility view. Provider lookups always use the
/// registry keyed by both the connection and the POSIX workspace root.
pub struct RemoteWorkspaceHost {
    registry: Arc<RemoteWorkspaceStateManager>,
    slot: Arc<RwLock<Option<RemoteWorkspace>>>,
}

impl RemoteWorkspaceHost {
    pub fn new(
        registry: Arc<RemoteWorkspaceStateManager>,
        slot: Arc<RwLock<Option<RemoteWorkspace>>>,
    ) -> Self {
        Self { registry, slot }
    }

    pub async fn current(&self) -> Option<RemoteWorkspace> {
        self.slot.read().await.clone()
    }

    pub async fn register(&self, manager: &SSHConnectionManager, workspace: RemoteWorkspace) {
        let mut slot = self.slot.write().await;
        if let Err(error) = manager.set_remote_workspace(workspace.clone()).await {
            log::warn!("Failed to persist remote workspace: {error}");
        }
        self.registry
            .register_remote_workspace(
                workspace.remote_path.clone(),
                workspace.connection_id.clone(),
                workspace.connection_name.clone(),
                workspace.ssh_host.clone(),
            )
            .await;
        self.registry
            .set_active_connection_hint(Some(workspace.connection_id.clone()))
            .await;
        *slot = Some(workspace);
    }

    pub async fn remove(&self, connection_id: &str, remote_path: &str) -> Result<(), String> {
        let path = normalize_remote_workspace_path(remote_path);
        let mut slot = self.slot.write().await;
        let manager = self
            .registry
            .get_ssh_manager()
            .await
            .ok_or("SSH manager is unavailable")?;
        manager
            .remove_remote_workspace(connection_id, &path)
            .await
            .map_err(|error| error.to_string())?;
        self.registry
            .unregister_remote_workspace(connection_id, &path)
            .await;
        if slot.as_ref().is_some_and(|active| {
            active.connection_id == connection_id
                && normalize_remote_workspace_path(&active.remote_path) == path
        }) {
            *slot = None;
            self.registry.set_active_connection_hint(None).await;
        }
        Ok(())
    }

    pub async fn close(&self) -> Result<(), String> {
        if let Some(active) = self.current().await {
            self.remove(&active.connection_id, &active.remote_path)
                .await?;
        }
        Ok(())
    }

    pub async fn activate(&self, connection_id: String, remote_path: String) -> Result<(), String> {
        let remote_path = normalize_remote_workspace_path(&remote_path);
        let manager = self
            .registry
            .get_ssh_manager()
            .await
            .ok_or("SSH manager is unavailable")?;

        // Verify connection exists
        if !manager.is_connected(&connection_id).await {
            return Err("Not connected to remote server".to_string());
        }

        // Verify remote path exists
        let remote_fs = self
            .registry
            .get_file_service()
            .await
            .ok_or("Remote file service is unavailable")?;
        let exists = remote_fs
            .exists(&connection_id, &remote_path)
            .await
            .map_err(|e| e.to_string())?;

        if !exists {
            return Err(format!("Remote path does not exist: {}", remote_path));
        }

        // Get connection info for workspace
        let connections = manager.get_saved_connections().await;
        let conn = connections.iter().find(|c| c.id == connection_id);

        let ssh_host = manager
            .get_connection_config(&connection_id)
            .await
            .map(|c| c.host)
            .unwrap_or_default();

        let workspace = RemoteWorkspace {
            connection_id: connection_id.clone(),
            connection_name: conn.map(|c| c.name.clone()).unwrap_or_default(),
            remote_path: remote_path.clone(),
            ssh_host,
        };

        self.register(&manager, workspace).await;
        Ok(())
    }

    pub async fn ensure_connected(
        &self,
        workspaces: &WorkspaceService,
        supervisor: &RemoteLinkSupervisor,
        request: RemoteWorkspaceEnsureConnectedRequest,
    ) -> Result<RemoteWorkspaceEnsureConnectedResponse, String> {
        let mut connection_id = request
            .connection_id
            .map(|id| id.trim().to_string())
            .filter(|id| !id.is_empty());
        let mut remote_path = request
            .remote_path
            .map(|path| path.trim().to_string())
            .filter(|path| !path.is_empty());
        if let Some(workspace_id) = request
            .workspace_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            let workspace = workspaces
                .get_workspace(workspace_id)
                .await
                .ok_or_else(|| format!("Workspace not found: {workspace_id}"))?;
            let workspace_connection = workspace
                .filesystem_connection_id()?
                .ok_or_else(|| {
                    format!("remote_workspace_not_remote: workspace {workspace_id} is local")
                })?
                .to_string();
            if connection_id.as_ref().is_some_and(|id| {
                !crate::service::workspace::manager::remote_connection_ids_equivalent(
                    id,
                    &workspace_connection,
                )
            }) {
                return Err(format!(
                    "SSH connection does not match workspace {workspace_id}"
                ));
            }
            connection_id = Some(workspace_connection);
            if remote_path.is_none() {
                // The stored root is the POSIX string the workspace was opened
                // with; it is passed through, never re-joined with host path rules.
                remote_path = Some(workspace.root_path.to_string_lossy().into_owned());
            }
        }
        let connection_id =
            connection_id.ok_or_else(|| "connection_id or workspace_id is required".to_string())?;
        let link = supervisor.ensure(&connection_id).await;
        if link.state != RemoteLinkPhase::Connected || !request.activate {
            return Ok(RemoteWorkspaceEnsureConnectedResponse {
                link,
                activated: false,
            });
        }
        let Some(remote_path) = remote_path else {
            return Ok(RemoteWorkspaceEnsureConnectedResponse {
                link,
                activated: false,
            });
        };
        let normalized = normalize_remote_workspace_path(&remote_path);
        if is_remote_workspace_entry_active(
            self.current().await.as_ref(),
            Some(self.registry.as_ref()),
            &connection_id,
            &normalized,
        )
        .await
        {
            return Ok(RemoteWorkspaceEnsureConnectedResponse {
                link,
                activated: false,
            });
        }
        match self.activate(connection_id.clone(), normalized).await {
            Ok(()) => Ok(RemoteWorkspaceEnsureConnectedResponse {
                link,
                activated: true,
            }),
            Err(error) => Ok(RemoteWorkspaceEnsureConnectedResponse {
                link: supervisor.mark_failed(
                    &connection_id,
                    RemoteLinkFailure::WorkspaceUnavailable,
                    Some(error),
                ),
                activated: false,
            }),
        }
    }
}

async fn is_remote_workspace_entry_active(
    slot: Option<&RemoteWorkspace>,
    manager: Option<&crate::service::remote_ssh::RemoteWorkspaceStateManager>,
    connection_id: &str,
    normalized_path: &str,
) -> bool {
    let slot_matches = slot.is_some_and(|active| {
        active.connection_id == connection_id && active.remote_path == normalized_path
    });
    if !slot_matches {
        return false;
    }
    let Some(manager) = manager else {
        return false;
    };
    manager.get_ssh_manager().await.is_some()
        && manager.get_file_service().await.is_some()
        && manager
            .lookup_scoped_connection(normalized_path, connection_id)
            .await
            .is_some()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn startup_preloaded_remote_slot_without_registry_entry_is_not_treated_as_active() {
        use crate::service::remote_ssh::{
            RemoteFileService, RemoteWorkspaceStateManager, SSHConnectionManager,
        };

        let slot = RemoteWorkspace {
            connection_id: "ssh-root@192.0.2.10".to_string(),
            remote_path: "/root/repos".to_string(),
            connection_name: "Prod".to_string(),
            ssh_host: "192.0.2.10".to_string(),
        };

        assert!(
            !super::is_remote_workspace_entry_active(
                Some(&slot),
                None,
                "ssh-root@192.0.2.10",
                "/root/repos",
            )
            .await
        );

        let data_dir = tempfile::tempdir().unwrap();
        let ssh = SSHConnectionManager::new(data_dir.path().to_path_buf());
        let fs = RemoteFileService::new(Arc::new(tokio::sync::RwLock::new(Some(ssh.clone()))));
        let state_manager = RemoteWorkspaceStateManager::new();
        state_manager.set_ssh_manager(ssh).await;
        state_manager.set_file_service(fs).await;
        assert!(
            !super::is_remote_workspace_entry_active(
                Some(&slot),
                Some(&state_manager),
                "ssh-root@192.0.2.10",
                "/root/repos",
            )
            .await
        );

        state_manager
            .register_remote_workspace(
                "/root/repos".to_string(),
                "ssh-root@192.0.2.10".to_string(),
                "Prod".to_string(),
                "192.0.2.10".to_string(),
            )
            .await;
        assert!(
            super::is_remote_workspace_entry_active(
                Some(&slot),
                Some(&state_manager),
                "ssh-root@192.0.2.10",
                "/root/repos",
            )
            .await
        );
    }
}

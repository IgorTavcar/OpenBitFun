//! Operations shared by SSH connection and filesystem adapters.
use super::{RemoteFileService, SSHAuthMethod, SSHConnectionConfig, SSHConnectionManager};

/// A caller may reuse the host's vault entry only for its saved SSH endpoint.
/// Editing a label or default directory does not change that identity.
pub(super) async fn check_password_target(
    manager: &SSHConnectionManager,
    config: &SSHConnectionConfig,
) -> Result<(), String> {
    let profiles = manager.get_saved_connections().await;
    let profile = profiles
        .iter()
        .find(|p| p.id == config.id)
        .ok_or("SSH password is required (no saved password for this connection)")?;
    if profile.host != config.host
        || profile.username != config.username
        || profile.port != config.port
        || profile.proxy_jump != config.proxy_jump
        || profile.proxy_command != config.proxy_command
        || profile.uses_local_process()
    {
        return Err("Enter the SSH password again for the changed connection target".into());
    }
    Ok(())
}

pub async fn hydrate_stored_password(
    manager: &SSHConnectionManager,
    config: &mut SSHConnectionConfig,
) -> Result<(), String> {
    // Local Docker Exec/Auto profiles do not require SSH credentials. Older
    // saved profiles may therefore legitimately contain an empty Password
    // auth placeholder with no vault entry.
    if config.uses_local_process() {
        return Ok(());
    }
    if let SSHAuthMethod::Password { ref password } = config.auth {
        if password.is_empty() {
            check_password_target(manager, config).await?;
            match manager.load_stored_password(&config.id).await {
                Ok(Some(password)) => {
                    config.auth = SSHAuthMethod::Password { password };
                }
                Ok(None) => {
                    return Err(
                        "SSH password is required (no saved password for this connection)"
                            .to_string(),
                    );
                }
                Err(error) => return Err(error.to_string()),
            }
        }
    }
    Ok(())
}

pub async fn remove_path(
    remote_fs: &RemoteFileService,
    connection_id: String,
    path: String,
    recursive: bool,
) -> Result<(), String> {
    if recursive {
        remote_fs.remove_dir_all(&connection_id, &path).await
    } else {
        // A non-recursive request must never delete directory contents. Use
        // no-follow metadata so directory links are unlinked as files, and
        // preserve metadata errors instead of guessing the path's type.
        let entry = remote_fs
            .symlink_stat(&connection_id, &path)
            .await
            .map_err(|error| error.to_string())?
            .ok_or_else(|| format!("Remote path does not exist: {path}"))?;
        if entry.is_dir && !entry.is_symlink {
            remote_fs.remove_dir(&connection_id, &path).await
        } else {
            remote_fs.remove_file(&connection_id, &path).await
        }
    }
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::{
        hydrate_stored_password, SSHAuthMethod, SSHConnectionConfig, SSHConnectionManager,
    };

    #[tokio::test]
    async fn saved_password_is_bound_to_the_original_endpoint() {
        let root = tempfile::tempdir().unwrap();
        let manager = SSHConnectionManager::new(root.path().join("ssh"));
        let mut config: SSHConnectionConfig = serde_json::from_value(serde_json::json!({
            "id": "profile", "host": "fixture.invalid", "port": 22, "name": "Original", "username": "tester",
            "auth": {"type":"Password", "password":"test-only"}
        })).unwrap();
        manager.save_connection(&config).await.unwrap();
        config.auth = SSHAuthMethod::Password {
            password: String::new(),
        };
        config.port = 2222;
        assert!(hydrate_stored_password(&manager, &mut config)
            .await
            .is_err());
        assert!(manager.save_connection(&config).await.is_err());
        config.port = 22;
        config.name = "Renamed".into();
        hydrate_stored_password(&manager, &mut config)
            .await
            .unwrap();
        assert!(matches!(config.auth,SSHAuthMethod::Password {password} if password=="test-only"));
    }

    #[tokio::test]
    async fn local_docker_profiles_do_not_require_a_legacy_password_vault_entry() {
        use crate::remote_ssh::{ContainerAccess, ContainerWorkspaceConfig};

        let data_dir = tempfile::tempdir().unwrap();
        let manager = SSHConnectionManager::new(data_dir.path().to_path_buf());
        let mut config = SSHConnectionConfig {
            id: "docker-local-legacy".to_string(),
            name: "local container".to_string(),
            host: String::new(),
            port: 22,
            username: String::new(),
            auth: SSHAuthMethod::Password {
                password: String::new(),
            },
            default_workspace: Some("/workspace".to_string()),
            proxy_jump: None,
            proxy_command: None,
            container: Some(ContainerWorkspaceConfig {
                name: "dev".to_string(),
                access: ContainerAccess::DockerExec,
                local: true,
                docker_path: "docker".to_string(),
                shell: "/bin/sh".to_string(),
                user: None,
                interactive: true,
            }),
            wsl: None,
            options: Default::default(),
        };

        hydrate_stored_password(&manager, &mut config)
            .await
            .expect("local Docker must not require an SSH password");
        assert!(matches!(
            config.auth,
            SSHAuthMethod::Password { ref password } if password.is_empty()
        ));
    }
}

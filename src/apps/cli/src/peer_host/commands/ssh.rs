//! OBP projection of the executing host's SSH services. The same manager
//! backs workspace tools, terminals, reconnects, transfers and port forwards.
use super::super::{
    args::{get_string, optional_bool, optional_string, request_value},
    fanout::publish_host_event,
    state::PeerHostState,
};
use openbitfun_core::service::{
    remote_ssh::{
        connection::{hydrate_stored_password, remove_path},
        global_port_forward_manager,
        host::{self, RemoteWorkspaceHost},
        link_supervisor::{RemoteLinkPolicy, RemoteLinkSupervisor, REMOTE_LINK_STATE_EVENT},
        list_remote_listening_ports, transfer,
        workspace_state::ensure_saved_connection_services,
        wsl, PortForwardManager, RemoteFileService, RemoteWorkspaceStateManager,
        SSHConnectionConfig, SSHConnectionManager,
    },
    workspace::WorkspaceService,
};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;
use std::sync::Arc;
use tokio::sync::{OnceCell, RwLock};

struct PeerSsh {
    manager: SSHConnectionManager,
    files: RemoteFileService,
    transfers: transfer::TransferRegistry,
    forwards: PortForwardManager,
    supervisor: RemoteLinkSupervisor,
    workspace: RemoteWorkspaceHost,
}

impl PeerSsh {
    async fn bind(
        registry: Arc<RemoteWorkspaceStateManager>,
        forwards: PortForwardManager,
    ) -> Result<Self, String> {
        let manager = registry
            .get_ssh_manager()
            .await
            .ok_or("SSH manager is unavailable")?;
        let files = registry
            .get_file_service()
            .await
            .ok_or("Remote file service is unavailable")?;
        // Read existing restore entries before the first mutation. A corrupt
        // file must not be replaced by an empty list.
        manager
            .load_remote_workspace()
            .await
            .map_err(|error| error.to_string())?;
        let slot = Arc::new(RwLock::new(manager.get_remote_workspace().await));
        forwards.set_ssh_manager(manager.clone()).await;
        let supervisor = RemoteLinkSupervisor::new(
            Arc::new(manager.clone()),
            Arc::new(|link| {
                if let Ok(payload) = serde_json::to_value(link) {
                    publish_host_event(REMOTE_LINK_STATE_EVENT, &payload);
                }
            }),
            RemoteLinkPolicy::default(),
        );
        Ok(Self {
            manager,
            files,
            transfers: Default::default(),
            forwards,
            supervisor,
            workspace: RemoteWorkspaceHost::new(registry, slot),
        })
    }
}

fn decode<T: DeserializeOwned>(value: &Value) -> Result<T, String> {
    T::deserialize(value).map_err(|e| format!("Invalid SSH request: {e}"))
}

fn encode(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| e.to_string())
}

fn response<T: Serialize, E: std::fmt::Display>(result: Result<T, E>) -> Result<Value, String> {
    encode(result.map_err(|e| format!("{e:#}"))?)
}

pub(super) async fn dispatch(
    command: &str,
    args: &Value,
    state: &PeerHostState,
) -> Result<Value, String> {
    static SSH: OnceCell<PeerSsh> = OnceCell::const_new();
    if command == "ssh_list_wsl_distributions" {
        return response(wsl::list_distributions().await);
    }
    let ssh = SSH
        .get_or_try_init(|| async {
            PeerSsh::bind(
                ensure_saved_connection_services().await?,
                global_port_forward_manager(),
            )
            .await
        })
        .await?;
    ssh.handle(command, request_value(args), &state.workspace_service)
        .await
}

impl PeerSsh {
    async fn handle(
        &self,
        command: &str,
        args: &Value,
        workspaces: &WorkspaceService,
    ) -> Result<Value, String> {
        let id = || get_string(args, "connectionId");
        let manager = &self.manager;
        match command {
            "ssh_connect"
            | "ssh_save_connection"
            | "ssh_test_connection"
            | "ssh_list_docker_containers" => {
                let mut config: SSHConnectionConfig = decode(&args["config"])?;
                match command {
                    "ssh_connect" => {
                        let (result, changed) =
                            host::connect(manager, workspaces, &self.supervisor, config).await?;
                        if changed {
                            crate::fleet_host::refresh_local_now().await;
                        }
                        encode(result)
                    }
                    "ssh_save_connection" => {
                        if host::save_profile(manager, workspaces, &config).await? {
                            crate::fleet_host::refresh_local_now().await;
                        }
                        Ok(Value::Null)
                    }
                    _ => {
                        hydrate_stored_password(manager, &mut config).await?;
                        if command == "ssh_test_connection" {
                            encode(manager.test_connection(&config).await)
                        } else {
                            response(manager.list_docker_containers_for_config(&config).await)
                        }
                    }
                }
            }
            "ssh_delete_connection" => response(manager.delete_saved_connection(&id()?).await),
            "ssh_has_stored_password" => encode(manager.has_stored_password(&id()?).await),
            "ssh_is_connected" => encode(manager.is_connected(&id()?).await),
            "ssh_get_server_info" => encode(manager.resolve_remote_home_if_missing(&id()?).await),
            "ssh_get_config" => encode(manager.get_ssh_config(&get_string(args, "host")?).await),
            "ssh_list_config_hosts" => encode(manager.list_ssh_config_hosts().await),
            "ssh_disconnect" => {
                let id = id()?;
                self.supervisor.forget(&id);
                self.forwards.stop_for_connection(&id).await;
                response(manager.disconnect(&id).await)
            }
            "ssh_disconnect_all" => {
                self.supervisor.forget_all();
                self.forwards.stop_all().await;
                manager.disconnect_all().await;
                Ok(Value::Null)
            }
            "ssh_start_port_forward" => {
                response(self.forwards.start_local_forward(&decode(args)?).await)
            }
            "ssh_stop_port_forward" => response(
                self.forwards
                    .stop_forward(&get_string(args, "forwardId")?)
                    .await,
            ),
            "ssh_list_port_forwards" => encode(match optional_string(args, "connectionId") {
                Some(id) => self.forwards.list_forwards_for_connection(&id).await,
                None => self.forwards.list_forwards().await,
            }),
            "ssh_list_remote_listening_ports" => {
                response(list_remote_listening_ports(manager, &id()?).await)
            }
            "remote_workspace_link_states" => encode(self.supervisor.states()),
            "remote_workspace_ensure_connected" => encode(
                self.workspace
                    .ensure_connected(workspaces, &self.supervisor, decode(args)?)
                    .await?,
            ),
            "remote_get_workspace_info" => encode(self.workspace.current().await),
            "remote_open_workspace" => response(
                self.workspace
                    .activate(id()?, get_string(args, "remotePath")?)
                    .await,
            ),
            "remote_close_workspace" => response(self.workspace.close().await),
            "remote_remove_workspace" => response(
                self.workspace
                    .remove(&id()?, &get_string(args, "remotePath")?)
                    .await,
            ),
            "remote_execute" => response(
                manager
                    .execute_command(&id()?, &get_string(args, "command")?)
                    .await,
            ),
            "cancel_transfer" => response(transfer::cancel_transfer(
                &self.transfers,
                get_string(args, "transferId")?,
            )),
            _ => self.file_operation(command, args, &id()?).await,
        }
    }

    async fn file_operation(&self, command: &str, args: &Value, id: &str) -> Result<Value, String> {
        let path = || get_string(args, "path");
        let recursive =
            || optional_bool(args, "recursive").ok_or("Missing or invalid 'recursive' field");
        let fs = &self.files;
        match command {
            "remote_read_file" => {
                let bytes = fs
                    .read_file(id, &path()?)
                    .await
                    .map_err(|e| e.to_string())?;
                response(String::from_utf8(bytes))
            }
            "remote_write_file" => response(
                fs.write_file(id, &path()?, get_string(args, "content")?.as_bytes())
                    .await,
            ),
            "remote_exists" => response(fs.exists(id, &path()?).await),
            "remote_read_dir" => response(fs.read_dir(id, &path()?).await),
            "remote_get_tree" => {
                response(fs.build_tree(id, &path()?, decode(&args["depth"])?).await)
            }
            "remote_create_dir" => response(if recursive()? {
                fs.create_dir_all(id, &path()?).await
            } else {
                fs.create_dir(id, &path()?).await
            }),
            "remote_remove" => {
                response(remove_path(fs, id.to_owned(), path()?, recursive()?).await)
            }
            "remote_rename" => response(
                fs.rename(
                    id,
                    &get_string(args, "oldPath")?,
                    &get_string(args, "newPath")?,
                )
                .await,
            ),
            "remote_upload_from_local_path" | "remote_download_to_local_path" => {
                let remote = get_string(args, "remotePath")?;
                let local = get_string(args, "localPath")?;
                let transfer = get_string(args, "transferId")?;
                if command == "remote_upload_from_local_path" {
                    response(
                        transfer::remote_upload_from_local_path(
                            &publish_host_event,
                            &self.transfers,
                            fs,
                            id.to_owned(),
                            local,
                            remote,
                            transfer,
                        )
                        .await,
                    )
                } else {
                    response(
                        transfer::remote_download_to_local_path(
                            &publish_host_event,
                            &self.transfers,
                            fs,
                            id.to_owned(),
                            remote,
                            local,
                            transfer,
                        )
                        .await,
                    )
                }
            }
            _ => Err(format!("Unknown SSH command: {command}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    async fn fixture() -> (tempfile::TempDir, PeerSsh, WorkspaceService) {
        let root = tempfile::tempdir().unwrap();
        let workspaces = WorkspaceService::new_isolated_for_tests(root.path().join("user")).await;
        let manager = SSHConnectionManager::new(root.path().join("ssh"));
        let registry = Arc::new(RemoteWorkspaceStateManager::new());
        registry.set_ssh_manager(manager.clone()).await;
        registry
            .set_file_service(RemoteFileService::new(Arc::new(RwLock::new(Some(manager)))))
            .await;
        let ssh = PeerSsh::bind(registry, PortForwardManager::new())
            .await
            .unwrap();
        (root, ssh, workspaces)
    }

    #[tokio::test]
    async fn new_profiles_use_the_peer_store_and_never_fall_back_to_local_paths() {
        let (root, ssh, workspaces) = fixture().await;
        let config = json!({"config":{"id":"test-profile","host":"fixture.invalid","port":22,"name":"Peer","username":"tester","auth":{"type":"PrivateKey","keyPath":"~/.ssh/fixture","passphrase":"private"}}});
        ssh.handle("ssh_save_connection", &config, &workspaces)
            .await
            .unwrap();
        let saved = encode(ssh.manager.get_saved_connections().await).unwrap();
        assert_eq!(saved[0]["name"], "Peer");
        assert!(!saved.to_string().contains("\"private\""));
        let id = json!({"connectionId":"test-profile"});
        assert_eq!(
            ssh.handle("ssh_is_connected", &id, &workspaces)
                .await
                .unwrap(),
            false
        );
        let missing = json!({"config":{"id":"missing","host":"fixture.invalid","port":22,"name":"Peer","username":"tester","auth":{"type":"Password","password":""}}});
        for verb in [
            "ssh_connect",
            "ssh_test_connection",
            "ssh_list_docker_containers",
        ] {
            let error = ssh.handle(verb, &missing, &workspaces).await.unwrap_err();
            assert!(error.contains("no saved password"), "{verb}: {error}");
        }
        let sentinel = root.path().join("local.txt");
        std::fs::write(&sentinel, "untouched").unwrap();
        let payload =
            json!({"connectionId":"missing","path":sentinel,"content":"changed","recursive":false});
        for verb in [
            "remote_read_file",
            "remote_write_file",
            "remote_remove",
            "remote_read_dir",
        ] {
            assert!(
                ssh.handle(verb, &payload, &workspaces).await.is_err(),
                "{verb}"
            );
        }
        assert_eq!(std::fs::read_to_string(sentinel).unwrap(), "untouched");
        ssh.handle("ssh_delete_connection", &id, &workspaces)
            .await
            .unwrap();
        assert!(ssh.manager.get_saved_connections().await.is_empty());
    }

    /// Use a disposable loopback server with a writable /workspace SFTP root,
    /// a tester account, and direct-tcpip forwarding to its own SSH port.
    #[tokio::test]
    #[ignore = "requires an isolated local SSH server and an ephemeral private key"]
    async fn peer_ssh_loopback() {
        let (root, ssh, workspaces) = fixture().await;
        let port = std::env::var("OPENBITFUN_TEST_SSH_PORT")
            .unwrap()
            .parse::<u16>()
            .unwrap();
        let key = std::env::var("OPENBITFUN_TEST_SSH_KEY").unwrap();
        let args = json!({"config":{"id":"loopback","name":"SSH Test","host":"127.0.0.1","port":port,"username":"tester","auth":{"type":"PrivateKey","keyPath":key}}});
        let report = ssh
            .handle("ssh_test_connection", &args, &workspaces)
            .await
            .unwrap();
        assert_eq!(report["success"], true, "{report}");
        let result = ssh.handle("ssh_connect", &args, &workspaces).await.unwrap();
        assert_eq!(result["success"], true, "{result}");
        let forward = ssh
            .handle(
                "ssh_start_port_forward",
                &json!({
                    "connectionId": "loopback", "remotePort": port, "localPort": 0,
                }),
                &workspaces,
            )
            .await
            .unwrap();
        assert_eq!(forward["localHost"], "127.0.0.1");
        let allocated = forward["localPort"].as_u64().unwrap() as u16;
        let forwards = ssh
            .handle(
                "ssh_list_port_forwards",
                &json!({"connectionId": "loopback"}),
                &workspaces,
            )
            .await
            .unwrap();
        assert_eq!(forwards[0]["id"], forward["id"]);
        use tokio::io::AsyncReadExt;
        let mut tunnel = tokio::net::TcpStream::connect(("127.0.0.1", allocated))
            .await
            .unwrap();
        let mut banner = [0; 4];
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            tunnel.read_exact(&mut banner),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(&banner, b"SSH-");
        drop(tunnel);
        ssh.handle(
            "ssh_stop_port_forward",
            &json!({"forwardId":forward["id"]}),
            &workspaces,
        )
        .await
        .unwrap();

        let dir = format!("/workspace/{}", uuid::Uuid::new_v4());
        let folder =
            json!({"connectionId":"loopback","remotePath":dir,"path":dir,"recursive":false});
        ssh.handle("remote_create_dir", &folder, &workspaces)
            .await
            .unwrap();
        ssh.handle("remote_open_workspace", &folder, &workspaces)
            .await
            .unwrap();
        let ensure = ssh
            .handle("remote_workspace_ensure_connected", &folder, &workspaces)
            .await
            .unwrap();
        assert_eq!(ensure["activated"], false, "{ensure}");
        assert_eq!(
            ssh.handle("remote_get_workspace_info", &json!({}), &workspaces)
                .await
                .unwrap()["remotePath"],
            dir
        );
        let file = json!({"connectionId":"loopback","path":format!("{dir}/hello.txt"),"content":"hello, world","recursive":false});
        ssh.handle("remote_write_file", &file, &workspaces)
            .await
            .unwrap();
        let entries = ssh
            .handle("remote_read_dir", &folder, &workspaces)
            .await
            .unwrap();
        assert_eq!(entries[0]["name"], "hello.txt");
        assert_eq!(
            ssh.handle("remote_read_file", &file, &workspaces)
                .await
                .unwrap(),
            "hello, world"
        );
        let dest = root.path().join("download.txt");
        let transfer = json!({"connectionId":"loopback","remotePath":file["path"],"localPath":dest,"transferId":"fixture"});
        ssh.handle("remote_download_to_local_path", &transfer, &workspaces)
            .await
            .unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"hello, world");
        ssh.handle("remote_remove", &file, &workspaces)
            .await
            .unwrap();
        ssh.handle("remote_upload_from_local_path", &transfer, &workspaces)
            .await
            .unwrap();
        assert_eq!(
            ssh.handle("remote_read_file", &file, &workspaces)
                .await
                .unwrap(),
            "hello, world"
        );
        ssh.handle("remote_remove", &file, &workspaces)
            .await
            .unwrap();
        ssh.handle("remote_close_workspace", &json!({}), &workspaces)
            .await
            .unwrap();
        ssh.handle("remote_remove", &folder, &workspaces)
            .await
            .unwrap();
        ssh.handle("ssh_disconnect", &folder, &workspaces)
            .await
            .unwrap();
        assert_eq!(
            ssh.handle("ssh_is_connected", &folder, &workspaces)
                .await
                .unwrap(),
            false
        );
        let restore = json!({"connectionId":"loopback","remotePath":"/workspace"});
        let restored = ssh
            .handle("remote_workspace_ensure_connected", &restore, &workspaces)
            .await
            .unwrap();
        assert_eq!(restored["activated"], true, "{restored}");
        ssh.handle("ssh_disconnect_all", &json!({}), &workspaces)
            .await
            .unwrap();
    }
}

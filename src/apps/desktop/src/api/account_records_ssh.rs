//! SSH connection profiles on the account replica (`ssh.profiles`,
//! wave24-replica).
//!
//! A record per profile id carries the profile's shape: host, port, user,
//! the kind of authentication, jump hosts, proxy command, remote container,
//! default workspace and options. Local Docker and WSL targets only exist on
//! their owning device, even when another device uses the same name or id.
//! Passwords, key and certificate paths and the last connection time stay on
//! the device. The 1.x `ssh_connections*.json` files are read in place.
//! A device that has a
//! profile but not its password or key lists it as needing a secret here,
//! and the connect flow asks for it on this device.

use std::sync::Arc;

use anyhow::{anyhow, Result};
use async_trait::async_trait;
use openbitfun_core::service::remote_connect::account_records::{
    valid_record_id, ApplyContext, DeviceContext, LocalCollection, LocalItem, RemoteItem,
    SSH_PROFILES_COLLECTION,
};
use openbitfun_core::service::remote_ssh::{SSHConnectionManager, SavedConnection};
use openbitfun_obp::fleet::replica::AccountReplica;
use serde_json::{json, Value};

use crate::api::app_state::AppState;
use crate::host::HostHandle;

/// Where this device keeps its SSH profiles.
#[async_trait]
pub(crate) trait SshProfiles: Send + Sync {
    async fn saved(&self) -> Result<Vec<SavedConnection>>;
    async fn save(&self, profile: SavedConnection) -> Result<()>;
    async fn delete(&self, id: &str) -> Result<()>;
}

#[async_trait]
impl SshProfiles for SSHConnectionManager {
    async fn saved(&self) -> Result<Vec<SavedConnection>> {
        Ok(self.get_saved_connections().await)
    }

    async fn save(&self, profile: SavedConnection) -> Result<()> {
        self.save_profile_without_secret(profile).await
    }

    async fn delete(&self, id: &str) -> Result<()> {
        self.delete_saved_connection(id).await
    }
}

/// The desktop's SSH manager (created once the backend's SSH service is up).
pub(crate) struct AppSshProfiles(pub HostHandle);

impl AppSshProfiles {
    async fn manager(&self) -> Result<SSHConnectionManager> {
        self.0
            .state::<AppState>()
            .get_ssh_manager_async()
            .await
            .map_err(|error| anyhow!("{error}"))
    }
}

#[async_trait]
impl SshProfiles for AppSshProfiles {
    async fn saved(&self) -> Result<Vec<SavedConnection>> {
        self.manager().await?.saved().await
    }

    async fn save(&self, profile: SavedConnection) -> Result<()> {
        SshProfiles::save(&self.manager().await?, profile).await
    }

    async fn delete(&self, id: &str) -> Result<()> {
        SshProfiles::delete(&self.manager().await?, id).await
    }
}

/// Fields of a saved profile that belong to this device.
const DEVICE_AUTH_FIELDS: &[&str] = &["keyPath", "certificatePath", "fallbackKeyPath"];

/// The record of a profile.
pub(crate) fn projection(profile: &SavedConnection) -> Result<Value> {
    let mut value = serde_json::to_value(profile)?;
    let fields = value
        .as_object_mut()
        .ok_or_else(|| anyhow!("profile is not an object"))?;
    fields.remove("lastConnected");
    if let Some(auth) = fields.get_mut("authType").and_then(Value::as_object_mut) {
        for field in DEVICE_AUTH_FIELDS {
            auth.remove(*field);
        }
    }
    Ok(value)
}

/// The profile for this device: the account's shape with this device's own
/// key paths and last connection time.
fn local_profile(shape: &Value, existing: Option<&SavedConnection>) -> Result<SavedConnection> {
    let mut value = shape.clone();
    let existing = existing.and_then(|profile| serde_json::to_value(profile).ok());
    let fields = value
        .as_object_mut()
        .ok_or_else(|| anyhow!("profile record is not an object"))?;
    fields.insert(
        "lastConnected".into(),
        existing
            .as_ref()
            .and_then(|profile| profile.get("lastConnected").cloned())
            .unwrap_or(Value::Null),
    );
    if let Some(auth) = fields.get_mut("authType").and_then(Value::as_object_mut) {
        let kind = auth.get("type").cloned();
        let own = existing
            .as_ref()
            .and_then(|profile| profile.get("authType"))
            .filter(|own| own.get("type") == kind.as_ref());
        for field in DEVICE_AUTH_FIELDS {
            if let Some(own) = own.and_then(|own| own.get(*field)) {
                auth.insert((*field).to_string(), own.clone());
            }
        }
        if kind.as_ref().and_then(Value::as_str) == Some("PrivateKey")
            && !auth.contains_key("keyPath")
        {
            auth.insert("keyPath".into(), json!(""));
        }
    }
    Ok(serde_json::from_value(value)?)
}

pub(crate) struct SshRecords {
    profiles: Arc<dyn SshProfiles>,
}

impl SshRecords {
    pub(crate) fn new(profiles: Arc<dyn SshProfiles>) -> Self {
        Self { profiles }
    }
}

#[async_trait]
impl LocalCollection for SshRecords {
    fn collection(&self) -> &'static str {
        SSH_PROFILES_COLLECTION
    }

    async fn list(&self, _device: &DeviceContext) -> Result<Vec<LocalItem>> {
        let mut items = Vec::new();
        for profile in self.profiles.saved().await? {
            if !profile.uses_local_process() && valid_record_id(&profile.id) {
                items.push(LocalItem::new(profile.id.clone(), projection(&profile)?));
            }
        }
        Ok(items)
    }

    async fn propagate_deletion(&self, id: &str, previous: &Value) -> Result<bool> {
        // Old versions included local Docker and WSL in the account. Removing
        // them from list() must not delete those profiles on an older peer.
        let profile = local_profile(previous, None)?;
        if profile.uses_local_process() {
            return Ok(false);
        }
        // A device-local profile may also have replaced a portable one in place.
        let saved = self.profiles.saved().await?;
        Ok(!saved.iter().any(|p| p.id == id && p.uses_local_process()))
    }

    async fn apply(&self, item: &RemoteItem, _context: &ApplyContext) -> Result<()> {
        let saved = self.profiles.saved().await?;
        let existing = saved.iter().find(|profile| profile.id == item.id);
        let profile = local_profile(&item.value, existing)?;
        if profile.id != item.id {
            return Err(anyhow!("profile record names another id"));
        }
        if profile.uses_local_process() || existing.is_some_and(SavedConnection::uses_local_process)
        {
            return Ok(());
        }
        self.profiles.save(profile).await
    }

    async fn remove(&self, id: &str) -> Result<()> {
        if self
            .profiles
            .saved()
            .await?
            .iter()
            .any(|profile| profile.id == id && !profile.uses_local_process())
        {
            self.profiles.delete(id).await?;
        }
        Ok(())
    }
}

/// Older builds materialized other devices' local targets in the saved profiles
/// file. Hide only identifiable imports, without editing that file or the replica.
pub(super) async fn visible_profiles(manager: &SSHConnectionManager) -> Vec<SavedConnection> {
    let replica =
        super::account_settings_sync_api::current_account_replica().map(|(_, replica)| replica);
    visible_profiles_on(manager, replica.as_deref()).await
}

async fn visible_profiles_on(
    manager: &SSHConnectionManager,
    replica: Option<&AccountReplica>,
) -> Vec<SavedConnection> {
    let mut saved = manager.get_saved_connections().await;
    let Some(replica) = replica.filter(|r| !r.device_id().is_empty()) else {
        return saved;
    };
    // A local save stamps lastConnected. A missing stamp alone proves nothing
    // for a 1.x file, and a workspace reference is evidence of local use.
    let candidate = |p: &SavedConnection| p.last_connected.is_none() && p.uses_local_process();
    if !saved.iter().any(candidate) {
        return saved;
    }
    let workspaces = manager.get_remote_workspaces().await;
    saved.retain(|profile| {
        if !candidate(profile) || workspaces.iter().any(|w| w.connection_id == profile.id) {
            return true;
        }
        let Some(record) = replica.get(SSH_PROFILES_COLLECTION, &profile.id) else {
            return true;
        };
        if record.hlc.device_id.is_empty() || record.hlc.device_id == replica.device_id() {
            return true;
        }
        // A tombstone, a different same-id record or an unknown shape is not
        // enough evidence to hide a saved profile.
        let Some(shape) = record.value.as_ref().and_then(|value| value.get("v")) else {
            return true;
        };
        !projection(profile).is_ok_and(|value| value == *shape)
    });
    saved
}

#[cfg(test)]
mod tests {
    use super::super::account_records_api::test_harness::*;
    use super::*;
    use openbitfun_core::service::remote_connect::account_records::{
        collection_budget,
        overview::{profiles_needing_secrets, NeedsSecret},
        AccountRecordPort,
    };
    use openbitfun_core::service::remote_ssh::{SSHAuthMethod, SSHConnectionConfig};

    struct Side {
        _dir: tempfile::TempDir,
        manager: SSHConnectionManager,
        device: Device,
    }

    fn side(id: &str) -> Side {
        let dir = tempfile::tempdir().unwrap();
        let manager = SSHConnectionManager::new(dir.path().join("ssh"));
        let device = device(id, Arc::new(SshRecords::new(Arc::new(manager.clone()))));
        Side {
            _dir: dir,
            manager,
            device,
        }
    }

    fn config(id: &str, auth: SSHAuthMethod) -> SSHConnectionConfig {
        serde_json::from_value::<SSHConnectionConfig>(json!({
            "id": id, "name": id, "host": "prod.example.com", "port": 22, "username": "deploy",
            "auth": { "type": "Password", "password": "x" }, "defaultWorkspace": "/srv/app",
            "proxyJump": "bastion.example.com"
        }))
        .map(|mut config| {
            config.auth = auth;
            config
        })
        .unwrap()
    }

    async fn saved(side: &Side, id: &str) -> Option<SavedConnection> {
        side.manager
            .get_saved_connections()
            .await
            .into_iter()
            .find(|profile| profile.id == id)
    }

    fn target(id: &str, container: Value, wsl: Value) -> SSHConnectionConfig {
        serde_json::from_value(json!({
            "id": id, "name": id, "host": "host.example.com", "port": 22, "username": "user",
            "auth": { "type": "PrivateKey", "keyPath": "" },
            "container": container, "wsl": wsl,
        }))
        .unwrap()
    }

    fn docker(id: &str, local: bool, access: &str) -> SSHConnectionConfig {
        target(
            id,
            json!({"name": "app", "access": access, "local": local}),
            Value::Null,
        )
    }

    #[tokio::test]
    async fn local_docker_and_wsl_stay_on_their_device_while_remote_containers_sync() {
        let a = side("a");
        let b = side("b");
        for profile in [
            docker("local", true, "auto"),
            docker("remote", false, "docker-exec"),
            docker("sshd", false, "sshd"),
            target("wsl", Value::Null, json!({"distribution":"Ubuntu"})),
        ] {
            a.manager.save_connection(&profile).await.unwrap();
        }
        settle(&[&a.device, &b.device]).await;
        for device in [&a.device, &b.device] {
            let records = device.port.records(SSH_PROFILES_COLLECTION);
            assert_eq!(records.len(), 2);
            assert!(records
                .iter()
                .all(|r| matches!(r.id.as_str(), "remote" | "sshd")));
        }
        assert!(saved(&b, "local").await.is_none());
        assert!(saved(&b, "wsl").await.is_none());
        for id in ["remote", "sshd"] {
            assert_eq!(
                saved(&b, id).await.unwrap().container,
                saved(&a, id).await.unwrap().container
            );
        }

        let mut same_id = docker("local", true, "docker-exec");
        same_id.name = "B only".into();
        b.manager.save_connection(&same_id).await.unwrap();
        settle(&[&a.device, &b.device]).await;
        assert_eq!(saved(&a, "local").await.unwrap().name, "local");
        assert_eq!(saved(&b, "local").await.unwrap().name, "B only");
        assert_eq!(live(&a.device, SSH_PROFILES_COLLECTION).len(), 2);
    }

    #[tokio::test]
    async fn legacy_device_local_records_are_neither_imported_nor_tombstoned() {
        let a = side("legacy");
        let b = side("upgraded");
        let binding = SshRecords::new(Arc::new(b.manager.clone()));
        for profile in [
            docker("docker-local-app", true, "docker-exec"),
            target("wsl-Ubuntu@", Value::Null, json!({"distribution":"Ubuntu"})),
        ] {
            a.manager.save_connection(&profile).await.unwrap();
            let shape = projection(&saved(&a, &profile.id).await.unwrap()).unwrap();
            // The projection and envelope an older peer already wrote.
            a.device
                .port
                .put(
                    SSH_PROFILES_COLLECTION,
                    &profile.id,
                    json!({"v": shape}),
                    &[],
                    false,
                )
                .unwrap();
            assert!(!binding
                .propagate_deletion(&profile.id, &shape)
                .await
                .unwrap());
        }
        settle(&[&a.device, &b.device]).await;
        assert!(b.manager.get_saved_connections().await.is_empty());
        assert_eq!(live(&b.device, SSH_PROFILES_COLLECTION).len(), 2);
        assert!(profiles_needing_secrets(a.device.port.as_ref(), &a.manager)
            .await
            .is_empty());
    }

    #[tokio::test]
    async fn legacy_import_visibility_requires_an_exact_foreign_record_and_no_local_use() {
        let a = side("author");
        let b = side("reader");
        for profile in [
            docker("docker", true, "auto"),
            target("wsl", Value::Null, json!({"distribution":"Ubuntu"})),
            docker("remote", false, "docker-exec"),
        ] {
            a.manager.save_connection(&profile).await.unwrap();
            let shape = projection(&saved(&a, &profile.id).await.unwrap()).unwrap();
            a.device
                .replica
                .put(SSH_PROFILES_COLLECTION, &profile.id, json!({"v": shape}))
                .unwrap();
            let imported = local_profile(&shape, None).unwrap();
            b.manager
                .save_profile_without_secret(imported)
                .await
                .unwrap();
        }
        exchange(&a.device, &b.device);
        let replica = Some(b.device.replica.as_ref());
        let visible = visible_profiles_on(&b.manager, replica).await;
        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0].id, "remote");
        assert_eq!(visible_profiles_on(&b.manager, None).await.len(), 3);
        // Even identical local files with a missing timestamp are retained
        // when this device wrote the record.
        assert_eq!(
            visible_profiles_on(&b.manager, Some(&a.device.replica))
                .await
                .len(),
            3
        );
        let restored = SSHConnectionManager::new(b._dir.path().join("ssh"));
        restored.load_saved_connections().await.unwrap();
        assert_eq!(restored.get_saved_connections().await.len(), 3);

        let mut changed = saved(&b, "wsl").await.unwrap();
        changed.name = "Local name".into();
        b.manager
            .save_profile_without_secret(changed)
            .await
            .unwrap();
        assert_eq!(visible_profiles_on(&b.manager, replica).await.len(), 2);
        b.manager
            .set_remote_workspace(openbitfun_core::service::remote_ssh::RemoteWorkspace {
                connection_id: "docker".into(),
                connection_name: "docker".into(),
                remote_path: "/project".into(),
                ssh_host: "host.example.com".into(),
            })
            .await
            .unwrap();
        assert_eq!(visible_profiles_on(&b.manager, replica).await.len(), 3);
        b.manager
            .save_connection(&target(
                "wsl",
                Value::Null,
                json!({"distribution":"Ubuntu"}),
            ))
            .await
            .unwrap();
        assert_eq!(visible_profiles_on(&b.manager, replica).await.len(), 3);
    }

    #[tokio::test]
    async fn replacing_a_synced_profile_with_a_local_target_never_deletes_either_side() {
        let a = side("a");
        let b = side("b");
        let mut remote = docker("shared", false, "docker-exec");
        a.manager.save_connection(&remote).await.unwrap();
        settle(&[&a.device, &b.device]).await;
        let before = live(&a.device, SSH_PROFILES_COLLECTION);
        assert_eq!(before.len(), 1);
        b.manager
            .save_connection(&docker("shared", true, "auto"))
            .await
            .unwrap();
        settle(&[&a.device, &b.device]).await;
        assert_eq!(a.device.port.records(SSH_PROFILES_COLLECTION), before);
        assert!(!saved(&a, "shared").await.unwrap().uses_local_process());
        remote.name = "Remote edited".into();
        a.manager.save_connection(&remote).await.unwrap();
        settle(&[&a.device, &b.device]).await;
        assert!(saved(&b, "shared").await.unwrap().uses_local_process());
        a.manager.delete_saved_connection("shared").await.unwrap();
        settle(&[&a.device, &b.device]).await;
        assert!(saved(&b, "shared").await.unwrap().uses_local_process());
        assert!(live(&a.device, SSH_PROFILES_COLLECTION).is_empty());
    }

    #[tokio::test]
    async fn profiles_travel_without_passwords_or_key_paths() {
        let a = side("a");
        let b = side("b");
        a.manager
            .save_connection(&config(
                "prod",
                SSHAuthMethod::Password {
                    password: "hunter2-very-secret".into(),
                },
            ))
            .await
            .unwrap();
        a.manager
            .save_connection(&config(
                "keyed",
                SSHAuthMethod::PrivateKey {
                    key_path: "/Users/a/.ssh/id_ed25519".into(),
                    passphrase: Some("key-passphrase-secret".into()),
                    certificate_path: None,
                },
            ))
            .await
            .unwrap();
        settle(&[&a.device, &b.device]).await;
        let text = replica_text(&a.device);
        for secret in ["hunter2", "key-passphrase", "/Users/a/.ssh"] {
            assert!(!text.contains(secret), "{secret} leaked");
        }
        let prod = saved(&b, "prod").await.unwrap();
        assert_eq!(prod.host, "prod.example.com");
        assert_eq!(prod.proxy_jump.as_deref(), Some("bastion.example.com"));
        assert!(!b.manager.has_stored_password("prod").await);
        let mut needing = profiles_needing_secrets(b.device.port.as_ref(), &b.manager).await;
        needing.sort_by(|left, right| left.id.cmp(&right.id));
        assert_eq!(
            needing,
            vec![
                NeedsSecret {
                    id: "keyed".into(),
                    missing: vec!["key".into()]
                },
                NeedsSecret {
                    id: "prod".into(),
                    missing: vec!["password".into()]
                },
            ]
        );
        // a keeps its own secrets; nothing echoes back.
        assert_eq!(
            a.manager
                .load_stored_password("prod")
                .await
                .unwrap()
                .as_deref(),
            Some("hunter2-very-secret")
        );
        assert!(profiles_needing_secrets(a.device.port.as_ref(), &a.manager)
            .await
            .is_empty());
        settle(&[&a.device, &b.device]).await;
        let keyed = serde_json::to_value(saved(&a, "keyed").await.unwrap().auth_type).unwrap();
        assert_eq!(keyed["keyPath"], "/Users/a/.ssh/id_ed25519");
    }

    #[tokio::test]
    async fn concurrent_profile_edits_converge_and_deletions_travel() {
        let a = side("a");
        let b = side("b");
        a.manager
            .save_connection(&config(
                "prod",
                SSHAuthMethod::Agent {
                    key_fingerprint: None,
                    fallback_key_path: None,
                },
            ))
            .await
            .unwrap();
        settle(&[&a.device, &b.device]).await;
        let mut on_a = saved(&a, "prod").await.unwrap();
        on_a.port = 2222;
        a.manager.save_profile_without_secret(on_a).await.unwrap();
        a.device.sync.round().await;
        std::thread::sleep(std::time::Duration::from_millis(3));
        let mut on_b = saved(&b, "prod").await.unwrap();
        on_b.port = 2200;
        b.manager.save_profile_without_secret(on_b).await.unwrap();
        b.device.sync.round().await;
        settle(&[&a.device, &b.device]).await;
        assert_eq!(saved(&a, "prod").await.unwrap().port, 2200);
        assert_eq!(saved(&b, "prod").await.unwrap().port, 2200);
        b.manager.delete_saved_connection("prod").await.unwrap();
        settle(&[&a.device, &b.device]).await;
        assert!(saved(&a, "prod").await.is_none());
    }

    #[tokio::test]
    async fn legacy_profile_files_read_in_place_and_keep_their_budget() {
        let dir = tempfile::tempdir().unwrap();
        let ssh = dir.path().join("ssh");
        std::fs::create_dir_all(&ssh).unwrap();
        let budget = collection_budget(SSH_PROFILES_COLLECTION).unwrap();
        // A 1.x `ssh_connections.json`, one more profile than the budget.
        let profiles: Vec<Value> = (0..=budget.max_records)
            .map(|index| json!({
                "id": format!("p{index}"), "name": format!("p{index}"), "host": format!("h{index}.example.com"),
                "port": 22, "username": "u", "authType": { "type": "PrivateKey", "keyPath": "/Users/a/.ssh/id_rsa" },
                "defaultWorkspace": null, "lastConnected": 1700000000
            }))
            .collect();
        std::fs::write(
            ssh.join("ssh_connections.json"),
            serde_json::to_vec(&profiles).unwrap(),
        )
        .unwrap();
        let manager = SSHConnectionManager::new(ssh.clone());
        manager.load_saved_connections().await.unwrap();
        let device = device("a", Arc::new(SshRecords::new(Arc::new(manager.clone()))));
        settle(&[&device]).await;
        assert_eq!(
            live(&device, SSH_PROFILES_COLLECTION).len(),
            budget.max_records
        );
        assert_eq!(
            device
                .sync
                .status()
                .refused
                .iter()
                .filter(|r| r.reason == "budget")
                .count(),
            1
        );
        assert!(!replica_text(&device).contains("/Users/a/.ssh"));
        // The old file still reads, unchanged.
        let reread = SSHConnectionManager::new(ssh);
        reread.load_saved_connections().await.unwrap();
        assert_eq!(
            reread.get_saved_connections().await.len(),
            budget.max_records + 1
        );
    }
}

//! IM bot binding metadata (`bots` collection): which bot channels the
//! account has and which device hosts each one, so every device can show
//! "runs on <device>" even while the host is offline, and can force-unbind or
//! reassign a channel with automatic split-brain fencing when the previous
//! host reconnects.
//!
//! Tokens, app secrets, form drafts and chat state stay on the owner device
//! (`remote_connect_persistence.json`) and never enter the Account Replica.

use std::sync::{Arc, RwLock};

use anyhow::Result;
use async_trait::async_trait;
use openbitfun_product_domains::fleet::FleetBotReplicaRecord;
use serde_json::{json, Value};

use super::{
    AccountRecordPort, ApplyContext, DeviceContext, LocalCollection, LocalItem, RemoteItem,
    BOTS_COLLECTION,
};
use crate::remote_connect::bot::{load_bot_persistence, BotPersistenceData};

/// Host-installed callback invoked when the Account Replica revokes or
/// reassigns a bot channel away from this device (e.g. offline force-unbind or
/// rebind onto another device).
#[async_trait]
pub trait BotRevocationHook: Send + Sync {
    async fn revoke_channel(&self, bot_type: &str) -> Result<()>;
}

static REVOCATION_HOOK: RwLock<Option<Arc<dyn BotRevocationHook>>> = RwLock::new(None);

/// Installs the process-wide revocation hook (Desktop & CLI hosts).
pub fn install_bot_revocation_hook(hook: Arc<dyn BotRevocationHook>) {
    *REVOCATION_HOOK
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(hook);
}

fn revocation_hook() -> Option<Arc<dyn BotRevocationHook>> {
    REVOCATION_HOOK
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

/// The bot channels a device owns, as non-secret account records.
pub fn bot_items(data: &BotPersistenceData, device: &DeviceContext) -> Vec<LocalItem> {
    data.connections
        .iter()
        .filter(|connection| !connection.bot_type.is_empty())
        .map(|connection| {
            let bot_type = connection.bot_type.to_ascii_lowercase();
            let enabled = !data
                .disabled_bots
                .iter()
                .any(|bot| bot.eq_ignore_ascii_case(&bot_type));
            let value = json!({
                "botType": bot_type,
                "ownerDeviceId": device.device_id,
                "ownerDeviceName": device.device_name,
                "enabled": enabled,
                "paired": connection.chat_state.paired,
                "connectedAt": connection.connected_at,
            });
            LocalItem::new(bot_type, value)
        })
        .collect()
}

/// Reads all live (non-tombstoned) bot binding records from the Account
/// Replica for projection in `fleet_bots`.
pub fn account_bot_records(port: &dyn AccountRecordPort) -> Vec<FleetBotReplicaRecord> {
    port.records(BOTS_COLLECTION)
        .into_iter()
        .filter_map(|record| {
            let envelope = record.value?;
            let inner = envelope.get("v").cloned().unwrap_or(envelope);
            parse_replica_bot_record(&record.id, inner)
        })
        .collect()
}

/// Parses one raw JSON value from the `bots` replica collection (either the
/// outer envelope `{"v": {...}}` or direct record JSON) into a typed
/// [`FleetBotReplicaRecord`].
pub fn parse_replica_bot_record(id: &str, value: Value) -> Option<FleetBotReplicaRecord> {
    let mut parsed: FleetBotReplicaRecord = serde_json::from_value(value).ok()?;
    if parsed.bot_type.trim().is_empty() {
        parsed.bot_type = id.to_ascii_lowercase();
    } else {
        parsed.bot_type = parsed.bot_type.to_ascii_lowercase();
    }
    (!parsed.bot_type.is_empty()).then_some(parsed)
}

fn should_revoke_local_on_apply(item: &RemoteItem, context: &ApplyContext) -> bool {
    if context.is_seed || item.writer == context.device.device_id {
        return false;
    }
    if item.value["unbound"].as_bool() == Some(true) {
        return true;
    }
    item.value["ownerDeviceId"]
        .as_str()
        .map(str::trim)
        .is_some_and(|owner| !owner.is_empty() && owner != context.device.device_id)
}

/// The `bots` binding over the host's bot persistence.
pub struct BotBindingRecords {
    revocation: Option<Arc<dyn BotRevocationHook>>,
}

impl Default for BotBindingRecords {
    fn default() -> Self {
        Self { revocation: None }
    }
}

impl BotBindingRecords {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_revocation_hook(hook: Arc<dyn BotRevocationHook>) -> Self {
        Self {
            revocation: Some(hook),
        }
    }

    fn effective_hook(&self) -> Option<Arc<dyn BotRevocationHook>> {
        self.revocation.clone().or_else(revocation_hook)
    }
}

#[async_trait]
impl LocalCollection for BotBindingRecords {
    fn collection(&self) -> &'static str {
        BOTS_COLLECTION
    }

    async fn list(&self, device: &DeviceContext) -> Result<Vec<LocalItem>> {
        let data = tokio::task::spawn_blocking(load_bot_persistence).await?;
        Ok(bot_items(&data, device))
    }

    /// Another device's binding: stores no secrets here. If a non-seed account
    /// write revoked or reassigned this channel to another device, stop and
    /// clear any stale local listener on this device to prevent split-brain
    /// polling.
    async fn apply(&self, item: &RemoteItem, context: &ApplyContext) -> Result<()> {
        if should_revoke_local_on_apply(item, context) {
            if let Some(hook) = self.effective_hook() {
                let bot_type = item.id.to_ascii_lowercase();
                if matches!(bot_type.as_str(), "weixin" | "telegram" | "feishu") {
                    log::info!(
                        "Account replica reassigned or revoked bot channel; stopping stale local listener: bot_type={bot_type}, writer={}",
                        item.writer
                    );
                    hook.revoke_channel(&bot_type).await?;
                }
            }
        }
        Ok(())
    }

    /// Tombstone from an offline force-unbind: stop and clear any stale local
    /// listener for `id` when this device reconnects.
    async fn remove(&self, id: &str) -> Result<()> {
        let bot_type = id.to_ascii_lowercase();
        if matches!(bot_type.as_str(), "weixin" | "telegram" | "feishu") {
            if let Some(hook) = self.effective_hook() {
                log::info!(
                    "Account replica deleted bot channel; stopping stale local listener: bot_type={bot_type}"
                );
                hook.revoke_channel(&bot_type).await?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[derive(Default)]
    struct RecordingRevocation(Mutex<Vec<String>>);

    #[async_trait]
    impl BotRevocationHook for RecordingRevocation {
        async fn revoke_channel(&self, bot_type: &str) -> Result<()> {
            self.0.lock().unwrap().push(bot_type.to_string());
            Ok(())
        }
    }

    #[tokio::test]
    async fn replica_reassignment_and_tombstone_revoke_stale_local_channel() {
        let hook = Arc::new(RecordingRevocation::default());
        let binding = BotBindingRecords::with_revocation_hook(hook.clone());
        let dev_a = DeviceContext {
            device_id: "ubuntu".into(),
            device_name: "Ubuntu".into(),
        };

        // Initial seed from another device must NOT silently wipe a legacy local bot.
        binding
            .apply(
                &RemoteItem {
                    id: "weixin".into(),
                    value: json!({
                        "botType": "weixin",
                        "ownerDeviceId": "mac",
                        "ownerDeviceName": "Mac",
                        "enabled": true,
                        "paired": true,
                    }),
                    files: Vec::new(),
                    writer: "mac".into(),
                },
                &ApplyContext {
                    device: dev_a.clone(),
                    concurrent: true,
                    is_seed: true,
                },
            )
            .await
            .unwrap();
        assert!(hook.0.lock().unwrap().is_empty());

        // Real reassignment write from another device revokes this host's stale channel.
        binding
            .apply(
                &RemoteItem {
                    id: "weixin".into(),
                    value: json!({
                        "botType": "weixin",
                        "ownerDeviceId": "mac",
                        "ownerDeviceName": "Mac",
                        "enabled": true,
                        "paired": true,
                    }),
                    files: Vec::new(),
                    writer: "mac".into(),
                },
                &ApplyContext {
                    device: dev_a,
                    concurrent: false,
                    is_seed: false,
                },
            )
            .await
            .unwrap();
        assert_eq!(*hook.0.lock().unwrap(), vec!["weixin"]);

        // Replica deletion (offline force-unbind) revokes local channel on reconnect.
        binding.remove("feishu").await.unwrap();
        assert_eq!(*hook.0.lock().unwrap(), vec!["weixin", "feishu"]);
    }
}

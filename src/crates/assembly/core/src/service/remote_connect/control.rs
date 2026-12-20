//! Shared bot management used by Desktop commands and the CLI daemon.
//!
//! Hosts supply their authenticated account and the existing service instance.
//! Provider IO, chat routing and Agent execution remain in their existing owners.

use super::{bot, ConnectionMethod, ConnectionResult, RemoteConnectService};
use anyhow::{anyhow, Result};
use async_trait::async_trait;
use openbitfun_product_domains::fleet::{FleetBotChannel, FleetBotState, CANONICAL_BOT_TYPES};
use openbitfun_product_domains::remote_control::RemoteControlRequest;
use openbitfun_services_integrations::remote_connect::account_records::bots::{
    install_bot_revocation_hook, BotRevocationHook,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, RwLock as StdRwLock};
use tokio::sync::{Mutex, RwLock};

pub type RemoteConnectServiceHolder = Arc<RwLock<Option<RemoteConnectService>>>;

/// Host-installed observer notified whenever any IM bot channel state changes
/// (wired by Desktop `fleet::notify_digests` and CLI `fleet_host::notify_digests`).
static BOT_STATE_OBSERVER: StdRwLock<Option<Arc<dyn Fn() + Send + Sync>>> = StdRwLock::new(None);
/// Process-wide bot control handle for Fleet digest snapshots and replica
/// revocation fencing.
static GLOBAL_BOT_CONTROL: OnceLock<Arc<RemoteBotControl>> = OnceLock::new();

pub fn install_bot_state_observer(observer: Arc<dyn Fn() + Send + Sync>) {
    *BOT_STATE_OBSERVER
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(observer);
}

/// Wakes both the Fleet digest producer and Account Records sync after any
/// bot channel mutation or pairing completion.
pub fn notify_bot_state_changed() {
    super::account_records::wake();
    let observer = BOT_STATE_OBSERVER
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    if let Some(observer) = observer {
        observer();
    }
}

struct GlobalBotRevocationHook(Arc<RemoteBotControl>);

#[async_trait]
impl BotRevocationHook for GlobalBotRevocationHook {
    async fn revoke_channel(&self, bot_type: &str) -> Result<()> {
        self.0.unbind(bot_type).await
    }
}

/// Registers this process's [`RemoteBotControl`] for Fleet digest snapshots
/// and automatic replica revocation fencing.
pub fn install_global_bot_control(control: Arc<RemoteBotControl>) {
    let _ = GLOBAL_BOT_CONTROL.set(Arc::clone(&control));
    install_bot_revocation_hook(Arc::new(GlobalBotRevocationHook(control)));
}

pub fn global_bot_control() -> Option<Arc<RemoteBotControl>> {
    GLOBAL_BOT_CONTROL.get().cloned()
}

/// Live bot channels of this runtime host for `FleetDigest::bots`.
pub async fn bot_digest_snapshot() -> Vec<FleetBotChannel> {
    if let Some(control) = global_bot_control() {
        if let Ok(channels) = control.channel_snapshots().await {
            return channels;
        }
    }
    persistence_only_channel_snapshots(&bot::load_bot_persistence())
}

/// Result returned by `bot_channel_weixin_qr_poll`: confirms login directly on
/// the executing host without ever transmitting `ilink_token` back to the UI.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeixinUiPollResult {
    pub status: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub qr_image_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot_account_id: Option<String>,
    pub paired: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pairing_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot_link: Option<String>,
}

/// Request for `bot_channel_status`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BotChannelStatusRequest {}

/// Response for `bot_channel_status`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BotChannelStatusResponse {
    pub channels: Vec<FleetBotChannel>,
    pub verbose_mode: bool,
}

/// Request for `bot_channel_connect`: configures and starts one IM bot channel
/// atomically on the target host.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BotChannelConnectRequest {
    pub bot_type: String,
    pub bot_token: Option<String>,
    pub app_id: Option<String>,
    pub app_secret: Option<String>,
    pub weixin_ilink_token: Option<String>,
    pub weixin_base_url: Option<String>,
    pub weixin_bot_account_id: Option<String>,
}

impl BotChannelConnectRequest {
    pub fn into_bot_config(self) -> Result<bot::BotConfig> {
        match self.bot_type.trim().to_ascii_lowercase().as_str() {
            "telegram" => Ok(bot::BotConfig::Telegram {
                bot_token: self.bot_token.unwrap_or_default(),
            }),
            "feishu" => Ok(bot::BotConfig::Feishu {
                app_id: self.app_id.unwrap_or_default(),
                app_secret: self.app_secret.unwrap_or_default(),
            }),
            "weixin" => Ok(bot::BotConfig::Weixin {
                ilink_token: self.weixin_ilink_token.unwrap_or_default(),
                base_url: self
                    .weixin_base_url
                    .filter(|url| !url.trim().is_empty())
                    .unwrap_or_else(|| "https://ilinkai.weixin.qq.com".into()),
                bot_account_id: self.weixin_bot_account_id.unwrap_or_default(),
            }),
            other => Err(anyhow!("Unsupported bot channel type: {other}")),
        }
    }
}

/// Response for `bot_channel_connect`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotChannelConnectResponse {
    pub bot_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pairing_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot_link: Option<String>,
    pub channel: FleetBotChannel,
}

/// Request for `bot_channel_start`, `bot_channel_stop`, `bot_channel_unbind`,
/// and `bot_channel_export_handoff`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BotChannelActionRequest {
    pub bot_type: String,
}

/// Request for `bot_channel_set_verbose`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BotChannelSetVerboseRequest {
    pub verbose: bool,
}

/// Response for `bot_channel_set_verbose`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BotChannelSetVerboseResponse {
    pub verbose: bool,
}

/// Request for `bot_channel_weixin_qr_start`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BotChannelWeixinQrStartRequest {}

/// Response for `bot_channel_weixin_qr_start`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotChannelWeixinQrStartResponse {
    pub session_key: String,
    pub qr_image_url: String,
    pub message: String,
}

/// Request for `bot_channel_weixin_qr_poll`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BotChannelWeixinQrPollRequest {
    pub session_key: String,
    pub verify_code: Option<String>,
}

/// Request for `bot_channel_import_handoff`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotChannelImportHandoffRequest {
    pub bundle: bot::BotHandoffBundle,
}

struct Login {
    account: (String, u64),
    generation: u64,
    started: std::time::Instant,
    completed: Option<Value>,
}

pub struct RemoteBotControl {
    service: RemoteConnectServiceHolder,
    mutation: Mutex<()>,
    invitations: Mutex<HashMap<String, ConnectionResult>>,
    restore_errors: Mutex<HashMap<String, String>>,
    logins: Mutex<HashMap<String, Login>>,
    login_generation: AtomicU64,
}

impl RemoteBotControl {
    pub fn new(service: RemoteConnectServiceHolder) -> Self {
        Self {
            service,
            mutation: Mutex::new(()),
            invitations: Mutex::new(HashMap::new()),
            restore_errors: Mutex::new(HashMap::new()),
            logins: Mutex::new(HashMap::new()),
            login_generation: AtomicU64::new(0),
        }
    }

    async fn account_scope(&self) -> Result<(String, u64)> {
        self.service.read().await.as_ref()
            .ok_or_else(|| anyhow!("Remote Connect host is unavailable"))?
            .bot_account_scope().await
            .ok_or_else(|| anyhow!("account_required: Sign in to OpenBitFun on the executing host before starting a bot"))
    }

    pub async fn restore(&self, user_id: &str) -> Result<()> {
        let _mutation = self.mutation.lock().await;
        let data = bot::try_load_bot_persistence()?;
        let holder = self.service.read().await;
        let service = holder
            .as_ref()
            .ok_or_else(|| anyhow!("Remote Connect host is unavailable"))?;
        service.set_bot_account(Some(user_id.into())).await;
        if !super::device::remote_control_allowed()? {
            return Ok(());
        }
        for saved in &data.connections {
            if !restore_eligible(&data, saved, user_id) {
                continue;
            }
            if service.is_bot_running(&saved.bot_type).await {
                continue;
            }
            match service.restore_bot(saved).await {
                Ok(()) => {
                    self.restore_errors.lock().await.remove(&saved.bot_type);
                }
                Err(error) => {
                    // One unavailable channel must not prevent other channels or
                    // device routing from starting. Keep the saved connection.
                    log::warn!("Failed to restore {} bot: {error}", saved.bot_type);
                    self.restore_errors
                        .lock()
                        .await
                        .insert(saved.bot_type.clone(), error.to_string());
                }
            }
        }
        notify_bot_state_changed();
        Ok(())
    }

    /// Suspend inbound channels without changing which paired bots should resume.
    pub async fn suspend(&self) {
        self.login_generation.fetch_add(1, Ordering::AcqRel);
        if let Some(service) = self.service.read().await.as_ref() {
            service.stop_bots().await;
        }
        notify_bot_state_changed();
    }

    /// Live per-channel state of this runtime host for `FleetDigest::bots` and
    /// `bot_channel_status`. Carries no secrets.
    pub async fn channel_snapshots(&self) -> Result<Vec<FleetBotChannel>> {
        let data = bot::try_load_bot_persistence()?;
        let holder = self.service.read().await;
        let service = holder.as_ref();
        let account = match service {
            Some(service) => service.bot_account_scope().await,
            None => None,
        };
        let invitations = self.invitations.lock().await.clone();
        let restore_errors = self.restore_errors.lock().await.clone();
        let mut out = Vec::with_capacity(CANONICAL_BOT_TYPES.len());
        for bot_type in CANONICAL_BOT_TYPES {
            let saved = data.get(bot_type);
            let configured_cfg = configured_bot(&data, bot_type);
            let listener_running = match service {
                Some(service) => service.is_bot_running(bot_type).await,
                None => false,
            };
            let belongs_to_other_account = !listener_running
                && saved.is_some_and(|saved| {
                    !saved.account_user_id.trim().is_empty()
                        && account
                            .as_ref()
                            .is_some_and(|(id, _)| *id != saved.account_user_id)
                        && configured_cfg
                            .as_ref()
                            .is_none_or(|config| same_config(config, &saved.config))
                });
            if belongs_to_other_account {
                out.push(FleetBotChannel {
                    bot_type: (*bot_type).to_string(),
                    state: FleetBotState::Unconnected,
                    verbose_mode: data.verbose_mode,
                    ..FleetBotChannel::default()
                });
                continue;
            }
            let paired = saved.is_some_and(|saved| {
                saved.chat_state.paired
                    && configured_cfg
                        .as_ref()
                        .is_none_or(|config| same_config(config, &saved.config))
                    && account
                        .as_ref()
                        .is_none_or(|(id, _)| *id == saved.account_user_id)
            });
            let configured = configured_cfg.is_some() || paired;
            let login_required = match service {
                Some(service) => service.bot_requires_login(bot_type).await,
                None => false,
            };
            let live_chat = match service {
                Some(service) => service.bot_connected_chat(bot_type).await,
                None => None,
            };
            let disabled = data
                .disabled_bots
                .iter()
                .any(|id| id.eq_ignore_ascii_case(bot_type));
            let state = if login_required {
                FleetBotState::LoginRequired
            } else if listener_running {
                if paired || live_chat.is_some() {
                    FleetBotState::Listening
                } else {
                    FleetBotState::AwaitingPairing
                }
            } else if configured {
                FleetBotState::Stopped
            } else {
                FleetBotState::Unconnected
            };
            let invitation = if state == FleetBotState::AwaitingPairing {
                invitations.get(*bot_type)
            } else {
                None
            };
            let chat_id = live_chat.or_else(|| {
                saved
                    .filter(|saved| !saved.chat_id.trim().is_empty())
                    .map(|saved| saved.chat_id.clone())
            });
            let bot_account_id = configured_cfg
                .as_ref()
                .and_then(bot::BotConfig::account_hint)
                .or_else(|| saved.and_then(|s| s.config.account_hint()));
            let (bound_device_id, bound_session_id) = match service {
                Some(service) => service
                    .bot_bound_target(bot_type)
                    .await
                    .unwrap_or((None, None)),
                None => (None, None),
            };
            out.push(FleetBotChannel {
                bot_type: (*bot_type).to_string(),
                state,
                configured,
                paired: paired || (listener_running && chat_id.is_some()),
                enabled: configured && !disabled,
                listener_running,
                login_required,
                chat_id,
                bot_account_id,
                connected_at: saved.map(|s| s.connected_at),
                verbose_mode: data.verbose_mode,
                last_error: if login_required {
                    Some("WeChat credentials expired; sign in again with WeChat QR.".to_string())
                } else {
                    None
                },
                last_restore_error: restore_errors.get(*bot_type).cloned(),
                pairing_code: invitation.and_then(|inv| inv.bot_pairing_code.clone()),
                bot_link: invitation.and_then(|inv| inv.bot_link.clone()),
                bound_device_id,
                bound_session_id,
            });
        }
        Ok(out)
    }

    /// Returns the live snapshot for a single channel (`telegram`, `feishu`, or
    /// `weixin`), defaulting to `Unconnected` when absent.
    pub async fn channel_snapshot(&self, bot_type: &str) -> Result<FleetBotChannel> {
        let normalized = bot_type.trim().to_ascii_lowercase();
        let channels = self.channel_snapshots().await?;
        Ok(channels
            .into_iter()
            .find(|channel| channel.bot_type == normalized)
            .unwrap_or_else(|| FleetBotChannel {
                bot_type: normalized,
                state: FleetBotState::Unconnected,
                ..FleetBotChannel::default()
            }))
    }

    pub async fn status(&self) -> Result<Value> {
        let data = bot::try_load_bot_persistence()?;
        let holder = self.service.read().await;
        let service = holder.as_ref();
        let account = match service {
            Some(service) => service.bot_account_scope().await,
            None => None,
        };
        let mut channels = Vec::new();
        for bot_type in ["weixin", "telegram", "feishu"] {
            let saved = data.get(bot_type);
            let paired = saved.is_some_and(|saved| {
                saved.chat_state.paired
                    && configured_bot(&data, bot_type)
                        .as_ref()
                        .is_none_or(|config| same_config(config, &saved.config))
                    && account
                        .as_ref()
                        .is_some_and(|(id, _)| *id == saved.account_user_id)
            });
            let listener_running = match service {
                Some(service) => service.is_bot_running(bot_type).await,
                None => false,
            };
            let login_required = match service {
                Some(service) => service.bot_requires_login(bot_type).await,
                None => false,
            };
            let disabled = data.disabled_bots.iter().any(|id| id == bot_type);
            channels.push(json!({
                "method": bot_type,
                "configured": configured_bot(&data, bot_type).is_some() || paired,
                "paired": paired,
                "listenerRunning": listener_running,
                "loginRequired": login_required,
                "state": if login_required { "login_required" } else if listener_running { if paired { "listening" } else { "awaiting_pairing" } } else { "stopped" },
                "lastError": if login_required { Some("WeChat credentials expired; use weixin-login-start to sign in again") } else { None },
                "restoreOnRestart": paired && !disabled,
                "requiresPairing": configured_bot(&data, bot_type).is_some() && !paired,
                "lastRestoreError": self.restore_errors.lock().await.get(bot_type).cloned(),
            }));
        }
        Ok(json!({ "bots": channels, "botVerbose": data.verbose_mode,
            "listenerStatusMeaning": "listenerRunning reports a live host task, including network retries; it does not assert a verified message round trip" }))
    }

    pub async fn execute(&self, request: RemoteControlRequest) -> Result<Value> {
        match request {
            RemoteControlRequest::Status => self.status().await,
            RemoteControlRequest::Start { method, .. } => {
                let bot_type = method
                    .bot_type()
                    .ok_or_else(|| anyhow!("Mobile Web is managed by the host Relay adapter"))?;
                let _mutation = self.mutation.lock().await;
                self.start_locked(bot_type).await
            }
            RemoteControlRequest::Stop { method } => {
                let bot_type = method
                    .bot_type()
                    .ok_or_else(|| anyhow!("Mobile Web is managed by the host Relay adapter"))?;
                self.stop(bot_type).await?;
                self.status().await
            }
            RemoteControlRequest::Unbind { method } => {
                let bot_type = method
                    .bot_type()
                    .ok_or_else(|| anyhow!("unbind requires a bot method"))?;
                self.unbind(bot_type).await?;
                self.status().await
            }
            RemoteControlRequest::ConfigureBot {
                method,
                credentials_file,
            } => {
                let bot_type = method
                    .bot_type()
                    .ok_or_else(|| anyhow!("configure-bot requires a bot method"))?;
                let scope = self.account_scope().await?;
                let config = bot::read_bot_credentials_file(credentials_file.into()).await?;
                anyhow::ensure!(
                    config.bot_type() == bot_type,
                    "Credential file does not match the requested bot method"
                );
                let _mutation = self.mutation.lock().await;
                anyhow::ensure!(
                    self.account_scope().await? == scope,
                    "Account changed while reading bot credentials"
                );
                if bot_type == "weixin" {
                    self.login_generation.fetch_add(1, Ordering::AcqRel);
                }
                self.configure_locked(config).await?;
                self.status().await
            }
            RemoteControlRequest::WeixinLoginStart => self.weixin_login_start().await,
            RemoteControlRequest::WeixinLoginPoll {
                session_key,
                verify_code,
            } => self.weixin_login_poll(&session_key, verify_code).await,
            RemoteControlRequest::SetBotVerbose { enabled } => {
                self.set_verbose_mode(enabled).await?;
                self.status().await
            }
        }
    }

    /// Also used by the existing GUI secret-entry adapter. Credentials never
    /// enter ProductControl responses or discovery.
    pub async fn configure(&self, config: bot::BotConfig) -> Result<()> {
        let _mutation = self.mutation.lock().await;
        if config.bot_type() == "weixin" {
            self.login_generation.fetch_add(1, Ordering::AcqRel);
        }
        self.configure_locked(config).await
    }

    async fn configure_locked(&self, config: bot::BotConfig) -> Result<()> {
        config.validate()?;
        let bot_type = config.bot_type();
        let data = bot::try_load_bot_persistence()?;
        let unchanged = configured_bot(&data, bot_type)
            .as_ref()
            .is_some_and(|previous| {
                serde_json::to_value(previous).ok() == serde_json::to_value(&config).ok()
            });
        let _ownership = if !unchanged {
            if let Some(service) = self.service.read().await.as_ref() {
                service.stop_bot(bot_type).await?;
            }
            self.invitations.lock().await.remove(bot_type);
            Some(bot::BotListenerLease::acquire(bot_type)?)
        } else {
            None
        };
        bot::try_update_bot_persistence(|data| {
            store_config(data, &config);
            if !unchanged && !data.disabled_bots.iter().any(|id| id == bot_type) {
                data.disabled_bots.push(bot_type.into());
            }
        })?;
        self.service
            .write()
            .await
            .as_mut()
            .ok_or_else(|| anyhow!("Remote Connect host is unavailable"))?
            .update_bot_config(config);
        notify_bot_state_changed();
        Ok(())
    }

    async fn start_locked(&self, bot_type: &str) -> Result<Value> {
        super::device::require_remote_control()?;
        let scope = self.account_scope().await?;
        let data = bot::try_load_bot_persistence()?;
        {
            let holder = self.service.read().await;
            let service = holder
                .as_ref()
                .ok_or_else(|| anyhow!("Remote Connect host is unavailable"))?;
            if service.is_bot_running(bot_type).await {
                anyhow::ensure!(!service.bot_requires_login(bot_type).await,
                    "weixin_login_required: The provider rejected the saved credentials; use weixin-login-start to sign in again");
                let effective = self.status_without_holder(&data, bot_type, true, &scope.0);
                let connection = if effective["paired"] == true {
                    None
                } else {
                    self.invitations.lock().await.get(bot_type).cloned()
                };
                return Ok(
                    json!({ "alreadyRunning": true, "connection": connection, "effectiveState":effective }),
                );
            }
        }
        let config = configured_bot(&data, bot_type)
            .or_else(|| data.get(bot_type).filter(|saved| saved.account_user_id == scope.0).map(|saved| saved.config.clone()))
            .ok_or_else(|| anyhow!(if bot_type == "weixin" {
                "weixin_login_required: Use weixin-login-start, show its QR image, then weixin-login-poll to complete login and start listening"
            } else {
                "bot_credentials_required: Configure this bot through Remote Connect or configure-bot with a private credential file on the executing host"
            }))?;
        config.validate()?;
        {
            let mut holder = self.service.write().await;
            holder
                .as_mut()
                .ok_or_else(|| anyhow!("Remote Connect host is unavailable"))?
                .update_bot_config(config.clone());
        }
        let holder = self.service.read().await;
        let service = holder
            .as_ref()
            .ok_or_else(|| anyhow!("Remote Connect host is unavailable"))?;
        anyhow::ensure!(
            service.bot_account_scope().await.as_ref() == Some(&scope),
            "Account changed before bot start"
        );
        let saved = data.get(bot_type).filter(|saved| {
            saved.account_user_id == scope.0
                && saved.chat_state.paired
                && serde_json::to_value(&saved.config).ok() == serde_json::to_value(&config).ok()
        });
        let connection = if let Some(saved) = saved {
            service.restore_bot(saved).await?;
            None
        } else {
            let result = service.start(bot_method(bot_type)?).await?;
            self.invitations
                .lock()
                .await
                .insert(bot_type.into(), result.clone());
            Some(result)
        };
        if let Err(error) = bot::try_update_bot_persistence(|data| {
            data.disabled_bots.retain(|id| id != bot_type);
            store_config(data, &config);
        }) {
            service.stop_bot(bot_type).await?;
            return Err(error);
        }
        self.restore_errors.lock().await.remove(bot_type);
        anyhow::ensure!(service.is_bot_running(bot_type).await,
            "bot_listener_stopped: The provider listener exited during startup; inspect status before retrying");
        notify_bot_state_changed();
        Ok(json!({ "started": true, "connection": connection,
            "effectiveState": self.status_without_holder(&data, bot_type, true, &scope.0),
            "nextStep": if connection.is_some() { "Send the returned 6-digit bot_pairing_code to the bot. The host is already listening; pairing then routes messages to the shared Claw runtime." } else { "The saved paired channel has resumed listening." } }))
    }

    fn status_without_holder(
        &self,
        data: &bot::BotPersistenceData,
        bot_type: &str,
        running: bool,
        account: &str,
    ) -> Value {
        json!({ "method": bot_type, "listenerRunning": running,
            "paired": data.get(bot_type).is_some_and(|saved| saved.chat_state.paired && saved.account_user_id == account
                && configured_bot(data, bot_type).as_ref().is_none_or(|config| same_config(config, &saved.config))) })
    }

    /// Preserve the legacy GUI response while sharing the lifecycle transaction.
    pub async fn start_connection(&self, bot_type: &str) -> Result<ConnectionResult> {
        let _mutation = self.mutation.lock().await;
        let result = self.start_locked(bot_type).await?;
        if let Some(connection) = result.get("connection").filter(|value| !value.is_null()) {
            return Ok(serde_json::from_value(connection.clone())?);
        }
        anyhow::ensure!(result.pointer("/effectiveState/paired").and_then(Value::as_bool) == Some(true),
            "Bot is listening but its pairing invitation is unavailable; stop and start this channel to pair again");
        Ok(ConnectionResult {
            method: bot_method(bot_type)?,
            qr_data: None,
            qr_svg: None,
            qr_url: None,
            bot_pairing_code: None,
            bot_link: None,
            pairing_state: super::PairingState::Connected,
        })
    }

    pub async fn stop(&self, bot_type: &str) -> Result<()> {
        bot_method(bot_type)?;
        let _mutation = self.mutation.lock().await;
        if bot_type == "weixin" {
            self.login_generation.fetch_add(1, Ordering::AcqRel);
        }
        if let Some(service) = self.service.read().await.as_ref() {
            service.stop_bot(bot_type).await?;
        }
        let _ownership = bot::BotListenerLease::acquire(bot_type)?;
        self.invitations.lock().await.remove(bot_type);
        bot::try_update_bot_persistence(|data| {
            if !data.disabled_bots.iter().any(|id| id == bot_type) {
                data.disabled_bots.push(bot_type.into());
            }
        })?;
        notify_bot_state_changed();
        Ok(())
    }

    /// Configures and immediately starts one bot channel atomically on this host.
    pub async fn connect_channel(&self, config: bot::BotConfig) -> Result<ConnectionResult> {
        let bot_type = config.bot_type();
        let connection_result = {
            let _mutation = self.mutation.lock().await;
            if bot_type == "weixin" {
                self.login_generation.fetch_add(1, Ordering::AcqRel);
            }
            self.configure_locked(config).await?;
            let result = self.start_locked(bot_type).await?;
            if let Some(connection) = result.get("connection").filter(|value| !value.is_null()) {
                serde_json::from_value(connection.clone())?
            } else {
                ConnectionResult {
                    method: bot_method(bot_type)?,
                    qr_data: None,
                    qr_svg: None,
                    qr_url: None,
                    bot_pairing_code: None,
                    bot_link: None,
                    pairing_state: super::PairingState::Connected,
                }
            }
        };
        unbind_other_online_channel_owner(bot_type).await;
        Ok(connection_result)
    }

    /// Completely unbinds one bot channel on this host: stops its listener,
    /// releases its lock, clears saved chat/connection state and credentials,
    /// and updates Fleet + Account Replica.
    pub async fn unbind(&self, bot_type: &str) -> Result<()> {
        bot_method(bot_type)?;
        let _mutation = self.mutation.lock().await;
        if bot_type == "weixin" {
            self.login_generation.fetch_add(1, Ordering::AcqRel);
        }
        if let Some(service) = self.service.read().await.as_ref() {
            service.stop_bot(bot_type).await?;
        }
        let _ownership = bot::BotListenerLease::acquire(bot_type)?;
        self.invitations.lock().await.remove(bot_type);
        self.restore_errors.lock().await.remove(bot_type);
        bot::try_update_bot_persistence(|data| {
            data.clear_channel(bot_type);
        })?;
        notify_bot_state_changed();
        Ok(())
    }

    /// Updates reply detail mode (`verbose_mode`) on this host and notifies
    /// Fleet digests.
    pub async fn set_verbose_mode(&self, verbose: bool) -> Result<bool> {
        let _mutation = self.mutation.lock().await;
        bot::try_update_bot_persistence(|data| data.verbose_mode = verbose)?;
        notify_bot_state_changed();
        Ok(verbose)
    }

    /// Starts a WeChat QR login session on this host for graphical UIs (works
    /// locally or remotely over `fleet_call` without moving secrets off-host).
    pub async fn weixin_qr_start_for_ui(&self) -> Result<bot::weixin::WeixinQrStartResponse> {
        super::device::require_remote_control()?;
        let account = self.account_scope().await?;
        let generation = self.login_generation.fetch_add(1, Ordering::AcqRel) + 1;
        let data = bot::try_load_bot_persistence()?;
        let form = data.form_state;
        let response = bot::weixin::weixin_qr_start_with_existing(
            (!form.weixin_base_url.trim().is_empty()).then_some(form.weixin_base_url),
            (!form.weixin_ilink_token.trim().is_empty()).then_some(form.weixin_ilink_token),
            (!form.weixin_bot_account_id.trim().is_empty()).then_some(form.weixin_bot_account_id),
        )
        .await?;
        anyhow::ensure!(
            self.account_scope().await? == account
                && self.login_generation.load(Ordering::Acquire) == generation,
            "WeChat login was replaced or the account changed"
        );
        let mut logins = self.logins.lock().await;
        logins.retain(|_, login| login.started.elapsed() < std::time::Duration::from_secs(300));
        logins.insert(
            response.session_key.clone(),
            Login {
                account,
                generation,
                started: std::time::Instant::now(),
                completed: None,
            },
        );
        Ok(response)
    }

    /// Polls a WeChat QR login session on this host; upon confirmation, stores
    /// credentials locally on this host and starts listening immediately
    /// without returning `ilink_token` to the caller.
    pub async fn weixin_qr_poll_for_ui(
        &self,
        session_key: &str,
        verify_code: Option<String>,
    ) -> Result<WeixinUiPollResult> {
        let scope = self.account_scope().await?;
        let generation = self.login_generation.load(Ordering::Acquire);
        {
            let logins = self.logins.lock().await;
            let login = logins.get(session_key).ok_or_else(|| {
                anyhow!("WeChat login is unavailable on this host; start login again")
            })?;
            anyhow::ensure!(
                login.account == scope && login.generation == generation,
                "WeChat login was cancelled or belongs to a previous account"
            );
            if let Some(cached) = login
                .completed
                .as_ref()
                .and_then(|value| serde_json::from_value::<WeixinUiPollResult>(value.clone()).ok())
            {
                return Ok(cached);
            }
        }
        let response = bot::weixin::weixin_qr_poll(session_key, None, verify_code).await?;
        let _mutation = self.mutation.lock().await;
        super::device::require_remote_control()?;
        anyhow::ensure!(
            self.account_scope().await? == scope
                && self.login_generation.load(Ordering::Acquire) == generation,
            "WeChat login was cancelled or the account changed"
        );
        if let Some(cached) = self
            .logins
            .lock()
            .await
            .get(session_key)
            .and_then(|login| login.completed.as_ref())
            .and_then(|value| serde_json::from_value::<WeixinUiPollResult>(value.clone()).ok())
        {
            return Ok(cached);
        }
        let status_str = serde_json::to_value(&response.status)
            .ok()
            .and_then(|value| value.as_str().map(str::to_string))
            .unwrap_or_else(|| "wait".to_string());
        if matches!(response.status, bot::weixin::WeixinQrPollStatus::Confirmed) {
            let bot_account_id = response
                .bot_account_id
                .ok_or_else(|| anyhow!("Confirmed WeChat login has no account id"))?;
            let config = bot::BotConfig::Weixin {
                ilink_token: response
                    .ilink_token
                    .ok_or_else(|| anyhow!("Confirmed WeChat login has no credential"))?,
                base_url: response
                    .base_url
                    .unwrap_or_else(|| "https://ilinkai.weixin.qq.com".into()),
                bot_account_id: bot_account_id.clone(),
            };
            self.configure_locked(config).await?;
            let started = self.start_locked("weixin").await?;
            let paired = started
                .pointer("/effectiveState/paired")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let pairing_code = started
                .pointer("/connection/bot_pairing_code")
                .and_then(Value::as_str)
                .map(str::to_string);
            let bot_link = started
                .pointer("/connection/bot_link")
                .and_then(Value::as_str)
                .map(str::to_string);
            let ui_result = WeixinUiPollResult {
                status: status_str,
                message: response.message,
                qr_image_url: response.qr_image_url,
                bot_account_id: Some(bot_account_id),
                paired,
                pairing_code,
                bot_link,
            };
            if let Some(login) = self.logins.lock().await.get_mut(session_key) {
                login.completed = serde_json::to_value(&ui_result).ok();
            }
            drop(_mutation);
            unbind_other_online_channel_owner("weixin").await;
            return Ok(ui_result);
        }
        Ok(WeixinUiPollResult {
            status: status_str,
            message: response.message,
            qr_image_url: response.qr_image_url,
            bot_account_id: response.bot_account_id,
            paired: false,
            pairing_code: None,
            bot_link: None,
        })
    }

    /// Phase 1 of E2E peer migration (`fleet_bot_migrate`): stops this host's
    /// listener cleanly (so two hosts never poll concurrently), marks the
    /// channel disabled locally in case of crash, and returns the handoff
    /// bundle without erasing local data until the target commits.
    pub async fn export_handoff(&self, bot_type: &str) -> Result<bot::BotHandoffBundle> {
        bot_method(bot_type)?;
        let _mutation = self.mutation.lock().await;
        if bot_type == "weixin" {
            self.login_generation.fetch_add(1, Ordering::AcqRel);
        }
        let data = bot::try_load_bot_persistence()?;
        let was_enabled = !data
            .disabled_bots
            .iter()
            .any(|id| id.eq_ignore_ascii_case(bot_type));
        let saved_connection = data.get(bot_type).cloned();
        let config = configured_bot(&data, bot_type)
            .or_else(|| saved_connection.as_ref().map(|s| s.config.clone()))
            .ok_or_else(|| {
                anyhow!(
                    "bot_channel_not_configured: Channel '{bot_type}' is not bound on this device"
                )
            })?;
        config.validate()?;
        if let Some(service) = self.service.read().await.as_ref() {
            service.stop_bot(bot_type).await?;
        }
        let _ownership = bot::BotListenerLease::acquire(bot_type)?;
        self.invitations.lock().await.remove(bot_type);
        bot::try_update_bot_persistence(|data| {
            if !data.disabled_bots.iter().any(|id| id == bot_type) {
                data.disabled_bots.push(bot_type.into());
            }
        })?;
        let (weixin_context_tokens, weixin_sync_buf) = match &config {
            bot::BotConfig::Weixin { bot_account_id, .. } => {
                use openbitfun_services_integrations::remote_connect::bot::weixin as weixin_provider;
                let tokens = weixin_provider::load_context_tokens(bot_account_id);
                let sync_buf = weixin_provider::load_sync_buf(bot_account_id);
                (tokens, (!sync_buf.is_empty()).then_some(sync_buf))
            }
            _ => (HashMap::new(), None),
        };
        notify_bot_state_changed();
        Ok(bot::BotHandoffBundle {
            bot_type: bot_type.to_string(),
            config,
            saved_connection,
            enabled: was_enabled,
            verbose_mode: data.verbose_mode,
            weixin_context_tokens,
            weixin_sync_buf,
        })
    }

    /// Phase 2 of E2E peer migration (`fleet_bot_migrate`): installs the
    /// transferred credentials and chat state on this host, starts listening if
    /// enabled, and returns the new live channel snapshot.
    pub async fn import_handoff(&self, bundle: bot::BotHandoffBundle) -> Result<FleetBotChannel> {
        let bot_type = bundle.bot_type.to_ascii_lowercase();
        bot_method(&bot_type)?;
        bundle.config.validate()?;
        anyhow::ensure!(
            bundle.config.bot_type() == bot_type,
            "Handoff bundle bot_type does not match config"
        );
        let _mutation = self.mutation.lock().await;
        super::device::require_remote_control()?;
        let scope = self.account_scope().await?;
        if bot_type == "weixin" {
            self.login_generation.fetch_add(1, Ordering::AcqRel);
        }
        if let Some(service) = self.service.read().await.as_ref() {
            service.stop_bot(&bot_type).await?;
        }
        let _ownership = bot::BotListenerLease::acquire(&bot_type)?;
        self.invitations.lock().await.remove(&bot_type);

        let mut saved = bundle.saved_connection;
        if let Some(saved_conn) = saved.as_mut() {
            saved_conn.account_user_id = scope.0.clone();
            saved_conn.bot_type = bot_type.clone();
            saved_conn.config = bundle.config.clone();
            // Clear any delegated relay token bound to the old host; the new
            // host uses its own Fleet / Link identity.
            saved_conn.chat_state.clear_delegated_identity();
        }
        let saved_clone = saved.clone();
        let config_clone = bundle.config.clone();
        bot::try_update_bot_persistence(|data| {
            store_config(data, &config_clone);
            if let Some(conn) = saved_clone {
                data.upsert(conn);
            } else {
                data.remove(&bot_type);
            }
            data.verbose_mode = bundle.verbose_mode;
            if bundle.enabled {
                data.disabled_bots
                    .retain(|id| !id.eq_ignore_ascii_case(&bot_type));
            } else if !data
                .disabled_bots
                .iter()
                .any(|id| id.eq_ignore_ascii_case(&bot_type))
            {
                data.disabled_bots.push(bot_type.clone());
            }
        })?;
        if let bot::BotConfig::Weixin { bot_account_id, .. } = &bundle.config {
            use openbitfun_services_integrations::remote_connect::bot::weixin as weixin_provider;
            if !bundle.weixin_context_tokens.is_empty() {
                weixin_provider::save_context_tokens(bot_account_id, &bundle.weixin_context_tokens);
            }
            if let Some(buf) = bundle
                .weixin_sync_buf
                .as_deref()
                .filter(|buf| !buf.is_empty())
            {
                weixin_provider::save_sync_buf(bot_account_id, buf);
            }
        }
        self.service
            .write()
            .await
            .as_mut()
            .ok_or_else(|| anyhow!("Remote Connect host is unavailable"))?
            .update_bot_config(bundle.config);

        // Release the migration ownership lock before `start_locked` acquires
        // the live listener lease for the spawned task.
        drop(_ownership);

        if bundle.enabled {
            self.start_locked(&bot_type).await?;
        } else {
            notify_bot_state_changed();
        }

        let snapshots = self.channel_snapshots().await?;
        snapshots
            .into_iter()
            .find(|ch| ch.bot_type == bot_type)
            .ok_or_else(|| anyhow!("Imported bot channel missing from snapshot"))
    }

    /// Delivers a pushed payload from any device in the account directly to
    /// the live bot listener hosted on this device (`bot_channel_deliver`).
    pub async fn deliver_channel(
        &self,
        request: openbitfun_product_domains::fleet::BotChannelDeliverRequest,
    ) -> Result<openbitfun_product_domains::fleet::BotChannelDeliverResponse> {
        let holder = self.service.read().await;
        let service = holder
            .as_ref()
            .ok_or_else(|| anyhow!("Remote Connect host is unavailable"))?;
        let delivered = service
            .deliver_bot_channel(request)
            .await
            .map_err(anyhow::Error::msg)?;
        Ok(
            openbitfun_product_domains::fleet::BotChannelDeliverResponse {
                delivered,
                owner_device_id: None,
            },
        )
    }

    pub async fn weixin_login_start(&self) -> Result<Value> {
        super::device::require_remote_control()?;
        let account = self.account_scope().await?;
        let generation = self.login_generation.fetch_add(1, Ordering::AcqRel) + 1;
        let data = bot::try_load_bot_persistence()?;
        let form = data.form_state;
        let response = bot::weixin::weixin_qr_start_with_existing(
            Some(form.weixin_base_url),
            Some(form.weixin_ilink_token),
            Some(form.weixin_bot_account_id),
        )
        .await?;
        anyhow::ensure!(
            self.account_scope().await? == account
                && self.login_generation.load(Ordering::Acquire) == generation,
            "WeChat login was replaced or the account changed"
        );
        let mut logins = self.logins.lock().await;
        logins.retain(|_, login| login.started.elapsed() < std::time::Duration::from_secs(300));
        logins.insert(
            response.session_key.clone(),
            Login {
                account,
                generation,
                started: std::time::Instant::now(),
                completed: None,
            },
        );
        let qr = super::QrGenerator::present_content(&response.qr_image_url)?;
        Ok(
            json!({ "sessionKey": response.session_key, "qrImageUrl": qr.image_url, "qrTerminal": qr.terminal,
            "loginStatus": "awaiting_scan", "message": response.message,
            "nextStep": "The CLI TUI displays qrTerminal in the tool card; ask the user to scan it without retyping the QR. Other terminal surfaces may show qrTerminal verbatim; graphical surfaces display qrImageUrl. Then call weixin-login-poll with sessionKey. QR confirmation saves credentials on this host and starts the bot listener; send the returned pairing code in WeChat." }),
        )
    }

    pub async fn weixin_login_poll(
        &self,
        session_key: &str,
        verify_code: Option<String>,
    ) -> Result<Value> {
        let scope = self.account_scope().await?;
        let generation = self.login_generation.load(Ordering::Acquire);
        {
            let logins = self.logins.lock().await;
            let login = logins.get(session_key).ok_or_else(|| {
                anyhow!("WeChat login is unavailable on this host; start login again")
            })?;
            anyhow::ensure!(
                login.account == scope && login.generation == generation,
                "WeChat login was cancelled or belongs to a previous account"
            );
            if let Some(result) = &login.completed {
                return Ok(result.clone());
            }
        }
        // Do not hold the management lock during the provider's long poll.
        // Stop/logout remains available, and the completion is checked again.
        let response = bot::weixin::weixin_qr_poll(session_key, None, verify_code).await?;
        let _mutation = self.mutation.lock().await;
        super::device::require_remote_control()?;
        anyhow::ensure!(
            self.account_scope().await? == scope
                && self.login_generation.load(Ordering::Acquire) == generation,
            "WeChat login was cancelled or the account changed"
        );
        if let Some(result) = self
            .logins
            .lock()
            .await
            .get(session_key)
            .and_then(|login| login.completed.clone())
        {
            return Ok(result);
        }
        let mut result = json!({ "loginStatus": response.status, "message": response.message });
        if let Some(content) = response.qr_image_url.as_deref() {
            let qr = super::QrGenerator::present_content(content)?;
            result["qrImageUrl"] = json!(qr.image_url);
            result["qrTerminal"] = json!(qr.terminal);
        }
        if matches!(response.status, bot::weixin::WeixinQrPollStatus::Confirmed) {
            let config = bot::BotConfig::Weixin {
                ilink_token: response
                    .ilink_token
                    .ok_or_else(|| anyhow!("Confirmed WeChat login has no credential"))?,
                base_url: response
                    .base_url
                    .unwrap_or_else(|| "https://ilinkai.weixin.qq.com".into()),
                bot_account_id: response
                    .bot_account_id
                    .ok_or_else(|| anyhow!("Confirmed WeChat login has no account id"))?,
            };
            self.configure_locked(config).await?;
            result["listener"] = self.start_locked("weixin").await?;
            if let Some(login) = self.logins.lock().await.get_mut(session_key) {
                login.completed = Some(result.clone());
            }
            drop(_mutation);
            unbind_other_online_channel_owner("weixin").await;
        }
        Ok(result)
    }
}

/// Enforces the one-channel-per-account invariant immediately when a channel
/// is connected or re-logged on a different online device (even if Account
/// Sync is disabled or has not flushed yet).
async fn unbind_other_online_channel_owner(bot_type: &str) {
    let Some(port) = bot::bot_fleet_port() else {
        return;
    };
    let Some(local_device_id) = port.local_device_id().await else {
        return;
    };
    let Some(bots) = port.bots().await else {
        return;
    };
    let other_owner = bots
        .channels
        .into_iter()
        .find(|ch| ch.bot_type.eq_ignore_ascii_case(bot_type))
        .filter(|ch| ch.owner_online && ch.owner_supports_bots_v1 && ch.configured)
        .and_then(|ch| ch.owner_device_id)
        .filter(|owner| owner != &local_device_id);
    if let Some(old_owner) = other_owner {
        log::info!(
            "Reclaiming account bot channel from previous online host: bot_type={bot_type}, previous_owner={old_owner}"
        );
        if let Err(err) = port
            .call_fleet(
                &old_owner,
                "bot_channel_unbind",
                json!({ "request": { "botType": bot_type } }),
            )
            .await
        {
            log::warn!(
                "Live unbind of previous online bot host failed (Account Replica will fence): bot_type={bot_type}, previous_owner={old_owner}, error={err}"
            );
        }
    }
}

fn persistence_only_channel_snapshots(data: &bot::BotPersistenceData) -> Vec<FleetBotChannel> {
    CANONICAL_BOT_TYPES
        .iter()
        .map(|bot_type| {
            let saved = data.get(bot_type);
            let configured_cfg = configured_bot(data, bot_type);
            let paired = saved.is_some_and(|saved| saved.chat_state.paired);
            let configured = configured_cfg.is_some() || paired;
            let disabled = data
                .disabled_bots
                .iter()
                .any(|id| id.eq_ignore_ascii_case(bot_type));
            FleetBotChannel {
                bot_type: (*bot_type).to_string(),
                state: if configured {
                    FleetBotState::Stopped
                } else {
                    FleetBotState::Unconnected
                },
                configured,
                paired,
                enabled: configured && !disabled,
                listener_running: false,
                login_required: false,
                chat_id: saved
                    .filter(|saved| !saved.chat_id.trim().is_empty())
                    .map(|saved| saved.chat_id.clone()),
                bot_account_id: configured_cfg
                    .as_ref()
                    .and_then(bot::BotConfig::account_hint)
                    .or_else(|| saved.and_then(|s| s.config.account_hint())),
                connected_at: saved.map(|s| s.connected_at),
                verbose_mode: data.verbose_mode,
                ..FleetBotChannel::default()
            }
        })
        .collect()
}

pub fn bot_method(bot_type: &str) -> Result<ConnectionMethod> {
    match bot_type {
        "weixin" => Ok(ConnectionMethod::BotWeixin),
        "telegram" => Ok(ConnectionMethod::BotTelegram),
        "feishu" => Ok(ConnectionMethod::BotFeishu),
        _ => Err(anyhow!("Unknown bot type")),
    }
}

fn configured_bot(data: &bot::BotPersistenceData, bot_type: &str) -> Option<bot::BotConfig> {
    let form = &data.form_state;
    let config = match bot_type {
        "weixin" => bot::BotConfig::Weixin {
            ilink_token: form.weixin_ilink_token.clone(),
            base_url: form.weixin_base_url.clone(),
            bot_account_id: form.weixin_bot_account_id.clone(),
        },
        "telegram" => bot::BotConfig::Telegram {
            bot_token: form.telegram_bot_token.clone(),
        },
        "feishu" => bot::BotConfig::Feishu {
            app_id: form.feishu_app_id.clone(),
            app_secret: form.feishu_app_secret.clone(),
        },
        _ => return None,
    };
    config.validate().ok().map(|_| config)
}

fn store_config(data: &mut bot::BotPersistenceData, config: &bot::BotConfig) {
    let form = &mut data.form_state;
    match config {
        bot::BotConfig::Weixin {
            ilink_token,
            base_url,
            bot_account_id,
        } => {
            form.weixin_ilink_token = ilink_token.clone();
            form.weixin_base_url = base_url.clone();
            form.weixin_bot_account_id = bot_account_id.clone();
        }
        bot::BotConfig::Telegram { bot_token } => form.telegram_bot_token = bot_token.clone(),
        bot::BotConfig::Feishu { app_id, app_secret } => {
            form.feishu_app_id = app_id.clone();
            form.feishu_app_secret = app_secret.clone();
        }
    }
}

fn same_config(left: &bot::BotConfig, right: &bot::BotConfig) -> bool {
    serde_json::to_value(left).ok() == serde_json::to_value(right).ok()
}

fn restore_eligible(
    data: &bot::BotPersistenceData,
    saved: &bot::SavedBotConnection,
    user_id: &str,
) -> bool {
    saved.chat_state.paired
        && saved.account_user_id == user_id
        && !data.disabled_bots.contains(&saved.bot_type)
        && configured_bot(data, &saved.bot_type)
            .as_ref()
            .is_none_or(|config| same_config(config, &saved.config))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restart_requires_enabled_pairing_for_current_account_and_credentials() {
        let saved: bot::SavedBotConnection = serde_json::from_value(json!({
            "account_user_id":"alice", "bot_type":"telegram", "chat_id":"chat",
            "config":{"bot_type":"telegram", "bot_token":"old-token"}, "connected_at":1,
            "chat_state":{"chat_id":"chat", "paired":true, "current_workspace":"/legacy/workspace", "current_assistant":null, "current_session_id":"session"}
        })).unwrap();
        let mut data = bot::BotPersistenceData::default();
        data.connections.push(saved.clone());
        assert!(restore_eligible(&data, &saved, "alice"));
        assert!(!restore_eligible(&data, &saved, "bob"));
        data.disabled_bots.push("telegram".into());
        assert!(!restore_eligible(&data, &saved, "alice"));
        data.disabled_bots.clear();
        data.form_state.telegram_bot_token = "replacement-token".into();
        assert!(!restore_eligible(&data, &saved, "alice"));
        data.form_state.telegram_bot_token = "old-token".into();
        assert!(restore_eligible(&data, &saved, "alice"));
        let mut unpaired = saved;
        unpaired.chat_state.paired = false;
        assert!(!restore_eligible(&data, &unpaired, "alice"));
    }

    #[test]
    fn handoff_bundle_roundtrips_weixin_state_and_tolerates_legacy_bundles() {
        // Older 2.0 peers omit weixinContextTokens / weixinSyncBuf.
        let legacy: bot::BotHandoffBundle = serde_json::from_value(json!({
            "botType": "weixin",
            "config": {
                "bot_type": "weixin",
                "ilink_token": "tok",
                "base_url": "https://ilinkai.weixin.qq.com",
                "bot_account_id": "wx-acct"
            },
            "enabled": true
        }))
        .unwrap();
        assert!(legacy.weixin_context_tokens.is_empty());
        assert!(legacy.weixin_sync_buf.is_none());

        let mut tokens = HashMap::new();
        tokens.insert("peer-1".to_string(), "ctx-tok-1".to_string());
        let bundle = bot::BotHandoffBundle {
            bot_type: "weixin".into(),
            config: legacy.config,
            saved_connection: None,
            enabled: true,
            verbose_mode: false,
            weixin_context_tokens: tokens,
            weixin_sync_buf: Some("cursor-42".into()),
        };
        let encoded = serde_json::to_value(&bundle).unwrap();
        let decoded: bot::BotHandoffBundle = serde_json::from_value(encoded).unwrap();
        assert_eq!(
            decoded
                .weixin_context_tokens
                .get("peer-1")
                .map(String::as_str),
            Some("ctx-tok-1")
        );
        assert_eq!(decoded.weixin_sync_buf.as_deref(), Some("cursor-42"));
    }
}

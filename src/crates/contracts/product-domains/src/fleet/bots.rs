//! Account-wide IM bot channel contracts and pure Fleet projections (`fleet_bots`).
//!
//! OpenBitFun 2.0 treats IM bot channels (`telegram`, `feishu`, `weixin`) as
//! account-level capabilities hosted on any online runtime device (Desktop or
//! CLI daemon):
//!
//! - One runtime device may host multiple channels simultaneously (e.g. WeChat
//!   + Feishu + Telegram on an always-on server), and different devices may
//!   host different channels at the same time.
//! - Each runtime host publishes its local channel states (never credentials)
//!   in `FleetDigest::bots`; non-secret ownership records also travel in the
//!   Account Replica `bots` collection so offline hosts remain visible and can
//!   be force-unbound or reclaimed.
//! - The Fleet entry projects one unified `FleetBotsResponse` so Desktop,
//!   Browser, Phone, CLI, and Agents all render the exact same account view.
//!
//! This module performs no IO. Every wire shape is tolerant on read.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use super::dto::{null_default, FleetDeviceState, FleetHostKind};
use super::policy::FleetDeviceInput;

/// Capability advertised by Desktop and CLI hosts that publish
/// `FleetDigest::bots` and handle the per-channel `bot_channel_*` commands.
pub const FLEET_BOTS_V1_CAPABILITY: &str = "fleet_bots_v1";

/// Canonical IM channels in stable display order.
pub const CANONICAL_BOT_TYPES: &[&str] = &["telegram", "feishu", "weixin"];

/// Hard cap on bot channel rows one device may publish in its digest.
pub const MAX_BOTS_PER_DEVICE: usize = 8;

/// Live lifecycle state of an account IM bot channel.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FleetBotState {
    #[default]
    Unconnected,
    Listening,
    AwaitingPairing,
    Stopped,
    LoginRequired,
    HostOffline,
    Error,
    #[serde(other)]
    Unknown,
}

impl FleetBotState {
    /// Lower rank wins when multiple online devices hold legacy bindings for
    /// the same channel type.
    const fn priority_rank(self) -> u8 {
        match self {
            Self::Listening => 0,
            Self::AwaitingPairing => 1,
            Self::LoginRequired => 2,
            Self::Error => 3,
            Self::Stopped => 4,
            Self::HostOffline => 5,
            Self::Unconnected => 6,
            Self::Unknown => 7,
        }
    }
}

/// Where the projected state of a channel came from.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FleetBotSource {
    #[default]
    None,
    /// Directly observed from an online host's `FleetDigest::bots`.
    Live,
    /// Projected from the Account Replica `bots` collection (e.g. while the
    /// owning host is offline or running a build without `FleetDigest::bots`).
    Replica,
    #[serde(other)]
    Unknown,
}

/// One bot channel hosted on a runtime device, as published in
/// `FleetDigest::bots`. Carries no tokens, app secrets, or credentials.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FleetBotChannel {
    #[serde(deserialize_with = "null_default")]
    pub bot_type: String,
    #[serde(deserialize_with = "null_default")]
    pub state: FleetBotState,
    #[serde(deserialize_with = "null_default")]
    pub configured: bool,
    #[serde(deserialize_with = "null_default")]
    pub paired: bool,
    #[serde(deserialize_with = "null_default")]
    pub enabled: bool,
    #[serde(deserialize_with = "null_default")]
    pub listener_running: bool,
    #[serde(deserialize_with = "null_default")]
    pub login_required: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chat_id: Option<String>,
    /// Non-secret account/app identifier hint (e.g. Feishu app id or WeChat
    /// bot account id).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot_account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connected_at: Option<i64>,
    #[serde(deserialize_with = "null_default")]
    pub verbose_mode: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_restore_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pairing_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot_link: Option<String>,
    /// Runtime device currently selected by the paired IM chat (empty / None
    /// means the channel's own host). Published only in live digests so any
    /// device in the account knows whether its settled turns belong to an
    /// active IM binding.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bound_device_id: Option<String>,
    /// Session currently selected by the paired IM chat (live digest only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bound_session_id: Option<String>,
}

impl FleetBotChannel {
    /// Whether this entry represents a real binding or active session on the
    /// host (not merely an empty slot).
    pub fn is_active_or_bound(&self) -> bool {
        self.configured || self.paired || self.listener_running || self.login_required
    }
}

/// Bound a device's published bot channel list before accepting it into the
/// Fleet index.
pub fn bound_bot_channels(channels: &mut Vec<FleetBotChannel>) {
    channels.retain(|ch| !ch.bot_type.trim().is_empty());
    let mut seen = BTreeSet::new();
    channels.retain(|ch| seen.insert(ch.bot_type.to_ascii_lowercase()));
    if channels.len() > MAX_BOTS_PER_DEVICE {
        channels.truncate(MAX_BOTS_PER_DEVICE);
    }
}

/// Non-secret bot binding record read from the Account Replica `bots`
/// collection.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FleetBotReplicaRecord {
    #[serde(deserialize_with = "null_default")]
    pub bot_type: String,
    #[serde(deserialize_with = "null_default")]
    pub owner_device_id: String,
    #[serde(deserialize_with = "null_default")]
    pub owner_device_name: String,
    #[serde(deserialize_with = "null_default")]
    pub enabled: bool,
    #[serde(deserialize_with = "null_default")]
    pub paired: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chat_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot_account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connected_at: Option<i64>,
    #[serde(deserialize_with = "null_default")]
    pub unbound: bool,
}

/// Entry-projected account view of one IM bot channel (`fleet_bots`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FleetBotChannelView {
    #[serde(deserialize_with = "null_default")]
    pub bot_type: String,
    #[serde(deserialize_with = "null_default")]
    pub state: FleetBotState,
    #[serde(deserialize_with = "null_default")]
    pub source: FleetBotSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_device_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_host_kind: Option<FleetHostKind>,
    #[serde(deserialize_with = "null_default")]
    pub owner_online: bool,
    #[serde(deserialize_with = "null_default")]
    pub owner_is_client_device: bool,
    #[serde(deserialize_with = "null_default")]
    pub owner_supports_bots_v1: bool,
    #[serde(deserialize_with = "null_default")]
    pub configured: bool,
    #[serde(deserialize_with = "null_default")]
    pub paired: bool,
    #[serde(deserialize_with = "null_default")]
    pub enabled: bool,
    #[serde(deserialize_with = "null_default")]
    pub listener_running: bool,
    #[serde(deserialize_with = "null_default")]
    pub login_required: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chat_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot_account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connected_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_restore_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pairing_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot_link: Option<String>,
    /// Runtime device currently bound to this IM channel's active chat (always
    /// resolved to a concrete `device_id` when live and bound).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bound_device_id: Option<String>,
    /// Session currently bound to this IM channel's active chat.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bound_session_id: Option<String>,
    /// True when the owning device is online and supports `fleet_bots_v1`
    /// (start/stop/unbind/relogin can run live over `fleet_call`).
    #[serde(deserialize_with = "null_default")]
    pub can_manage: bool,
    /// True when the channel can be live-migrated over E2E Link to another
    /// online `fleet_bots_v1` runtime device.
    #[serde(deserialize_with = "null_default")]
    pub can_migrate: bool,
    /// True when the channel is bound to a host that is currently offline or
    /// too old for `fleet_bots_v1`, so the user may force-unbind it via the
    /// Account Replica.
    #[serde(deserialize_with = "null_default")]
    pub can_force_unbind: bool,
}

/// One runtime device that may host IM bot channels.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FleetBotHostCandidate {
    #[serde(deserialize_with = "null_default")]
    pub device_id: String,
    #[serde(deserialize_with = "null_default")]
    pub device_name: String,
    #[serde(deserialize_with = "null_default")]
    pub host_kind: FleetHostKind,
    #[serde(deserialize_with = "null_default")]
    pub state: FleetDeviceState,
    #[serde(deserialize_with = "null_default")]
    pub is_client_device: bool,
    #[serde(deserialize_with = "null_default")]
    pub supports_bots_v1: bool,
    #[serde(deserialize_with = "null_default")]
    pub hosted_channels: Vec<String>,
}

/// Request for `fleet_bots`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FleetBotsRequest {}

/// Account-wide IM bot view returned by `fleet_bots`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FleetBotsResponse {
    #[serde(deserialize_with = "null_default")]
    pub revision: u64,
    #[serde(deserialize_with = "null_default")]
    pub channels: Vec<FleetBotChannelView>,
    #[serde(deserialize_with = "null_default")]
    pub host_candidates: Vec<FleetBotHostCandidate>,
    #[serde(deserialize_with = "null_default")]
    pub bot_verbose_mode: bool,
    #[serde(deserialize_with = "null_default")]
    pub any_connected: bool,
    /// Online runtime devices whose build does not publish `FleetDigest::bots`
    /// yet (their bots only show if synced via the Account Replica).
    #[serde(deserialize_with = "null_default")]
    pub legacy_unreported_devices: Vec<String>,
}

/// Request for `fleet_bot_migrate`: E2E live handoff of one bot channel from
/// `fromDeviceId` to `toDeviceId` with no credentials stored on any server.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FleetBotMigrateRequest {
    #[serde(deserialize_with = "null_default")]
    pub bot_type: String,
    #[serde(deserialize_with = "null_default")]
    pub from_device_id: String,
    #[serde(deserialize_with = "null_default")]
    pub to_device_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FleetBotMigrateResponse {
    #[serde(deserialize_with = "null_default")]
    pub bot_type: String,
    #[serde(deserialize_with = "null_default")]
    pub from_device_id: String,
    #[serde(deserialize_with = "null_default")]
    pub to_device_id: String,
    #[serde(deserialize_with = "null_default")]
    pub state: FleetBotState,
}

/// Request for `fleet_bot_force_unbind`: revoke a channel whose host is
/// offline (or unreachable) via the Account Replica; if the host is actually
/// online, it is also unbound live.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FleetBotForceUnbindRequest {
    #[serde(deserialize_with = "null_default")]
    pub bot_type: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FleetBotForceUnbindResponse {
    #[serde(deserialize_with = "null_default")]
    pub bot_type: String,
    #[serde(deserialize_with = "null_default")]
    pub unbound_live: bool,
    #[serde(deserialize_with = "null_default")]
    pub replica_revoked: bool,
}

/// Request for `fleet_bot_set_verbose`: update the account-wide bot reply
/// detail mode across all online bot hosts.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FleetBotSetVerboseRequest {
    #[serde(deserialize_with = "null_default")]
    pub verbose: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FleetBotSetVerboseResponse {
    #[serde(deserialize_with = "null_default")]
    pub verbose: bool,
    #[serde(deserialize_with = "null_default")]
    pub updated_device_ids: Vec<String>,
}

/// Payload delivered directly from any runtime device in the account to an
/// account-level IM bot channel (`fleet_bot_deliver` -> `bot_channel_deliver`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BotChannelDeliveryPayload {
    /// One completed mid-turn plain-text process message (subject to WeChat's
    /// 8-message counter and reply-`1` continuation prompt).
    #[serde(rename_all = "camelCase")]
    ProcessSegment {
        #[serde(deserialize_with = "null_default")]
        turn_id: String,
        #[serde(deserialize_with = "null_default")]
        text: String,
    },
    /// Transient runtime status notice (e.g. running >1h).
    #[serde(rename_all = "camelCase")]
    SystemNotice {
        #[serde(deserialize_with = "null_default")]
        turn_id: String,
        #[serde(deserialize_with = "null_default")]
        text: String,
    },
    /// Blocking user interaction prompt (`AskUserQuestion` or tool approval)
    /// pushed live by the executing device.
    #[serde(rename_all = "camelCase")]
    Interaction {
        #[serde(deserialize_with = "null_default")]
        turn_id: String,
        #[serde(deserialize_with = "null_default")]
        session_id: String,
        #[serde(deserialize_with = "null_default")]
        source_device_id: String,
        #[serde(deserialize_with = "null_default")]
        source_device_name: String,
        #[serde(deserialize_with = "null_default")]
        tool_id: String,
        #[serde(deserialize_with = "null_default")]
        tool_name: String,
        #[serde(deserialize_with = "null_default")]
        status: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        input_preview: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_input: Option<serde_json::Value>,
    },
    /// Final result of a bot-initiated turn (always delivered even after
    /// WeChat's 8-message progress limit paused mid-turn updates).
    #[serde(rename_all = "camelCase")]
    FinalResult {
        #[serde(deserialize_with = "null_default")]
        turn_id: String,
        #[serde(deserialize_with = "null_default")]
        session_id: String,
        #[serde(deserialize_with = "null_default")]
        source_device_id: String,
        #[serde(deserialize_with = "null_default")]
        display_text: String,
        #[serde(deserialize_with = "null_default")]
        full_text: String,
        #[serde(default)]
        completed_tool_ids: Vec<String>,
    },
    /// Proactive result from a turn not initiated by the bot (e.g. scheduled
    /// job or desktop session settled on any device in the account).
    #[serde(rename_all = "camelCase")]
    ProactiveResult {
        #[serde(deserialize_with = "null_default")]
        session_id: String,
        #[serde(deserialize_with = "null_default")]
        turn_id: String,
        #[serde(deserialize_with = "null_default")]
        source_device_id: String,
        #[serde(deserialize_with = "null_default")]
        text: String,
    },
}

/// Request for `fleet_bot_deliver` and `bot_channel_deliver`: push a message
/// directly from any runtime device to the account's live channel owner.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotChannelDeliverRequest {
    pub bot_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat_id: Option<String>,
    pub payload: BotChannelDeliveryPayload,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BotChannelDeliverResponse {
    #[serde(deserialize_with = "null_default")]
    pub delivered: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_device_id: Option<String>,
}

/// Request for `bot_channel_run_turn`: submit a bot turn natively on the
/// owning runtime device so it streams completed plain-text segments,
/// interactions, and final results directly back to the account IM channel via
/// `fleet_bot_deliver` without polling.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BotChannelRunTurnRequest {
    #[serde(deserialize_with = "null_default")]
    pub session_id: String,
    #[serde(deserialize_with = "null_default")]
    pub content: String,
    #[serde(deserialize_with = "null_default")]
    pub turn_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_type: Option<String>,
    #[serde(default)]
    pub image_contexts: Vec<serde_json::Value>,
    /// Account-level IM channel to push turn output directly to (`weixin`,
    /// `telegram`, `feishu`).
    #[serde(deserialize_with = "null_default")]
    pub reply_bot_type: String,
    #[serde(deserialize_with = "null_default")]
    pub reply_chat_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BotChannelRunTurnResponse {
    /// `"started"` or `"steered"`.
    #[serde(deserialize_with = "null_default")]
    pub status: String,
    #[serde(deserialize_with = "null_default")]
    pub turn_id: String,
}

fn device_supports_bots_v1(device: &FleetDeviceInput<'_>) -> bool {
    device
        .facts
        .host_capabilities
        .iter()
        .any(|cap| cap == FLEET_BOTS_V1_CAPABILITY)
        || device.partition.is_some_and(|part| part.bots.is_some())
}

fn compare_host_candidates(a: &FleetBotHostCandidate, b: &FleetBotHostCandidate) -> Ordering {
    let online_ready =
        |c: &FleetBotHostCandidate| c.state == FleetDeviceState::Online && c.supports_bots_v1;
    let is_online = |c: &FleetBotHostCandidate| c.state == FleetDeviceState::Online;
    let is_cli = |c: &FleetBotHostCandidate| c.host_kind == FleetHostKind::Cli;

    online_ready(b)
        .cmp(&online_ready(a))
        .then_with(|| is_online(b).cmp(&is_online(a)))
        .then_with(|| is_cli(b).cmp(&is_cli(a)))
        .then_with(|| b.is_client_device.cmp(&a.is_client_device))
        .then_with(|| {
            a.device_name
                .to_lowercase()
                .cmp(&b.device_name.to_lowercase())
        })
        .then_with(|| a.device_id.cmp(&b.device_id))
}

/// Pure Fleet entry projection merging live `FleetDigest::bots` partitions
/// with Account Replica `bots` records into one consistent account view.
pub fn project_fleet_bots(
    revision: u64,
    devices: &[FleetDeviceInput<'_>],
    replica_records: &[FleetBotReplicaRecord],
    account_verbose_override: Option<bool>,
) -> FleetBotsResponse {
    let runtime_devices: Vec<&FleetDeviceInput<'_>> = devices
        .iter()
        .filter(|device| device.facts.host_kind != FleetHostKind::Cloud)
        .collect();

    let devices_by_id: BTreeMap<&str, &FleetDeviceInput<'_>> = runtime_devices
        .iter()
        .map(|device| (device.facts.device_id.as_str(), *device))
        .collect();

    let replica_by_type: BTreeMap<String, &FleetBotReplicaRecord> = replica_records
        .iter()
        .filter(|record| !record.bot_type.trim().is_empty())
        .map(|record| (record.bot_type.to_ascii_lowercase(), record))
        .collect();

    // Collect live bot entries from online devices that publish `FleetDigest::bots`.
    let mut live_by_type: BTreeMap<String, Vec<(&FleetDeviceInput<'_>, &FleetBotChannel)>> =
        BTreeMap::new();
    let mut hosted_by_device: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut legacy_unreported_devices = Vec::new();
    let mut observed_live_verbose: Option<bool> = None;

    for device in &runtime_devices {
        if device.facts.state != FleetDeviceState::Online {
            continue;
        }
        let Some(bots) = device.partition.and_then(|part| part.bots.as_ref()) else {
            legacy_unreported_devices.push(if device.facts.name.is_empty() {
                device.facts.device_id.clone()
            } else {
                device.facts.name.clone()
            });
            continue;
        };
        for channel in bots {
            let bot_type = channel.bot_type.to_ascii_lowercase();
            if bot_type.is_empty() || !channel.is_active_or_bound() {
                continue;
            }
            if observed_live_verbose.is_none() {
                observed_live_verbose = Some(channel.verbose_mode);
            } else if channel.verbose_mode {
                observed_live_verbose = Some(true);
            }
            live_by_type
                .entry(bot_type.clone())
                .or_default()
                .push((*device, channel));
            hosted_by_device
                .entry(device.facts.device_id.clone())
                .or_default()
                .push(bot_type);
        }
    }

    // Count online hosts supporting `fleet_bots_v1` for migration gating.
    let online_v1_hosts: BTreeSet<&str> = runtime_devices
        .iter()
        .filter(|device| {
            device.facts.state == FleetDeviceState::Online && device_supports_bots_v1(device)
        })
        .map(|device| device.facts.device_id.as_str())
        .collect();

    // Ordered set of channel types: canonical first, then any extra live/replica kinds.
    let mut channel_types: Vec<String> = CANONICAL_BOT_TYPES
        .iter()
        .map(|kind| (*kind).to_string())
        .collect();
    for bot_type in live_by_type.keys().chain(replica_by_type.keys()) {
        if !channel_types.iter().any(|existing| existing == bot_type) {
            channel_types.push(bot_type.clone());
        }
    }

    let mut channels = Vec::with_capacity(channel_types.len());
    for bot_type in channel_types {
        let replica = replica_by_type.get(&bot_type).copied();

        if let Some(candidates) = live_by_type.get_mut(&bot_type) {
            candidates.sort_by(|(dev_a, ch_a), (dev_b, ch_b)| {
                let replica_owner = replica
                    .filter(|rec| !rec.unbound)
                    .map(|rec| rec.owner_device_id.as_str());
                let a_is_replica_owner = replica_owner == Some(dev_a.facts.device_id.as_str());
                let b_is_replica_owner = replica_owner == Some(dev_b.facts.device_id.as_str());
                ch_a.state
                    .priority_rank()
                    .cmp(&ch_b.state.priority_rank())
                    .then_with(|| b_is_replica_owner.cmp(&a_is_replica_owner))
                    .then_with(|| ch_b.connected_at.cmp(&ch_a.connected_at))
                    .then_with(|| dev_a.facts.device_id.cmp(&dev_b.facts.device_id))
            });
            let (owner, ch) = candidates[0];
            let owner_supports_bots_v1 = device_supports_bots_v1(owner);
            let other_online_v1_exists = online_v1_hosts
                .iter()
                .any(|id| *id != owner.facts.device_id.as_str());
            let owner_name = if owner.facts.name.is_empty() {
                owner.facts.device_id.clone()
            } else {
                owner.facts.name.clone()
            };
            channels.push(FleetBotChannelView {
                bot_type,
                state: ch.state,
                source: FleetBotSource::Live,
                owner_device_id: Some(owner.facts.device_id.clone()),
                owner_device_name: Some(owner_name),
                owner_host_kind: Some(owner.facts.host_kind),
                owner_online: true,
                owner_is_client_device: owner.facts.is_client_device,
                owner_supports_bots_v1,
                configured: ch.configured,
                paired: ch.paired,
                enabled: ch.enabled,
                listener_running: ch.listener_running,
                login_required: ch.login_required,
                chat_id: ch.chat_id.clone(),
                bot_account_id: ch.bot_account_id.clone(),
                connected_at: ch.connected_at,
                last_error: ch.last_error.clone(),
                last_restore_error: ch.last_restore_error.clone(),
                pairing_code: ch.pairing_code.clone(),
                bot_link: ch.bot_link.clone(),
                bound_device_id: ch.bound_device_id.clone().or_else(|| {
                    ch.bound_session_id
                        .as_ref()
                        .map(|_| owner.facts.device_id.clone())
                }),
                bound_session_id: ch.bound_session_id.clone(),
                can_manage: owner_supports_bots_v1,
                can_migrate: owner_supports_bots_v1 && other_online_v1_exists,
                can_force_unbind: !owner_supports_bots_v1,
            });
            continue;
        }

        if let Some(rec) = replica.filter(|rec| !rec.unbound && !rec.owner_device_id.is_empty()) {
            let owner_device = devices_by_id.get(rec.owner_device_id.as_str()).copied();
            let owner_online =
                owner_device.is_some_and(|dev| dev.facts.state == FleetDeviceState::Online);
            let owner_publishes_live_bots = owner_device
                .is_some_and(|dev| dev.partition.is_some_and(|part| part.bots.is_some()));

            // If the owner is online AND publishes `FleetDigest::bots` yet did
            // not report this channel, live truth supersedes a lagging replica.
            if owner_online && owner_publishes_live_bots {
                channels.push(unconnected_channel(bot_type));
                continue;
            }

            let owner_name = owner_device
                .map(|dev| dev.facts.name.clone())
                .filter(|name| !name.is_empty())
                .or_else(|| {
                    (!rec.owner_device_name.is_empty()).then(|| rec.owner_device_name.clone())
                })
                .unwrap_or_else(|| rec.owner_device_id.clone());
            let owner_supports_bots_v1 = owner_device.is_some_and(device_supports_bots_v1);
            let state = if !owner_online {
                FleetBotState::HostOffline
            } else if !rec.enabled {
                FleetBotState::Stopped
            } else if rec.paired {
                FleetBotState::Listening
            } else {
                FleetBotState::AwaitingPairing
            };
            hosted_by_device
                .entry(rec.owner_device_id.clone())
                .or_default()
                .push(bot_type.clone());
            channels.push(FleetBotChannelView {
                bot_type,
                state,
                source: FleetBotSource::Replica,
                owner_device_id: Some(rec.owner_device_id.clone()),
                owner_device_name: Some(owner_name),
                owner_host_kind: owner_device.map(|dev| dev.facts.host_kind),
                owner_online,
                owner_is_client_device: owner_device.is_some_and(|dev| dev.facts.is_client_device),
                owner_supports_bots_v1,
                configured: true,
                paired: rec.paired,
                enabled: rec.enabled,
                listener_running: owner_online && rec.enabled,
                login_required: false,
                chat_id: rec.chat_id.clone(),
                bot_account_id: rec.bot_account_id.clone(),
                connected_at: rec.connected_at,
                last_error: None,
                last_restore_error: None,
                pairing_code: None,
                bot_link: None,
                bound_device_id: None,
                bound_session_id: None,
                can_manage: owner_online && owner_supports_bots_v1,
                can_migrate: false,
                can_force_unbind: !owner_online || !owner_supports_bots_v1,
            });
            continue;
        }

        channels.push(unconnected_channel(bot_type));
    }

    let mut host_candidates: Vec<FleetBotHostCandidate> = runtime_devices
        .iter()
        .map(|device| {
            let mut hosted = hosted_by_device
                .remove(&device.facts.device_id)
                .unwrap_or_default();
            hosted.sort();
            hosted.dedup();
            FleetBotHostCandidate {
                device_id: device.facts.device_id.clone(),
                device_name: if device.facts.name.is_empty() {
                    device.facts.device_id.clone()
                } else {
                    device.facts.name.clone()
                },
                host_kind: device.facts.host_kind,
                state: device.facts.state,
                is_client_device: device.facts.is_client_device,
                supports_bots_v1: device_supports_bots_v1(device),
                hosted_channels: hosted,
            }
        })
        .collect();
    host_candidates.sort_by(compare_host_candidates);

    let any_connected = channels
        .iter()
        .any(|ch| ch.configured || ch.paired || ch.listener_running || ch.login_required);
    let bot_verbose_mode = account_verbose_override
        .or(observed_live_verbose)
        .unwrap_or(false);

    FleetBotsResponse {
        revision,
        channels,
        host_candidates,
        bot_verbose_mode,
        any_connected,
        legacy_unreported_devices,
    }
}

fn unconnected_channel(bot_type: String) -> FleetBotChannelView {
    FleetBotChannelView {
        bot_type,
        state: FleetBotState::Unconnected,
        source: FleetBotSource::None,
        ..FleetBotChannelView::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fleet::dto::FleetDigest;
    use crate::fleet::policy::FleetDeviceFacts;

    fn facts(
        id: &str,
        name: &str,
        kind: FleetHostKind,
        state: FleetDeviceState,
        is_client: bool,
        supports_v1: bool,
    ) -> FleetDeviceFacts {
        FleetDeviceFacts {
            device_id: id.into(),
            name: name.into(),
            host_kind: kind,
            is_client_device: is_client,
            state,
            host_capabilities: if supports_v1 {
                vec![FLEET_BOTS_V1_CAPABILITY.into()]
            } else {
                Vec::new()
            },
            ..FleetDeviceFacts::default()
        }
    }

    fn digest_with_bots(device_id: &str, bots: Vec<FleetBotChannel>) -> FleetDigest {
        FleetDigest {
            device_id: device_id.into(),
            bots: Some(bots),
            ..FleetDigest::default()
        }
    }

    fn listening_bot(bot_type: &str, chat_id: &str) -> FleetBotChannel {
        FleetBotChannel {
            bot_type: bot_type.into(),
            state: FleetBotState::Listening,
            configured: true,
            paired: true,
            enabled: true,
            listener_running: true,
            chat_id: Some(chat_id.into()),
            connected_at: Some(100),
            ..FleetBotChannel::default()
        }
    }

    #[test]
    fn projects_multiple_channels_across_same_and_different_devices() {
        let ubuntu_facts = facts(
            "ubuntu",
            "Ubuntu",
            FleetHostKind::Cli,
            FleetDeviceState::Online,
            false,
            true,
        );
        let mac_facts = facts(
            "mac",
            "MacBookPro",
            FleetHostKind::Desktop,
            FleetDeviceState::Online,
            true,
            true,
        );
        let cloud_facts = facts(
            "cloud-1",
            "OpenBitFun",
            FleetHostKind::Cloud,
            FleetDeviceState::Online,
            false,
            false,
        );

        let ubuntu_digest = digest_with_bots(
            "ubuntu",
            vec![
                listening_bot("weixin", "wx-peer-1"),
                listening_bot("feishu", "fs-chat-1"),
            ],
        );
        let mac_digest = digest_with_bots("mac", vec![listening_bot("telegram", "12345")]);

        let devices = vec![
            FleetDeviceInput {
                facts: &ubuntu_facts,
                partition: Some(&ubuntu_digest),
                changed_revision: 1,
            },
            FleetDeviceInput {
                facts: &mac_facts,
                partition: Some(&mac_digest),
                changed_revision: 1,
            },
            FleetDeviceInput {
                facts: &cloud_facts,
                partition: None,
                changed_revision: 1,
            },
        ];

        let view = project_fleet_bots(7, &devices, &[], None);
        assert!(view.any_connected);
        assert_eq!(view.channels.len(), 3);

        let tg = view
            .channels
            .iter()
            .find(|c| c.bot_type == "telegram")
            .unwrap();
        assert_eq!(tg.owner_device_id.as_deref(), Some("mac"));
        assert_eq!(tg.state, FleetBotState::Listening);
        assert!(tg.can_manage);
        assert!(tg.can_migrate);
        assert!(!tg.can_force_unbind);

        let fs = view
            .channels
            .iter()
            .find(|c| c.bot_type == "feishu")
            .unwrap();
        assert_eq!(fs.owner_device_id.as_deref(), Some("ubuntu"));
        assert_eq!(fs.state, FleetBotState::Listening);

        let wx = view
            .channels
            .iter()
            .find(|c| c.bot_type == "weixin")
            .unwrap();
        assert_eq!(wx.owner_device_id.as_deref(), Some("ubuntu"));
        assert_eq!(wx.state, FleetBotState::Listening);
        assert!(wx.can_migrate);

        // Cloud node is excluded; online CLI server ranks ahead of Desktop.
        assert_eq!(view.host_candidates.len(), 2);
        assert_eq!(view.host_candidates[0].device_id, "ubuntu");
        assert_eq!(
            view.host_candidates[0].hosted_channels,
            vec!["feishu", "weixin"]
        );
        assert_eq!(view.host_candidates[1].device_id, "mac");
        assert_eq!(view.host_candidates[1].hosted_channels, vec!["telegram"]);
    }

    #[test]
    fn offline_owner_falls_back_to_replica_with_force_unbind() {
        let ubuntu_facts = facts(
            "ubuntu",
            "Ubuntu",
            FleetHostKind::Cli,
            FleetDeviceState::Offline,
            false,
            true,
        );
        let mac_facts = facts(
            "mac",
            "MacBookPro",
            FleetHostKind::Desktop,
            FleetDeviceState::Online,
            true,
            true,
        );
        let mac_digest = digest_with_bots("mac", vec![]);

        let devices = vec![
            FleetDeviceInput {
                facts: &ubuntu_facts,
                partition: None,
                changed_revision: 1,
            },
            FleetDeviceInput {
                facts: &mac_facts,
                partition: Some(&mac_digest),
                changed_revision: 2,
            },
        ];
        let replica = vec![FleetBotReplicaRecord {
            bot_type: "weixin".into(),
            owner_device_id: "ubuntu".into(),
            owner_device_name: "Ubuntu".into(),
            enabled: true,
            paired: true,
            chat_id: Some("wx-1".into()),
            connected_at: Some(99),
            ..FleetBotReplicaRecord::default()
        }];

        let view = project_fleet_bots(2, &devices, &replica, Some(true));
        let wx = view
            .channels
            .iter()
            .find(|c| c.bot_type == "weixin")
            .unwrap();
        assert_eq!(wx.state, FleetBotState::HostOffline);
        assert_eq!(wx.source, FleetBotSource::Replica);
        assert_eq!(wx.owner_device_name.as_deref(), Some("Ubuntu"));
        assert!(!wx.owner_online);
        assert!(!wx.can_manage);
        assert!(!wx.can_migrate);
        assert!(wx.can_force_unbind);
        assert!(view.bot_verbose_mode);
    }

    #[test]
    fn online_owner_live_unbind_supersedes_stale_replica_record() {
        let ubuntu_facts = facts(
            "ubuntu",
            "Ubuntu",
            FleetHostKind::Cli,
            FleetDeviceState::Online,
            false,
            true,
        );
        let ubuntu_digest = digest_with_bots("ubuntu", vec![]);
        let devices = vec![FleetDeviceInput {
            facts: &ubuntu_facts,
            partition: Some(&ubuntu_digest),
            changed_revision: 3,
        }];
        let stale_replica = vec![FleetBotReplicaRecord {
            bot_type: "weixin".into(),
            owner_device_id: "ubuntu".into(),
            owner_device_name: "Ubuntu".into(),
            enabled: true,
            paired: true,
            ..FleetBotReplicaRecord::default()
        }];

        let view = project_fleet_bots(3, &devices, &stale_replica, None);
        let wx = view
            .channels
            .iter()
            .find(|c| c.bot_type == "weixin")
            .unwrap();
        assert_eq!(wx.state, FleetBotState::Unconnected);
        assert_eq!(wx.source, FleetBotSource::None);
        assert!(!view.any_connected);
    }

    #[test]
    fn older_online_host_without_bots_digest_still_shows_from_replica() {
        let ubuntu_facts = facts(
            "ubuntu",
            "Ubuntu",
            FleetHostKind::Cli,
            FleetDeviceState::Online,
            false,
            false,
        );
        let ubuntu_digest = FleetDigest {
            device_id: "ubuntu".into(),
            bots: None,
            ..FleetDigest::default()
        };
        let devices = vec![FleetDeviceInput {
            facts: &ubuntu_facts,
            partition: Some(&ubuntu_digest),
            changed_revision: 1,
        }];
        let replica = vec![FleetBotReplicaRecord {
            bot_type: "weixin".into(),
            owner_device_id: "ubuntu".into(),
            owner_device_name: "Ubuntu".into(),
            enabled: true,
            paired: true,
            ..FleetBotReplicaRecord::default()
        }];

        let view = project_fleet_bots(1, &devices, &replica, None);
        let wx = view
            .channels
            .iter()
            .find(|c| c.bot_type == "weixin")
            .unwrap();
        assert_eq!(wx.source, FleetBotSource::Replica);
        assert_eq!(wx.state, FleetBotState::Listening);
        assert!(wx.owner_online);
        assert!(!wx.owner_supports_bots_v1);
        assert!(!wx.can_manage);
        assert!(wx.can_force_unbind);
        assert_eq!(view.legacy_unreported_devices, vec!["Ubuntu"]);
    }

    #[test]
    fn wire_shapes_tolerate_missing_and_unknown_fields() {
        let channel: FleetBotChannel = serde_json::from_str(
            r#"{"botType":"weixin","state":"future_state","futureField":123,"configured":null}"#,
        )
        .unwrap();
        assert_eq!(channel.bot_type, "weixin");
        assert_eq!(channel.state, FleetBotState::Unknown);
        assert!(!channel.configured);
    }
}

//! What a runtime host plugs into the fleet layer.
//!
//! Desktop and CLI hosts run the same fleet layer; this module is the glue
//! they share, so a host only provides its [`FleetBackend`] (local digest
//! and dispatcher), its account directory, and its links:
//!
//! - [`FleetHost`]: the fleet of one signed-in account on this host. It owns
//!   the index, the router, the replication driver and the event mux, and
//!   answers every `fleet_*` verb a host dispatcher receives
//!   ([`FleetHost::dispatch`]). It is started when the host's mesh listener
//!   starts for an account and shut down when it stops.
//! - [`LinksPeerTransport`]: [`FleetPeerTransport`] over the host's
//!   [`PeerLinks`] (index links, plain calls with the owner's errors
//!   unchanged) and a [`FleetPresenceSource`].
//! - [`LinkPresence`]: presence from the host's Link node (who is on the
//!   device network, and how it is reached) merged with the account
//!   directory (names, host kinds, versions, relay-only hosts).
//! - [`LinkPeerConnector`]: [`PeerConnector`] over a Link node and the
//!   host's [`MeshAuthority`], for hosts without a mesh runtime of their own
//!   (the CLI).
//!
//! The `fleet_ui_bundle` choice ([`choose_ui_bundle`]) also lives here: the
//! newest web UI among the online fleet hosts a browser can run against this
//! entry, with every holder of that bundle for the server's pool.

use std::collections::{HashMap, HashSet};
use std::net::{Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures::StreamExt;
use openbitfun_link::session::Link;
use openbitfun_link::{MeshPeer, MeshRoute};
use openbitfun_product_domains::fleet::*;
use openbitfun_product_domains::remote_surface::FleetEntity;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use super::attention::FleetAttention;
use super::index::FleetIndex;
use super::mux::{serve_replay, FleetClientKey, FleetMux};
use super::router::{FleetBackend, FleetRouter};
use super::sync::{
    FleetPeerLinkInfo, FleetPeerPresence, FleetPeerSignal, FleetPeerSubscription,
    FleetPeerTransport, FleetSync, FleetSyncConfig,
};
use super::views::FleetViews;
use super::{FleetCallError, FleetFuture};
use crate::authority::{MeshAuthority, MeshIo};
use crate::client::links::{ConnectFuture, LinkState, LinkStateSnapshot, PeerConnector, PeerLinks};
use crate::client::{MeshConnectOptions, MeshConnector, MeshDialer, MeshOpenFuture, MeshTarget};
use crate::events::EventHub;

/// Every `fleet_*` verb a host dispatcher hands to [`FleetHost::dispatch`].
pub const FLEET_HOST_COMMANDS: &[&str] = &[
    FLEET_UPDATE_PEER,
    FLEET_APPLY_UPDATE,
    FLEET_CHECK_PEER_UPDATE,
    FLEET_CHECK_UPDATE,
    "fleet_attention",
    "fleet_attention_mark_read",
    "fleet_blob_get",
    "fleet_blob_holders",
    "fleet_bot_deliver",
    "fleet_bot_force_unbind",
    "fleet_bot_migrate",
    "fleet_bot_set_verbose",
    "fleet_bots",
    "fleet_call",
    "fleet_device_detail",
    "fleet_digest",
    "fleet_events",
    "fleet_models",
    "fleet_navigator",
    "fleet_prompts",
    "fleet_recent_sessions",
    "fleet_replay",
    "fleet_replica_digest",
    "fleet_replica_list",
    "fleet_replica_pull",
    "fleet_replica_push",
    "fleet_subscribe",
    "fleet_ui_bundle",
];

/// The owner verbs (`fleet_v1`): same-account host verbs another runtime
/// host calls on the mesh listener (`ObpBackend::is_account_device_host_verb`).
pub const FLEET_OWNER_VERBS: &[&str] = &[
    FLEET_APPLY_UPDATE,
    FLEET_CHECK_UPDATE,
    "fleet_digest",
    "fleet_replay",
    // The account replica (`fleet::replica`, `account_replica_v1`).
    "fleet_blob_get",
    "fleet_blob_holders",
    "fleet_replica_digest",
    "fleet_replica_list",
    "fleet_replica_pull",
    "fleet_replica_push",
];

/// The error prefix while a host has no fleet (signed out, device network
/// off, or still starting). A host keeps answering its own commands then:
/// the desktop runs a local-only fleet ([`FleetHost::start_local`]) and a
/// host without any answers `fleet_call` through
/// [`fleet_call_without_fleet`]; only verbs that need other devices (the
/// owner verbs, the account replica) answer with this prefix.
pub const FLEET_UNAVAILABLE: &str = "fleet_unavailable";

/// Whether `command` is a fleet verb [`FleetHost::dispatch`] answers.
pub fn is_fleet_host_command(command: &str) -> bool {
    FLEET_HOST_COMMANDS.contains(&command)
}

/// Whether `command` is an owner verb (`fleet_digest`, `fleet_replay`).
pub fn is_fleet_owner_verb(command: &str) -> bool {
    FLEET_OWNER_VERBS.contains(&command)
}

/// The answer of a host without a running fleet.
pub fn fleet_unavailable(command: &str) -> String {
    format!(
        "{FLEET_UNAVAILABLE}: command '{command}' needs this device signed in to an account with its device network running"
    )
}

/// The longest `fleet_events` long poll.
const MAX_EVENTS_WAIT: Duration = Duration::from_secs(25);
/// How long `fleet_ui_bundle` waits for each peer's manifest.
const UI_BUNDLE_PEER_TIMEOUT: Duration = Duration::from_secs(5);
/// Peers asked for their manifest by one `fleet_ui_bundle`.
const UI_BUNDLE_MAX_PEERS: usize = 8;
/// How long a directory read is reused for presence.
const DIRECTORY_TTL: Duration = Duration::from_secs(60);
/// Upper bound on waiting for the account directory during presence discovery
/// so slow or retrying directory HTTP calls never stall Link peer connections.
const DIRECTORY_TIMEOUT: Duration = Duration::from_secs(5);
/// How long opening a Link stream to a peer may take.
const LINK_OPEN_TIMEOUT: Duration = Duration::from_secs(15);

fn request_of<T: DeserializeOwned + Default>(args: &Value) -> Result<T, String> {
    match args.get("request") {
        None | Some(Value::Null) => Ok(T::default()),
        Some(request) => serde_json::from_value(request.clone())
            .map_err(|error| format!("invalid fleet request: {error}")),
    }
}

fn to_value<T: serde::Serialize>(value: T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|error| error.to_string())
}

/// Runs a `fleet_call` aimed at this host exactly as a plain `call` from
/// another device of the account would run: the `account-device` allowlist
/// (a forbidden command is `-32003`, `data.kind = "forbidden"`), then the
/// host's dispatcher (a failure is `-32000`, `data.kind` `unsupported` or
/// `command`). The local and the forwarded path answer alike.
///
/// Only `Owner` and `AccountDevice` callers may reach `fleet_call` (enforced
/// by [`crate::server::check_command`] and [`FleetRouter::fleet_call_for_scope`]);
/// `Scope::CloudAgent` is never admitted here.
pub async fn dispatch_as_account_device(
    backend: &dyn crate::server::ObpBackend,
    device_id: &str,
    command: String,
    args: Value,
) -> Result<Value, FleetCallError> {
    let scope = crate::server::Scope::AccountDevice {
        device_id: device_id.to_string(),
    };
    let host_verb = |name: &str| backend.is_account_device_host_verb(name);
    crate::server::check_command_rpc(&scope, &command, &host_verb).map_err(FleetCallError::from)?;
    let args = if args.is_null() {
        Value::Object(Default::default())
    } else {
        args
    };
    backend
        .dispatch(command.clone(), args)
        .await
        .map_err(|message| {
            let unsupported = backend.is_unsupported_error(&message);
            crate::server::command_error(&command, message, unsupported).into()
        })
}

/// What a host without a running fleet knows about owners: only itself, so
/// every id resolves here and every other device is unknown.
struct SelfOnlyIndex<'a>(&'a str);

impl FleetOwnerIndex for SelfOnlyIndex<'_> {
    fn device_state(&self, device_id: &str) -> Option<FleetDeviceState> {
        (device_id == self.0).then_some(FleetDeviceState::Online)
    }

    fn owners(&self, _entity: FleetEntity, _id: &str) -> Vec<String> {
        vec![self.0.to_string()]
    }

    fn may_hold_unlisted(&self, device_id: &str, _entity: FleetEntity) -> bool {
        device_id == self.0
    }
}

/// `fleet_call` on a host whose fleet is not running (signed out, device
/// network off, still starting, or failed). A runtime's own commands never
/// depend on its device network: a call aimed at this host (`target` is
/// `self_device_id`, or absent where the entry resolves to itself) runs
/// through [`dispatch_as_account_device`] exactly as with the fleet on. A
/// call aimed at another device is refused as
/// `fleet_device_offline: <id> (device_network_off)`; the routing refusals
/// (`fleet_nested_call`, `fleet_target_required`) are the fleet's own.
pub async fn fleet_call_without_fleet(
    backend: &dyn crate::server::ObpBackend,
    self_device_id: &str,
    args: &Value,
) -> Result<Value, FleetCallError> {
    let request: FleetCallRequest = request_of(args).map_err(FleetCallError::command)?;
    let verdict = fleet_call_verdict(self_device_id, &request, &SelfOnlyIndex(self_device_id));
    let elsewhere = request
        .target
        .as_deref()
        .filter(|target| !target.is_empty() && *target != self_device_id)
        .map(str::to_string);
    match verdict {
        FleetCallVerdict::Local => {
            dispatch_as_account_device(backend, self_device_id, request.command, request.args).await
        }
        FleetCallVerdict::Forward { target } => Err(super::router::device_network_off(
            elsewhere.unwrap_or(target),
        )),
        FleetCallVerdict::Refuse(refusal) => match (elsewhere, &refusal) {
            (Some(target), FleetCallRefusal::DeviceOffline { .. })
            | (Some(target), FleetCallRefusal::DeviceOutdated { .. })
            | (Some(target), FleetCallRefusal::OwnerMismatch { .. }) => {
                Err(super::router::device_network_off(target))
            }
            _ => Err(FleetCallError::refusal(refusal.prefix(), refusal.message())),
        },
    }
}

// ---------------------------------------------------------------------------
// A local-only fleet (device network off)
// ---------------------------------------------------------------------------

/// Presence while the device network is off: no other device.
struct NoPeerPresence;

impl FleetPresenceSource for NoPeerPresence {
    fn presence(&self) -> FleetFuture<'_, Vec<FleetPeerPresence>> {
        Box::pin(async { Vec::new() })
    }
}

/// Links while the device network is off: every dial is refused.
struct NoPeerConnector;

impl PeerConnector for NoPeerConnector {
    fn connect(&self, device_id: String, _options: MeshConnectOptions) -> ConnectFuture {
        Box::pin(async move {
            Err(format!(
                "{FLEET_UNAVAILABLE}: {device_id} cannot be reached while this device's network is off"
            ))
        })
    }

    fn route(&self, _device_id: &str) -> Option<(String, Option<f64>)> {
        None
    }
}

/// The mux's authority while the device network is off: names this device
/// (the origin of its events) and pairs with nobody.
struct LocalOnlyAuthority(String);

impl MeshAuthority for LocalOnlyAuthority {
    fn local_device_id(&self) -> Option<String> {
        Some(self.0.clone())
    }

    fn pair_key<'a>(&'a self, device_id: &'a str) -> crate::authority::PairKeyFuture<'a> {
        Box::pin(async move {
            Err(format!(
                "{FLEET_UNAVAILABLE}: {device_id} cannot be paired while this device's network is off"
            ))
        })
    }
}

// ---------------------------------------------------------------------------
// Presence
// ---------------------------------------------------------------------------

/// The other devices of the account as the host sees them now.
pub trait FleetPresenceSource: Send + Sync + 'static {
    fn presence(&self) -> FleetFuture<'_, Vec<FleetPeerPresence>>;
    /// Presence and whether this particular read can prove that a missing
    /// account member was removed. Cached rows can name devices but cannot prune.
    fn presence_snapshot(&self) -> FleetFuture<'_, (Vec<FleetPeerPresence>, bool)> {
        Box::pin(async move { (self.presence().await, false) })
    }
    /// This host's own display name from the account directory (alias first,
    /// else reported name), if the last [`Self::presence`] read one.
    fn self_display_name(&self) -> Option<String> {
        None
    }
    /// Drops any cached directory snapshot so the next [`Self::presence`]
    /// reads fresh names and membership from the account directory.
    fn invalidate_directory(&self) {}
}

/// Drops from the index the devices that left the account: after a
/// presence read that listed every device, any indexed device it does not
/// name (other than this host) is removed. A device that is only offline or
/// unreachable stays listed (stale), since the directory still names it.
struct DepartedDevices {
    inner: Arc<dyn FleetPresenceSource>,
    index: Arc<FleetIndex>,
}

impl FleetPresenceSource for DepartedDevices {
    fn presence(&self) -> FleetFuture<'_, Vec<FleetPeerPresence>> {
        Box::pin(async move {
            let (presence, authoritative) = self.inner.presence_snapshot().await;
            if authoritative {
                let listed: std::collections::BTreeSet<&str> = presence
                    .iter()
                    .map(|peer| peer.device_id.as_str())
                    .collect();
                for device_id in self.index.device_ids() {
                    if device_id != self.index.self_device_id()
                        && !listed.contains(device_id.as_str())
                        && self.index.remove_device(&device_id)
                    {
                        log::info!(
                            "Fleet dropped a device that left the account: device={device_id}"
                        );
                    }
                }
            }
            presence
        })
    }

    fn self_display_name(&self) -> Option<String> {
        self.inner.self_display_name()
    }

    fn invalidate_directory(&self) {
        self.inner.invalidate_directory();
    }
}

/// One device row of the account directory.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FleetDirectoryDevice {
    pub device_id: String,
    /// Alias first, else the reported name.
    pub name: String,
    /// `desktop`, `cli`, `mobile`, `watch`, `cloud_agent`; `None` for a row
    /// that predates kind reporting (a desktop).
    pub kind: Option<String>,
    /// The legacy relay socket is up (hosts on Link do not keep one).
    pub online: bool,
    pub version: Option<String>,
    pub last_seen_ms: Option<u64>,
}

/// The account directory of the signed-in account.
pub trait FleetDirectory: Send + Sync + 'static {
    fn devices(&self) -> FleetFuture<'_, Result<Vec<FleetDirectoryDevice>, String>>;
}

fn host_kind_of(kind: Option<&str>) -> Option<FleetHostKind> {
    match kind {
        None | Some("desktop") => Some(FleetHostKind::Desktop),
        Some("cli") => Some(FleetHostKind::Cli),
        // Controllers (phones, watches) are not runtime hosts this layer
        // dials; the cloud agent is listed from its own row (see
        // `merge_presence_with`), never as a device-network peer.
        _ => None,
    }
}

fn is_cloud_row(row: &FleetDirectoryDevice) -> bool {
    row.kind.as_deref() == Some(openbitfun_product_domains::superagent::CLOUD_AGENT_DIRECTORY_KIND)
        && crate::client::cloud::is_cloud_device_id(&row.device_id)
}

fn route_of(peer: &MeshPeer) -> Option<FleetDeviceRoute> {
    let kind = peer
        .route
        .map(|route: MeshRoute| {
            serde_json::to_value(route)
                .ok()
                .and_then(|value| serde_json::from_value::<FleetRouteKind>(value).ok())
                .unwrap_or_default()
        })
        .unwrap_or_default();
    Some(FleetDeviceRoute {
        kind,
        latency_ms: peer
            .latency_ms
            .filter(|latency| latency.is_finite() && *latency >= 0.0)
            .map(|latency| latency.round().min(u32::MAX as f64) as u32),
        relay_via: peer.relay_via.clone(),
    })
}

/// The presence of every other runtime host of the account: devices on the
/// device network (reached over OBP), directory hosts that are only on the
/// legacy relay (`mesh: false`, shown `update_required`), and directory
/// hosts that are offline. `directory` is `None` when it could not be read;
/// the device network alone is then the truth.
pub fn merge_presence(
    self_id: &str,
    peers: &[MeshPeer],
    directory: Option<&[FleetDirectoryDevice]>,
    now_ms: u64,
) -> Vec<FleetPeerPresence> {
    merge_presence_with(self_id, peers, directory, now_ms, false)
}

/// [`merge_presence`], plus the account's cloud node from its directory row
/// (kind `cloud_agent`): online and dialed when this host has a cloud
/// dialer (`dials_cloud_node`, [`crate::client::cloud::WithCloudNode`]),
/// otherwise listed `unknown` with `cloud_connector_unavailable` and never
/// dialed. The node is not on the device network, so a Link peer that
/// claims its id is ignored.
pub fn merge_presence_with(
    self_id: &str,
    peers: &[MeshPeer],
    directory: Option<&[FleetDirectoryDevice]>,
    now_ms: u64,
    dials_cloud_node: bool,
) -> Vec<FleetPeerPresence> {
    let mut presence = merge_device_presence(self_id, peers, directory, now_ms);
    for row in directory.unwrap_or_default() {
        if !is_cloud_row(row) || row.device_id == self_id {
            continue;
        }
        presence.retain(|peer| peer.device_id != row.device_id);
        presence.push(FleetPeerPresence {
            device_id: row.device_id.clone(),
            name: openbitfun_product_domains::superagent::cloud_node_display_name(&row.name)
                .to_string(),
            host_kind: FleetHostKind::Cloud,
            // Always on the account server; whether it answers is the link's.
            online: true,
            mesh: true,
            route: None,
            version: row.version.clone(),
            as_of_ms: now_ms,
            unsupported: (!dials_cloud_node)
                .then(|| crate::client::cloud::CLOUD_CONNECTOR_UNAVAILABLE.to_string()),
        });
    }
    presence
}

fn merge_device_presence(
    self_id: &str,
    peers: &[MeshPeer],
    directory: Option<&[FleetDirectoryDevice]>,
    now_ms: u64,
) -> Vec<FleetPeerPresence> {
    let rows: HashMap<&str, &FleetDirectoryDevice> = directory
        .unwrap_or_default()
        .iter()
        .map(|row| (row.device_id.as_str(), row))
        .collect();
    let mut seen = std::collections::BTreeSet::new();
    let mut presence = Vec::new();
    for peer in peers {
        let id = peer.hostname.as_str();
        if id == self_id
            || peer.role.is_controller()
            || !openbitfun_link::handshake::valid_device_id(id)
            || !seen.insert(id.to_string())
        {
            continue;
        }
        let row = rows.get(id).copied();
        let Some(host_kind) = host_kind_of(row.and_then(|row| row.kind.as_deref())) else {
            continue;
        };
        presence.push(FleetPeerPresence {
            device_id: id.to_string(),
            name: row
                .map(|row| row.name.clone())
                .filter(|name| !name.trim().is_empty())
                .or_else(|| peer.display_name.clone())
                .unwrap_or_else(|| id.to_string()),
            host_kind,
            online: true,
            mesh: true,
            route: route_of(peer),
            version: row.and_then(|row| row.version.clone()),
            as_of_ms: now_ms,
            unsupported: None,
        });
    }
    for row in directory.unwrap_or_default() {
        let id = row.device_id.as_str();
        if id == self_id || seen.contains(id) || !openbitfun_link::handshake::valid_device_id(id) {
            continue;
        }
        let Some(host_kind) = host_kind_of(row.kind.as_deref()) else {
            continue;
        };
        seen.insert(id.to_string());
        presence.push(FleetPeerPresence {
            device_id: id.to_string(),
            name: if row.name.trim().is_empty() {
                id.to_string()
            } else {
                row.name.clone()
            },
            host_kind,
            // On the legacy relay only: a host older than the device
            // network (update required). Otherwise it is simply offline.
            online: row.online,
            mesh: !row.online,
            route: None,
            version: row.version.clone(),
            as_of_ms: row.last_seen_ms.unwrap_or(now_ms),
            unsupported: None,
        });
    }
    presence
}

#[derive(Default)]
struct CachedDirectory {
    rows: Option<Vec<FleetDirectoryDevice>>,
    checked_at: Option<Instant>,
    generation: u64,
}

/// Presence from a Link node and the account directory.
pub struct LinkPresence {
    link: Arc<Link>,
    self_id: String,
    directory: Arc<dyn FleetDirectory>,
    /// The host's links can reach the account's cloud node.
    dials_cloud_node: bool,
    directory_timeout: Duration,
    cache: Mutex<CachedDirectory>,
    refresh: tokio::sync::Mutex<()>,
    /// This host's own display name from the latest successful directory read.
    self_name: Mutex<Option<String>>,
}

impl LinkPresence {
    pub fn new(link: Arc<Link>, self_id: String, directory: Arc<dyn FleetDirectory>) -> Arc<Self> {
        Self::with_cloud_node(link, self_id, directory, false)
    }

    /// Presence for a host whose links dial the account's cloud node
    /// (`dials_cloud_node`) or list it unknown (see [`merge_presence_with`]).
    pub fn with_cloud_node(
        link: Arc<Link>,
        self_id: String,
        directory: Arc<dyn FleetDirectory>,
        dials_cloud_node: bool,
    ) -> Arc<Self> {
        Arc::new(Self {
            link,
            self_id,
            directory,
            dials_cloud_node,
            directory_timeout: DIRECTORY_TIMEOUT,
            cache: Mutex::default(),
            self_name: Mutex::new(None),
            refresh: tokio::sync::Mutex::new(()),
        })
    }

    #[cfg(test)]
    pub(crate) fn with_directory_timeout(
        link: Arc<Link>,
        self_id: String,
        directory: Arc<dyn FleetDirectory>,
        directory_timeout: Duration,
    ) -> Arc<Self> {
        Arc::new(Self {
            link,
            self_id,
            directory,
            dials_cloud_node: false,
            directory_timeout,
            cache: Mutex::default(),
            self_name: Mutex::new(None),
            refresh: tokio::sync::Mutex::new(()),
        })
    }

    async fn directory(&self) -> (Option<Vec<FleetDirectoryDevice>>, bool) {
        let _refresh = self.refresh.lock().await;
        let generation = {
            let cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
            if cache
                .checked_at
                .is_some_and(|at| at.elapsed() < DIRECTORY_TTL)
            {
                return (cache.rows.clone(), false);
            }
            cache.generation
        };
        match tokio::time::timeout(self.directory_timeout, self.directory.devices()).await {
            Ok(Ok(rows)) => {
                let mut cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
                if cache.generation == generation {
                    cache.rows = Some(rows.clone());
                    cache.checked_at = Some(Instant::now());
                    return (Some(rows), true);
                }
                // An invalidation arrived while reading. The queued refresh
                // will observe the new membership; this response cannot prune.
            }
            Ok(Err(error)) => log::debug!("Fleet account directory unavailable: {error}"),
            Err(_) => log::debug!(
                "Fleet account directory timed out after {:?}",
                self.directory_timeout
            ),
        }
        (
            self.cache
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .rows
                .clone(),
            false,
        )
    }
}

impl FleetPresenceSource for LinkPresence {
    fn presence(&self) -> FleetFuture<'_, Vec<FleetPeerPresence>> {
        Box::pin(async move { self.presence_snapshot().await.0 })
    }

    fn presence_snapshot(&self) -> FleetFuture<'_, (Vec<FleetPeerPresence>, bool)> {
        Box::pin(async move {
            let (directory, authoritative) = self.directory().await;
            // Read Link status after the directory call completes so any peers
            // discovered while the HTTP request was in flight are visible now.
            let status = self.link.status();
            if let Some(rows) = directory.as_deref() {
                let own_name = rows
                    .iter()
                    .find(|row| row.device_id == self.self_id)
                    .map(|row| row.name.trim().to_string())
                    .filter(|name| !name.is_empty());
                *self.self_name.lock().unwrap_or_else(|p| p.into_inner()) = own_name;
            }
            let rows = merge_presence_with(
                &self.self_id,
                &status.peers,
                directory.as_deref(),
                crate::now_ms(),
                self.dials_cloud_node,
            );
            (rows, authoritative)
        })
    }

    fn self_display_name(&self) -> Option<String> {
        self.self_name
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    fn invalidate_directory(&self) {
        let mut cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
        cache.checked_at = None;
        cache.generation = cache.generation.wrapping_add(1);
    }
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

/// [`FleetPeerTransport`] over the host's [`PeerLinks`].
pub struct LinksPeerTransport {
    links: Arc<PeerLinks>,
    presence: Arc<dyn FleetPresenceSource>,
    /// The newest subscription per device: an older pump that ends after a
    /// re-subscription must not release the new subscription's link.
    generations: Arc<Mutex<HashMap<String, u64>>>,
}

impl LinksPeerTransport {
    pub fn new(links: Arc<PeerLinks>, presence: Arc<dyn FleetPresenceSource>) -> Arc<Self> {
        Arc::new(Self {
            links,
            presence,
            generations: Arc::default(),
        })
    }
}

fn link_info(
    hello: &Value,
    capabilities: Vec<String>,
    host_capabilities: Vec<String>,
) -> FleetPeerLinkInfo {
    FleetPeerLinkInfo {
        instance_id: hello["backend"]["instanceId"].as_str().map(str::to_string),
        capabilities,
        host_capabilities,
        version: hello["backend"]["version"].as_str().map(str::to_string),
        platform: hello["backend"]["platform"]
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string),
    }
}

async fn read_peer_link_info(links: &PeerLinks, device_id: &str) -> Option<FleetPeerLinkInfo> {
    let info = links.info_of(device_id).await?;
    let hello = links.hello_of(device_id).await.unwrap_or_default();
    Some(link_info(&hello, info.capabilities, info.host_capabilities))
}

/// Forwards events and link-lifecycle transitions of the index link to
/// `device_id` until the subscriber goes away or the link closes. When
/// `PeerLinks` drops and reconnects in place, emits `Disconnected` followed by
/// `Reconnected` with fresh `hello` metadata so `FleetSync` restores `Online`
/// immediately instead of waiting for the 5-minute anti-entropy timer.
async fn pump_index_events(
    links: Arc<PeerLinks>,
    device_id: String,
    tx: mpsc::UnboundedSender<FleetPeerSignal>,
    generations: Arc<Mutex<HashMap<String, u64>>>,
    generation: u64,
    mut state_rx: Option<tokio::sync::watch::Receiver<LinkStateSnapshot>>,
) {
    let mut cursor: Option<u64> = None;
    let mut instance: Option<String> = None;
    let (mut last_state, mut last_generation) = state_rx
        .as_ref()
        .map(|rx| {
            let snap = rx.borrow();
            (snap.state.clone(), snap.generation)
        })
        .unwrap_or((LinkState::Connected, 0));
    loop {
        if tx.is_closed() {
            break;
        }
        enum Wake {
            Batch(Result<crate::client::links::PeerEventsBatch, String>),
            StateChanged(bool),
        }
        let wake = tokio::select! {
            batch = links.events(&device_id, cursor, instance.as_deref(), MAX_EVENTS_WAIT) => {
                Wake::Batch(batch)
            }
            changed = async {
                match state_rx.as_mut() {
                    Some(rx) => rx.changed().await.is_ok(),
                    None => std::future::pending().await,
                }
            } => Wake::StateChanged(changed),
        };
        match wake {
            Wake::StateChanged(false) => {
                let _ = tx.send(FleetPeerSignal::Closed {
                    reason: "the link to the device closed".to_string(),
                });
                break;
            }
            Wake::StateChanged(true) => {
                let Some(snapshot) = state_rx.as_mut().map(|rx| rx.borrow_and_update().clone())
                else {
                    continue;
                };
                match snapshot.state {
                    LinkState::Closed => {
                        let _ = tx.send(FleetPeerSignal::Closed {
                            reason: snapshot
                                .error
                                .unwrap_or_else(|| "the link to the device closed".to_string()),
                        });
                        break;
                    }
                    LinkState::Reconnecting => {
                        if last_state != LinkState::Reconnecting {
                            let reason = snapshot.error.unwrap_or_else(|| {
                                format!(
                                    "peer_reconnecting: the mesh connection to device {device_id} dropped; reconnecting"
                                )
                            });
                            if tx.send(FleetPeerSignal::Disconnected { reason }).is_err() {
                                break;
                            }
                        }
                    }
                    LinkState::Connected => {
                        if snapshot.generation != last_generation
                            || last_state != LinkState::Connected
                        {
                            if let Some(link) = read_peer_link_info(&links, &device_id).await {
                                if tx.send(FleetPeerSignal::Reconnected { link }).is_err() {
                                    break;
                                }
                            }
                        }
                    }
                }
                last_state = snapshot.state;
                last_generation = snapshot.generation;
            }
            Wake::Batch(Err(error)) => {
                let _ = tx.send(FleetPeerSignal::Closed { reason: error });
                break;
            }
            Wake::Batch(Ok(batch)) => {
                if batch.instance_id.is_some() {
                    instance = batch.instance_id.clone();
                }
                let mut closed = false;
                for event in batch.events {
                    if let Some(seq) = event["seq"].as_u64() {
                        cursor = Some(seq);
                    }
                    let name = event["event"].as_str().unwrap_or_default().to_string();
                    let payload = event.get("payload").cloned().unwrap_or(Value::Null);
                    if tx
                        .send(FleetPeerSignal::Event {
                            event: name,
                            payload,
                        })
                        .is_err()
                    {
                        closed = true;
                        break;
                    }
                }
                if closed {
                    break;
                }
                if batch.state == LinkState::Closed {
                    let _ = tx.send(FleetPeerSignal::Closed {
                        reason: batch
                            .error
                            .unwrap_or_else(|| "the link to the device closed".to_string()),
                    });
                    break;
                }
            }
        }
    }
    let newest = generations
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(&device_id)
        .copied();
    if newest == Some(generation) {
        links.release_index(&device_id).await;
    }
}

impl FleetPeerTransport for LinksPeerTransport {
    fn follow_updates(
        &self,
    ) -> Option<tokio::sync::watch::Receiver<std::collections::HashSet<String>>> {
        Some(self.links.follow_updates())
    }

    fn presence(&self) -> FleetFuture<'_, Vec<FleetPeerPresence>> {
        self.presence.presence()
    }

    fn subscribe_index(
        &self,
        device_id: &str,
    ) -> FleetFuture<'_, Result<FleetPeerSubscription, String>> {
        let device_id = device_id.to_string();
        Box::pin(async move {
            let info = self.links.connect_index(&device_id).await?;
            let state_rx = self.links.subscribe_state(&device_id).await;
            let hello = self.links.hello_of(&device_id).await.unwrap_or_default();
            let link = link_info(&hello, info.capabilities, info.host_capabilities);
            let (tx, signals) = mpsc::unbounded_channel();
            let generation = {
                let mut generations = self.generations.lock().unwrap_or_else(|p| p.into_inner());
                let next = generations.get(&device_id).copied().unwrap_or(0) + 1;
                generations.insert(device_id.clone(), next);
                next
            };
            tokio::spawn(pump_index_events(
                Arc::clone(&self.links),
                device_id,
                tx,
                Arc::clone(&self.generations),
                generation,
                state_rx,
            ));
            Ok(FleetPeerSubscription { link, signals })
        })
    }

    fn call(
        &self,
        device_id: &str,
        command: &str,
        args: Value,
    ) -> FleetFuture<'_, Result<Value, FleetCallError>> {
        let device_id = device_id.to_string();
        let command = command.to_string();
        Box::pin(async move {
            // A forwarded call opens an idle-expirable RPC link when the index
            // has none yet (a legacy peer polled earlier, or a link that was
            // released), so it never permanently pins `holds.index`.
            if self.links.state_of(&device_id).await.is_none() {
                self.links
                    .connect_rpc(&device_id)
                    .await
                    .map_err(FleetCallError::transport)?;
            }
            self.links
                .call_typed(&device_id, &command, args)
                .await
                .map_err(FleetCallError::from)
        })
    }

    fn self_display_name(&self) -> Option<String> {
        self.presence.self_display_name()
    }

    fn link_info(&self, device_id: &str) -> FleetFuture<'_, Option<FleetPeerLinkInfo>> {
        let device_id = device_id.to_string();
        Box::pin(async move { read_peer_link_info(&self.links, &device_id).await })
    }

    fn invalidate_directory(&self) {
        self.presence.invalidate_directory();
    }
}

/// Raw streams through a Link node.
struct LinkStreams(Arc<Link>);

impl MeshConnector for LinkStreams {
    fn open(&self, ip: Ipv4Addr, port: u16) -> MeshOpenFuture<'_> {
        Box::pin(async move {
            let node = self
                .0
                .node()
                .ok_or_else(|| "mesh_unavailable: the device network is not running".to_string())?;
            let stream = node
                .connect_addr(SocketAddr::from((ip, port)), LINK_OPEN_TIMEOUT)
                .await?;
            Ok(Box::new(stream) as Box<dyn MeshIo>)
        })
    }
}

/// [`PeerConnector`] over a Link node: finds the device in the node's route
/// table and dials its OBP listener with the account-device handshake.
pub struct LinkPeerConnector {
    link: Arc<Link>,
    authority: Arc<dyn MeshAuthority>,
}

impl LinkPeerConnector {
    pub fn new(link: Arc<Link>, authority: Arc<dyn MeshAuthority>) -> Arc<Self> {
        Arc::new(Self { link, authority })
    }
}

impl PeerConnector for LinkPeerConnector {
    fn route_updates(
        &self,
        _device_id: &str,
    ) -> Option<tokio::sync::watch::Receiver<openbitfun_link::MeshStatus>> {
        Some(self.link.subscribe())
    }

    fn connect(&self, device_id: String, options: MeshConnectOptions) -> ConnectFuture {
        let link = Arc::clone(&self.link);
        let authority = Arc::clone(&self.authority);
        Box::pin(async move {
            let mut status = link.status();
            let needs_refresh = status.virtual_ip.is_none()
                || status.peer(&device_id).is_none_or(|peer| {
                    peer.virtual_ip.is_empty()
                        || status.virtual_ip.as_deref() == Some(peer.virtual_ip.as_str())
                });
            if needs_refresh {
                status = link.refresh().await;
            }
            let peer = status.peer(&device_id).ok_or_else(|| {
                format!("mesh_unreachable: device {device_id} is not in the account mesh right now")
            })?;
            if peer.role.is_controller() {
                return Err(format!(
                    "mesh_controller: {device_id} is a controller (phone app or browser) and serves no backend"
                ));
            }
            if status.virtual_ip.as_deref() == Some(peer.virtual_ip.as_str()) {
                return Err(format!(
                    "mesh_unreachable: device {device_id} shares this device's mesh address while the mesh resolves the conflict; retry in a few seconds"
                ));
            }
            let virtual_ip: Ipv4Addr = peer.virtual_ip.parse().map_err(|_| {
                format!("mesh_unreachable: device {device_id} has no mesh address yet")
            })?;
            let dialer = MeshDialer {
                connector: Arc::new(LinkStreams(Arc::clone(&link))),
                authority,
            };
            let target = MeshTarget {
                device_id,
                virtual_ip,
                port: None,
            };
            dialer.connect(&target, options).await
        })
    }

    fn route(&self, device_id: &str) -> Option<(String, Option<f64>)> {
        let status = self.link.status();
        let peer = status.peer(device_id)?;
        let path = serde_json::to_value(peer.path)
            .ok()?
            .as_str()
            .map(str::to_string)?;
        Some((path, peer.latency_ms))
    }
}

// ---------------------------------------------------------------------------
// UI bundle
// ---------------------------------------------------------------------------

/// `major.minor.patch[-pre][+build]` as an ordered key; a release sorts
/// after its pre-releases. `None` for anything else.
fn parse_version(text: &str) -> Option<(u64, u64, u64, bool)> {
    let text = text.trim().trim_start_matches('v');
    let text = text.split('+').next().unwrap_or_default();
    let (core, pre) = match text.split_once('-') {
        Some((core, pre)) => (core, !pre.is_empty()),
        None => (text, false),
    };
    let mut parts = core.split('.').map(|part| part.parse::<u64>().ok());
    let version = (parts.next()??, parts.next()??, parts.next()??, !pre);
    parts.next().is_none().then_some(version)
}

/// The web UI a browser should load through this entry: among the
/// `ui_bundle_manifest` answers of the entry (`entry_device_id`) and of
/// online fleet hosts, the newest manifest version a browser can run against
/// this entry (`minEntryFleetProtocol` at most this build's fleet protocol),
/// the entry's own on a tie. The bundle id is recomputed from each manifest
/// (a stated id is never trusted), and every device with that id is a
/// holder (the entry first). `None` when nobody ships a usable bundle.
pub fn choose_ui_bundle(
    entry_device_id: &str,
    answers: &[(String, Value)],
) -> Option<FleetUiBundleResponse> {
    struct Candidate<'a> {
        device_id: &'a str,
        manifest: &'a Value,
        bundle_id: String,
        version: Option<(u64, u64, u64, bool)>,
    }
    let candidates: Vec<Candidate<'_>> = answers
        .iter()
        .filter_map(|(device_id, answer)| {
            let manifest = answer.get("manifest")?;
            let bundle_id = crate::ui_bundle::bundle_id(manifest).ok()?;
            let needs = manifest
                .get("minEntryFleetProtocol")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            if needs > u64::from(FLEET_PROTOCOL_VERSION) {
                return None;
            }
            let version = manifest
                .get("version")
                .and_then(Value::as_str)
                .and_then(parse_version);
            Some(Candidate {
                device_id,
                manifest,
                bundle_id,
                version,
            })
        })
        .collect();
    let best = candidates.iter().max_by(|a, b| {
        a.version
            .cmp(&b.version)
            .then_with(|| (a.device_id == entry_device_id).cmp(&(b.device_id == entry_device_id)))
            // Lower device id wins the remaining tie (max_by keeps the last).
            .then_with(|| b.device_id.cmp(a.device_id))
    })?;
    let mut holders: Vec<String> = candidates
        .iter()
        .filter(|candidate| candidate.bundle_id == best.bundle_id)
        .map(|candidate| candidate.device_id.to_string())
        .collect();
    holders.sort_by(|a, b| {
        (b == entry_device_id)
            .cmp(&(a == entry_device_id))
            .then_with(|| a.cmp(b))
    });
    holders.dedup();
    Some(FleetUiBundleResponse {
        manifest: best.manifest.clone(),
        bundle_id: best.bundle_id.clone(),
        owner_device_id: best.device_id.to_string(),
        holders,
    })
}

// ---------------------------------------------------------------------------
// The fleet of one account on this host
// ---------------------------------------------------------------------------

/// What a host hands to [`FleetHost::start`].
pub struct FleetHostParts {
    pub backend: Arc<dyn FleetBackend>,
    pub links: Arc<PeerLinks>,
    pub presence: Arc<dyn FleetPresenceSource>,
    pub authority: Arc<dyn MeshAuthority>,
    /// The host's event stream (the fleet layer's own events go here, and
    /// `fleet://digest-changed` on it drives the local partition).
    pub hub: Arc<EventHub>,
    /// `<data>/fleet/index.json` (`index::index_cache_path`).
    pub cache_path: Option<PathBuf>,
    pub config: FleetSyncConfig,
    /// Called with the name of every event on `hub` (the host marks its
    /// digest dirty for the relevant ones).
    pub on_local_event: Option<LocalEventHook>,
}

/// A host callback for the names of its own events.
pub type LocalEventHook = Arc<dyn Fn(&str) + Send + Sync>;

/// The fleet of one signed-in account on this host.
pub struct FleetHost {
    device_id: String,
    backend: Arc<dyn FleetBackend>,
    links: Arc<PeerLinks>,
    hub: Arc<EventHub>,
    index: Arc<FleetIndex>,
    router: Arc<FleetRouter>,
    sync: Arc<FleetSync>,
    mux: Arc<FleetMux>,
    /// The Inbox (`fleet_attention`).
    attention: Arc<FleetAttention>,
    /// `fleet_recent_sessions`, `fleet_device_detail`.
    views: Arc<FleetViews>,
    watcher: Mutex<Option<JoinHandle<()>>>,
    /// Links to the account's other devices (the account replica uses them).
    transport: Arc<dyn FleetPeerTransport>,
    /// The account replica's exchange, once the host attached one.
    replica: Mutex<Option<Arc<super::replica::ReplicaSync>>>,
    /// Devices checked since the last controller update check. Initially no check was requested.
    peer_update_checks: Mutex<Option<HashSet<String>>>,
    /// A local-only fleet: the device network is off.
    local_only: bool,
}

impl FleetHost {
    /// Starts the fleet of a host whose device network is off (signed out,
    /// the network switched off, still starting, or failed): the same verbs
    /// over this device alone, so its own UI keeps working fully local. The
    /// navigator, Inbox, models and recent sessions list only this device; a
    /// `fleet_call` aimed here runs exactly as with the network on, and one
    /// aimed at another device is refused with
    /// [`super::router::DEVICE_NETWORK_OFF`]. Nothing is dialed and no index
    /// cache is read or written (another account's devices never show).
    pub fn start_local(
        device_id: String,
        backend: Arc<dyn FleetBackend>,
        hub: Arc<EventHub>,
        on_local_event: Option<LocalEventHook>,
    ) -> Arc<Self> {
        let parts = FleetHostParts {
            backend,
            links: PeerLinks::new(Arc::new(NoPeerConnector)),
            presence: Arc::new(NoPeerPresence),
            authority: Arc::new(LocalOnlyAuthority(device_id.clone())),
            hub,
            cache_path: None,
            config: FleetSyncConfig::default(),
            on_local_event,
        };
        Self::start_with(device_id, parts, true)
    }

    /// Whether this is a local-only fleet ([`Self::start_local`]).
    pub fn is_local_only(&self) -> bool {
        self.local_only
    }

    /// Starts the fleet of `device_id` (needs a Tokio runtime): loads the
    /// cached index, starts replication, and follows the host's own
    /// `fleet://digest-changed`.
    pub fn start(device_id: String, parts: FleetHostParts) -> Arc<Self> {
        Self::start_with(device_id, parts, false)
    }

    fn start_with(device_id: String, parts: FleetHostParts, local_only: bool) -> Arc<Self> {
        let FleetHostParts {
            backend,
            links,
            presence,
            authority,
            hub,
            cache_path,
            config,
            on_local_event,
        } = parts;
        let sink: Arc<dyn super::FleetEventSink> = Arc::clone(&hub) as _;
        let index = FleetIndex::new(device_id.clone(), cache_path, Some(sink));
        let presence: Arc<dyn FleetPresenceSource> = Arc::new(DepartedDevices {
            inner: presence,
            index: Arc::clone(&index),
        });
        let transport: Arc<dyn FleetPeerTransport> =
            LinksPeerTransport::new(Arc::clone(&links), presence);
        let sync = FleetSync::new(
            Arc::clone(&index),
            Arc::clone(&backend),
            Arc::clone(&transport),
            config,
        );
        let router = if local_only {
            FleetRouter::new_local_only(
                Arc::clone(&backend),
                Arc::clone(&index),
                Arc::clone(&transport),
            )
        } else {
            let sync_weak = Arc::downgrade(&sync);
            FleetRouter::with_on_link_failed(
                Arc::clone(&backend),
                Arc::clone(&index),
                Arc::clone(&transport),
                Arc::new(move |target| {
                    if let Some(sync) = sync_weak.upgrade() {
                        sync.hint(target);
                    }
                }),
            )
        };
        let attention = FleetAttention::new(
            Arc::clone(&index),
            Arc::clone(&transport),
            Some(Arc::clone(&hub) as Arc<dyn super::FleetEventSink>),
        );
        sync.start();
        let mux = FleetMux::new(authority, Arc::clone(&hub), Arc::clone(&links));
        let views = FleetViews::new(Arc::clone(&index), Arc::clone(&attention));
        let host = Arc::new(Self {
            device_id,
            backend,
            links,
            hub: Arc::clone(&hub),
            index,
            router,
            sync: Arc::clone(&sync),
            mux,
            attention: Arc::clone(&attention),
            views,
            watcher: Mutex::new(None),
            transport,
            replica: Mutex::new(None),
            peer_update_checks: Mutex::new(None),
            local_only,
        });
        let weak = Arc::downgrade(&sync);
        let attention = Arc::downgrade(&attention);
        let fleet = Arc::downgrade(&host);
        let watcher = tokio::spawn(async move {
            let mut events = hub.subscribe(None);
            loop {
                let batch = events.next_batch(256).await;
                let Some(sync) = weak.upgrade() else { return };
                if let Some(hook) = on_local_event.as_ref() {
                    for event in &batch.events {
                        hook(&event.event);
                    }
                }
                if batch
                    .events
                    .iter()
                    .any(|event| event.event == FLEET_DIGEST_CHANGED_EVENT)
                {
                    sync.local_changed();
                }
                if batch
                    .events
                    .iter()
                    .any(|event| event.event == FLEET_INDEX_CHANGED_EVENT)
                {
                    if let Some(fleet) = fleet.upgrade() {
                        fleet.check_newly_online_peers();
                    }
                }
                // The Inbox is a projection of the index.
                if batch.events.iter().any(|event| {
                    event.event == FLEET_INDEX_CHANGED_EVENT
                        || event.event == FLEET_PROMPTS_CHANGED_EVENT
                }) {
                    if let Some(attention) = attention.upgrade() {
                        attention.local_changed();
                    }
                }
                if batch.closed {
                    return;
                }
            }
        });
        *host.watcher.lock().unwrap_or_else(|p| p.into_inner()) = Some(watcher);
        if host.local_only {
            log::info!("Local-only fleet started for this device (device network off)");
        } else {
            log::info!("Fleet started for this device");
        }
        host
    }

    /// This host's device id.
    pub fn device_id(&self) -> &str {
        &self.device_id
    }

    /// The event mux (`ObpBackend::fleet_mux`).
    pub fn mux(&self) -> Arc<FleetMux> {
        Arc::clone(&self.mux)
    }

    pub fn router(&self) -> &Arc<FleetRouter> {
        &self.router
    }

    pub fn index(&self) -> &Arc<FleetIndex> {
        &self.index
    }

    pub fn sync(&self) -> &Arc<FleetSync> {
        &self.sync
    }

    /// The Inbox (`fleet_attention`).
    pub fn attention(&self) -> &Arc<FleetAttention> {
        &self.attention
    }

    /// The view models (`fleet_recent_sessions`, `fleet_device_detail`).
    pub fn views(&self) -> &Arc<FleetViews> {
        &self.views
    }

    /// Runs one command on another device of the account over this host's
    /// links (the owner's errors unchanged). The model catalog uses it for
    /// the model relay (`fleet_model_*`).
    pub async fn call_device(
        &self,
        device_id: &str,
        command: &str,
        args: Value,
    ) -> Result<Value, String> {
        self.links.call(device_id, command, args).await
    }

    /// The device network changed (a device came, left, or moved).
    pub fn presence_changed(&self) {
        self.sync.presence_changed();
        if let Some(replica) = self.replica_sync() {
            replica.wake();
        }
    }

    /// Drops cached account-directory metadata and refreshes presence now so
    /// subsequent `fleet_navigator` reads see device renames and removals right away.
    pub async fn refresh_directory_now(&self) {
        self.transport.invalidate_directory();
        self.sync.refresh_presence().await;
    }

    /// Attaches the account replica (`fleet::replica`) and starts its
    /// exchange with the account's other devices; replaces an earlier one.
    pub fn attach_replica(
        &self,
        replica: Arc<super::replica::AccountReplica>,
    ) -> Arc<super::replica::ReplicaSync> {
        // Super Agent history: every replica that serves the cloud node pins
        // the conversation chunks (`superagent_archive`).
        super::superagent_archive::declare(&replica);
        let sync = super::replica::ReplicaSync::new(
            replica,
            Arc::clone(&self.transport),
            super::replica::ReplicaSyncConfig::default(),
        );
        sync.start();
        if let Some(previous) = self
            .replica
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .replace(Arc::clone(&sync))
        {
            previous.shutdown();
        }
        sync
    }

    /// The account replica's exchange, when attached.
    pub fn replica_sync(&self) -> Option<Arc<super::replica::ReplicaSync>> {
        self.replica
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    /// Call through this entry, retaining the owner's typed error.
    pub async fn dispatch_fleet_call(&self, args: Value) -> Result<Value, FleetCallError> {
        let args = match self.replica_sync() {
            Some(sync) => super::superagent_archive::augment_fleet_call(&sync, args).await,
            None => args,
        };
        self.router.fleet_call(request_of(&args)?).await
    }

    /// Answers a fleet verb; `None` for any other command. `instance_id` is
    /// this host's OBP server instance (the replay key). `fleet_subscribe`
    /// and `fleet_events` serve the in-process client (the native desktop UI);
    /// OBP connections answer them in the connection layer.
    pub async fn dispatch(
        &self,
        command: &str,
        args: Value,
        instance_id: &str,
    ) -> Option<Result<Value, String>> {
        if !is_fleet_host_command(command) {
            return None;
        }
        if super::replica::REPLICA_VERBS.contains(&command) {
            return Some(match self.replica_sync() {
                Some(sync) => sync
                    .replica()
                    .handle(command, &args)
                    .unwrap_or_else(|| Err(format!("fleet verb {command} has no handler"))),
                None => Err(format!(
                    "{FLEET_UNAVAILABLE}: the account replica is not running on this device"
                )),
            });
        }
        if command == "fleet_call" {
            return Some(
                self.dispatch_fleet_call(args)
                    .await
                    .map_err(FleetCallError::into_message),
            );
        }
        if let Some(result) = self.attention.handle(command, &args).await {
            return Some(result);
        }
        if let Some(result) = self.views.handle(command, &args).await {
            return Some(result);
        }
        if let Some(result) = self.router.handle(command, args.clone()).await {
            return Some(result.map_err(FleetCallError::into_message));
        }
        Some(match command {
            FLEET_CHECK_PEER_UPDATE => match request_of::<FleetPeerUpdateCheckRequest>(&args) {
                Ok(request) => self.check_peer_update(request).await.and_then(to_value),
                Err(error) => Err(error),
            },
            FLEET_CHECK_UPDATE => match request_of::<FleetPeerUpdateCheckRequest>(&args) {
                Ok(request) if request.device_id == self.device_id => {
                    self.backend.check_peer_update().await.and_then(to_value)
                }
                Ok(_) => Err("The update check was addressed to a different device".to_string()),
                Err(error) => Err(error),
            },
            FLEET_UPDATE_PEER => match request_of::<FleetPeerUpdateRequest>(&args) {
                Ok(request) => self.update_peer(request).await.and_then(to_value),
                Err(error) => Err(error),
            },
            FLEET_APPLY_UPDATE => match request_of::<FleetPeerUpdateRequest>(&args) {
                Ok(request) if request.device_id == self.device_id => self
                    .backend
                    .start_peer_update(request.version)
                    .await
                    .and_then(to_value),
                Ok(_) => Err("The update was addressed to a different device".to_string()),
                Err(error) => Err(error),
            },
            "fleet_bots" => {
                request_of::<FleetBotsRequest>(&args).and_then(|_| to_value(self.bots()))
            }
            "fleet_bot_deliver" => match args
                .get("request")
                .ok_or_else(|| "missing fleet request".to_string())
                .and_then(|request| {
                    serde_json::from_value::<BotChannelDeliverRequest>(request.clone())
                        .map_err(|error| format!("invalid fleet request: {error}"))
                }) {
                Ok(request) => self.bot_deliver(request).await.and_then(to_value),
                Err(error) => Err(error),
            },
            "fleet_bot_migrate" => match request_of::<FleetBotMigrateRequest>(&args) {
                Ok(request) => self.bot_migrate(request).await.and_then(to_value),
                Err(error) => Err(error),
            },
            "fleet_bot_force_unbind" => match request_of::<FleetBotForceUnbindRequest>(&args) {
                Ok(request) => self.bot_force_unbind(request).await.and_then(to_value),
                Err(error) => Err(error),
            },
            "fleet_bot_set_verbose" => match request_of::<FleetBotSetVerboseRequest>(&args) {
                Ok(request) => self.bot_set_verbose(request).await.and_then(to_value),
                Err(error) => Err(error),
            },
            "fleet_replay" => request_of::<FleetReplayRequest>(&args)
                .and_then(|request| to_value(serve_replay(&self.hub, instance_id, &request))),
            "fleet_subscribe" => match request_of::<FleetSubscribeRequest>(&args) {
                Ok(request) => self.subscribe(request).await.and_then(to_value),
                Err(error) => Err(error),
            },
            "fleet_events" => match request_of::<FleetEventsRequest>(&args) {
                Ok(request) => to_value(self.events(request).await),
                Err(error) => Err(error),
            },
            "fleet_ui_bundle" => self.ui_bundle().await.and_then(to_value),
            other => Err(format!("fleet verb {other} has no handler on this host")),
        })
    }

    pub async fn check_peer_update(
        &self,
        request: FleetPeerUpdateCheckRequest,
    ) -> Result<FleetPeerUpdateCheckResponse, String> {
        if self.local_only || request.device_id == self.device_id {
            return Err(
                "Checking a peer for updates requires another online device in your fleet".into(),
            );
        }
        let gate = self
            .index
            .device_facts(&request.device_id)
            .as_ref()
            .and_then(peer_update_check_gate)
            .ok_or_else(|| "The selected device does not support peer update checks".to_string())?;
        if !gate.allowed {
            return Err(if gate.reason.as_deref() == Some("device_offline") {
                "The selected device is offline".to_string()
            } else {
                "The selected device needs a newer OpenBitFun build to check updates remotely"
                    .to_string()
            });
        }
        let response = self
            .transport
            .call(
                &request.device_id,
                FLEET_CHECK_UPDATE,
                json!({ "request": request }),
            )
            .await;
        self.sync.hint(&request.device_id);
        serde_json::from_value(response.map_err(FleetCallError::into_message)?)
            .map_err(|error| format!("Invalid peer update check result: {error}"))
    }

    /// Starts one round of checks, including peers that finish connecting after startup.
    pub fn refresh_peer_updates(self: &Arc<Self>) {
        if self.local_only {
            return;
        }
        *self
            .peer_update_checks
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(HashSet::new());
        self.check_newly_online_peers();
    }

    fn check_newly_online_peers(self: &Arc<Self>) {
        let targets: Vec<_> = {
            let mut round = self
                .peer_update_checks
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            let Some(checked) = round.as_mut() else {
                return;
            };
            self.index
                .device_ids()
                .into_iter()
                .filter(|id| {
                    !checked.contains(id)
                        && self
                            .index
                            .device_facts(id)
                            .as_ref()
                            .and_then(peer_update_check_gate)
                            .is_some_and(|gate| gate.allowed)
                        && checked.insert(id.clone())
                })
                .collect()
        };
        if targets.is_empty() {
            return;
        }
        let fleet = Arc::downgrade(self);
        tokio::spawn(async move {
            futures::stream::iter(targets)
                .for_each_concurrent(4, |device_id| async {
                    if let Some(fleet) = fleet.upgrade() {
                        if let Err(error) = fleet
                            .check_peer_update(FleetPeerUpdateCheckRequest { device_id })
                            .await
                        {
                            log::debug!("Peer update check failed: {error}");
                        }
                    }
                })
                .await;
        });
    }

    pub async fn update_peer(&self, request: FleetPeerUpdateRequest) -> Result<(), String> {
        if self.local_only || request.device_id == self.device_id {
            return Err("The update requires another online device in your fleet".into());
        }
        let target = self
            .index
            .device_facts(&request.device_id)
            .filter(|facts| facts.state == FleetDeviceState::Online)
            .filter(|facts| matches!(facts.host_kind, FleetHostKind::Desktop | FleetHostKind::Cli))
            .ok_or_else(|| {
                "The selected device is offline or does not support updates".to_string()
            })?;
        let offered = self
            .index
            .partition(&target.device_id)
            .and_then(|partition| partition.peer_update)
            .is_some_and(|update| update.phase.can_start() && update.version == request.version);
        if !offered {
            return Err("The selected device is no longer offering this update".into());
        }
        let result = self
            .transport
            .call(
                &target.device_id,
                FLEET_APPLY_UPDATE,
                json!({ "request": request }),
            )
            .await;
        self.sync.hint(&target.device_id);
        result.map(|_| ()).map_err(FleetCallError::into_message)
    }

    /// `fleet_bots`: account-wide IM bot channel projection merging live host
    /// digests with Account Replica `bots` ownership records.
    pub fn bots(&self) -> FleetBotsResponse {
        let replica_records = self
            .replica_sync()
            .map(|sync| {
                sync.replica()
                    .records("bots")
                    .into_iter()
                    .filter_map(|record| {
                        let envelope = record.value?;
                        let inner = envelope.get("v").cloned().unwrap_or(envelope);
                        let mut parsed: FleetBotReplicaRecord =
                            serde_json::from_value(inner).ok()?;
                        if parsed.bot_type.trim().is_empty() {
                            parsed.bot_type = record.id.to_ascii_lowercase();
                        } else {
                            parsed.bot_type = parsed.bot_type.to_ascii_lowercase();
                        }
                        (!parsed.bot_type.is_empty()).then_some(parsed)
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        self.index.bots(&replica_records, None)
    }

    async fn call_bot_device(
        &self,
        device_id: &str,
        command: &str,
        request: Value,
    ) -> Result<Value, String> {
        self.router
            .fleet_call(FleetCallRequest {
                target: Some(device_id.to_string()),
                command: command.to_string(),
                args: json!({ "request": request }),
            })
            .await
            .map_err(FleetCallError::into_message)
    }

    /// `fleet_bot_migrate`: E2E live handoff of one IM bot channel between two
    /// online `fleet_bots_v1` runtime hosts with zero server-side credentials.
    pub async fn bot_migrate(
        &self,
        request: FleetBotMigrateRequest,
    ) -> Result<FleetBotMigrateResponse, String> {
        let bot_type = request.bot_type.trim().to_ascii_lowercase();
        if !CANONICAL_BOT_TYPES.contains(&bot_type.as_str()) {
            return Err(format!(
                "Unsupported bot channel type: {}",
                request.bot_type
            ));
        }
        let from = request.from_device_id.trim().to_string();
        let to = request.to_device_id.trim().to_string();
        if from.is_empty() || to.is_empty() {
            return Err("Source and target device ids are required for bot migration".to_string());
        }
        if from == to {
            return Err("Source and target devices must be different".to_string());
        }
        let view = self.bots();
        let find_ready = |id: &str| {
            view.host_candidates
                .iter()
                .find(|candidate| candidate.device_id == id)
                .map(|candidate| {
                    candidate.state == FleetDeviceState::Online && candidate.supports_bots_v1
                })
                .unwrap_or(false)
        };
        if !find_ready(&from) {
            return Err(format!(
                "fleet_device_offline: source device {from} is offline or does not support fleet_bots_v1"
            ));
        }
        if !find_ready(&to) {
            return Err(format!(
                "fleet_device_offline: target device {to} is offline or does not support fleet_bots_v1"
            ));
        }

        // Phase 1: stop & export encrypted-over-Link handoff bundle on source.
        let bundle = self
            .call_bot_device(
                &from,
                "bot_channel_export_handoff",
                json!({ "botType": bot_type }),
            )
            .await?;
        let was_enabled = bundle
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(true);

        // Phase 2: import & start on target; rollback source if import fails.
        let imported = match self
            .call_bot_device(
                &to,
                "bot_channel_import_handoff",
                json!({ "bundle": bundle }),
            )
            .await
        {
            Ok(channel) => channel,
            Err(import_err) => {
                if was_enabled {
                    let _ = self
                        .call_bot_device(&from, "bot_channel_start", json!({ "botType": bot_type }))
                        .await;
                }
                return Err(format!(
                    "Failed to start migrated bot on target: {import_err}"
                ));
            }
        };

        // Phase 3: clear credentials on source (source is already stopped, and
        // Account Replica HLC fencing also revokes it if this call drops).
        if let Err(err) = self
            .call_bot_device(&from, "bot_channel_unbind", json!({ "botType": bot_type }))
            .await
        {
            log::warn!(
                "Bot migration succeeded on target but source cleanup failed (replica will fence): bot_type={}, from={}, error={}",
                bot_type,
                from,
                err
            );
        }

        // Refresh the local/peer digest partitions immediately so subsequent
        // `fleet_bots` reads reflect the new host without waiting for the
        // debounce window.
        let self_id = self.device_id().to_string();
        if from == self_id || to == self_id {
            let _ = self.sync().refresh_local().await;
        }
        if from != self_id {
            self.sync().hint(&from);
        }
        if to != self_id {
            self.sync().hint(&to);
        }

        let state = imported
            .get("state")
            .and_then(|v| serde_json::from_value::<FleetBotState>(v.clone()).ok())
            .unwrap_or(if was_enabled {
                FleetBotState::Listening
            } else {
                FleetBotState::Stopped
            });

        Ok(FleetBotMigrateResponse {
            bot_type,
            from_device_id: from,
            to_device_id: to,
            state,
        })
    }

    /// `fleet_bot_force_unbind`: unbinds a channel live when its host is
    /// reachable and always writes an Account Replica tombstone so an offline
    /// or returning host automatically stops and clears its stale listener.
    pub async fn bot_force_unbind(
        &self,
        request: FleetBotForceUnbindRequest,
    ) -> Result<FleetBotForceUnbindResponse, String> {
        let bot_type = request.bot_type.trim().to_ascii_lowercase();
        if !CANONICAL_BOT_TYPES.contains(&bot_type.as_str()) {
            return Err(format!(
                "Unsupported bot channel type: {}",
                request.bot_type
            ));
        }

        let view = self.bots();
        let existing = view
            .channels
            .into_iter()
            .find(|channel| channel.bot_type == bot_type);

        let mut unbound_live = false;
        if let Some(channel) = existing.as_ref() {
            if channel.can_manage {
                if let Some(owner) = channel.owner_device_id.as_deref() {
                    match self
                        .call_bot_device(
                            owner,
                            "bot_channel_unbind",
                            json!({ "botType": bot_type }),
                        )
                        .await
                    {
                        Ok(_) => unbound_live = true,
                        Err(err) => {
                            log::warn!(
                                "Live unbind failed during force_unbind; falling back to replica revocation: bot_type={}, owner={}, error={}",
                                bot_type,
                                owner,
                                err
                            );
                        }
                    }
                }
            }
        }

        let mut replica_revoked = false;
        if let Some(sync) = self.replica_sync() {
            let replica = sync.replica();
            let current = replica.get("bots", &bot_type);
            let revoke_result = match current {
                Some(record) if record.is_tombstone() => Ok(true),
                Some(_) => replica.delete("bots", &bot_type).map(|_| true),
                None => {
                    // Write a non-secret revocation marker then tombstone it so
                    // an offline host that had not pushed yet is still fenced
                    // by a monotonic HLC tombstone on reconnect.
                    let _ = replica.put(
                        "bots",
                        &bot_type,
                        json!({
                            "v": {
                                "botType": bot_type,
                                "unbound": true,
                            }
                        }),
                    );
                    replica.delete("bots", &bot_type).map(|_| true)
                }
            };
            match revoke_result {
                Ok(revoked) => {
                    replica_revoked = revoked;
                    sync.wake();
                }
                Err(err) => {
                    log::warn!(
                        "Failed to write bot revocation tombstone to account replica: bot_type={}, error={:?}",
                        bot_type,
                        err
                    );
                }
            }
        }

        let had_owner = existing
            .as_ref()
            .and_then(|channel| channel.owner_device_id.as_ref())
            .is_some();
        if had_owner && !unbound_live && !replica_revoked {
            return Err(format!(
                "{FLEET_UNAVAILABLE}: host is unreachable and account replica is not running on this device"
            ));
        }

        if unbound_live {
            if let Some(owner) = existing
                .as_ref()
                .and_then(|channel| channel.owner_device_id.as_deref())
            {
                if owner == self.device_id() {
                    let _ = self.sync().refresh_local().await;
                } else {
                    self.sync().hint(owner);
                }
            }
        }

        Ok(FleetBotForceUnbindResponse {
            bot_type,
            unbound_live,
            replica_revoked,
        })
    }

    /// `fleet_bot_set_verbose`: updates the bot reply verbosity preference
    /// across all online `fleet_bots_v1` hosts in the account.
    pub async fn bot_set_verbose(
        &self,
        request: FleetBotSetVerboseRequest,
    ) -> Result<FleetBotSetVerboseResponse, String> {
        let candidates: Vec<String> = self
            .bots()
            .host_candidates
            .into_iter()
            .filter(|candidate| {
                candidate.state == FleetDeviceState::Online && candidate.supports_bots_v1
            })
            .map(|candidate| candidate.device_id)
            .collect();

        let calls = candidates.iter().map(|device_id| {
            let device_id = device_id.clone();
            let verbose = request.verbose;
            async move {
                let res = self
                    .call_bot_device(
                        &device_id,
                        "bot_channel_set_verbose",
                        json!({ "verbose": verbose }),
                    )
                    .await;
                (device_id, res)
            }
        });

        let mut updated_device_ids = Vec::new();
        let mut first_error = None;
        for (device_id, res) in futures::future::join_all(calls).await {
            match res {
                Ok(_) => updated_device_ids.push(device_id),
                Err(err) => {
                    log::warn!(
                        "Failed to update bot verbose mode on device: device_id={}, error={}",
                        device_id,
                        err
                    );
                    if first_error.is_none() {
                        first_error = Some(err);
                    }
                }
            }
        }

        if !candidates.is_empty() && updated_device_ids.is_empty() {
            if let Some(err) = first_error {
                return Err(err);
            }
        }

        Ok(FleetBotSetVerboseResponse {
            verbose: request.verbose,
            updated_device_ids,
        })
    }

    /// `fleet_bot_deliver`: delivers a turn segment, interaction prompt, final
    /// result, or proactive notification from ANY device in the account
    /// directly to whichever online device currently owns `request.bot_type`
    /// (in-process if local, or 1-hop E2E OBP Link if hosted on a peer).
    pub async fn bot_deliver(
        &self,
        mut request: BotChannelDeliverRequest,
    ) -> Result<BotChannelDeliverResponse, String> {
        let bot_type = request.bot_type.trim().to_ascii_lowercase();
        if !CANONICAL_BOT_TYPES.contains(&bot_type.as_str()) {
            return Err(format!(
                "Unsupported bot channel type: {}",
                request.bot_type
            ));
        }
        request.bot_type = bot_type.clone();
        let bots = self.bots();
        let owner_device_id = bots
            .channels
            .into_iter()
            .find(|ch| ch.bot_type == bot_type)
            .filter(|ch| ch.owner_online && ch.owner_supports_bots_v1 && ch.listener_running)
            .and_then(|ch| ch.owner_device_id)
            .ok_or_else(|| {
                format!("bot_channel_offline: Channel '{bot_type}' has no online listening host")
            })?;
        let payload = serde_json::to_value(&request).map_err(|error| error.to_string())?;
        let raw = self
            .call_bot_device(&owner_device_id, "bot_channel_deliver", payload)
            .await?;
        let mut resp: BotChannelDeliverResponse =
            serde_json::from_value(raw).unwrap_or(BotChannelDeliverResponse {
                delivered: true,
                owner_device_id: Some(owner_device_id.clone()),
            });
        if resp.owner_device_id.is_none() {
            resp.owner_device_id = Some(owner_device_id);
        }
        Ok(resp)
    }

    /// `fleet_subscribe` for the in-process client.
    pub async fn subscribe(
        &self,
        request: FleetSubscribeRequest,
    ) -> Result<FleetSubscribeResponse, String> {
        self.mux
            .set_follow(FleetClientKey::Local, request.follow)
            .await;
        Ok(FleetSubscribeResponse { applied: true })
    }

    /// `fleet_events` for the in-process client.
    pub async fn events(&self, request: FleetEventsRequest) -> FleetEventsResponse {
        let wait = Duration::from_millis(request.wait_ms.unwrap_or(0)).min(MAX_EVENTS_WAIT);
        self.mux
            .poll(FleetClientKey::Local, &request.cursor, wait)
            .await
    }

    /// `fleet_ui_bundle`.
    pub async fn ui_bundle(&self) -> Result<FleetUiBundleResponse, String> {
        let request = json!({ "request": {} });
        let mut answers: Vec<(String, Value)> = Vec::new();
        match self
            .backend
            .dispatch_local("ui_bundle_manifest".to_string(), request.clone())
            .await
        {
            Ok(answer) => answers.push((self.device_id.clone(), answer)),
            Err(error) => log::debug!("This host ships no web UI: {}", error.message),
        }
        let peers: Vec<String> = self
            .index
            .navigator(None)
            .devices
            .into_iter()
            .filter(|device| {
                device.device_id != self.device_id
                    && device.state == FleetDeviceState::Online
                    && device.fleet_protocol.is_some()
            })
            .map(|device| device.device_id)
            .take(UI_BUNDLE_MAX_PEERS)
            .collect();
        let asks = peers.into_iter().map(|device_id| {
            let links = Arc::clone(&self.links);
            let request = request.clone();
            async move {
                let answer = tokio::time::timeout(
                    UI_BUNDLE_PEER_TIMEOUT,
                    links.call_typed(&device_id, "ui_bundle_manifest", request),
                )
                .await;
                match answer {
                    Ok(Ok(answer)) => Some((device_id, answer)),
                    _ => None,
                }
            }
        });
        answers.extend(futures::future::join_all(asks).await.into_iter().flatten());
        choose_ui_bundle(&self.device_id, &answers).ok_or_else(|| {
            format!(
                "{}: no online device of this account ships a web UI this entry can serve",
                crate::ui_bundle::UNAVAILABLE
            )
        })
    }

    /// Stops replication, releases every index link and writes the cache.
    pub fn shutdown(&self) {
        self.mux.close();
        if let Some(watcher) = self
            .watcher
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take()
        {
            watcher.abort();
        }
        self.sync.shutdown();
        if let Some(replica) = self
            .replica
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take()
        {
            replica.shutdown();
        }
        log::info!("Fleet stopped for this device");
    }
}

impl Drop for FleetHost {
    fn drop(&mut self) {
        if let Some(watcher) = self
            .watcher
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take()
        {
            watcher.abort();
        }
    }
}

#[cfg(test)]
#[path = "host_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "host_e2e_tests.rs"]
mod e2e_tests;

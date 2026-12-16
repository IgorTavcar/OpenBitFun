//! The fleet layer of the native desktop host.
//!
//! While this host's device network serves an account (`crate::mesh`), it
//! runs the shared fleet layer (`openbitfun_obp::fleet`): an index of every
//! runtime host of the account, `fleet_call` routing, replication of the
//! other hosts' digests, and the per-origin event mux. Any client connected
//! to this host (the native UI in-process, a phone or browser over the mesh)
//! then sees and drives every device of the account through it. This module
//! only plugs the desktop in:
//!
//! - [`DesktopFleetBackend`]: the local digest (`openbitfun_core::service::fleet`),
//!   the local dispatcher under the `account-device` allowlist, and this
//!   device's facts;
//! - presence from the desktop's Link node and the account directory, links
//!   through Peer Device Mode's [`crate::mesh::peer_link::global`];
//! - [`fleet_api`]: the fleet backend commands, and the owner verbs served on the
//!   mesh listener (`backend_protocol::ws::mesh_verbs`);
//! - `models`: sessions here may run another device's model: the account
//!   catalog mirrored as runtime model entries, rounds over the links.
//!
//! It starts with the mesh listener (before it, so the first hello already
//! advertises `fleet_v1`) and stops with it. While it is not running (signed
//! out, the device network off, still starting, or failed) this host's own
//! UI is served by a local-only fleet ([`serving`], `FleetHost::start_local`):
//! the same verbs over this device alone, so a runtime's own commands never
//! depend on its device network. Only the owner verbs other hosts call
//! answer `fleet_unavailable: ...` then.
//!
//! Remote scenarios: a phone or browser reaches this through the mesh
//! listener (`account-device` scope); Peer Device Mode keeps working beside
//! it; remote workspaces stay owned by the device holding the SSH profile.

pub mod fleet_api;
mod models;

use std::path::PathBuf;
use std::sync::{Arc, OnceLock, RwLock};

use openbitfun_core::service::fleet::{
    is_digest_relevant_event, CoreFleetDigestSource, FleetDigestProducer,
};
use openbitfun_link::session::Link;
use openbitfun_obp::fleet::host::{
    dispatch_as_account_device, fleet_call_without_fleet, fleet_unavailable, FleetDirectory,
    FleetDirectoryDevice, FleetHost, FleetHostParts, LinkPresence, LocalEventHook,
};
use openbitfun_obp::fleet::index::index_cache_path;
use openbitfun_obp::fleet::mux::FleetMux;
use openbitfun_obp::fleet::router::FleetBackend;
use openbitfun_obp::fleet::sync::FleetSyncConfig;
use openbitfun_obp::fleet::{FleetCallError, FleetFuture};
use openbitfun_product_domains::fleet::{
    FleetDeviceFacts, FleetDeviceRoute, FleetDeviceState, FleetDigest, FleetDigestRequest,
    FleetHostKind, FleetRouteKind, FLEET_PROTOCOL_VERSION,
};
use openbitfun_product_domains::remote_surface::{advertised_by, PeerHostKind};
use serde_json::Value;

use crate::backend_protocol::ws::MeshAuthority;
use crate::backend_protocol::{BackendService, EventHub};

/// What the native host installs at startup.
struct Installed {
    service: BackendService,
    data_dir: PathBuf,
}

static INSTALLED: OnceLock<Installed> = OnceLock::new();
static CURRENT: RwLock<Option<Arc<FleetHost>>> = RwLock::new(None);
/// The local-only fleet serving this host's own UI while [`CURRENT`] is not
/// running, with its digest producer.
static LOCAL: RwLock<Option<(Arc<FleetHost>, Arc<FleetDigestProducer>)>> = RwLock::new(None);
/// What the in-process UI follows (`fleet_subscribe`), re-applied to a fleet
/// that starts later, so a switch between the local-only and the account
/// fleet keeps other devices' events flowing.
static LOCAL_FOLLOW: RwLock<Option<openbitfun_product_domains::fleet::FleetSubscribeRequest>> =
    RwLock::new(None);
static MODEL_CONFIG_FOLLOWER: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

fn ensure_model_config_follower() {
    if MODEL_CONFIG_FOLLOWER.swap(true, std::sync::atomic::Ordering::AcqRel) {
        return;
    }
    tokio::spawn(async move {
        let Ok(service) = openbitfun_core::service::config::get_global_config_service().await
        else {
            MODEL_CONFIG_FOLLOWER.store(false, std::sync::atomic::Ordering::Release);
            return;
        };
        let mut changes = service.subscribe_local_changes();
        while changes.changed().await.is_ok() {
            notify_digests();
        }
        MODEL_CONFIG_FOLLOWER.store(false, std::sync::atomic::Ordering::Release);
    });
}
/// The digest producer of the running fleet (Detached Dispatch pokes it).
static DIGEST: RwLock<Option<Arc<FleetDigestProducer>>> = RwLock::new(None);

pub(crate) fn account_digest() -> Option<Arc<FleetDigestProducer>> {
    DIGEST
        .read()
        .unwrap_or_else(|error| error.into_inner())
        .clone()
}

struct DesktopBotFleetPort;

#[async_trait::async_trait]
impl openbitfun_core::service::remote_connect::bot::BotFleetPort for DesktopBotFleetPort {
    async fn local_device_id(&self) -> Option<String> {
        let host = serving("fleet_navigator").ok()?;
        Some(host.device_id().to_string())
    }

    async fn navigator(&self) -> Option<openbitfun_product_domains::fleet::FleetNavigator> {
        let host = serving("fleet_navigator").ok()?;
        Some(
            host.router()
                .navigator(openbitfun_product_domains::fleet::FleetNavigatorRequest::default()),
        )
    }

    async fn models(
        &self,
        device_id: Option<&str>,
    ) -> Option<openbitfun_product_domains::fleet::FleetModels> {
        let host = serving("fleet_models").ok()?;
        Some(
            host.views()
                .models(&openbitfun_product_domains::fleet::FleetModelsRequest {
                    device_id: device_id.map(str::to_string),
                }),
        )
    }

    async fn bots(&self) -> Option<openbitfun_product_domains::fleet::FleetBotsResponse> {
        let host = serving("fleet_bots").ok()?;
        Some(host.bots())
    }

    async fn deliver_to_channel(
        &self,
        request: openbitfun_product_domains::fleet::BotChannelDeliverRequest,
    ) -> Result<openbitfun_product_domains::fleet::BotChannelDeliverResponse, String> {
        serving("fleet_bot_deliver")?.bot_deliver(request).await
    }

    async fn call_fleet(
        &self,
        target_device_id: &str,
        command: &str,
        args: Value,
    ) -> Result<Value, String> {
        fleet_api::fleet_call(openbitfun_product_domains::fleet::FleetCallRequest {
            target: Some(target_device_id.to_string()),
            command: command.to_string(),
            args,
        })
        .await
    }
}

/// Remembers the backend and data directory the fleet runs with (the native
/// host, once at startup).
pub fn install(service: BackendService, data_dir: PathBuf) {
    if INSTALLED.set(Installed { service, data_dir }).is_err() {
        log::debug!("Fleet layer was already installed in this process");
    }
    openbitfun_core::service::remote_connect::bot::install_bot_fleet_port(Arc::new(
        DesktopBotFleetPort,
    ));
    openbitfun_core::service::remote_connect::bot::ensure_fleet_proactive_push_subscriber();
}

/// The running fleet, if this host serves one now.
pub fn current() -> Option<Arc<FleetHost>> {
    CURRENT
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

/// The running account fleet, or the `fleet_unavailable` answer for
/// `command` (the owner verbs other hosts call need the device network).
pub(crate) fn require(command: &str) -> Result<Arc<FleetHost>, String> {
    current().ok_or_else(|| fleet_unavailable(command))
}

/// The fleet that serves this host's own clients: the account fleet while
/// the device network runs, else a local-only fleet over this device alone
/// (started on first use once the backend runtime is ready). The
/// `fleet_unavailable` answer only while the backend is still starting.
pub(crate) fn serving(command: &str) -> Result<Arc<FleetHost>, String> {
    if let Some(host) = current() {
        return Ok(host);
    }
    local().ok_or_else(|| fleet_unavailable(command))
}

/// `fleet_call` while no fleet can serve (the backend runtime is not ready
/// for a digest yet): a call aimed at this host runs through the local
/// dispatcher under the same allowlist; another target is the
/// `device_network_off` refusal.
pub(crate) async fn fleet_call_here(
    request: openbitfun_product_domains::fleet::FleetCallRequest,
) -> Result<Value, FleetCallError> {
    let Some(installed) = INSTALLED.get() else {
        return Err(FleetCallError::command(fleet_unavailable("fleet_call")));
    };
    let device_id =
        crate::api::remote_connect_api::current_device_id_for_peer().unwrap_or_default();
    let args = serde_json::json!({ "request": request });
    fleet_call_without_fleet(&installed.service, &device_id, &args).await
}

fn local() -> Option<Arc<FleetHost>> {
    if let Some((host, _)) = LOCAL
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .as_ref()
    {
        return Some(Arc::clone(host));
    }
    let installed = INSTALLED.get()?;
    let device_id = crate::api::remote_connect_api::current_device_id_for_peer()
        .map_err(|error| log::debug!("Local-only fleet not started: {error}"))
        .ok()?;
    let mut slot = LOCAL
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some((host, _)) = slot.as_ref() {
        return Some(Arc::clone(host));
    }
    // The account fleet started meanwhile: it serves.
    if let Some(host) = current() {
        return Some(host);
    }
    let hub = Arc::clone(installed.service.events());
    let digest = digest_producer(&installed.service, &device_id, &hub)?;
    let backend: Arc<dyn FleetBackend> = Arc::new(DesktopFleetBackend {
        device_id: device_id.clone(),
        service: installed.service.clone(),
        digest: Arc::clone(&digest),
    });
    ensure_model_config_follower();
    let hook_digest = Arc::clone(&digest);
    let on_local_event: LocalEventHook = Arc::new(move |event: &str| {
        if is_digest_relevant_event(event) {
            hook_digest.notify_changed();
        }
    });
    let host = FleetHost::start_local(device_id, backend, hub, Some(on_local_event));
    reapply_follow(&host);
    *slot = Some((Arc::clone(&host), digest));
    Some(host)
}

fn stop_local() {
    let local = LOCAL
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .take();
    if let Some((host, _)) = local {
        host.shutdown();
    }
}

/// Restarts the local-only fleet if this machine adopted a new device id (for
/// example when restoring an account session on startup) while no account fleet
/// is running, so `fleet_navigator` immediately advertises the adopted id.
pub(crate) fn on_local_device_id_changed() {
    if current().is_some() {
        return;
    }
    let Ok(device_id) = crate::api::remote_connect_api::current_device_id_for_peer() else {
        return;
    };
    let stale_local = LOCAL
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .as_ref()
        .is_some_and(|(host, _)| host.device_id() != device_id);
    if !stale_local {
        return;
    }
    stop_local();
    if !SHUTTING_DOWN.load(std::sync::atomic::Ordering::Acquire)
        && tokio::runtime::Handle::try_current().is_ok()
    {
        if let Some(host) = local() {
            host.index().announce_current();
        }
    }
}

/// Every digest producer of this host (the account fleet's and the
/// local-only one's) re-reads its owners.
pub(crate) fn notify_digests() {
    let account = DIGEST
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    let local = LOCAL
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .as_ref()
        .map(|(_, digest)| Arc::clone(digest));
    for digest in account.into_iter().chain(local) {
        digest.notify_changed();
    }
}

/// Synchronously refreshes this host's fleet digest and local index partition
/// so subsequent `fleet_navigator` reads observe workspace mutations (open,
/// close, rename, alias sync) immediately without waiting for the debounce window.
pub(crate) async fn refresh_local_now() {
    let digests: Vec<Arc<FleetDigestProducer>> = {
        let account = DIGEST
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let local = LOCAL
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .as_ref()
            .map(|(_, digest)| Arc::clone(digest));
        account.into_iter().chain(local).collect()
    };
    for digest in digests {
        if let Err(error) = digest.refresh_and_announce().await {
            log::debug!("Immediate fleet digest refresh failed: {error}");
        }
    }
    let hosts: Vec<Arc<FleetHost>> = {
        let account = CURRENT
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let local = LOCAL
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .as_ref()
            .map(|(host, _)| Arc::clone(host));
        account.into_iter().chain(local).collect()
    };
    for host in hosts {
        if let Err(error) = host.sync().refresh_local().await {
            log::debug!("Immediate fleet local index sync failed: {error}");
        }
    }
}

/// Remembers what the in-process UI follows (`fleet_subscribe`).
pub(crate) fn remember_follow(request: &openbitfun_product_domains::fleet::FleetSubscribeRequest) {
    *LOCAL_FOLLOW
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(request.clone());
}

fn reapply_follow(host: &Arc<FleetHost>) {
    let follow = LOCAL_FOLLOW
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    let Some(follow) = follow else {
        return;
    };
    let host = Arc::clone(host);
    tokio::spawn(async move {
        if let Err(error) = host.subscribe(follow).await {
            log::debug!("Fleet follow not re-applied: {error}");
        }
    });
}

/// The event mux of the running fleet (`ObpBackend::fleet_mux`).
pub fn mux() -> Option<Arc<FleetMux>> {
    current().map(|host| host.mux())
}

/// The OBP server's instance id: the key of this host's events and digest.
pub(crate) fn instance_id() -> String {
    crate::backend_protocol::ws::global_server()
        .map(|server| server.instance_id().to_string())
        .unwrap_or_default()
}

/// This device's own facts as the fleet shows them.
pub(crate) fn local_facts(device_id: &str, host_kind: FleetHostKind) -> FleetDeviceFacts {
    let name = openbitfun_core::service::remote_connect::DeviceIdentity::from_current_machine()
        .map(|identity| identity.device_name)
        .ok()
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| device_id.to_string());
    let peer_kind = match host_kind {
        FleetHostKind::Cli => PeerHostKind::Cli,
        _ => PeerHostKind::Desktop,
    };
    FleetDeviceFacts {
        device_id: device_id.to_string(),
        name,
        host_kind,
        // The native UI runs on this machine.
        is_client_device: true,
        state: FleetDeviceState::Online,
        state_reason: None,
        as_of_ms: now_ms(),
        version: Some(crate::VERSION.to_string()),
        platform: Some(std::env::consts::OS.to_string()),
        fleet_protocol: Some(FLEET_PROTOCOL_VERSION),
        host_capabilities: advertised_by(peer_kind)
            .iter()
            .map(|capability| capability.key().to_string())
            .collect(),
        route: Some(FleetDeviceRoute {
            kind: FleetRouteKind::Local,
            latency_ms: None,
            relay_via: None,
        }),
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or_default()
}

/// `fleet://digest-changed` into the host's event stream (which the native
/// UI and every OBP connection read).
struct HubEmitter(Arc<EventHub>);

#[async_trait::async_trait]
impl openbitfun_events::EventEmitter for HubEmitter {
    async fn emit(&self, event_name: &str, payload: Value) -> anyhow::Result<()> {
        self.0.publish(event_name, payload);
        Ok(())
    }
}

/// This host's digest producer over the core owners (workspace catalog,
/// session store, Runtime mailboxes). `None` until the backend finished
/// starting.
fn digest_producer(
    service: &BackendService,
    device_id: &str,
    hub: &Arc<EventHub>,
) -> Option<Arc<FleetDigestProducer>> {
    let host = service.host();
    let app = host.try_state::<crate::api::app_state::AppState>()?;
    let runtime = host.try_state::<crate::runtime::DesktopRuntimeContext>()?;
    if let Err(error) =
        runtime.start_permission_event_forwarding(crate::host::HostHandle::new(Arc::clone(host)))
    {
        log::debug!("Permission event forwarding unavailable during fleet start: {error}");
    }
    // The Detached Dispatch mailbox is owned by the CLI runner; the desktop
    // reads it out of process and pokes the digest when it changes.
    let dispatch_prompts = Arc::new(crate::api::dispatch_host::DesktopDispatchPrompts::default());
    let source = CoreFleetDigestSource::new(
        Arc::clone(&app.workspace_service),
        runtime.session_application().compatibility().clone(),
        runtime.agent_runtime().clone(),
    )
    .with_dispatch_prompts(Arc::clone(&dispatch_prompts) as _);
    let producer = FleetDigestProducer::new(
        device_id.to_string(),
        instance_id(),
        Arc::new(source),
        Some(Arc::new(HubEmitter(Arc::clone(hub)))),
    );
    let weak = Arc::downgrade(&producer);
    dispatch_prompts.on_change(move || {
        if let Some(producer) = weak.upgrade() {
            producer.notify_changed();
        }
    });
    Some(producer)
}

/// The desktop as a fleet owner and entry.
pub struct DesktopFleetBackend {
    device_id: String,
    service: BackendService,
    digest: Arc<FleetDigestProducer>,
}

impl FleetBackend for DesktopFleetBackend {
    fn local_device_id(&self) -> Option<String> {
        Some(self.device_id.clone())
    }

    fn local_facts(&self) -> FleetDeviceFacts {
        local_facts(&self.device_id, FleetHostKind::Desktop)
    }

    fn local_digest(
        &self,
        request: FleetDigestRequest,
    ) -> FleetFuture<'_, Result<FleetDigest, String>> {
        Box::pin(self.digest.digest(request))
    }

    fn start_peer_update(&self, version: String) -> FleetFuture<'_, Result<(), String>> {
        Box::pin(crate::backend_protocol::start_peer_update(
            self.service.host(),
            Arc::clone(&self.digest),
            version,
        ))
    }

    fn check_peer_update(
        &self,
    ) -> FleetFuture<
        '_,
        Result<openbitfun_product_domains::fleet::FleetPeerUpdateCheckResponse, String>,
    > {
        Box::pin(crate::backend_protocol::check_peer_update(
            self.service.host(),
        ))
    }

    fn dispatch_local(
        &self,
        command: String,
        args: Value,
    ) -> FleetFuture<'_, Result<Value, FleetCallError>> {
        Box::pin(dispatch_as_account_device(
            &self.service,
            &self.device_id,
            command,
            args,
        ))
    }
}

/// The signed-in account's directory, through the desktop's account session.
struct DesktopDirectory;

impl FleetDirectory for DesktopDirectory {
    fn devices(&self) -> FleetFuture<'_, Result<Vec<FleetDirectoryDevice>, String>> {
        Box::pin(async {
            // The new-version account directory (with the account's cloud
            // node row, kind `cloud_agent`), never the legacy relay.
            let devices = crate::api::account_directory::with_directory_session(
                |session, directory_url| async move {
                    openbitfun_core::service::remote_connect::AccountClient::new()
                        .list_devices_with_cloud_agent(&directory_url, &session)
                        .await
                        .map_err(|error| format!("device directory unavailable: {error}"))
                },
            )
            .await?;
            Ok(devices
                .into_iter()
                .map(|device| FleetDirectoryDevice {
                    name: device
                        .device_alias
                        .filter(|alias| !alias.trim().is_empty())
                        .unwrap_or(device.device_name),
                    device_id: device.device_id,
                    kind: device.device_kind,
                    online: device.online,
                    version: device.device_client_version,
                    last_seen_ms: device
                        .last_seen_at
                        .and_then(|seconds| u64::try_from(seconds).ok())
                        .map(|seconds| seconds.saturating_mul(1000)),
                })
                .collect())
        })
    }
}

/// Starts the fleet of `device_id` (the mesh listener is about to serve that
/// account). Replaces a fleet of another account.
pub fn start(device_id: String, authority: Arc<dyn MeshAuthority>, link: Arc<Link>) {
    let Some(installed) = INSTALLED.get() else {
        log::debug!("Fleet layer not installed; the fleet stays off");
        return;
    };
    if current().is_some_and(|host| host.device_id() == device_id) {
        return;
    }
    stop();
    let hub = Arc::clone(installed.service.events());
    let Some(digest) = digest_producer(&installed.service, &device_id, &hub) else {
        log::warn!("Fleet not started: the backend runtime is not ready");
        return;
    };
    *DIGEST
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(Arc::clone(&digest));
    let update_digest = Arc::clone(&digest);
    tokio::spawn(async move { crate::backend_protocol::publish_peer_update(&update_digest).await });

    let backend: Arc<dyn FleetBackend> = Arc::new(DesktopFleetBackend {
        device_id: device_id.clone(),
        service: installed.service.clone(),
        digest: Arc::clone(&digest),
    });
    // Follow local model config changes with a single process-wide task so
    // repeated Link/fleet reconnects never accumulate parked follower tasks.
    ensure_model_config_follower();
    let on_local_event: LocalEventHook = Arc::new(move |event: &str| {
        if is_digest_relevant_event(event) {
            digest.notify_changed();
        }
        if event == openbitfun_product_domains::fleet::FLEET_INDEX_CHANGED_EVENT {
            models::schedule_sync();
        }
    });
    // The peer links dial the account's cloud node too (`peer_link`).
    let presence =
        LinkPresence::with_cloud_node(link, device_id.clone(), Arc::new(DesktopDirectory), true);
    let host = FleetHost::start(
        device_id,
        FleetHostParts {
            backend,
            links: crate::mesh::peer_link::global(),
            presence,
            authority,
            hub,
            cache_path: Some(index_cache_path(&installed.data_dir)),
            config: FleetSyncConfig::default(),
            on_local_event: Some(on_local_event),
        },
    );
    reapply_follow(&host);
    *CURRENT
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(Arc::clone(&host));
    // The account fleet serves this host's UI now.
    stop_local();
    // Re-announce the installed account fleet with a strictly newer revision so
    // any UI that received an early event while `LOCAL` was active immediately
    // reloads from `CURRENT`.
    host.index().announce_current();
    crate::backend_protocol::refresh_peers_after_local_check(&host);
    // Sessions here may run other devices' models (`fleet_models`).
    openbitfun_core::service::fleet::models::install_peers(Arc::new(models::DesktopModelPeers));
    models::schedule_sync();
}

/// Stops the running fleet (sign-out, account change, shutdown). The index
/// cache stays on disk.
pub fn stop() {
    openbitfun_core::service::fleet::models::clear_peers();
    DIGEST
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .take();
    let host = CURRENT
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .take();
    if let Some(host) = host {
        host.shutdown();
        // This host's own UI moves to the local-only fleet now, so its
        // navigator drops the account's other devices right away.
        if !SHUTTING_DOWN.load(std::sync::atomic::Ordering::Acquire)
            && tokio::runtime::Handle::try_current().is_ok()
        {
            let _ = local();
        }
    }
}

static SHUTTING_DOWN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Stops every fleet of this host for good (backend shutdown).
pub fn shutdown() {
    SHUTTING_DOWN.store(true, std::sync::atomic::Ordering::Release);
    stop();
    stop_local();
}

/// A Detached Dispatch target verb answered on this host. The job runs in the
/// `openbitfun dispatch` runner (another process), so this host learns of its
/// workspace and session only here: a submitted job's workspace (its managed
/// worktree) becomes one of this host's recent workspaces, and every verb
/// (the cloud node polls status while a job runs) re-reads the digest, so the
/// index lists the job's session once the runner created it. Opening a job
/// then finds the session in its own workspace.
pub(crate) async fn dispatch_target_answered(command: &str, workspace_path: Option<String>) {
    if command == "dispatch_target_submit" {
        if let (Some(path), Some(installed)) = (
            workspace_path.filter(|path| !path.trim().is_empty()),
            INSTALLED.get(),
        ) {
            let host = installed.service.host();
            if let Some(app) = host.try_state::<crate::api::app_state::AppState>() {
                if let Err(error) = app
                    .workspace_service
                    .track_dispatch_workspace(PathBuf::from(&path))
                    .await
                {
                    log::warn!("Dispatch job workspace not tracked: error={error}");
                }
            }
        }
    }
    notify_digests();
}

/// The device network changed (devices came, left, or moved).
pub fn presence_changed() {
    if let Some(host) = current() {
        host.presence_changed();
    }
}

/// Drops cached account-directory metadata and synchronously refreshes fleet
/// presence so `fleet_navigator` reflects device renames/removals immediately.
pub(crate) async fn refresh_directory_now() {
    if let Some(host) = current() {
        host.refresh_directory_now().await;
    }
}

/// The `fleet` member of the native host's ready answer: the fleet protocol
/// this build speaks and this device's id, so the native UI keys its own
/// device before the first fleet call.
pub fn ready_info() -> Option<Value> {
    // Always present once the device has an identity: the host serves the
    // fleet verbs with or without its device network (`serving`).
    let device_id = current()
        .map(|host| host.device_id().to_string())
        .or_else(|| crate::api::remote_connect_api::current_device_id_for_peer().ok())?;
    Some(serde_json::json!({
        "protocol": FLEET_PROTOCOL_VERSION,
        "deviceId": device_id,
    }))
}

//! One running Link node: the EasyTier fork in this process.
//!
//! The node runs on the host's Tokio runtime (no threads of its own), in
//! userspace: no TUN device, no root, no proxy port. Peers reach this device
//! through virtual TCP streams the node accepts on its OBP listener port;
//! this device reaches peers by opening virtual TCP streams through the
//! node's userspace stack ([`LinkNode::connect`]).

use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use easytier::common::global_ctx::{EventBusSubscriber, GlobalCtxEvent};
use easytier::instance::factory::subscribe_native_instance_event;
use easytier::openbitfun::{create_instance_on_current_runtime, NativeCoreInstance};
use easytier_core::config::toml::TomlConfig;
use easytier_core::gateway::{DataPlaneTcpListener, DataPlaneTcpStream, DataPlaneUdpSocket};
use tokio::sync::{broadcast, watch, Notify};
use tokio::task::JoinHandle;

use crate::status::{
    direct_route_for, local_subnets, nat_type_name, LocalSubnets, MeshPeer, MeshRelayNode,
    MeshRoute, MeshState, MeshStatus, NodeRole,
};
use crate::stream::{LinkListener, LinkStream};
use crate::udp::LinkUdpSocket;

/// How long a device that left the network stays in `recent_peers`.
const RECENT_PEER_TTL_MS: u64 = 24 * 60 * 60 * 1000;
/// Fast status convergence cadence right after startup or a Link topology event.
const FAST_REFRESH_INTERVAL: Duration = Duration::from_millis(500);
/// How long after startup or a topology event the node stays on the fast cadence
/// before settling back to `status_interval`.
const FAST_REFRESH_WINDOW: Duration = Duration::from_secs(15);
/// Coalesce bursts of EasyTier events into at most one immediate refresh per gap.
const MIN_EVENT_REFRESH_GAP: Duration = Duration::from_millis(100);
/// Minimum interval between recycling stale `DirectIpv4` tunnels after a local
/// STUN public IPv4 transition (e.g. proxy TUN toggle or ISP IP change).
const PUBLIC_IP_RECYCLE_COOLDOWN: Duration = Duration::from_secs(60);

/// How a node presents itself to the account's other members.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NodeProfile {
    pub role: NodeRole,
    /// Advertised to the account's members (at most 64 bytes); `None` for
    /// hosts the account directory names.
    pub display_name: Option<String>,
}

/// What the node needs to start.
#[derive(Clone)]
pub struct NodeOptions {
    /// The rendered EasyTier configuration (holds the network secret).
    pub config_toml: String,
    pub network_name: String,
    /// The node hostname (the account device id for device nodes).
    pub hostname: String,
    /// The current join token, attached to every handshake it starts.
    pub join_token: Option<String>,
    /// How often the status is rebuilt while running.
    pub status_interval: Duration,
}

impl std::fmt::Debug for NodeOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NodeOptions")
            .field("network_name", &self.network_name)
            .field("hostname", &self.hostname)
            .field("status_interval", &self.status_interval)
            .finish_non_exhaustive()
    }
}

struct Inner {
    instance: Arc<NativeCoreInstance>,
    network_name: String,
    hostname: String,
    role: NodeRole,
    status: watch::Sender<MeshStatus>,
    seen: Mutex<HashMap<String, MeshPeer>>,
    obp_port: Mutex<Option<u16>>,
    subnets: Mutex<Option<(std::time::Instant, LocalSubnets)>>,
    last_public_ipv4: Mutex<Option<(Ipv4Addr, std::time::Instant)>>,
    refresh_wake: Notify,
}

/// A running node. Dropping it without [`LinkNode::stop`] stops the status
/// task but leaves the instance to stop with the runtime.
pub struct LinkNode {
    inner: Arc<Inner>,
    poller: Mutex<Option<JoinHandle<()>>>,
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl LinkNode {
    /// Starts a device node (fails when the configuration is refused or the
    /// listeners cannot bind).
    pub async fn start(options: NodeOptions) -> Result<Arc<Self>, String> {
        Self::start_as(options, NodeRole::Device).await
    }

    /// Starts a node in `role`. A controller's route info carries the
    /// controller flag, so the account's devices list it as a controller and
    /// do not probe it; render its config with
    /// [`crate::DeviceNodeConfig::render_as`] in the same role.
    pub async fn start_as(options: NodeOptions, role: NodeRole) -> Result<Arc<Self>, String> {
        Self::start_with(
            options,
            NodeProfile {
                role,
                display_name: None,
            },
        )
        .await
    }

    /// Starts a node with its role and the display name it advertises to
    /// the account's other members ([`MeshPeer::display_name`]).
    pub async fn start_with(
        options: NodeOptions,
        profile: NodeProfile,
    ) -> Result<Arc<Self>, String> {
        let role = profile.role;
        let config = TomlConfig::new_from_str(&options.config_toml)
            .map_err(|_| "the Link configuration was refused".to_string())?;
        easytier::openbitfun::set_controller(
            &options.network_name,
            &options.hostname,
            role.is_controller(),
        );
        easytier::openbitfun::set_display_name(
            &options.network_name,
            &options.hostname,
            profile.display_name.as_deref(),
        );
        easytier::openbitfun::set_join_token(
            &options.network_name,
            &options.hostname,
            options
                .join_token
                .as_ref()
                .map(|token| token.as_bytes().to_vec()),
        );
        let instance = create_instance_on_current_runtime(config)
            .map_err(|error| format!("failed to create the Link node: {error}"))?;
        // Subscribe before `start()` so early DHCP and relay peer events are never missed.
        let mut events = subscribe_native_instance_event(&instance);
        if let Err(error) = instance.start().await {
            instance.stop().await;
            easytier::openbitfun::set_join_token(&options.network_name, &options.hostname, None);
            easytier::openbitfun::set_controller(&options.network_name, &options.hostname, false);
            easytier::openbitfun::set_display_name(&options.network_name, &options.hostname, None);
            return Err(format!("failed to start the Link node: {error}"));
        }
        let mut initial = MeshStatus::new(MeshState::Running, None);
        initial.device_id = Some(options.hostname.clone());
        initial.role = role;
        let inner = Arc::new(Inner {
            instance,
            network_name: options.network_name,
            hostname: options.hostname,
            role,
            status: watch::channel(initial).0,
            seen: Mutex::new(HashMap::new()),
            obp_port: Mutex::new(None),
            subnets: Mutex::new(None),
            last_public_ipv4: Mutex::new(None),
            refresh_wake: Notify::new(),
        });
        let poll_inner = Arc::clone(&inner);
        let interval = options.status_interval.max(Duration::from_millis(200));
        let poller = tokio::spawn(async move {
            let mut fast_until = tokio::time::Instant::now() + FAST_REFRESH_WINDOW;
            let mut last_heartbeat = tokio::time::Instant::now() - interval;
            let mut force_publish = true;
            loop {
                let now = tokio::time::Instant::now();
                let heartbeat_due =
                    force_publish || now.saturating_duration_since(last_heartbeat) >= interval;
                poll_inner.refresh_with_policy(heartbeat_due).await;
                let refreshed_at = tokio::time::Instant::now();
                if heartbeat_due {
                    last_heartbeat = refreshed_at;
                }
                force_publish = false;
                let sleep_for = if refreshed_at < fast_until {
                    interval.min(FAST_REFRESH_INTERVAL)
                } else {
                    interval
                };
                let sleep = tokio::time::sleep(sleep_for);
                tokio::pin!(sleep);
                loop {
                    tokio::select! {
                        _ = &mut sleep => break,
                        _ = poll_inner.refresh_wake.notified() => {
                            fast_until = tokio::time::Instant::now() + FAST_REFRESH_WINDOW;
                            force_publish = true;
                            let gap = refreshed_at + MIN_EVENT_REFRESH_GAP;
                            if tokio::time::Instant::now() < gap {
                                tokio::time::sleep_until(gap).await;
                            }
                            break;
                        }
                        event = recv_topology_event(&mut events) => {
                            match event {
                                TopologyEvent::Relevant => {
                                    fast_until = tokio::time::Instant::now() + FAST_REFRESH_WINDOW;
                                    let gap = refreshed_at + MIN_EVENT_REFRESH_GAP;
                                    if tokio::time::Instant::now() < gap {
                                        tokio::time::sleep_until(gap).await;
                                    }
                                    break;
                                }
                                TopologyEvent::Closed => {
                                    events = None;
                                }
                            }
                        }
                    }
                }
            }
        });
        Ok(Arc::new(Self {
            inner,
            poller: Mutex::new(Some(poller)),
        }))
    }

    /// Replaces the join token new handshakes carry.
    pub fn set_join_token(&self, token: Option<&str>) {
        easytier::openbitfun::set_join_token(
            &self.inner.network_name,
            &self.inner.hostname,
            token.map(|token| token.as_bytes().to_vec()),
        );
    }

    /// Stops the node and closes every stream it carries.
    pub async fn stop(&self) {
        if let Some(poller) = lock(&self.poller).take() {
            poller.abort();
        }
        self.inner.instance.stop().await;
        easytier::openbitfun::set_join_token(&self.inner.network_name, &self.inner.hostname, None);
        easytier::openbitfun::set_controller(&self.inner.network_name, &self.inner.hostname, false);
        easytier::openbitfun::set_display_name(
            &self.inner.network_name,
            &self.inner.hostname,
            None,
        );
        self.inner.status.send_modify(|status| {
            status.state = MeshState::Stopped;
            status.peers.clear();
            status.relay_nodes.clear();
            status.updated_at_ms = crate::now_ms();
        });
    }

    /// Whether the instance stopped (on its own or through [`Self::stop`]).
    pub fn has_stopped(&self) -> bool {
        matches!(
            self.inner.instance.state(),
            easytier_core::instance::CoreInstanceState::Stopping
                | easytier_core::instance::CoreInstanceState::Stopped
        )
    }

    pub fn network_name(&self) -> &str {
        &self.inner.network_name
    }

    pub fn hostname(&self) -> &str {
        &self.inner.hostname
    }

    /// The role this node joined with.
    pub fn role(&self) -> NodeRole {
        self.inner.role
    }

    /// Changes the display name this node advertises (members see it after
    /// the next route update, within seconds).
    pub fn set_display_name(&self, name: Option<&str>) {
        easytier::openbitfun::set_display_name(
            &self.inner.network_name,
            &self.inner.hostname,
            name,
        );
    }

    /// The latest status (rebuilt every status interval).
    pub fn status(&self) -> MeshStatus {
        self.inner.status.borrow().clone()
    }

    /// Notified whenever the status is rebuilt.
    pub fn subscribe(&self) -> watch::Receiver<MeshStatus> {
        self.inner.status.subscribe()
    }

    /// Rebuilds the status now.
    pub async fn refresh_status(&self) -> MeshStatus {
        self.inner.refresh().await;
        self.status()
    }

    /// This node's virtual IPv4 address, once assigned.
    pub async fn virtual_ip(&self) -> Option<Ipv4Addr> {
        self.inner
            .instance
            .node_snapshot()
            .await
            .ipv4_addr
            .map(|inet| inet.address())
    }

    /// The virtual address of the device named `device_id`, from the live
    /// route table.
    pub async fn resolve(&self, device_id: &str) -> Option<Ipv4Addr> {
        self.resolve_member(device_id).await.map(|(ip, _)| ip)
    }

    /// The virtual address and role of the member named `device_id`.
    ///
    /// When duplicate peer IDs exist transiently for the same `device_id`
    /// (for example right after a restart), picks the highest-ranked live
    /// route using the same preference order as [`MeshStatus::peers`].
    pub async fn resolve_member(&self, device_id: &str) -> Option<(Ipv4Addr, NodeRole)> {
        let routes = self.inner.instance.route_snapshots().await;
        let direct = self.inner.instance.peer_snapshots().await;
        let subnets = self.inner.cached_subnets();
        let direct_by_peer = collect_direct_by_peer(&direct, &subnets);
        let relay_ids: std::collections::HashSet<u32> = routes
            .iter()
            .filter(|route| {
                is_relay_route(
                    route
                        .feature_flag
                        .is_some_and(|flags| flags.is_public_server),
                    route.ipv4_addr.and_then(|inet| inet.address).is_some(),
                )
            })
            .map(|route| route.peer_id)
            .collect();

        let route = routes
            .into_iter()
            .filter(|route| route.hostname == device_id)
            .filter_map(|route| {
                let ip = route
                    .ipv4_addr
                    .and_then(|inet| inet.address)
                    .map(Ipv4Addr::from)?;
                let (route_kind, latency_ms) = match direct_by_peer.get(&route.peer_id) {
                    Some((route_kind, latency, _, _)) => (*route_kind, *latency),
                    None => (
                        if relay_ids.contains(&route.next_hop_peer_id) {
                            MeshRoute::RelayedServer
                        } else {
                            MeshRoute::RelayedPeer
                        },
                        (route.path_latency > 0).then_some(f64::from(route.path_latency)),
                    ),
                };
                let (unmeasured, latency_us) = latency_rank_us(latency_ms);
                let role =
                    role_from_flag(route.feature_flag.is_some_and(|flags| flags.obf_controller));
                let rank = (
                    route_preference_tier(Some(route_kind)),
                    unmeasured,
                    latency_us,
                    route.cost.max(1) as u32,
                    route.peer_id,
                );
                Some((rank, ip, role))
            })
            .min_by_key(|(rank, _, _)| *rank)?;
        Some((route.1, route.2))
    }

    /// The device whose virtual address is `ip`.
    pub async fn device_for_ip(&self, ip: Ipv4Addr) -> Option<String> {
        self.inner
            .instance
            .route_snapshots()
            .await
            .into_iter()
            .find(|route| {
                route
                    .ipv4_addr
                    .and_then(|inet| inet.address)
                    .map(Ipv4Addr::from)
                    == Some(ip)
            })
            .map(|route| route.hostname)
    }

    /// Opens a virtual TCP stream to `port` on the device `device_id`.
    pub async fn connect(
        &self,
        device_id: &str,
        port: u16,
        timeout: Duration,
    ) -> Result<LinkStream, String> {
        let (ip, role) = self.resolve_member(device_id).await.ok_or_else(|| {
            format!("mesh_unreachable: device {device_id} is not in the account network")
        })?;
        if role.is_controller() {
            return Err(format!(
                "mesh_controller: {device_id} is a controller (phone app or browser) and serves no backend"
            ));
        }
        self.connect_addr(SocketAddr::from((ip, port)), timeout)
            .await
            .map(|stream| stream.with_peer_device(device_id.to_string()))
    }

    /// Waits until this node has its virtual address (DHCP), up to
    /// `timeout`. Streams opened before that would be reset when the address
    /// is assigned.
    pub async fn wait_for_address(&self, timeout: Duration) -> Result<Ipv4Addr, String> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            if let Some(ip) = self.virtual_ip().await {
                return Ok(ip);
            }
            if tokio::time::Instant::now() >= deadline {
                return Err("mesh_unavailable: this device has no Link address yet".to_string());
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    /// Opens a virtual TCP stream to `addr` (a virtual address).
    pub async fn connect_addr(
        &self,
        addr: SocketAddr,
        timeout: Duration,
    ) -> Result<LinkStream, String> {
        self.wait_for_address(timeout).await?;
        let stream: DataPlaneTcpStream = self
            .inner
            .instance
            .data_plane_tcp_connect(addr, timeout)
            .await
            .map_err(|error| format!("mesh_unreachable: {addr}: {error}"))?;
        Ok(LinkStream::new(stream, addr, self.obp_routes(addr.port())))
    }

    /// Listens for virtual TCP streams on `port` of this node's address.
    pub async fn bind(&self, port: u16, timeout: Duration) -> Result<LinkListener, String> {
        let listener: DataPlaneTcpListener = self
            .inner
            .instance
            .data_plane_tcp_bind(port, timeout)
            .await
            .map_err(|error| format!("failed to listen on Link port {port}: {error}"))?;
        Ok(LinkListener::new(listener, self.obp_routes(port)))
    }

    fn obp_routes(&self, port: u16) -> Option<watch::Receiver<MeshStatus>> {
        (crate::MESH_OBP_PORT_FIRST..=crate::MESH_OBP_PORT_LAST)
            .contains(&port)
            .then(|| self.subscribe())
    }

    /// Binds a virtual UDP socket on `port` of this node's EasyTier virtual address.
    ///
    /// Pass `port == 0` to request an ephemeral virtual UDP port.
    pub async fn bind_udp(&self, port: u16, timeout: Duration) -> Result<LinkUdpSocket, String> {
        self.wait_for_address(timeout).await?;
        let socket: DataPlaneUdpSocket = self
            .inner
            .instance
            .data_plane_udp_bind(port, timeout)
            .await
            .map_err(|error| format!("failed to bind Link UDP port {port}: {error}"))?;
        Ok(LinkUdpSocket::new(socket))
    }

    /// Binds a virtual UDP socket on the first free port in `[first, last]` (inclusive).
    ///
    /// Use this with [`crate::MESH_SUNSHINE_PORT_FIRST`]..=[`crate::MESH_SUNSHINE_PORT_LAST`]
    /// so packets stay within Link's `udp_whitelist`.
    pub async fn bind_udp_in_range(
        &self,
        first: u16,
        last: u16,
        timeout: Duration,
    ) -> Result<LinkUdpSocket, String> {
        self.wait_for_address(timeout).await?;
        let mut last_err = "no ports in range".to_string();
        for port in first..=last {
            match self.bind_udp(port, timeout).await {
                Ok(sock) => return Ok(sock),
                Err(err) => last_err = err,
            }
        }
        Err(format!(
            "failed to bind Link UDP in range {first}..={last}: {last_err}"
        ))
    }

    /// Returns the virtual IPv4 address currently assigned to `device_id`, if reachable.
    pub async fn peer_virtual_ip(&self, device_id: &str) -> Option<Ipv4Addr> {
        self.resolve_member(device_id).await.map(|(ip, _)| ip)
    }

    /// Returns the current route snapshot for `device_id` (`direct_lan`, `direct_ipv4`,
    /// `relayed_peer`, `relayed_server`, latency, etc.).
    pub fn peer_route(&self, device_id: &str) -> Option<MeshRoute> {
        self.status()
            .peers
            .into_iter()
            .find(|peer| peer.hostname == device_id)
            .and_then(|peer| peer.route)
    }

    /// Closes this node's direct connections to `device_id` (LAN or
    /// hole-punched); its streams continue through the relay, and P2P is
    /// attempted again as usual. Returns how many connections closed. For
    /// diagnostics and for hosts that know a network path just changed.
    pub async fn close_direct_paths(&self, device_id: &str) -> usize {
        let peer_ids: std::collections::HashSet<u32> = self
            .inner
            .instance
            .route_snapshots()
            .await
            .into_iter()
            .filter(|route| route.hostname == device_id)
            .map(|route| route.peer_id)
            .collect();
        if peer_ids.is_empty() {
            return 0;
        }
        let mut closed = 0;
        for peer in self.inner.instance.peer_snapshots().await {
            if !peer_ids.contains(&peer.peer_id) {
                continue;
            }
            for conn in peer.conns.iter().filter(|conn| !conn.is_closed) {
                let Ok(conn_id) = conn.conn_id.parse() else {
                    continue;
                };
                if self
                    .inner
                    .instance
                    .close_peer_conn(peer.peer_id, &conn_id)
                    .await
                    .is_ok()
                {
                    closed += 1;
                }
            }
        }
        closed
    }

    /// Records the OBP listener port reported in the status.
    pub fn set_obp_port(&self, port: Option<u16>) {
        *lock(&self.inner.obp_port) = port;
        self.inner
            .status
            .send_modify(|status| status.obp_port = port);
        // Binding the OBP listener means DHCP just assigned this node's
        // virtual IP: refresh immediately so virtual_ip and peers propagate
        // without waiting for the next timer tick.
        if port.is_some() {
            self.inner.refresh_wake.notify_one();
        }
    }
}

#[cfg(test)]
impl LinkNode {
    /// Test hook: dials `url` directly (a manual peer), as a punched or LAN
    /// connection would.
    pub(crate) fn add_direct_peer(&self, url: &str) {
        self.inner
            .instance
            .add_connector(url.parse().expect("peer url"))
            .expect("add connector");
    }

    /// Test hook: forgets the manual peer `url` and closes the direct
    /// connections to `device_id`.
    pub(crate) async fn drop_direct_peer(&self, url: &str, device_id: &str) -> usize {
        self.inner
            .instance
            .remove_connector(&url.parse().expect("peer url"));
        self.close_direct_paths(device_id).await
    }
}

impl Drop for LinkNode {
    fn drop(&mut self) {
        if let Some(poller) = lock(&self.poller).take() {
            poller.abort();
        }
    }
}

/// The role a route advertises (`PeerFeatureFlag.obf_controller`).
fn role_from_flag(controller: bool) -> NodeRole {
    if controller {
        NodeRole::Controller
    } else {
        NodeRole::Device
    }
}

enum TopologyEvent {
    Relevant,
    Closed,
}

fn is_topology_event(event: &GlobalCtxEvent) -> bool {
    matches!(
        event,
        GlobalCtxEvent::PeerAdded(_)
            | GlobalCtxEvent::PeerRemoved(_)
            | GlobalCtxEvent::PeerConnAdded(_)
            | GlobalCtxEvent::PeerConnRemoved(_)
            | GlobalCtxEvent::DhcpIpv4Changed(_, _)
            | GlobalCtxEvent::DhcpIpv4Conflicted(_)
    )
}

async fn recv_topology_event(events: &mut Option<EventBusSubscriber>) -> TopologyEvent {
    let Some(rx) = events.as_mut() else {
        return std::future::pending().await;
    };
    loop {
        match rx.recv().await {
            Ok(event) if is_topology_event(&event) => return TopologyEvent::Relevant,
            Ok(_) => {}
            Err(broadcast::error::RecvError::Lagged(_)) => return TopologyEvent::Relevant,
            Err(broadcast::error::RecvError::Closed) => return TopologyEvent::Closed,
        }
    }
}

type DirectPeerSummary = (MeshRoute, Option<f64>, f64, Option<String>);

fn is_proxy_fake_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 198 && (b == 18 || b == 19)
}

fn extract_stable_public_ipv4(public_ips: &[String]) -> Option<Ipv4Addr> {
    let mut unique = std::collections::HashSet::new();
    for raw in public_ips {
        let Ok(ip) = raw.parse::<Ipv4Addr>() else {
            continue;
        };
        if ip.is_loopback()
            || ip.is_private()
            || ip.is_link_local()
            || ip.is_unspecified()
            || ip.is_multicast()
            || is_proxy_fake_ipv4(ip)
        {
            continue;
        }
        unique.insert(ip);
    }
    if unique.len() == 1 {
        unique.into_iter().next()
    } else {
        None
    }
}

fn route_preference_tier(route: Option<MeshRoute>) -> u8 {
    match route {
        Some(MeshRoute::DirectLan) => 0,
        Some(MeshRoute::DirectIpv6) => 1,
        Some(MeshRoute::DirectIpv4) => 2,
        Some(MeshRoute::RelayedPeer) => 3,
        Some(MeshRoute::RelayedServer) => 4,
        None => 5,
    }
}

fn role_sort_key(role: NodeRole) -> u8 {
    match role {
        NodeRole::Device => 0,
        NodeRole::Controller => 1,
    }
}

fn latency_rank_us(latency_ms: Option<f64>) -> (bool, u64) {
    match latency_ms {
        Some(ms) if ms.is_finite() && ms > 0.0 => (false, (ms * 1000.0).round() as u64),
        _ => (true, u64::MAX),
    }
}

fn peer_preference_key(peer: &MeshPeer) -> (bool, u8, bool, u64, u32, u32) {
    let (unmeasured, latency_us) = latency_rank_us(peer.latency_ms);
    (
        peer.virtual_ip.is_empty(),
        route_preference_tier(peer.route),
        unmeasured,
        latency_us,
        peer.hops,
        peer.peer_id.parse::<u32>().unwrap_or(u32::MAX),
    )
}

fn dedup_peers(peers: Vec<MeshPeer>) -> Vec<MeshPeer> {
    let mut best_by_member: HashMap<(String, u8), MeshPeer> = HashMap::with_capacity(peers.len());
    for peer in peers {
        let key = (peer.hostname.clone(), role_sort_key(peer.role));
        match best_by_member.entry(key) {
            std::collections::hash_map::Entry::Vacant(slot) => {
                slot.insert(peer);
            }
            std::collections::hash_map::Entry::Occupied(mut slot) => {
                if peer_preference_key(&peer) < peer_preference_key(slot.get()) {
                    slot.insert(peer);
                }
            }
        }
    }
    let mut deduped: Vec<MeshPeer> = best_by_member.into_values().collect();
    deduped.sort_by(|a, b| {
        a.hostname
            .cmp(&b.hostname)
            .then_with(|| role_sort_key(a.role).cmp(&role_sort_key(b.role)))
    });
    deduped
}

fn is_relay_route(is_public_server: bool, has_ipv4: bool) -> bool {
    is_public_server || !has_ipv4
}

fn collect_direct_by_peer(
    direct: &[easytier_core::peers::peer_manager::PeerSnapshot],
    subnets: &LocalSubnets,
) -> HashMap<u32, DirectPeerSummary> {
    // Direct connections by peer id: (route, latency ms, loss, tunnel).
    // Prefer measured connections over unmeasured (0 us) ones, then LAN
    // over WAN direct tunnels, then lowest latency.
    let mut direct_by_peer = HashMap::new();
    for peer in direct {
        let best = peer
            .conns
            .iter()
            .filter(|conn| !conn.is_closed)
            .map(|conn| {
                let remote = conn
                    .tunnel
                    .as_ref()
                    .and_then(|tunnel| tunnel.remote_addr.as_ref())
                    .map(|url| url.url.clone())
                    .unwrap_or_default();
                let route_kind = direct_route_for(&remote, subnets);
                let latency_us = conn.stats.map(|stats| stats.latency_us).unwrap_or(0);
                let rank = (
                    latency_us == 0,
                    route_kind != MeshRoute::DirectLan,
                    if latency_us > 0 { latency_us } else { u64::MAX },
                );
                (rank, conn, route_kind)
            })
            .min_by_key(|(rank, _, _)| *rank);
        if let Some((_, conn, route_kind)) = best {
            let tunnel = conn
                .tunnel
                .as_ref()
                .map(|tunnel| tunnel.tunnel_type.clone())
                .filter(|kind| !kind.is_empty());
            direct_by_peer.insert(
                peer.peer_id,
                (
                    route_kind,
                    conn.stats.map(|stats| stats.latency_us as f64 / 1000.0),
                    f64::from(conn.loss_rate),
                    tunnel,
                ),
            );
        }
    }
    direct_by_peer
}

impl Inner {
    fn cached_subnets(&self) -> LocalSubnets {
        let mut cache = lock(&self.subnets);
        match cache.as_ref() {
            Some((at, subnets)) if at.elapsed() < Duration::from_secs(30) => subnets.clone(),
            _ => {
                let subnets = local_subnets();
                *cache = Some((std::time::Instant::now(), subnets.clone()));
                subnets
            }
        }
    }

    async fn recycle_stale_wan_paths_if_public_ip_changed(
        &self,
        public_ips: &[String],
        direct: &[easytier_core::peers::peer_manager::PeerSnapshot],
        relay_ids: &std::collections::HashSet<u32>,
        subnets: &LocalSubnets,
    ) {
        let Some(current_ip) = extract_stable_public_ipv4(public_ips) else {
            return;
        };
        let previous_ip = {
            let mut slot = lock(&self.last_public_ipv4);
            match *slot {
                None => {
                    *slot = Some((current_ip, std::time::Instant::now()));
                    None
                }
                Some((prev_ip, _)) if prev_ip == current_ip => None,
                Some((prev_ip, last_at)) if last_at.elapsed() >= PUBLIC_IP_RECYCLE_COOLDOWN => {
                    *slot = Some((current_ip, std::time::Instant::now()));
                    Some(prev_ip)
                }
                Some(_) => None,
            }
        };
        let Some(prev_ip) = previous_ip else {
            return;
        };

        let mut closed = 0usize;
        for peer in direct {
            if relay_ids.contains(&peer.peer_id) {
                continue;
            }
            for conn in peer.conns.iter().filter(|conn| !conn.is_closed) {
                let remote = conn
                    .tunnel
                    .as_ref()
                    .and_then(|tunnel| tunnel.remote_addr.as_ref())
                    .map(|url| url.url.as_str())
                    .unwrap_or_default();
                if direct_route_for(remote, subnets) != MeshRoute::DirectIpv4 {
                    continue;
                }
                let Ok(conn_id) = conn.conn_id.parse() else {
                    continue;
                };
                if self
                    .instance
                    .close_peer_conn(peer.peer_id, &conn_id)
                    .await
                    .is_ok()
                {
                    closed += 1;
                }
            }
        }
        if closed > 0 {
            log::info!(
                "Local STUN public IPv4 changed ({prev_ip} -> {current_ip}); recycled {closed} stale DirectIpv4 tunnel(s)"
            );
        }
    }

    async fn refresh(&self) {
        self.refresh_with_policy(true).await;
    }

    async fn refresh_with_policy(&self, always_publish: bool) {
        let now = crate::now_ms();
        let node = self.instance.node_snapshot().await;
        let routes = self.instance.route_snapshots().await;
        let direct = self.instance.peer_snapshots().await;
        let subnets = self.cached_subnets();
        let relay_ids: std::collections::HashSet<u32> = routes
            .iter()
            .filter(|route| {
                is_relay_route(
                    route
                        .feature_flag
                        .is_some_and(|flags| flags.is_public_server),
                    route.ipv4_addr.and_then(|inet| inet.address).is_some(),
                )
            })
            .map(|route| route.peer_id)
            .collect();
        self.recycle_stale_wan_paths_if_public_ip_changed(
            &node.stun_info.public_ip,
            &direct,
            &relay_ids,
            &subnets,
        )
        .await;
        let direct_by_peer = collect_direct_by_peer(&direct, &subnets);

        let hostname_by_peer: HashMap<u32, String> = routes
            .iter()
            .map(|route| (route.peer_id, route.hostname.clone()))
            .collect();
        let mut peers = Vec::new();
        let mut relays = Vec::new();
        for route in &routes {
            if relay_ids.contains(&route.peer_id) {
                let direct = direct_by_peer.get(&route.peer_id);
                relays.push(MeshRelayNode {
                    name: route
                        .hostname
                        .trim_start_matches("PublicServer_")
                        .to_string(),
                    latency_ms: direct.and_then(|(_, latency, _, _)| *latency),
                    tunnel: direct.and_then(|(_, _, _, tunnel)| tunnel.clone()),
                });
                continue;
            }
            let virtual_ip = route
                .ipv4_addr
                .and_then(|inet| inet.address)
                .map(|addr| Ipv4Addr::from(addr).to_string())
                .unwrap_or_default();
            let relay_via = (!relay_ids.contains(&route.next_hop_peer_id)
                && !direct_by_peer.contains_key(&route.peer_id))
            .then(|| hostname_by_peer.get(&route.next_hop_peer_id).cloned())
            .flatten();
            let (route_kind, latency_ms, loss_rate, tunnel) =
                match direct_by_peer.get(&route.peer_id) {
                    Some((route_kind, latency, loss, tunnel)) => {
                        (*route_kind, *latency, Some(*loss), tunnel.clone())
                    }
                    None => (
                        if relay_ids.contains(&route.next_hop_peer_id) {
                            MeshRoute::RelayedServer
                        } else {
                            MeshRoute::RelayedPeer
                        },
                        (route.path_latency > 0).then_some(f64::from(route.path_latency)),
                        None,
                        None,
                    ),
                };
            peers.push(MeshPeer {
                peer_id: route.peer_id.to_string(),
                hostname: route.hostname.clone(),
                virtual_ip,
                path: route_kind.path(),
                route: Some(route_kind),
                relay_via: (route_kind == MeshRoute::RelayedPeer)
                    .then_some(relay_via)
                    .flatten(),
                hops: route.cost.max(1) as u32,
                role: role_from_flag(route.feature_flag.is_some_and(|flags| flags.obf_controller)),
                display_name: (!route.obf_display_name.is_empty())
                    .then(|| route.obf_display_name.clone()),
                latency_ms,
                loss_rate,
                tunnel,
                nat_type: route
                    .stun_info
                    .as_ref()
                    .and_then(|stun| nat_type_name(stun.udp_nat_type))
                    .map(str::to_string),
                easytier_version: (!route.version.is_empty()).then(|| route.version.clone()),
                last_seen_ms: Some(now),
            });
        }
        let peers = dedup_peers(peers);

        let recent_peers = {
            let mut seen = lock(&self.seen);
            for peer in &peers {
                seen.insert(peer.hostname.clone(), peer.clone());
            }
            seen.retain(|_, peer| {
                peer.last_seen_ms
                    .is_some_and(|at| now.saturating_sub(at) < RECENT_PEER_TTL_MS)
            });
            let mut recent: Vec<MeshPeer> = seen
                .values()
                .filter(|peer| peer.last_seen_ms != Some(now))
                .cloned()
                .collect();
            recent.sort_by(|a, b| a.hostname.cmp(&b.hostname));
            recent
        };

        let obp_port = *lock(&self.obp_port);
        let mut next = MeshStatus::new(MeshState::Running, None);
        next.device_id = Some(self.hostname.clone());
        next.role = self.role;
        next.virtual_ip = node.ipv4_addr.map(|inet| inet.address().to_string());
        next.nat_type = nat_type_name(node.stun_info.udp_nat_type).map(str::to_string);
        next.obp_port = obp_port;
        next.peers = peers;
        next.recent_peers = recent_peers;
        next.relay_nodes = relays;
        next.updated_at_ms = now;
        if always_publish {
            self.status.send_replace(next);
        } else {
            self.status.send_if_modified(|current| {
                let changed = current.differs_materially(&next);
                if changed {
                    *current = next;
                }
                changed
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn peer(
        peer_id: &str,
        hostname: &str,
        virtual_ip: &str,
        route: MeshRoute,
        latency_ms: Option<f64>,
        hops: u32,
    ) -> MeshPeer {
        MeshPeer {
            peer_id: peer_id.into(),
            hostname: hostname.into(),
            virtual_ip: virtual_ip.into(),
            path: route.path(),
            route: Some(route),
            relay_via: None,
            hops,
            role: NodeRole::Device,
            display_name: None,
            latency_ms,
            loss_rate: Some(0.0),
            tunnel: Some("udp".into()),
            nat_type: None,
            easytier_version: None,
            last_seen_ms: Some(1),
        }
    }

    #[test]
    fn dedup_peers_prefers_lan_then_lower_latency_and_valid_ip() {
        let peers = vec![
            peer(
                "300",
                "dev-a",
                "10.126.126.2",
                MeshRoute::DirectIpv4,
                Some(39.0),
                1,
            ),
            peer(
                "200",
                "dev-a",
                "10.126.126.3",
                MeshRoute::DirectLan,
                Some(21.0),
                1,
            ),
            peer("100", "dev-a", "", MeshRoute::DirectLan, Some(1.0), 1),
            peer(
                "500",
                "dev-b",
                "10.126.126.4",
                MeshRoute::DirectIpv4,
                Some(399.0),
                1,
            ),
            peer(
                "400",
                "dev-b",
                "10.126.126.5",
                MeshRoute::DirectIpv4,
                Some(27.3),
                1,
            ),
            peer(
                "600",
                "dev-b",
                "10.126.126.6",
                MeshRoute::RelayedServer,
                Some(140.0),
                2,
            ),
        ];

        let deduped = dedup_peers(peers);
        assert_eq!(deduped.len(), 2);
        assert_eq!(deduped[0].hostname, "dev-a");
        assert_eq!(deduped[0].peer_id, "200");
        assert_eq!(deduped[0].route, Some(MeshRoute::DirectLan));
        assert_eq!(deduped[1].hostname, "dev-b");
        assert_eq!(deduped[1].peer_id, "400");
        assert_eq!(deduped[1].latency_ms, Some(27.3));
    }

    #[test]
    fn stable_public_ipv4_rejects_fake_ip_private_and_ambiguous_sets() {
        assert_eq!(
            extract_stable_public_ipv4(&["121.36.124.31".into()]),
            Some(Ipv4Addr::new(121, 36, 124, 31))
        );
        assert_eq!(
            extract_stable_public_ipv4(&["121.36.124.31".into(), "121.36.124.31".into()]),
            Some(Ipv4Addr::new(121, 36, 124, 31))
        );
        assert_eq!(extract_stable_public_ipv4(&["198.18.0.1".into()]), None);
        assert_eq!(extract_stable_public_ipv4(&["192.168.1.79".into()]), None);
        assert_eq!(
            extract_stable_public_ipv4(&["38.181.82.190".into(), "121.36.124.31".into()]),
            None
        );
    }
}

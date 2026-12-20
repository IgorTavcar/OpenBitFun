use std::{
    collections::HashSet,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::{Arc, Weak},
    time::Duration,
};

use anyhow::Context;
use async_trait::async_trait;
use quanta::Instant;
use rand::Rng;
use serde::{Deserialize, Serialize};
use tokio::task::JoinSet;
use url::{Host, Url};

use crate::{
    config::PeerId,
    connectivity::hole_punch::policy::{should_background_p2p_with_peer, should_try_p2p_with_peer},
    connectivity::stun::{StunInfoProvider, StunSocketMapper},
    connectivity::{
        LocalListenerUrls,
        protocol::{
            ClientProtocolUpgrader, ProtocolTransport, protocol_transport, protocol_uses_udp,
        },
        transport::{self, ConnectedTransport, UdpSessionMode},
    },
    foundation::expiring_set::ExpiringSet,
    foundation::task::{PeerTaskLauncher, PeerTaskManager},
    host::dns::DnsResolver,
    peers::{
        PeerConnectionOrigin, conn::peer_conn::PeerConnId,
        foreign_network::ForeignNetworkRpcRegistrar, peer_manager::PeerManagerCore,
        peer_rpc::PeerRpcManager,
    },
    process_runtime::ProtectedTcpPortRegistry,
    proto::{
        common::Void,
        peer_rpc::{
            DirectConnectorRpc, DirectConnectorRpcClientFactory,
            DirectConnectorRpcServer as GeneratedDirectConnectorRpcServer, GetIpListRequest,
            GetIpListResponse, SendUdpHolePunchPacketRequest,
        },
        rpc_types::{self, controller::BaseController},
    },
    socket::{
        IpVersion, SocketContext, is_proxy_fake_ipv4,
        tcp::{TcpBindOptions, TcpSocketPurpose},
        udp::{
            PreferredIpv6Source, UdpBindOptions, VirtualUdpSocket, VirtualUdpSocketFactory,
            send_v4_hole_punch_control_packet, send_v6_hole_punch_control_packet,
        },
    },
    tunnel::Tunnel,
};

use super::manual::{
    ManualConnectorHost, ManualInterfaceAddrs, collect_bind_addrs, convert_idn_to_ascii,
    resolve_remote_addr, resolve_url_addrs,
};

mod udp;

const DIRECT_CONNECTOR_BLACKLIST_TIMEOUT: Duration = Duration::from_secs(300);
const INVALID_SERVICE_BLACKLIST_TIMEOUT: Duration = Duration::from_secs(3600);
const DIRECT_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
/// OpenBitFun: brief Happy-Eyeballs head start for same-LAN direct candidates
/// so devices on one network connect over the LAN before public/hairpin paths
/// are dialed.
const DIRECT_LAN_HEAD_START: Duration = Duration::from_millis(200);
const DIRECT_TASK_LOOP_INTERVAL_MS: u64 = 5000;
const MAX_IPV6_HOLE_PUNCH_CONNECTOR_ADDRS: usize = 16;
const MAX_UDP_HOLE_PUNCH_CONNECTOR_ADDRS: usize = 16;

#[async_trait]
pub trait DirectConnectorHost: ManualConnectorHost {
    async fn collect_ip_addrs(&self, context: &SocketContext) -> GetIpListResponse;

    async fn collect_foreign_ip_addrs(&self, context: &SocketContext) -> GetIpListResponse {
        self.collect_ip_addrs(context).await
    }

    fn mapped_listeners(&self) -> Vec<Url>;

    fn is_local_ip(&self, ip: &IpAddr) -> bool;

    async fn preferred_ipv6_source(
        &self,
        ip: Ipv6Addr,
        context: SocketContext,
    ) -> Option<PreferredIpv6Source>;

    async fn preferred_foreign_ipv6_source(
        &self,
        ip: Ipv6Addr,
        context: SocketContext,
    ) -> Option<PreferredIpv6Source> {
        self.preferred_ipv6_source(ip, context).await
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DirectTransport {
    Tcp(TcpSocketPurpose),
    Udp(UdpSessionMode),
}

impl DirectTransport {
    fn from_url(url: &Url) -> anyhow::Result<Self> {
        match protocol_transport(url.scheme()) {
            Some(ProtocolTransport::Tcp) => Ok(Self::Tcp(TcpSocketPurpose::DirectConnect)),
            Some(ProtocolTransport::FakeTcp) => Ok(Self::Tcp(TcpSocketPurpose::FakeTcp)),
            Some(ProtocolTransport::Udp(mode)) => Ok(Self::Udp(mode)),
            None => anyhow::bail!("unsupported direct transport scheme: {}", url.scheme()),
        }
    }

    fn is_udp(self) -> bool {
        matches!(self, Self::Udp(_))
    }

    fn supports_interface_bind(self) -> bool {
        !matches!(self, Self::Tcp(TcpSocketPurpose::FakeTcp))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DirectConnectorOptions {
    pub default_protocol: String,
    pub enable_ipv6: bool,
    pub allow_public_server: bool,
    pub bind_device: bool,
    pub allow_interface_bind: bool,
    pub tcp_bind: TcpBindOptions,
    pub udp_bind: UdpBindOptions,
    #[serde(skip)]
    pub testing: bool,
}

impl Default for DirectConnectorOptions {
    fn default() -> Self {
        Self {
            default_protocol: "tcp".to_owned(),
            enable_ipv6: true,
            allow_public_server: false,
            bind_device: false,
            allow_interface_bind: true,
            tcp_bind: TcpBindOptions::default(),
            udp_bind: UdpBindOptions::direct_connect(),
            testing: false,
        }
    }
}

impl DirectConnectorOptions {
    fn socket_context(&self, transport: DirectTransport, ip_version: IpVersion) -> SocketContext {
        let context = match transport {
            DirectTransport::Tcp(_) => self.tcp_bind.context.clone(),
            DirectTransport::Udp(_) => self.udp_bind.context.clone(),
        };
        context.with_ip_version(ip_version)
    }
}

#[derive(Debug, Hash, Eq, PartialEq, Clone)]
struct ListenerBlacklistKey(PeerId, String);

struct DirectConnectorData<H>
where
    H: DirectConnectorHost,
{
    peer_manager: Arc<PeerManagerCore>,
    host: Arc<H>,
    protected_tcp_ports: Arc<ProtectedTcpPortRegistry>,
    stun: Arc<dyn StunSocketMapper<<H as VirtualUdpSocketFactory>::Socket>>,
    running_listeners: Arc<dyn LocalListenerUrls>,
    dns: Arc<dyn DnsResolver>,
    protocol:
        Arc<dyn ClientProtocolUpgrader<<H as crate::socket::tcp::VirtualTcpSocketFactory>::Socket>>,
    options: DirectConnectorOptions,
    listener_blacklist: ExpiringSet<ListenerBlacklistKey>,
    peer_blacklist: ExpiringSet<PeerId>,
    /// OpenBitFun: rate-limits one-shot same-subnet LAN upgrade attempts for
    /// peers that already connected over a WAN/hairpin direct tunnel.
    lan_upgrade_blacklist: ExpiringSet<PeerId>,
}

impl<H> std::fmt::Debug for DirectConnectorData<H>
where
    H: DirectConnectorHost,
{
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DirectConnectorData")
            .field("peer_id", &self.peer_manager.my_peer_id())
            .field("network_name", &self.peer_manager.network_name())
            .finish()
    }
}

pub(crate) struct DirectConnectorManager<H>
where
    H: DirectConnectorHost,
{
    data: Arc<DirectConnectorData<H>>,
    client: PeerTaskManager<DirectConnectorLauncher<H>>,
}

impl<H> DirectConnectorManager<H>
where
    H: DirectConnectorHost,
{
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new_with_running_listeners(
        peer_manager: Arc<PeerManagerCore>,
        host: Arc<H>,
        protected_tcp_ports: Arc<ProtectedTcpPortRegistry>,
        stun: Arc<dyn StunSocketMapper<<H as VirtualUdpSocketFactory>::Socket>>,
        running_listeners: Arc<dyn LocalListenerUrls>,
        dns: Arc<dyn DnsResolver>,
        protocol: Arc<
            dyn ClientProtocolUpgrader<<H as crate::socket::tcp::VirtualTcpSocketFactory>::Socket>,
        >,
        options: DirectConnectorOptions,
    ) -> Self {
        let data = Arc::new(DirectConnectorData {
            peer_manager: peer_manager.clone(),
            host,
            protected_tcp_ports,
            stun,
            running_listeners,
            dns,
            protocol,
            options,
            listener_blacklist: ExpiringSet::default(),
            peer_blacklist: ExpiringSet::default(),
            lan_upgrade_blacklist: ExpiringSet::default(),
        });
        let client = PeerTaskManager::new_with_external_signal(
            DirectConnectorLauncher(data.clone()),
            Some(peer_manager.p2p_demand_notify()),
        );
        Self { data, client }
    }

    pub fn run(&self) {
        self.run_as_server();
        self.run_as_client();
    }

    pub fn run_as_server(&self) {
        self.data
            .peer_manager
            .get_peer_rpc_mgr()
            .rpc_server()
            .registry()
            .register(
                GeneratedDirectConnectorRpcServer::new(
                    DirectConnectorRpcHandler::new_with_running_listeners_and_stun(
                        self.data.host.clone(),
                        Some(Arc::downgrade(&self.data.peer_manager)),
                        self.data.running_listeners.clone(),
                        self.data.options.udp_bind.context.clone(),
                        Some(self.data.stun.clone()),
                    ),
                ),
                self.data.peer_manager.network_name(),
            );
    }

    pub fn run_as_client(&self) {
        self.client.start();
    }

    pub async fn stop(&self) {
        self.client.stop().await;
        self.data
            .peer_manager
            .get_peer_rpc_mgr()
            .rpc_server()
            .registry()
            .unregister(
                GeneratedDirectConnectorRpcServer::new(
                    DirectConnectorRpcHandler::new_with_running_listeners_and_stun(
                        self.data.host.clone(),
                        Some(Arc::downgrade(&self.data.peer_manager)),
                        self.data.running_listeners.clone(),
                        self.data.options.udp_bind.context.clone(),
                        Some(self.data.stun.clone()),
                    ),
                ),
                self.data.peer_manager.network_name(),
            );
    }

    pub(crate) async fn local_address_observations_with_stun(
        &self,
        stun_info: &crate::proto::common::StunInfo,
    ) -> GetIpListResponse {
        collect_address_observations(
            self.data.host.as_ref(),
            Some(self.data.peer_manager.as_ref()),
            &self.data.options.udp_bind.context,
            false,
            Some(stun_info),
        )
        .await
    }
}

struct DirectConnectorLauncher<H>(Arc<DirectConnectorData<H>>)
where
    H: DirectConnectorHost;

impl<H> Clone for DirectConnectorLauncher<H>
where
    H: DirectConnectorHost,
{
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}

#[async_trait]
impl<H> PeerTaskLauncher for DirectConnectorLauncher<H>
where
    H: DirectConnectorHost,
{
    type CollectPeerItem = PeerId;
    type TaskRet = ();

    async fn collect_peers_need_task(&self) -> Vec<PeerId> {
        let data = &self.0;
        data.peer_blacklist.cleanup();
        data.lan_upgrade_blacklist.cleanup();
        let my_peer_id = data.peer_manager.my_peer_id();
        let policy = data.peer_manager.p2p_policy_flags();
        let now = Instant::now();
        let local_addrs = data.host.interface_addrs().await.ok();
        let routes = data.peer_manager.get_route().list_routes().await;
        let mut pending = Vec::new();
        for route in routes {
            let static_allowed = should_background_p2p_with_peer(
                route.feature_flag.as_ref(),
                data.options.allow_public_server,
                policy.lazy_p2p,
                policy.disable_p2p,
                policy.need_p2p,
            );
            let dynamic_allowed = should_try_p2p_with_peer(
                route.feature_flag.as_ref(),
                data.options.allow_public_server,
                policy.disable_p2p,
                policy.need_p2p,
            ) && data.peer_manager.has_recent_traffic(route.peer_id, now);
            if route.peer_id == my_peer_id
                || !(static_allowed || dynamic_allowed)
                || data.peer_blacklist.contains(&route.peer_id)
            {
                continue;
            }
            if !data.peer_manager.has_directly_connected_conn(route.peer_id) {
                pending.push(route.peer_id);
            } else if !data.lan_upgrade_blacklist.contains(&route.peer_id)
                && !data
                    .peer_has_lan_direct_conn(route.peer_id, local_addrs.as_ref())
                    .await
            {
                // OpenBitFun: peer already has a WAN/hairpin direct connection;
                // schedule a one-shot same-subnet LAN upgrade check.
                pending.push(route.peer_id);
            }
        }
        pending
    }

    async fn launch_task(&self, peer_id: PeerId) -> tokio::task::JoinHandle<anyhow::Result<()>> {
        let data = self.0.clone();
        tokio::spawn(async move { data.try_direct_connect(peer_id).await })
    }

    fn loop_interval_ms(&self) -> u64 {
        DIRECT_TASK_LOOP_INTERVAL_MS
    }
}

impl<H> DirectConnectorData<H>
where
    H: DirectConnectorHost,
{
    async fn peer_has_lan_direct_conn(
        &self,
        peer_id: PeerId,
        local_addrs: Option<&ManualInterfaceAddrs>,
    ) -> bool {
        let urls = self.peer_manager.peer_direct_remote_urls(peer_id).await;
        urls.iter().any(|raw| {
            Url::parse(raw)
                .ok()
                .and_then(|url| match url.host() {
                    Some(Host::Ipv4(ip)) => Some(IpAddr::V4(ip)),
                    Some(Host::Ipv6(ip)) => Some(IpAddr::V6(ip)),
                    _ => None,
                })
                .is_some_and(|ip| is_lan_direct_ip(ip, local_addrs))
        })
    }

    async fn try_lan_upgrade(self: &Arc<Self>, dst_peer_id: PeerId) -> anyhow::Result<()> {
        self.lan_upgrade_blacklist
            .insert(dst_peer_id, DIRECT_CONNECTOR_BLACKLIST_TIMEOUT);
        let local_addrs = self.host.interface_addrs().await.ok();
        if self
            .peer_has_lan_direct_conn(dst_peer_id, local_addrs.as_ref())
            .await
        {
            return Ok(());
        }
        let rpc_stub = self
            .peer_manager
            .get_peer_rpc_mgr()
            .rpc_client()
            .scoped_client::<DirectConnectorRpcClientFactory<BaseController>>(
            self.peer_manager.my_peer_id(),
            dst_peer_id,
            self.peer_manager.network_name().to_owned(),
        );
        let ip_list = match rpc_stub
            .get_ip_list(BaseController::default(), GetIpListRequest {})
            .await
        {
            Ok(ip_list) => ip_list,
            Err(error @ rpc_types::error::Error::InvalidServiceKey(_, _)) => {
                self.peer_blacklist
                    .insert(dst_peer_id, INVALID_SERVICE_BLACKLIST_TIMEOUT);
                return Err(error.into());
            }
            Err(error) => return Err(error.into()),
        };

        let mut available_listeners = ip_list
            .listeners
            .clone()
            .into_iter()
            .map(Into::<Url>::into)
            .filter(|listener| listener.scheme() != "ring")
            .filter(|listener| {
                mapped_listener_port(listener).is_some() && listener.host().is_some()
            })
            .filter(|listener| {
                self.options.enable_ipv6 || !matches!(listener.host(), Some(Host::Ipv6(_)))
            })
            .collect::<Vec<_>>();
        available_listeners.sort_by_key(|listener| {
            if listener.scheme() == self.options.default_protocol {
                3
            } else if listener.scheme() == "udp" {
                2
            } else {
                1
            }
        });

        while !available_listeners.is_empty() {
            let current_scheme = available_listeners
                .last()
                .expect("non-empty listener list")
                .scheme()
                .to_owned();
            let mut lan_urls = Vec::new();
            let mut wan_urls = Vec::new();
            let mut seen_urls = HashSet::new();
            while available_listeners
                .last()
                .is_some_and(|listener| listener.scheme() == current_scheme)
            {
                let listener = available_listeners.pop().expect("listener should exist");
                self.collect_direct_connect_urls(
                    &ip_list,
                    &listener,
                    local_addrs.as_ref(),
                    &mut seen_urls,
                    &mut lan_urls,
                    &mut wan_urls,
                )
                .await;
            }
            // Only dial addresses actually on one of our local subnets so we
            // never probe unrelated Docker/VM private IPs of remote WAN peers.
            let same_subnet_urls: Vec<String> = lan_urls
                .into_iter()
                .filter(|raw| {
                    Url::parse(raw)
                        .ok()
                        .and_then(|url| match url.host() {
                            Some(Host::Ipv4(ip)) => Some(IpAddr::V4(ip)),
                            Some(Host::Ipv6(ip)) => Some(IpAddr::V6(ip)),
                            _ => None,
                        })
                        .is_some_and(|ip| is_same_subnet_lan_ip(ip, local_addrs.as_ref()))
                })
                .collect();
            if same_subnet_urls.is_empty() {
                continue;
            }
            let mut tasks = JoinSet::new();
            for url in same_subnet_urls {
                let this = self.clone();
                tasks.spawn(async move { this.connect_to_url_once(dst_peer_id, &url).await });
            }
            while tasks.join_next().await.is_some() {
                if self
                    .peer_has_lan_direct_conn(dst_peer_id, local_addrs.as_ref())
                    .await
                {
                    tasks.abort_all();
                    tracing::info!(dst_peer_id, "upgraded direct peer connection to LAN");
                    return Ok(());
                }
            }
        }
        Ok(())
    }

    async fn try_direct_connect(self: Arc<Self>, dst_peer_id: PeerId) -> anyhow::Result<()> {
        if self.peer_manager.has_directly_connected_conn(dst_peer_id) {
            return self.try_lan_upgrade(dst_peer_id).await;
        }
        let backoffs_ms = [1000, 2000, 2000, 5000, 5000, 10000, 30000, 60000];
        let mut backoff_index = 0usize;
        let mut attempt = 0usize;

        loop {
            if self.peer_blacklist.contains(&dst_peer_id) {
                anyhow::bail!("peer {dst_peer_id} is blacklisted");
            }
            if attempt > 0 {
                crate::foundation::time::sleep(Duration::from_millis(backoffs_ms[backoff_index]))
                    .await;
                backoff_index = (backoff_index + 1).min(backoffs_ms.len() - 1);
            }
            attempt += 1;

            let rpc_stub = self
                .peer_manager
                .get_peer_rpc_mgr()
                .rpc_client()
                .scoped_client::<DirectConnectorRpcClientFactory<BaseController>>(
                self.peer_manager.my_peer_id(),
                dst_peer_id,
                self.peer_manager.network_name().to_owned(),
            );
            let ip_list = match rpc_stub
                .get_ip_list(BaseController::default(), GetIpListRequest {})
                .await
            {
                Ok(ip_list) => ip_list,
                Err(error @ rpc_types::error::Error::InvalidServiceKey(_, _)) => {
                    self.peer_blacklist
                        .insert(dst_peer_id, INVALID_SERVICE_BLACKLIST_TIMEOUT);
                    return Err(error.into());
                }
                Err(error) => return Err(error.into()),
            };

            tracing::info!(?ip_list, dst_peer_id, "got direct-connect IP list");
            let result = self
                .try_direct_connect_with_ip_list(dst_peer_id, ip_list)
                .await;
            tracing::info!(?result, dst_peer_id, "direct-connect attempt returned");
            if self.peer_manager.has_directly_connected_conn(dst_peer_id) {
                return Ok(());
            }
        }
    }

    async fn try_direct_connect_with_ip_list(
        self: &Arc<Self>,
        dst_peer_id: PeerId,
        ip_list: GetIpListResponse,
    ) -> anyhow::Result<()> {
        let mut available_listeners = ip_list
            .listeners
            .clone()
            .into_iter()
            .map(Into::<Url>::into)
            .filter(|listener| listener.scheme() != "ring")
            .filter(|listener| {
                mapped_listener_port(listener).is_some() && listener.host().is_some()
            })
            .filter(|listener| {
                self.options.enable_ipv6 || !matches!(listener.host(), Some(Host::Ipv6(_)))
            })
            .collect::<Vec<_>>();

        if available_listeners.is_empty() {
            anyhow::bail!("peer {dst_peer_id} has no valid listener");
        }

        available_listeners.sort_by_key(|listener| {
            if listener.scheme() == self.options.default_protocol {
                3
            } else if listener.scheme() == "udp" {
                2
            } else {
                1
            }
        });

        let local_addrs = self.host.interface_addrs().await.ok();

        while !available_listeners.is_empty() {
            let mut tasks = JoinSet::new();
            let current_scheme = available_listeners
                .last()
                .expect("non-empty listener list")
                .scheme()
                .to_owned();
            let mut lan_urls = Vec::new();
            let mut wan_urls = Vec::new();
            let mut seen_urls = HashSet::new();
            while available_listeners
                .last()
                .is_some_and(|listener| listener.scheme() == current_scheme)
            {
                let listener = available_listeners.pop().expect("listener should exist");
                self.collect_direct_connect_urls(
                    &ip_list,
                    &listener,
                    local_addrs.as_ref(),
                    &mut seen_urls,
                    &mut lan_urls,
                    &mut wan_urls,
                )
                .await;
            }
            for url in lan_urls {
                tasks.spawn(Self::try_connect_to_url(self.clone(), dst_peer_id, url));
            }
            if !tasks.is_empty() && !wan_urls.is_empty() {
                let _ = crate::foundation::time::timeout(DIRECT_LAN_HEAD_START, async {
                    while tasks.join_next().await.is_some() {
                        if self.peer_manager.has_directly_connected_conn(dst_peer_id) {
                            break;
                        }
                    }
                })
                .await;
            }
            if self.peer_manager.has_directly_connected_conn(dst_peer_id) {
                tasks.abort_all();
                return Ok(());
            }
            for url in wan_urls {
                tasks.spawn(Self::try_connect_to_url(self.clone(), dst_peer_id, url));
            }
            while tasks.join_next().await.is_some() {
                if self.peer_manager.has_directly_connected_conn(dst_peer_id) {
                    tasks.abort_all();
                    return Ok(());
                }
            }
            if self.peer_manager.has_directly_connected_conn(dst_peer_id) {
                return Ok(());
            }
        }
        Ok(())
    }

    async fn collect_direct_connect_urls(
        self: &Arc<Self>,
        ip_list: &GetIpListResponse,
        listener: &Url,
        local_addrs: Option<&ManualInterfaceAddrs>,
        seen_urls: &mut HashSet<String>,
        lan_urls: &mut Vec<String>,
        wan_urls: &mut Vec<String>,
    ) {
        let Ok(mut addrs) = resolve_mapped_listener_addrs(
            listener,
            self.options.tcp_bind.context.clone(),
            self.dns.as_ref(),
        )
        .await
        else {
            tracing::error!(?listener, "failed to resolve direct listener");
            return;
        };
        let listener_host = addrs.pop();
        let is_udp = protocol_uses_udp(listener.scheme());
        let local_listeners = self.running_listeners.local_listener_urls();
        let port_has_local_listener = |port: u16| {
            local_listeners.iter().any(|local| {
                local.port() == Some(port) && protocol_uses_udp(local.scheme()) == is_udp
            })
        };
        let should_deny_target = |target: &SocketAddr| {
            let port_is_protected = port_has_local_listener(target.port())
                || (!is_udp && self.protected_tcp_ports.contains(target.port()));
            port_is_protected && self.host.is_local_ip(&target.ip())
        };
        let mut push_url = |ip: IpAddr, url: String| {
            if !seen_urls.insert(url.clone()) {
                return;
            }
            if is_lan_direct_ip(ip, local_addrs) {
                lan_urls.push(url);
            } else {
                wan_urls.push(url);
            }
        };

        match listener_host {
            Some(SocketAddr::V4(socket_addr)) if socket_addr.ip().is_unspecified() => {
                for ip in ip_list
                    .interface_ipv4s
                    .iter()
                    .chain(ip_list.public_ipv4.iter())
                {
                    let target = SocketAddr::new(IpAddr::V4(ip.addr.into()), socket_addr.port());
                    if should_deny_target(&target) {
                        continue;
                    }
                    let mut url = listener.clone();
                    if url.set_ip_host(target.ip()).is_ok() {
                        push_url(target.ip(), url.to_string());
                    }
                }
            }
            Some(SocketAddr::V4(socket_addr))
                if (!socket_addr.ip().is_loopback() || self.options.testing)
                    && !should_deny_target(&SocketAddr::V4(socket_addr)) =>
            {
                push_url(IpAddr::V4(*socket_addr.ip()), listener.to_string());
            }
            Some(SocketAddr::V6(socket_addr)) if socket_addr.ip().is_unspecified() => {
                let mut candidates = HashSet::new();
                for ip in ip_list
                    .interface_ipv6s
                    .iter()
                    .chain(ip_list.public_ipv6.iter())
                    .map(|ip| Ipv6Addr::from(*ip))
                {
                    if self.is_usable_public_ipv6(&ip).await {
                        candidates.insert(ip);
                    }
                }
                for ip in candidates {
                    let target = SocketAddr::new(IpAddr::V6(ip), socket_addr.port());
                    if should_deny_target(&target) {
                        continue;
                    }
                    let mut url = listener.clone();
                    if url.set_ip_host(target.ip()).is_ok() {
                        push_url(target.ip(), url.to_string());
                    }
                }
            }
            Some(SocketAddr::V6(socket_addr))
                if self
                    .peer_manager
                    .is_easytier_managed_ipv6(socket_addr.ip())
                    .await =>
            {
                tracing::debug!(?listener, "skip managed IPv6 direct target");
            }
            Some(SocketAddr::V6(socket_addr))
                if (!socket_addr.ip().is_loopback() || self.options.testing)
                    && !should_deny_target(&SocketAddr::V6(socket_addr)) =>
            {
                push_url(IpAddr::V6(*socket_addr.ip()), listener.to_string());
            }
            _ => {}
        }
    }

    async fn try_connect_to_url(
        self: Arc<Self>,
        dst_peer_id: PeerId,
        url: String,
    ) -> anyhow::Result<()> {
        self.listener_blacklist.cleanup();
        let key = ListenerBlacklistKey(dst_peer_id, url.clone());
        if self.listener_blacklist.contains(&key) {
            anyhow::bail!("direct listener URL is blacklisted");
        }

        let backoffs_ms = [1000i64, 2000, 4000];
        for attempt in 0..=backoffs_ms.len() {
            if self.peer_manager.has_directly_connected_conn(dst_peer_id) {
                return Ok(());
            }
            let result = self.connect_to_url_once(dst_peer_id, &url).await;
            if result.is_ok() || self.peer_manager.has_directly_connected_conn(dst_peer_id) {
                return Ok(());
            }
            if attempt == backoffs_ms.len() {
                self.listener_blacklist
                    .insert(key, DIRECT_CONNECTOR_BLACKLIST_TIMEOUT);
                return result;
            }

            let base = backoffs_ms[attempt];
            let delta = base >> 1;
            let delay_ms = {
                let mut rng = rand::thread_rng();
                base + rng.gen_range(-delta..delta)
            };
            crate::foundation::time::sleep(Duration::from_millis(delay_ms as u64)).await;
        }
        unreachable!("direct URL retry loop must return")
    }

    async fn connect_to_url_once(&self, dst_peer_id: PeerId, raw_url: &str) -> anyhow::Result<()> {
        let url = Url::parse(raw_url)?;
        let (peer_id, conn_id) = if url.scheme() == "udp" {
            match url.host() {
                Some(Host::Ipv6(_)) => self.connect_public_ipv6(dst_peer_id, &url).await?,
                Some(Host::Ipv4(ip)) if is_public_ipv4(ip) => {
                    match self.connect_public_ipv4(dst_peer_id, &url).await {
                        Ok(result) => result,
                        Err(error) => {
                            tracing::debug!(?error, %url, "public IPv4 UDP punch failed; fallback");
                            self.connect_ordinary(dst_peer_id, url.clone()).await?
                        }
                    }
                }
                _ => self.connect_ordinary(dst_peer_id, url.clone()).await?,
            }
        } else {
            self.connect_ordinary(dst_peer_id, url.clone()).await?
        };

        if peer_id != dst_peer_id && !self.options.testing {
            self.peer_manager.close_peer_conn(peer_id, &conn_id).await?;
            anyhow::bail!("direct peer mismatch for {url}: expected {dst_peer_id}, got {peer_id}");
        }
        Ok(())
    }

    async fn connect_ordinary(
        &self,
        dst_peer_id: PeerId,
        url: Url,
    ) -> anyhow::Result<(PeerId, PeerConnId)> {
        let transport = DirectTransport::from_url(&url)?;
        let normalized = convert_idn_to_ascii(url.clone())?;
        let default_port = mapped_listener_port(&normalized)
            .ok_or_else(|| anyhow::anyhow!("listener has no port: {url}"))?;
        let remote_addr = resolve_remote_addr(
            self.peer_manager.as_ref(),
            self.host.as_ref(),
            self.dns.as_ref(),
            &normalized,
            default_port,
            self.options.socket_context(transport, IpVersion::Both),
        )
        .await?;
        let bind_addrs = if self.options.bind_device
            && self.options.allow_interface_bind
            && transport.supports_interface_bind()
        {
            collect_bind_addrs(
                self.peer_manager.as_ref(),
                self.host.as_ref(),
                transport.is_udp(),
                remote_addr,
            )
            .await?
        } else {
            Vec::new()
        };
        crate::foundation::time::timeout(DIRECT_CONNECT_TIMEOUT, async {
            let connected = match transport {
                DirectTransport::Tcp(purpose) => ConnectedTransport::Tcp(
                    transport::connect_tcp(
                        self.host.clone(),
                        remote_addr,
                        bind_addrs,
                        self.options.tcp_bind.clone(),
                        purpose,
                    )
                    .await?,
                ),
                DirectTransport::Udp(mode) => ConnectedTransport::Udp(
                    transport::connect_udp(
                        self.host.clone(),
                        remote_addr,
                        bind_addrs,
                        self.options.udp_bind.clone(),
                        mode,
                    )
                    .await?,
                ),
            };
            let tunnel = self.protocol.upgrade_client(connected, url).await?;
            self.admit(tunnel, dst_peer_id).await
        })
        .await?
    }

    async fn connect_public_ipv4(
        &self,
        dst_peer_id: PeerId,
        url: &Url,
    ) -> anyhow::Result<(PeerId, PeerConnId)> {
        let socket = self
            .host
            .bind_udp(
                UdpBindOptions::direct_connect()
                    .with_context(
                        self.options
                            .udp_bind
                            .context
                            .clone()
                            .with_ip_version(IpVersion::V4),
                    )
                    .with_local_addr(Some("0.0.0.0:0".parse().unwrap())),
            )
            .await?;
        let connector_addr = self
            .stun
            .get_udp_port_mapping_with_socket(socket.clone())
            .await?;
        let _ = self
            .remote_send_udp_hole_punch_packet(dst_peer_id, vec![connector_addr], None, url)
            .await;
        let remote_addr = resolve_literal_url(url, IpVersion::V4)?;
        let connected = udp::connect_with_socket(self.host.clone(), socket, remote_addr).await?;
        let tunnel = self
            .protocol
            .upgrade_client(ConnectedTransport::Udp(connected), url.clone())
            .await?;
        self.admit(tunnel, dst_peer_id).await
    }

    async fn connect_public_ipv6(
        &self,
        dst_peer_id: PeerId,
        url: &Url,
    ) -> anyhow::Result<(PeerId, PeerConnId)> {
        let socket = self
            .host
            .bind_udp(
                UdpBindOptions::direct_connect()
                    .with_context(
                        self.options
                            .udp_bind
                            .context
                            .clone()
                            .with_ip_version(IpVersion::V6),
                    )
                    .with_local_addr(Some("[::]:0".parse().unwrap())),
            )
            .await?;
        let connector_ips = self.collect_ipv6_hole_punch_candidates().await?;
        if !connector_ips.is_empty() {
            let port = socket.local_addr()?.port();
            let connector_addrs = connector_ips
                .into_iter()
                .map(|ip| SocketAddr::new(IpAddr::V6(ip), port))
                .collect();
            let preferred_src = match url.host() {
                Some(Host::Ipv6(ip)) => Some(ip),
                _ => None,
            };
            let _ = self
                .remote_send_udp_hole_punch_packet(dst_peer_id, connector_addrs, preferred_src, url)
                .await;
        }
        let remote_addr = resolve_literal_url(url, IpVersion::V6)?;
        let connected = udp::connect_with_socket(self.host.clone(), socket, remote_addr).await?;
        let tunnel = self
            .protocol
            .upgrade_client(ConnectedTransport::Udp(connected), url.clone())
            .await?;
        self.admit(tunnel, dst_peer_id).await
    }

    async fn collect_ipv6_hole_punch_candidates(&self) -> anyhow::Result<Vec<Ipv6Addr>> {
        let mut candidates = Vec::new();
        for ip in self
            .stun
            .get_stun_info()
            .public_ip
            .into_iter()
            .filter_map(|ip| ip.parse().ok())
        {
            if let IpAddr::V6(ip) = ip {
                self.push_ipv6_candidate(&mut candidates, ip).await;
            }
        }
        let interface_addrs = self.host.interface_addrs().await?;
        for ip in interface_addrs
            .interface_ipv6s
            .into_iter()
            .chain(interface_addrs.public_ipv6)
        {
            self.push_ipv6_candidate(&mut candidates, ip).await;
        }
        Ok(candidates)
    }

    async fn push_ipv6_candidate(&self, candidates: &mut Vec<Ipv6Addr>, ip: Ipv6Addr) {
        if candidates.len() < MAX_IPV6_HOLE_PUNCH_CONNECTOR_ADDRS
            && self.is_usable_public_ipv6(&ip).await
            && !candidates.contains(&ip)
        {
            candidates.push(ip);
        }
    }

    async fn is_usable_public_ipv6(&self, ip: &Ipv6Addr) -> bool {
        !self.peer_manager.is_easytier_managed_ipv6(ip).await
            && (self.options.testing
                || (!ip.is_loopback()
                    && !ip.is_unspecified()
                    && !ip.is_unique_local()
                    && !ip.is_unicast_link_local()
                    && !ip.is_multicast()))
    }

    async fn remote_send_udp_hole_punch_packet(
        &self,
        dst_peer_id: PeerId,
        connector_addrs: Vec<SocketAddr>,
        preferred_src_ipv6: Option<Ipv6Addr>,
        remote_url: &Url,
    ) -> anyhow::Result<()> {
        if remote_url.scheme() != "udp" {
            anyhow::bail!("UDP punch request requires a UDP listener: {remote_url}");
        }
        let listener_port = mapped_listener_port(remote_url)
            .ok_or_else(|| anyhow::anyhow!("listener has no port: {remote_url}"))?;
        let rpc_stub = self
            .peer_manager
            .get_peer_rpc_mgr()
            .rpc_client()
            .scoped_client::<DirectConnectorRpcClientFactory<BaseController>>(
            self.peer_manager.my_peer_id(),
            dst_peer_id,
            self.peer_manager.network_name().to_owned(),
        );
        rpc_stub
            .send_udp_hole_punch_packet(
                BaseController::default(),
                SendUdpHolePunchPacketRequest {
                    connector_addr: connector_addrs.first().copied().map(Into::into),
                    listener_port: listener_port as u32,
                    preferred_src_ipv6: preferred_src_ipv6.map(Into::into),
                    connector_addrs: connector_addrs.into_iter().map(Into::into).collect(),
                },
            )
            .await
            .with_context(|| format!("send UDP punch request to peer {dst_peer_id}"))?;
        Ok(())
    }

    async fn admit(
        &self,
        tunnel: Box<dyn Tunnel>,
        dst_peer_id: PeerId,
    ) -> anyhow::Result<(PeerId, PeerConnId)> {
        self.peer_manager
            .add_client_tunnel_with_peer_id_hint(
                tunnel,
                PeerConnectionOrigin::Direct,
                Some(dst_peer_id),
            )
            .await
            .map_err(Into::into)
    }
}

pub(crate) struct DirectConnectorRpcHandler<H>
where
    H: DirectConnectorHost,
{
    host: Arc<H>,
    peer_manager: Option<Weak<PeerManagerCore>>,
    running_listeners: Arc<dyn LocalListenerUrls>,
    socket_context: SocketContext,
    foreign_network: bool,
    stun: Option<Arc<dyn StunInfoProvider>>,
}

impl<H> Clone for DirectConnectorRpcHandler<H>
where
    H: DirectConnectorHost,
{
    fn clone(&self) -> Self {
        Self {
            host: self.host.clone(),
            peer_manager: self.peer_manager.clone(),
            running_listeners: self.running_listeners.clone(),
            socket_context: self.socket_context.clone(),
            foreign_network: self.foreign_network,
            stun: self.stun.clone(),
        }
    }
}

impl<H> DirectConnectorRpcHandler<H>
where
    H: DirectConnectorHost,
{
    pub fn new_for_foreign_network_with_stun(
        host: Arc<H>,
        running_listeners: Arc<dyn LocalListenerUrls>,
        socket_context: SocketContext,
        stun: Option<Arc<dyn StunInfoProvider>>,
    ) -> Self {
        Self {
            host,
            peer_manager: None,
            running_listeners,
            socket_context,
            foreign_network: true,
            stun,
        }
    }

    fn new_with_running_listeners_and_stun(
        host: Arc<H>,
        peer_manager: Option<Weak<PeerManagerCore>>,
        running_listeners: Arc<dyn LocalListenerUrls>,
        socket_context: SocketContext,
        stun: Option<Arc<dyn StunInfoProvider>>,
    ) -> Self {
        Self {
            host,
            peer_manager,
            running_listeners,
            socket_context,
            foreign_network: false,
            stun,
        }
    }
}

async fn collect_address_observations<H>(
    host: &H,
    peer_manager: Option<&PeerManagerCore>,
    socket_context: &SocketContext,
    foreign_network: bool,
    stun_info: Option<&crate::proto::common::StunInfo>,
) -> GetIpListResponse
where
    H: DirectConnectorHost,
{
    let mut response = if foreign_network {
        host.collect_foreign_ip_addrs(socket_context).await
    } else {
        host.collect_ip_addrs(socket_context).await
    };
    if let Some(stun_info) = stun_info {
        for public_ip in &stun_info.public_ip {
            match public_ip.parse::<IpAddr>() {
                Ok(IpAddr::V4(ip)) => response.public_ipv4 = Some(ip.into()),
                Ok(IpAddr::V6(ip)) => response.public_ipv6 = Some(ip.into()),
                Err(_) => {}
            }
        }
    }
    if let Some(peer_manager) = peer_manager.filter(|_| !foreign_network) {
        let mut interface_ipv6s = Vec::with_capacity(response.interface_ipv6s.len());
        for ip in response.interface_ipv6s {
            if !peer_manager
                .is_easytier_managed_ipv6(&Ipv6Addr::from(ip))
                .await
            {
                interface_ipv6s.push(ip);
            }
        }
        response.interface_ipv6s = interface_ipv6s;
        if let Some(ip) = response.public_ipv6.map(Ipv6Addr::from)
            && peer_manager.is_easytier_managed_ipv6(&ip).await
        {
            response.public_ipv6 = None;
        }
    }
    response
}

pub(crate) struct ForeignDirectConnectorRpcRegistrar<H>
where
    H: DirectConnectorHost,
{
    host: Arc<H>,
    stun: Arc<dyn StunInfoProvider>,
    running_listeners: Arc<dyn LocalListenerUrls>,
}

impl<H> ForeignDirectConnectorRpcRegistrar<H>
where
    H: DirectConnectorHost,
{
    pub fn new(
        host: Arc<H>,
        stun: Arc<dyn StunInfoProvider>,
        running_listeners: Arc<dyn LocalListenerUrls>,
    ) -> Self {
        Self {
            host,
            stun,
            running_listeners,
        }
    }
}

impl<H> ForeignNetworkRpcRegistrar for ForeignDirectConnectorRpcRegistrar<H>
where
    H: DirectConnectorHost,
{
    fn register_peer_rpc_services(
        &self,
        peer_rpc: &Arc<PeerRpcManager>,
        network_name: &str,
        socket_context: SocketContext,
    ) {
        peer_rpc.rpc_server().registry().register(
            GeneratedDirectConnectorRpcServer::new(
                DirectConnectorRpcHandler::new_for_foreign_network_with_stun(
                    self.host.clone(),
                    self.running_listeners.clone(),
                    socket_context,
                    Some(self.stun.clone()),
                ),
            ),
            network_name,
        );
    }
}

#[async_trait]
impl<H> DirectConnectorRpc for DirectConnectorRpcHandler<H>
where
    H: DirectConnectorHost,
{
    type Controller = BaseController;

    async fn get_ip_list(
        &self,
        _: BaseController,
        _: GetIpListRequest,
    ) -> rpc_types::error::Result<GetIpListResponse> {
        let peer_manager = self.peer_manager.as_ref().and_then(Weak::upgrade);
        let mut response = collect_address_observations(
            self.host.as_ref(),
            peer_manager.as_deref(),
            &self.socket_context,
            self.foreign_network,
            self.stun
                .as_deref()
                .map(StunInfoProvider::get_stun_info)
                .as_ref(),
        )
        .await;
        response.listeners = self
            .host
            .mapped_listeners()
            .into_iter()
            .chain(self.running_listeners.local_listener_urls())
            .map(Into::into)
            .collect();
        Ok(response)
    }

    async fn send_udp_hole_punch_packet(
        &self,
        _: BaseController,
        request: SendUdpHolePunchPacketRequest,
    ) -> rpc_types::error::Result<Void> {
        let (listener_port, connector_addrs, preferred_src_ipv6) =
            connector_addrs_from_request(request)?;
        let peer_manager = self.peer_manager.as_ref().and_then(Weak::upgrade);
        let preferred_source = match preferred_src_ipv6.map(Ipv6Addr::from) {
            Some(ip) => {
                if self.foreign_network {
                    self.host
                        .preferred_foreign_ipv6_source(ip, self.socket_context.clone())
                        .await
                } else if let Some(peer_manager) = peer_manager.as_deref()
                    && peer_manager.is_easytier_managed_ipv6(&ip).await
                {
                    None
                } else {
                    self.host
                        .preferred_ipv6_source(ip, self.socket_context.clone())
                        .await
                }
            }
            None => None,
        };

        for _ in 0..3 {
            for connector_addr in &connector_addrs {
                let result = match connector_addr {
                    SocketAddr::V4(addr) => {
                        send_v4_hole_punch_control_packet(
                            self.host.as_ref(),
                            self.socket_context.clone(),
                            listener_port,
                            *addr,
                        )
                        .await
                    }
                    SocketAddr::V6(addr) => {
                        send_v6_hole_punch_control_packet(
                            self.host.as_ref(),
                            self.socket_context.clone(),
                            listener_port,
                            *addr,
                            preferred_source,
                        )
                        .await
                    }
                };
                if let Err(error) = result {
                    tracing::debug!(?error, ?connector_addr, "send UDP punch packet failed");
                }
            }
            crate::foundation::time::sleep(Duration::from_millis(30)).await;
        }
        Ok(Void::default())
    }
}

fn connector_addrs_from_request(
    request: SendUdpHolePunchPacketRequest,
) -> rpc_types::error::Result<(u16, Vec<SocketAddr>, Option<crate::proto::common::Ipv6Addr>)> {
    let listener_port = u16::try_from(request.listener_port)
        .map_err(|_| anyhow::anyhow!("listener_port out of range: {}", request.listener_port))?;
    let mut connector_addrs = request
        .connector_addrs
        .into_iter()
        .map(SocketAddr::from)
        .collect::<Vec<_>>();
    if connector_addrs.is_empty() {
        connector_addrs.push(
            request
                .connector_addr
                .ok_or_else(|| anyhow::anyhow!("connector_addr is required"))?
                .into(),
        );
    }
    let mut deduped = Vec::with_capacity(connector_addrs.len());
    for addr in connector_addrs {
        if !deduped.contains(&addr) {
            deduped.push(addr);
        }
        if deduped.len() >= MAX_UDP_HOLE_PUNCH_CONNECTOR_ADDRS {
            break;
        }
    }
    Ok((listener_port, deduped, request.preferred_src_ipv6))
}

fn mapped_listener_port(url: &Url) -> Option<u16> {
    url.port()
        .or_else(|| crate::connectivity::protocol::protocol_default_port(url.scheme()))
}

async fn resolve_mapped_listener_addrs(
    listener: &Url,
    context: SocketContext,
    dns: &dyn DnsResolver,
) -> anyhow::Result<Vec<SocketAddr>> {
    let port = mapped_listener_port(listener)
        .ok_or_else(|| anyhow::anyhow!("listener has no default port: {listener}"))?;
    resolve_url_addrs(
        listener,
        port,
        context.with_ip_version(IpVersion::Both),
        dns,
    )
    .await
}

fn resolve_literal_url(url: &Url, ip_version: IpVersion) -> anyhow::Result<SocketAddr> {
    let port =
        mapped_listener_port(url).ok_or_else(|| anyhow::anyhow!("listener has no port: {url}"))?;
    match (url.host(), ip_version) {
        (Some(Host::Ipv4(ip)), IpVersion::V4 | IpVersion::Both) => {
            Ok(SocketAddr::new(IpAddr::V4(ip), port))
        }
        (Some(Host::Ipv6(ip)), IpVersion::V6 | IpVersion::Both) => {
            Ok(SocketAddr::new(IpAddr::V6(ip), port))
        }
        _ => anyhow::bail!("URL host does not match {ip_version:?}: {url}"),
    }
}

fn is_public_ipv4(ip: Ipv4Addr) -> bool {
    !ip.is_private()
        && !ip.is_loopback()
        && !ip.is_link_local()
        && !ip.is_broadcast()
        && !ip.is_unspecified()
}

/// OpenBitFun: whether a direct-connect target belongs to the local network
/// (private/link-local/loopback IPv4, same `/24` as a non-private local IPv4
/// interface, link-local/ULA/loopback IPv6, or same `/64` as a local IPv6
/// interface).
fn is_lan_direct_ip(ip: IpAddr, local: Option<&ManualInterfaceAddrs>) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            if is_proxy_fake_ipv4(v4) {
                return false;
            }
            if v4.is_private() || v4.is_link_local() || v4.is_loopback() {
                return true;
            }
            local.is_some_and(|addrs| {
                addrs.interface_ipv4s.iter().any(|local_v4| {
                    !is_proxy_fake_ipv4(*local_v4)
                        && !local_v4.is_private()
                        && !local_v4.is_loopback()
                        && local_v4.octets()[..3] == v4.octets()[..3]
                })
            })
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_lan_direct_ip(IpAddr::V4(v4), local);
            }
            if v6.is_unicast_link_local() || v6.is_unique_local() || v6.is_loopback() {
                return true;
            }
            local.is_some_and(|addrs| {
                addrs.interface_ipv6s.iter().any(|local_v6| {
                    !local_v6.is_loopback()
                        && !local_v6.is_unspecified()
                        && local_v6.segments()[..4] == v6.segments()[..4]
                })
            })
        }
    }
}

/// OpenBitFun: stricter local-subnet check used when upgrading an already
/// WAN-connected peer to LAN, avoiding probing unrelated private ranges (such
/// as a remote server's Docker `172.17.0.1` or `192.168.0.x`).
fn is_same_subnet_lan_ip(ip: IpAddr, local: Option<&ManualInterfaceAddrs>) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            if is_proxy_fake_ipv4(v4) {
                return false;
            }
            if v4.is_link_local() || v4.is_loopback() {
                return true;
            }
            local.is_some_and(|addrs| {
                addrs.interface_ipv4s.iter().any(|local_v4| {
                    !is_proxy_fake_ipv4(*local_v4)
                        && !local_v4.is_loopback()
                        && local_v4.octets()[..3] == v4.octets()[..3]
                })
            })
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_same_subnet_lan_ip(IpAddr::V4(v4), local);
            }
            if v6.is_unicast_link_local() || v6.is_unique_local() || v6.is_loopback() {
                return true;
            }
            local.is_some_and(|addrs| {
                addrs.interface_ipv6s.iter().any(|local_v6| {
                    !local_v6.is_loopback()
                        && !local_v6.is_unspecified()
                        && local_v6.segments()[..4] == v6.segments()[..4]
                })
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connectivity::NoLocalListeners;

    impl<H> DirectConnectorRpcHandler<H>
    where
        H: DirectConnectorHost,
    {
        pub(crate) fn new_with_stun(
            host: Arc<H>,
            socket_context: SocketContext,
            stun: Option<Arc<dyn StunInfoProvider>>,
        ) -> Self {
            let running_listeners = Arc::new(NoLocalListeners);
            Self {
                host,
                peer_manager: None,
                running_listeners,
                socket_context,
                foreign_network: false,
                stun,
            }
        }
    }

    #[test]
    fn faketcp_uses_specialized_tcp_socket_without_interface_binding() {
        let transport =
            DirectTransport::from_url(&"faketcp://127.0.0.1:11013".parse().unwrap()).unwrap();

        assert_eq!(transport, DirectTransport::Tcp(TcpSocketPurpose::FakeTcp));
        assert!(!transport.supports_interface_bind());
        assert!(!transport.is_udp());
    }

    #[test]
    fn connector_address_request_deduplicates_and_caps() {
        let mut request = SendUdpHolePunchPacketRequest {
            listener_port: 11010,
            ..Default::default()
        };
        for port in 1..=20 {
            request
                .connector_addrs
                .push(SocketAddr::from(([127, 0, 0, 1], port)).into());
        }
        request
            .connector_addrs
            .push(SocketAddr::from(([127, 0, 0, 1], 1)).into());

        let (_, addrs, _) = connector_addrs_from_request(request).unwrap();
        assert_eq!(addrs.len(), MAX_UDP_HOLE_PUNCH_CONNECTOR_ADDRS);
        assert_eq!(addrs[0], SocketAddr::from(([127, 0, 0, 1], 1)));
    }

    #[test]
    fn expiring_set_removes_expired_entries() {
        let set = ExpiringSet::default();
        set.insert(7u32, Duration::ZERO);
        assert!(!set.contains(&7));
    }

    #[test]
    fn classifies_lan_direct_candidates_across_v4_and_v6() {
        let local = ManualInterfaceAddrs {
            interface_ipv4s: vec![
                "192.168.1.38".parse().unwrap(),
                "198.18.0.0".parse().unwrap(),
                "7.249.253.33".parse().unwrap(),
            ],
            interface_ipv6s: vec!["2408:8206:4824:92b0:426:effa:71e:f37d".parse().unwrap()],
            public_ipv6: Some("2408:8206:4824:92b0:7174:3f94:88d3:a544".parse().unwrap()),
        };

        assert!(is_lan_direct_ip(
            "192.168.1.79".parse().unwrap(),
            Some(&local)
        ));
        assert!(is_lan_direct_ip(
            "7.249.253.138".parse().unwrap(),
            Some(&local)
        ));
        assert!(!is_lan_direct_ip(
            "123.119.146.178".parse().unwrap(),
            Some(&local)
        ));
        assert!(!is_lan_direct_ip(
            "198.18.0.1".parse().unwrap(),
            Some(&local)
        ));
        assert!(is_lan_direct_ip(
            "2408:8206:4824:92b0:4d1:ef4f:ddb6:e041".parse().unwrap(),
            Some(&local)
        ));
        assert!(!is_lan_direct_ip(
            "2408:8206:4824:92b1:4d1:ef4f:ddb6:e041".parse().unwrap(),
            Some(&local)
        ));
        assert!(is_lan_direct_ip("fe80::1".parse().unwrap(), Some(&local)));
        assert!(is_lan_direct_ip("fd00::1".parse().unwrap(), Some(&local)));
    }

    #[test]
    fn lan_upgrade_restricts_to_shared_local_subnets() {
        let local = ManualInterfaceAddrs {
            interface_ipv4s: vec![
                "192.168.1.38".parse().unwrap(),
                "198.18.0.0".parse().unwrap(),
                "7.249.253.33".parse().unwrap(),
            ],
            interface_ipv6s: vec!["2408:8206:4824:92b0:426:effa:71e:f37d".parse().unwrap()],
            public_ipv6: None,
        };

        assert!(is_same_subnet_lan_ip(
            "192.168.1.79".parse().unwrap(),
            Some(&local)
        ));
        assert!(is_same_subnet_lan_ip(
            "7.249.253.138".parse().unwrap(),
            Some(&local)
        ));
        // Unrelated remote private subnets (e.g. cloud Docker bridge or remote LAN)
        // must not be probed during LAN upgrade.
        assert!(!is_same_subnet_lan_ip(
            "172.17.0.1".parse().unwrap(),
            Some(&local)
        ));
        assert!(!is_same_subnet_lan_ip(
            "192.168.0.158".parse().unwrap(),
            Some(&local)
        ));
        assert!(!is_same_subnet_lan_ip(
            "198.18.0.1".parse().unwrap(),
            Some(&local)
        ));
        assert!(is_same_subnet_lan_ip(
            "2408:8206:4824:92b0:4d1:ef4f:ddb6:e041".parse().unwrap(),
            Some(&local)
        ));
        assert!(!is_same_subnet_lan_ip(
            "2408:8206:4824:92b1:4d1:ef4f:ddb6:e041".parse().unwrap(),
            Some(&local)
        ));
        assert!(is_same_subnet_lan_ip(
            "fe80::1".parse().unwrap(),
            Some(&local)
        ));
    }
}

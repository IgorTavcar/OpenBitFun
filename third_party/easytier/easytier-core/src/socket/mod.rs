//! Core-visible socket primitives.
//!
//! This Module is below [`crate::tunnel`]. Sockets represent established or
//! bindable communication endpoints; tunnels are produced later by runtime
//! upgraders and can be handed to peers. Host capability seams (DNS, packet
//! egress, environment facts, and the WASI mechanism backend) live in
//! [`crate::host`].

pub mod retry;
pub mod ring;
pub mod tcp;
pub mod udp;

/// Keep Rust constructors and deserialization consistent: host sockets normally
/// need VPN bypass; local/TUN-facing endpoint constructors explicitly opt out.
pub(crate) const fn default_need_protect() -> bool {
    true
}

use std::{
    fmt::Debug,
    net::{IpAddr, Ipv4Addr},
    sync::Arc,
};

/// OpenBitFun: RFC 2544 benchmarking range (`198.18.0.0/15`), commonly bound by
/// local proxy fake-IP DNS/TUN stacks (e.g. Clash/Mihomo, Surge, Sing-box).
pub fn is_proxy_fake_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 198 && (b & 0xfe) == 18
}

/// OpenBitFun: whether an IP address (including IPv4-mapped IPv6) falls in the
/// RFC 2544 proxy fake-IP range (`198.18.0.0/15`).
pub fn is_proxy_fake_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_proxy_fake_ipv4(v4),
        IpAddr::V6(v6) => v6.to_ipv4_mapped().is_some_and(is_proxy_fake_ipv4),
    }
}

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use url::Url;

pub trait ListenerConnectionCounter: Debug + Send + Sync {
    fn get(&self) -> Option<u32>;
}

#[derive(Debug)]
struct EmptyConnectionCounter;

impl ListenerConnectionCounter for EmptyConnectionCounter {
    fn get(&self) -> Option<u32> {
        None
    }
}

#[async_trait]
#[auto_impl::auto_impl(Box)]
pub trait SocketListener: Debug + Send {
    type Accepted: Send + 'static;

    async fn listen(&mut self) -> anyhow::Result<()>;

    async fn accept(&mut self) -> anyhow::Result<Self::Accepted>;

    fn local_url(&self) -> Url;

    fn connection_counter(&self) -> Arc<dyn ListenerConnectionCounter> {
        Arc::new(EmptyConnectionCounter)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum IpVersion {
    V4,
    V6,
    Both,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NetNamespace(String);

impl NetNamespace {
    pub fn new(token: impl Into<String>) -> Self {
        Self(token.into())
    }

    pub fn token(&self) -> &str {
        &self.0
    }
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SocketContext {
    pub ip_version: IpVersion,
    pub socket_mark: Option<u32>,
    pub netns: Option<NetNamespace>,
    /// OpenBitFun: bind wildcard IPv4 STUN / UDP hole-punch sockets to the
    /// underlying physical default-route interface when a local proxy fake-IP
    /// TUN (`198.18.0.0/15`) hijacks the OS routing table.
    #[serde(default, skip_serializing_if = "is_false")]
    pub bypass_proxy_tun: bool,
}

impl SocketContext {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_ip_version(mut self, ip_version: IpVersion) -> Self {
        self.ip_version = ip_version;
        self
    }

    pub fn with_socket_mark(mut self, socket_mark: Option<u32>) -> Self {
        self.socket_mark = socket_mark;
        self
    }

    pub fn with_netns(mut self, netns: Option<NetNamespace>) -> Self {
        self.netns = netns;
        self
    }

    pub fn with_bypass_proxy_tun(mut self, bypass_proxy_tun: bool) -> Self {
        self.bypass_proxy_tun = bypass_proxy_tun;
        self
    }
}

impl Default for SocketContext {
    fn default() -> Self {
        Self {
            ip_version: IpVersion::Both,
            socket_mark: None,
            netns: None,
            bypass_proxy_tun: false,
        }
    }
}

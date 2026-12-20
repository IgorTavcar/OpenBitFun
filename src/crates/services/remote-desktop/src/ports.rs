//! Sunshine port-slot allocation and OpenBitFun Link route classification.
//!
//! Sunshine computes all of its service ports as fixed offsets from `port = P`:
//! - `P - 5`  (TCP): HTTPS Moonlight API (pairing / launch / app list)
//! - `P`      (TCP): HTTP Moonlight API (serverinfo / initial pairing)
//! - `P + 1`  (TCP): HTTPS Web UI / `/api/pin` (localhost-only, NEVER tunneled)
//! - `P + 9`  (UDP): Video stream (RTP + Reed-Solomon FEC)
//! - `P + 10` (UDP): Control stream (ENet keyboard/mouse/gamepad/IDR)
//! - `P + 11` (UDP): Audio stream (Opus)
//! - `P + 21` (TCP): RTSP stream handshake

use std::net::{Ipv4Addr, TcpListener, UdpSocket};

use openbitfun_link::{MeshRoute, MESH_SUNSHINE_PORT_FIRST, MESH_SUNSHINE_PORT_LAST};
use openbitfun_product_domains::remote_desktop::RemoteDesktopRouteTier;

/// Five non-overlapping 40-port Sunshine base slots inside `47984..=48175`.
pub const SUNSHINE_BASE_SLOTS: [u16; 5] = [47989, 48029, 48069, 48109, 48149];

/// Virtual TCP only. Leave all v1 ports (including RTSP at base + 21) untouched.
pub(crate) const STREAM_SLOTS: [u16; 5] = [48011, 48051, 48091, 48131, 48171];

/// Only viewer listeners may be exposed to a controller's WebView.
pub fn is_viewer_port(port: u16) -> bool {
    STREAM_SLOTS.contains(&port) || SUNSHINE_BASE_SLOTS.iter().any(|base| base + 2 == port)
}

/// Concrete Sunshine ports derived from a base port `P`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SunshinePorts {
    pub base: u16,
    pub https_tcp: u16,
    pub http_tcp: u16,
    pub webui_https_tcp: u16,
    /// Virtual TCP port on OpenBitFun Link exposing host-hosted `moonlight-web` for mobile controllers.
    pub host_viewer_tcp: u16,
    /// Virtual TCP port on OpenBitFun Link serving the full-duplex clipboard & file streaming channel.
    pub clipboard_tcp: u16,
    pub video_udp: u16,
    pub control_udp: u16,
    pub audio_udp: u16,
    pub rtsp_tcp: u16,
}

impl SunshinePorts {
    pub fn from_base(base: u16) -> Result<Self, String> {
        if base < MESH_SUNSHINE_PORT_FIRST + 5 || base > MESH_SUNSHINE_PORT_LAST - 21 {
            return Err(format!(
                "invalid Sunshine base port {base} (must fit within {MESH_SUNSHINE_PORT_FIRST}..={MESH_SUNSHINE_PORT_LAST})"
            ));
        }
        Ok(Self {
            base,
            https_tcp: base - 5,
            http_tcp: base,
            webui_https_tcp: base + 1,
            host_viewer_tcp: base + 2,
            clipboard_tcp: base + 3,
            video_udp: base + 9,
            control_udp: base + 10,
            audio_udp: base + 11,
            rtsp_tcp: base + 21,
        })
    }

    /// TCP ports tunneled over OpenBitFun Link (excludes localhost-only `webui_https_tcp`).
    pub fn tunneled_tcp_ports(&self) -> [u16; 3] {
        [self.https_tcp, self.http_tcp, self.rtsp_tcp]
    }

    /// UDP media & control ports tunneled over OpenBitFun Link.
    pub fn tunneled_udp_ports(&self) -> [u16; 3] {
        [self.video_udp, self.control_udp, self.audio_udp]
    }
}

/// Checks whether all 7 Sunshine ports for `base` are currently free on `127.0.0.1`.
pub fn is_local_slot_free(base: u16) -> bool {
    let Ok(ports) = SunshinePorts::from_base(base) else {
        return false;
    };
    let mut tcp_guards = Vec::with_capacity(4);
    for port in [
        ports.https_tcp,
        ports.http_tcp,
        ports.webui_https_tcp,
        ports.rtsp_tcp,
    ] {
        match TcpListener::bind((Ipv4Addr::LOCALHOST, port)) {
            Ok(l) => tcp_guards.push(l),
            Err(_) => return false,
        }
    }
    let mut udp_guards = Vec::with_capacity(3);
    for port in ports.tunneled_udp_ports() {
        match UdpSocket::bind((Ipv4Addr::LOCALHOST, port)) {
            Ok(s) => udp_guards.push(s),
            Err(_) => return false,
        }
    }
    drop(tcp_guards);
    drop(udp_guards);
    true
}

/// Picks a free Sunshine base port slot on `127.0.0.1`, preferring `preferred` if valid & free.
pub fn pick_free_local_slot(preferred: Option<u16>) -> Result<u16, String> {
    if let Some(p) = preferred {
        if SUNSHINE_BASE_SLOTS.contains(&p) && is_local_slot_free(p) {
            return Ok(p);
        }
    }
    for &slot in &SUNSHINE_BASE_SLOTS {
        if is_local_slot_free(slot) {
            return Ok(slot);
        }
    }
    Err("no free local Sunshine port slot available on 127.0.0.1".to_string())
}

/// Converts an `openbitfun-link` [`MeshRoute`] into the product domain's route tier.
pub fn route_tier_from_mesh(route: Option<&MeshRoute>) -> RemoteDesktopRouteTier {
    match route {
        Some(MeshRoute::DirectLan) => RemoteDesktopRouteTier::DirectLan,
        Some(MeshRoute::DirectIpv4) | Some(MeshRoute::DirectIpv6) => {
            RemoteDesktopRouteTier::DirectWan
        }
        Some(MeshRoute::RelayedPeer { .. }) => RemoteDesktopRouteTier::RelayedPeer,
        Some(MeshRoute::RelayedServer) => RemoteDesktopRouteTier::RelayedServer,
        None => RemoteDesktopRouteTier::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stream_and_clipboard_pairs_do_not_overlap_v1_ports() {
        for stream in STREAM_SLOTS {
            for port in [stream, stream + 1] {
                assert!((MESH_SUNSHINE_PORT_FIRST..=MESH_SUNSHINE_PORT_LAST).contains(&port));
                for base in SUNSHINE_BASE_SLOTS {
                    let legacy = SunshinePorts::from_base(base).unwrap();
                    assert!(!legacy.tunneled_tcp_ports().contains(&port));
                    assert!(![
                        legacy.webui_https_tcp,
                        legacy.host_viewer_tcp,
                        legacy.clipboard_tcp
                    ]
                    .contains(&port));
                }
            }
        }
    }

    #[test]
    fn sunshine_slots_fit_within_link_whitelist() {
        for &slot in &SUNSHINE_BASE_SLOTS {
            let p = SunshinePorts::from_base(slot).expect("valid slot");
            assert!(p.https_tcp >= MESH_SUNSHINE_PORT_FIRST);
            assert!(p.rtsp_tcp <= MESH_SUNSHINE_PORT_LAST);
            assert!(p.host_viewer_tcp >= MESH_SUNSHINE_PORT_FIRST);
            assert!(p.host_viewer_tcp <= MESH_SUNSHINE_PORT_LAST);
            assert!(p.clipboard_tcp >= MESH_SUNSHINE_PORT_FIRST);
            assert!(p.clipboard_tcp <= MESH_SUNSHINE_PORT_LAST);
            assert!(!p.tunneled_tcp_ports().contains(&p.webui_https_tcp));
            assert!(!p.tunneled_tcp_ports().contains(&p.host_viewer_tcp));
            assert!(!p.tunneled_tcp_ports().contains(&p.clipboard_tcp));
            assert!(!p.tunneled_udp_ports().contains(&p.host_viewer_tcp));
            assert!(!p.tunneled_udp_ports().contains(&p.clipboard_tcp));
            assert_ne!(p.host_viewer_tcp, p.webui_https_tcp);
            assert_ne!(p.clipboard_tcp, p.webui_https_tcp);
            assert_ne!(p.clipboard_tcp, p.host_viewer_tcp);
        }
    }
}

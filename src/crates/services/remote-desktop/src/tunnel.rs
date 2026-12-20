//! Transparent 1:1 Tokio TCP & UDP port tunnel between `127.0.0.1` and `openbitfun-link`.
//!
//! Zero media framing, zero codec inspection: Sunshine and Moonlight-Web exchange their
//! native encrypted GameStream/Moonlight TCP (HTTPS/HTTP/RTSP) and UDP (Video/Control/Audio)
//! packets untouched through EasyTier's encrypted P2P virtual LAN.
//!
//! Lifecycle guarantees:
//! - Every tunnel constructs its drop-guard (`Self`) *before* binding its first socket, so a
//!   partial-bind error never detaches or leaks earlier listeners.
//! - `shutdown().await` signals every task, aborts it, and awaits its `JoinHandle` so EasyTier
//!   smoltcp `LinkListener`/`LinkUdpSocket` leases and loopback sockets are 100% unregistered
//!   before the next session binds the same port.

use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use openbitfun_link::Link;
use tokio::net::{TcpListener, TcpStream, UdpSocket};
use tokio::sync::{watch, Mutex};
use tokio::task::JoinHandle;

use crate::ports::SunshinePorts;

const BIND_TIMEOUT: Duration = Duration::from_secs(8);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const UDP_BUF_BYTES: usize = 8192;

/// Host-side Link -> `127.0.0.1` forwarder exposing local Sunshine over EasyTier.
pub struct HostSunshineTunnel {
    shutdown_tx: watch::Sender<bool>,
    tasks: Vec<JoinHandle<()>>,
}

impl HostSunshineTunnel {
    pub async fn start(link: Arc<Link>, ports: SunshinePorts) -> Result<Self, String> {
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        // Construct Self before binding any port so `?` on a later bind aborts all earlier tasks.
        let mut tunnel = Self {
            shutdown_tx,
            tasks: Vec::new(),
        };

        // 1. Virtual TCP listeners: HTTPS, HTTP, RTSP -> 127.0.0.1:<port>
        for port in ports.tunneled_tcp_ports() {
            let mut listener = link.bind_tcp(port, BIND_TIMEOUT).await?;
            let mut rx = shutdown_rx.clone();
            tunnel.tasks.push(tokio::spawn(async move {
                loop {
                    let accepted = tokio::select! {
                        biased;
                        _ = rx.changed() => {
                            if *rx.borrow() {
                                break;
                            }
                            continue;
                        }
                        res = listener.accept() => res,
                    };
                    match accepted {
                        Ok(mut link_stream) => {
                            let mut conn_rx = rx.clone();
                            tokio::spawn(async move {
                                match TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await {
                                    Ok(mut local) => {
                                        let _ = local.set_nodelay(true);
                                        tokio::select! {
                                            biased;
                                            _ = conn_rx.changed() => {}
                                            _ = tokio::io::copy_bidirectional(
                                                &mut link_stream,
                                                &mut local,
                                            ) => {}
                                        }
                                    }
                                    Err(err) => {
                                        log::debug!(
                                            "Host Sunshine TCP connect 127.0.0.1:{port} failed: {err}"
                                        );
                                    }
                                }
                            });
                        }
                        Err(err) => {
                            log::debug!("Host Sunshine Link TCP accept on {port} ended: {err}");
                            break;
                        }
                    }
                }
            }));
        }

        // 2. Virtual UDP sockets: Video, Control, Audio <-> 127.0.0.1:<port>
        for port in ports.tunneled_udp_ports() {
            let link_udp = Arc::new(link.bind_udp(port, BIND_TIMEOUT).await?);
            let target_local = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
            let mut rx = shutdown_rx.clone();
            tunnel.tasks.push(tokio::spawn(async move {
                let peer_sockets: Arc<Mutex<HashMap<SocketAddr, Arc<UdpSocket>>>> =
                    Arc::new(Mutex::new(HashMap::new()));
                let mut reply_tasks: Vec<JoinHandle<()>> = Vec::new();
                let mut buf = vec![0u8; UDP_BUF_BYTES];
                loop {
                    let recv = tokio::select! {
                        biased;
                        _ = rx.changed() => {
                            if *rx.borrow() {
                                break;
                            }
                            continue;
                        }
                        res = link_udp.recv_from(&mut buf) => res,
                    };
                    let Ok((n, peer_addr)) = recv else {
                        break;
                    };
                    if n == 0 {
                        continue;
                    }
                    let local_sock = {
                        let mut guard = peer_sockets.lock().await;
                        if let Some(existing) = guard.get(&peer_addr) {
                            Arc::clone(existing)
                        } else {
                            let Ok(sock) = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await else {
                                continue;
                            };
                            let sock = Arc::new(sock);
                            let sock_rx = Arc::clone(&sock);
                            let link_tx = Arc::clone(&link_udp);
                            let mut reply_rx = rx.clone();
                            reply_tasks.push(tokio::spawn(async move {
                                let mut rbuf = vec![0u8; UDP_BUF_BYTES];
                                loop {
                                    let r = tokio::select! {
                                        biased;
                                        _ = reply_rx.changed() => break,
                                        res = sock_rx.recv_from(&mut rbuf) => res,
                                    };
                                    match r {
                                        Ok((rn, _)) if rn > 0 => {
                                            let _ = link_tx.send_to(&rbuf[..rn], peer_addr).await;
                                        }
                                        Ok(_) => {}
                                        Err(_) => break,
                                    }
                                }
                            }));
                            guard.insert(peer_addr, Arc::clone(&sock));
                            sock
                        }
                    };
                    let _ = local_sock.send_to(&buf[..n], target_local).await;
                }
                for t in reply_tasks {
                    t.abort();
                }
            }));
        }

        Ok(tunnel)
    }

    /// Gracefully stops all listener tasks and awaits completion so every EasyTier virtual
    /// TCP/UDP lease is guaranteed to be released before returning.
    pub async fn shutdown(mut self) {
        let _ = self.shutdown_tx.send(true);
        for t in self.tasks.drain(..) {
            t.abort();
            let _ = t.await;
        }
    }
}

impl Drop for HostSunshineTunnel {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
        for t in self.tasks.drain(..) {
            t.abort();
        }
    }
}

/// Forward the host viewer over Link. New media sessions pace the outbound
/// stream. Legacy Moonlight-Web keeps its original forwarding behavior.
pub struct HostViewerTcpTunnel {
    local_target_port: u16,
    shutdown_tx: watch::Sender<bool>,
    task: Option<JoinHandle<()>>,
}

impl HostViewerTcpTunnel {
    #[cfg(test)]
    pub(crate) fn test_tunnel() -> Self {
        Self {
            local_target_port: 0,
            shutdown_tx: watch::channel(false).0,
            task: None,
        }
    }

    pub async fn start(
        link: Arc<Link>,
        virtual_port: u16,
        local_target_port: u16,
    ) -> Result<Self, String> {
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let paced = crate::ports::STREAM_SLOTS.contains(&virtual_port);
        let mut listener = link.bind_tcp(virtual_port, BIND_TIMEOUT).await?;
        let task = tokio::spawn(async move {
            loop {
                let accepted = tokio::select! {
                    biased;
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                        continue;
                    }
                    res = listener.accept() => res,
                };
                match accepted {
                    Ok(mut link_stream) => {
                        let mut conn_rx = shutdown_rx.clone();
                        tokio::spawn(async move {
                            match TcpStream::connect((Ipv4Addr::LOCALHOST, local_target_port)).await
                            {
                                Ok(mut local) => {
                                    let _ = local.set_nodelay(true);
                                    tokio::select! {
                                        biased;
                                        _ = conn_rx.changed() => {}
                                        _ = async {
                                            if paced {
                                                tokio::io::copy_bidirectional(
                                                    &mut crate::burst::Paced::media(link_stream), &mut local,
                                                ).await
                                            } else {
                                                tokio::io::copy_bidirectional(&mut link_stream, &mut local).await
                                            }
                                        } => {}
                                    }
                                }
                                Err(err) => {
                                    log::debug!(
                                        "Host viewer TCP connect 127.0.0.1:{local_target_port} failed: {err}"
                                    );
                                }
                            }
                        });
                    }
                    Err(err) => {
                        log::debug!("Host viewer Link TCP accept on {virtual_port} ended: {err}");
                        break;
                    }
                }
            }
        });
        Ok(Self {
            local_target_port,
            shutdown_tx,
            task: Some(task),
        })
    }

    pub fn local_target_port(&self) -> u16 {
        self.local_target_port
    }

    pub async fn shutdown(mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(t) = self.task.take() {
            t.abort();
            let _ = t.await;
        }
    }
}

impl Drop for HostViewerTcpTunnel {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(t) = self.task.take() {
            t.abort();
        }
    }
}

/// Controller-side `127.0.0.1` -> Link forwarder so local Moonlight-Web connects to
/// `127.0.0.1:<base_port>` as if Sunshine were local.
pub struct ControllerSunshineTunnel {
    shutdown_tx: watch::Sender<bool>,
    tasks: Vec<JoinHandle<()>>,
}

impl ControllerSunshineTunnel {
    pub async fn start(
        link: Arc<Link>,
        target_device_id: String,
        ports: SunshinePorts,
    ) -> Result<Self, String> {
        let target_ip = link
            .peer_virtual_ip(&target_device_id)
            .await
            .ok_or_else(|| {
                format!("target device {target_device_id} has no reachable OpenBitFun Link IP")
            })?;

        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let mut tunnel = Self {
            shutdown_tx,
            tasks: Vec::new(),
        };

        // 1. Local TCP listeners -> Link virtual TCP to target host.
        for port in ports.tunneled_tcp_ports() {
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port))
                .await
                .map_err(|e| format!("failed to bind local proxy TCP 127.0.0.1:{port}: {e}"))?;
            let link_c = Arc::clone(&link);
            let target_c = target_device_id.clone();
            let mut rx = shutdown_rx.clone();
            tunnel.tasks.push(tokio::spawn(async move {
                loop {
                    let accepted = tokio::select! {
                        biased;
                        _ = rx.changed() => {
                            if *rx.borrow() {
                                break;
                            }
                            continue;
                        }
                        res = listener.accept() => res,
                    };
                    match accepted {
                        Ok((mut local, _)) => {
                            let _ = local.set_nodelay(true);
                            let link_s = Arc::clone(&link_c);
                            let target_s = target_c.clone();
                            let mut conn_rx = rx.clone();
                            tokio::spawn(async move {
                                match link_s.connect(&target_s, port, CONNECT_TIMEOUT).await {
                                    Ok(mut remote) => {
                                        tokio::select! {
                                            biased;
                                            _ = conn_rx.changed() => {}
                                            _ = tokio::io::copy_bidirectional(
                                                &mut local,
                                                &mut remote,
                                            ) => {}
                                        }
                                    }
                                    Err(err) => {
                                        log::debug!(
                                            "Controller Sunshine Link TCP connect {target_s}:{port} failed: {err}"
                                        );
                                    }
                                }
                            });
                        }
                        Err(err) => {
                            log::debug!("Controller Sunshine local TCP accept {port} ended: {err}");
                            break;
                        }
                    }
                }
            }));
        }

        // 2. Local UDP sockets <-> Link virtual UDP to (target_ip, port).
        for port in ports.tunneled_udp_ports() {
            let local_udp = Arc::new(
                UdpSocket::bind((Ipv4Addr::LOCALHOST, port))
                    .await
                    .map_err(|e| format!("failed to bind local proxy UDP 127.0.0.1:{port}: {e}"))?,
            );
            let link_udp = Arc::new(link.bind_udp(0, BIND_TIMEOUT).await?);
            let remote_addr = SocketAddr::from((target_ip, port));
            let last_client: Arc<Mutex<Option<SocketAddr>>> = Arc::new(Mutex::new(None));

            let local_rx = Arc::clone(&local_udp);
            let link_tx = Arc::clone(&link_udp);
            let client_w = Arc::clone(&last_client);
            let mut rx_out = shutdown_rx.clone();
            tunnel.tasks.push(tokio::spawn(async move {
                let mut buf = vec![0u8; UDP_BUF_BYTES];
                loop {
                    let recv = tokio::select! {
                        biased;
                        _ = rx_out.changed() => {
                            if *rx_out.borrow() {
                                break;
                            }
                            continue;
                        }
                        res = local_rx.recv_from(&mut buf) => res,
                    };
                    let Ok((n, src)) = recv else {
                        break;
                    };
                    if n == 0 {
                        continue;
                    }
                    *client_w.lock().await = Some(src);
                    let _ = link_tx.send_to(&buf[..n], remote_addr).await;
                }
            }));

            let local_tx = Arc::clone(&local_udp);
            let link_rx = Arc::clone(&link_udp);
            let client_r = Arc::clone(&last_client);
            let mut rx_in = shutdown_rx.clone();
            tunnel.tasks.push(tokio::spawn(async move {
                let mut buf = vec![0u8; UDP_BUF_BYTES];
                loop {
                    let recv = tokio::select! {
                        biased;
                        _ = rx_in.changed() => {
                            if *rx_in.borrow() {
                                break;
                            }
                            continue;
                        }
                        res = link_rx.recv_from(&mut buf) => res,
                    };
                    let Ok((n, _)) = recv else {
                        break;
                    };
                    if n == 0 {
                        continue;
                    }
                    if let Some(dst) = *client_r.lock().await {
                        let _ = local_tx.send_to(&buf[..n], dst).await;
                    }
                }
            }));
        }

        Ok(tunnel)
    }

    pub async fn shutdown(mut self) {
        let _ = self.shutdown_tx.send(true);
        for t in self.tasks.drain(..) {
            t.abort();
            let _ = t.await;
        }
    }
}

impl Drop for ControllerSunshineTunnel {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
        for t in self.tasks.drain(..) {
            t.abort();
        }
    }
}

//! Thin pure-Rust loopback TCP -> OpenBitFun Link virtual TCP tunnel for mobile
//! Remote Desktop controllers (shared across iOS, Android, and HarmonyOS).
//!
//! Holds no product rules: validates the target port stays strictly inside Link's
//! Sunshine/Remote-Desktop port range (`47984..=48175`), binds `127.0.0.1:0`, and
//! pipes accepted loopback connections transparently over `Link::connect`.

use std::collections::HashMap;
use std::net::Ipv4Addr;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use openbitfun_link::session::Link;
use openbitfun_link::{MESH_SUNSHINE_PORT_FIRST, MESH_SUNSHINE_PORT_LAST};
use tokio::net::TcpListener;
use tokio::sync::watch;
use tokio::task::JoinHandle;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

struct ActiveTunnel {
    shutdown_tx: watch::Sender<bool>,
    accept_task: JoinHandle<()>,
}

impl ActiveTunnel {
    fn close(self) {
        let _ = self.shutdown_tx.send(true);
        self.accept_task.abort();
    }
}

/// Manages active loopback -> Link TCP tunnels for the mobile controller.
pub(crate) struct TcpTunnelRegistry {
    tunnels: Mutex<HashMap<u32, ActiveTunnel>>,
    next_id: AtomicU32,
}

impl Default for TcpTunnelRegistry {
    fn default() -> Self {
        Self {
            tunnels: Mutex::new(HashMap::new()),
            next_id: AtomicU32::new(1),
        }
    }
}

impl TcpTunnelRegistry {
    /// Opens a loopback TCP listener on `127.0.0.1:0` forwarding to `(target_device_id, remote_port)`
    /// over OpenBitFun Link. Returns `(tunnel_id, local_port)`.
    pub(crate) async fn open(
        &self,
        link: Arc<Link>,
        target_device_id: String,
        remote_port: u16,
    ) -> Result<(u32, u16), String> {
        validate_tunnel_target(&target_device_id, remote_port)?;

        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(|e| format!("unavailable: failed to bind local tunnel port: {e}"))?;
        let local_port = listener
            .local_addr()
            .map_err(|e| format!("unavailable: failed to read local tunnel port: {e}"))?
            .port();

        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let accept_task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    accepted = listener.accept() => {
                        match accepted {
                            Ok((mut local, _)) => {
                                let _ = local.set_nodelay(true);
                                let link_c = Arc::clone(&link);
                                let target_c = target_device_id.clone();
                                let mut conn_shutdown = shutdown_rx.clone();
                                tokio::spawn(async move {
                                    let remote = tokio::select! {
                                        _ = conn_shutdown.changed() => return,
                                        res = link_c.connect(&target_c, remote_port, CONNECT_TIMEOUT) => res,
                                    };
                                    match remote {
                                        Ok(mut stream) => {
                                            tokio::select! {
                                                _ = conn_shutdown.changed() => {}
                                                _ = tokio::io::copy_bidirectional(&mut local, &mut stream) => {}
                                            }
                                        }
                                        Err(err) => {
                                            log::debug!(
                                                "Mobile remote-desktop Link TCP connect {target_c}:{remote_port} failed: {err}"
                                            );
                                        }
                                    }
                                });
                            }
                            Err(err) => {
                                log::debug!("Mobile remote-desktop local TCP accept ended: {err}");
                                break;
                            }
                        }
                    }
                }
            }
        });

        let tunnel_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let mut guard = self
            .tunnels
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.insert(
            tunnel_id,
            ActiveTunnel {
                shutdown_tx,
                accept_task,
            },
        );
        Ok((tunnel_id, local_port))
    }

    pub(crate) fn close(&self, tunnel_id: u32) {
        let removed = self
            .tunnels
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&tunnel_id);
        if let Some(tunnel) = removed {
            tunnel.close();
        }
    }

    pub(crate) fn close_all(&self) {
        let drained: Vec<ActiveTunnel> = self
            .tunnels
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .drain()
            .map(|(_, t)| t)
            .collect();
        for tunnel in drained {
            tunnel.close();
        }
    }
}

pub(crate) fn validate_tunnel_target(
    target_device_id: &str,
    remote_port: u16,
) -> Result<(), String> {
    if !openbitfun_link::handshake::valid_device_id(target_device_id) {
        return Err("unsupported: invalid target device id for remote desktop tunnel".to_string());
    }
    if !(MESH_SUNSHINE_PORT_FIRST..=MESH_SUNSHINE_PORT_LAST).contains(&remote_port) {
        return Err(format!(
            "unsupported: remote desktop tunnel port {remote_port} is outside allowed range {MESH_SUNSHINE_PORT_FIRST}..={MESH_SUNSHINE_PORT_LAST}"
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_ports_outside_remote_desktop_range() {
        let valid_id = "0123456789abcdef0123456789abcdef";
        assert!(validate_tunnel_target(valid_id, 47991).is_ok());
        assert!(validate_tunnel_target(valid_id, 48031).is_ok());
        assert!(validate_tunnel_target(valid_id, 22).is_err());
        assert!(validate_tunnel_target(valid_id, 80).is_err());
        assert!(validate_tunnel_target(valid_id, 50000).is_err());
        assert!(validate_tunnel_target("bad id!", 47991).is_err());
    }
}

//! Thin pure-Rust loopback TCP -> OpenBitFun Link virtual TCP tunnel for mobile
//! Remote Desktop controllers (shared across iOS, Android, and HarmonyOS).
//!
//! The services crate owns target validation, Link retries and cancellation.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use openbitfun_link::session::Link;
use openbitfun_remote_desktop::sandbox_transfer::SandboxTransfer;
use openbitfun_remote_desktop::viewer_tunnel::ViewerTunnel;
use tokio::sync::watch;

struct ActiveTunnel {
    target: String,
    files: Option<SandboxTransfer>,
    _viewer: ViewerTunnel,
}

/// Manages active loopback -> Link TCP tunnels for the mobile controller.
pub(crate) struct TcpTunnelRegistry {
    tunnels: Mutex<HashMap<u32, ActiveTunnel>>,
    next_id: AtomicU32,
    account: watch::Sender<()>,
}

impl Default for TcpTunnelRegistry {
    fn default() -> Self {
        Self {
            tunnels: Mutex::new(HashMap::new()),
            next_id: AtomicU32::new(1),
            account: watch::channel(()).0,
        }
    }
}

impl TcpTunnelRegistry {
    /// Capture before checking account credentials. Signing out or switching
    /// accounts invalidates pending opens and file calls, including redials.
    pub(crate) fn account(&self) -> watch::Receiver<()> {
        self.account.subscribe()
    }

    /// Opens a loopback TCP listener on `127.0.0.1:0` forwarding to `(target_device_id, remote_port)`
    /// over OpenBitFun Link. Returns `(tunnel_id, local_port)`.
    pub(crate) async fn open(
        &self,
        link: Arc<Link>,
        target_device_id: String,
        remote_port: u16,
        file_session_id: Option<String>,
        account: watch::Receiver<()>,
    ) -> Result<(u32, u16), String> {
        let target = target_device_id;
        let files = file_session_id
            .map(|session| SandboxTransfer::new(target.clone(), session))
            .transpose()?;
        let viewer = ViewerTunnel::open(link, target.clone(), remote_port).await?;
        let local_port = viewer.port();

        let tunnel_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let mut guard = self
            .tunnels
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if account.has_changed().unwrap_or(true) {
            return Err("session_closed".into());
        }
        guard.insert(
            tunnel_id,
            ActiveTunnel {
                target,
                files,
                _viewer: viewer,
            },
        );
        Ok((tunnel_id, local_port))
    }

    /// Retain the original device binding and drop the transfer with its tunnel.
    pub(crate) fn with_files<T>(
        &self,
        tunnel_id: u32,
        f: impl FnOnce(&str, &mut SandboxTransfer, watch::Receiver<()>) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut active = self.tunnels.lock().map_err(|_| "transfer_unavailable")?;
        let tunnel = active.get_mut(&tunnel_id).ok_or("transfer_unknown")?;
        let files = tunnel.files.as_mut().ok_or("transfer_unavailable")?;
        f(&tunnel.target, files, self.account())
    }

    pub(crate) fn close(&self, tunnel_id: u32) {
        let removed = self
            .tunnels
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&tunnel_id);
        drop(removed);
    }

    pub(crate) fn close_all(&self) {
        let mut active = self
            .tunnels
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.account.send_replace(());
        let drained = std::mem::take(&mut *active);
        drop(active);
        drop(drained);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn account_change_invalidates_pending_tunnels_and_file_calls() {
        let registry = TcpTunnelRegistry::default();
        let opening = registry.account();
        let transfer = opening.clone();
        // A viewer close can still send its final Release under this account.
        registry.close(1);
        assert!(!transfer.has_changed().unwrap());
        registry.close_all();
        assert!(opening.has_changed().unwrap());
        assert!(transfer.has_changed().unwrap());
        assert!(!registry.account().has_changed().unwrap());
    }

    #[test]
    fn rejects_ports_outside_remote_desktop_range() {
        let valid_id = "0123456789abcdef0123456789abcdef";
        assert!(ViewerTunnel::validate_target(valid_id, 47991).is_ok());
        assert!(ViewerTunnel::validate_target(valid_id, 48031).is_ok());
        assert!(ViewerTunnel::validate_target(valid_id, 48011).is_ok());
        assert!(ViewerTunnel::validate_target(valid_id, 48171).is_ok());
        assert!(ViewerTunnel::validate_target(valid_id, 48012).is_err());
        assert!(ViewerTunnel::validate_target(valid_id, 47990).is_err());
        assert!(ViewerTunnel::validate_target(valid_id, 22).is_err());
        assert!(ViewerTunnel::validate_target(valid_id, 80).is_err());
        assert!(ViewerTunnel::validate_target(valid_id, 50000).is_err());
        assert!(ViewerTunnel::validate_target("bad id!", 47991).is_err());
    }
}

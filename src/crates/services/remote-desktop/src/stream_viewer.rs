//! Controller-local endpoint. The viewer document, media and input stay on the
//! selected device's Link connection. No GameStream ports or local account required.
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};

use crate::viewer_tunnel::ViewerTunnel;
use openbitfun_link::Link;
use openbitfun_product_domains::remote_desktop::{
    RemoteDesktopControlRequest, RemoteDesktopFileReceipt, RemoteDesktopLocalTransferRequest,
    RemoteDesktopOpenResponse, RemoteDesktopSessionConfig, RemoteDesktopTransferStatus,
    RemoteDesktopTransportMode,
};

use crate::clipboard_channel::ControllerClipboardBridge;
use crate::moonlight_viewer::MoonlightViewerManager;
use crate::ports::STREAM_SLOTS;

#[derive(Default)]
pub struct RemoteDesktopViewerManager {
    sessions: Mutex<HashMap<String, Viewer>>,
    legacy: MoonlightViewerManager,
}

struct Viewer {
    target: String,
    session: String,
    tunnel: ViewerTunnel,
    clipboard: Option<ControllerClipboardBridge>,
    transfers_enabled: bool,
    transfer: Option<crate::transfer_viewer::Transfer>,
}

impl Viewer {
    async fn shutdown(mut self) {
        // Cancellation is visible to the transfer worker before either bridge
        // can block on I/O. It may still release its pinned host snapshot.
        drop(self.transfer.take());
        let clipboard = self.clipboard.take();
        tokio::join!(self.tunnel.shutdown(), async move {
            if let Some(bridge) = clipboard {
                bridge.shutdown().await;
            }
        });
    }
}

fn endpoint(opened: &RemoteDesktopOpenResponse) -> Result<(u16, &str), String> {
    let port = opened
        .host_viewer_port
        .filter(|p| STREAM_SLOTS.contains(p))
        .ok_or("invalid_stream_port")?;
    let path = opened
        .host_viewer_path
        .as_deref()
        .ok_or("invalid_viewer_path")?;
    let token = path.strip_prefix("/#").ok_or("invalid_viewer_path")?;
    if token.len() != 64 || !token.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("invalid_viewer_path".into());
    }
    if opened.clipboard_port.is_some_and(|p| p != port + 1)
        || opened.clipboard_port.is_some() != opened.clipboard_token.is_some()
    {
        return Err("invalid_clipboard_endpoint".into());
    }
    Ok((port, path))
}

impl RemoteDesktopViewerManager {
    pub async fn open<F, Fut>(
        &self,
        link: Option<Arc<Link>>,
        target: String,
        opened: &RemoteDesktopOpenResponse,
        config: &RemoteDesktopSessionConfig,
        offer_glass_link: bool,
        pair: F,
    ) -> Result<(String, String, bool), String>
    where
        F: FnOnce(String) -> Fut,
        Fut: Future<Output = Result<(), String>>,
    {
        if opened.transport_mode == RemoteDesktopTransportMode::SunshineMoonlight {
            if config.view_only {
                return Err("view_only_unsupported".into());
            }
            let base = opened.sunshine_base_port.ok_or("missing_sunshine_port")?;
            let clipboard = link
                .as_ref()
                .and_then(|_| opened.clipboard_port.zip(opened.clipboard_token.clone()));
            return self
                .legacy
                .open_viewer(
                    link,
                    opened.session_id.clone(),
                    target,
                    base,
                    clipboard,
                    config,
                    pair,
                )
                .await;
        }
        if !offer_glass_link || !opened.capabilities.supports_glass_link {
            return Err("unsupported_protocol".into());
        }
        let link = link.ok_or("link_unavailable")?;
        let (port, path) = endpoint(opened)?;
        let tunnel = ViewerTunnel::open(link.clone(), target.clone(), port).await?;
        let local_port = tunnel.port();

        let clipboard = if let (Some(clip_port), Some(key)) =
            (opened.clipboard_port, &opened.clipboard_token)
        {
            if config.view_only {
                return Err("unexpected_clipboard_endpoint".into());
            }
            Some(
                ControllerClipboardBridge::connect_stream(
                    link.clone(),
                    target.clone(),
                    clip_port,
                    key.clone(),
                    config.enable_clipboard,
                )
                .await?,
            )
        } else {
            None
        };
        let connected = clipboard.is_some();
        let viewer = Viewer {
            target,
            session: opened.session_id.clone(),
            tunnel,
            clipboard,

            transfers_enabled: opened.capabilities.supports_file_transfer && !config.view_only,
            transfer: None,
        };
        let id = format!("rdv-{}", uuid::Uuid::new_v4().simple());
        self.sessions
            .lock()
            .map_err(|_| "viewer_state_failed")?
            .insert(id.clone(), viewer);
        Ok((
            id,
            format!("http://127.0.0.1:{local_port}{path}"),
            connected,
        ))
    }

    pub fn transfer<F, Fut>(
        &self,
        request: RemoteDesktopLocalTransferRequest,
        call: F,
    ) -> Result<RemoteDesktopTransferStatus, String>
    where
        F: Fn(String, RemoteDesktopControlRequest) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<RemoteDesktopFileReceipt, String>> + Send + 'static,
    {
        let mut sessions = self.sessions.lock().map_err(|_| "viewer_state_failed")?;
        let viewer = sessions
            .get_mut(&request.viewer_id)
            .ok_or("unknown_session")?;
        if !viewer.transfers_enabled {
            return Err("transfer_unavailable".into());
        }
        crate::transfer_viewer::Transfer::dispatch(
            &mut viewer.transfer,
            viewer.target.clone(),
            viewer.session.clone(),
            request.operation,
            None,
            call,
        )
    }

    /// The local UI can request a write barrier, never clipboard data.
    pub async fn prepare_paste(&self, id: &str) -> Result<(), String> {
        let gate = {
            let sessions = self.sessions.lock().map_err(|_| "viewer_state_failed")?;
            let viewer = sessions.get(id).ok_or("unknown_session")?;
            viewer
                .clipboard
                .as_ref()
                .ok_or("clipboard_unavailable")?
                .paste
                .clone()
        };
        gate.prepare().await?;
        if self
            .sessions
            .lock()
            .map_err(|_| "viewer_state_failed")?
            .contains_key(id)
        {
            Ok(())
        } else {
            Err("unknown_session".into())
        }
    }

    pub fn session_target(&self, id: &str) -> Option<(String, String)> {
        self.sessions
            .lock()
            .ok()?
            .get(id)
            .map(|v| (v.session.clone(), v.target.clone()))
            .or_else(|| self.legacy.session_target(id))
    }

    pub async fn close(&self, id: &str) -> bool {
        let session = self.sessions.lock().ok().and_then(|mut map| map.remove(id));
        if let Some(viewer) = session {
            viewer.shutdown().await;
            return true;
        }
        self.legacy.close(id).await
    }

    pub fn close_all_sync(&self) {
        if let Ok(mut map) = self.sessions.lock() {
            map.clear();
        }
        self.legacy.close_all_sync();
    }

    pub async fn close_all(&self) {
        let sessions = self
            .sessions
            .lock()
            .map(|mut map| std::mem::take(&mut *map))
            .unwrap_or_default();
        let mut closing = tokio::task::JoinSet::new();
        for viewer in sessions.into_values() {
            closing.spawn(viewer.shutdown());
        }
        self.legacy.close_all().await;
        while closing.join_next().await.is_some() {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn closing_all_viewers_waits_for_their_listeners_to_release_every_port() {
        use tokio::net::TcpListener;
        let manager = RemoteDesktopViewerManager::default();
        let mut addrs = Vec::new();
        for id in ["first", "second"] {
            let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            addrs.push(listener.local_addr().unwrap());
            let task = tokio::spawn(async move {
                let _ = listener.accept().await;
            });
            let viewer = Viewer {
                target: "peer".into(),
                session: id.into(),
                tunnel: ViewerTunnel::test_listener(task),
                clipboard: None,
                transfers_enabled: false,
                transfer: None,
            };
            manager.sessions.lock().unwrap().insert(id.into(), viewer);
        }
        manager.close_all().await;
        for addr in addrs {
            let _listener = TcpListener::bind(addr).await.unwrap();
        }
        assert!(manager.session_target("first").is_none());
        assert!(!manager.close("second").await);
    }

    #[test]
    fn peer_cannot_choose_an_arbitrary_link_service_or_external_url() {
        let mut response = RemoteDesktopOpenResponse {
            host_viewer_port: Some(STREAM_SLOTS[0]),
            host_viewer_path: Some(format!("/#{}", "a".repeat(64))),
            ..Default::default()
        };
        assert!(endpoint(&response).is_ok());
        response.host_viewer_port = Some(80);
        assert!(endpoint(&response).is_err());
        response.host_viewer_port = Some(STREAM_SLOTS[0]);
        response.clipboard_port = Some(22);
        assert!(endpoint(&response).is_err());
        response.clipboard_port = None;
        for invalid in ["//evil.invalid", "/?token=abc", "/#x", "/#abc?foo"] {
            response.host_viewer_path = Some(invalid.into());
            assert!(endpoint(&response).is_err());
        }
    }
}

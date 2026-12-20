//! Desktop commands for multi-device Remote Desktop over OpenBitFun Link.
//!
//! - Host side (`remote_desktop_capabilities`, `remote_desktop_open`,
//!   `remote_desktop_control`, `remote_desktop_close`)
//!   enforces the existing `device::remote_control_allowed()` setting ("允许其他设备控制本机").
//! - Controlled-device indicator (`remote_desktop_host_status`, `ControllerLocal`) exposes
//!   active incoming sessions so this machine can show a live indicator banner with one-click
//!   disconnect.
//! - Native Desktop viewer (`remote_desktop_local_viewer_open/close`, `ControllerLocal`)
//!   negotiates one media endpoint and returns a private loopback URL for the NSH window.

use std::sync::{Arc, OnceLock};

use openbitfun_link::Link;
use openbitfun_product_domains::fleet::FleetCallRequest;
use openbitfun_product_domains::remote_desktop::{
    RemoteDesktopCapabilities, RemoteDesktopCapabilitiesRequest, RemoteDesktopCloseRequest,
    RemoteDesktopCloseResponse, RemoteDesktopControlAction, RemoteDesktopControlRequest,
    RemoteDesktopControlResponse, RemoteDesktopHostStatusResponse,
    RemoteDesktopLocalPreparePasteRequest, RemoteDesktopLocalSetupRequest,
    RemoteDesktopLocalSetupStatus, RemoteDesktopLocalTransferRequest,
    RemoteDesktopLocalViewerCloseRequest, RemoteDesktopLocalViewerCloseResponse,
    RemoteDesktopLocalViewerOpenRequest, RemoteDesktopLocalViewerOpenResponse,
    RemoteDesktopOpenRequest, RemoteDesktopOpenResponse, RemoteDesktopSetUnlockRequest,
    RemoteDesktopTransferStatus, RemoteDesktopTransportMode, RemoteDesktopUnlockStatusResponse,
    REMOTE_DESKTOP_HOST_INDICATOR_EVENT,
};
use openbitfun_remote_desktop::host::{LinkProvider, RemoteDesktopHostManager};
use openbitfun_remote_desktop::ports::pick_free_local_slot;
use openbitfun_remote_desktop::stream_viewer::RemoteDesktopViewerManager;
use openbitfun_services_integrations::remote_connect::device;
use serde_json::json;

// A viewer may still be waiting for a fleet response when its account is
// retired. Keep the notification even when both transitions occur in one poll.
// A successful renewal of the same account never crosses this boundary.
use tokio::sync::watch;

static RETIRING: std::sync::LazyLock<watch::Sender<usize>> =
    std::sync::LazyLock::new(|| watch::channel(0).0);

struct Retirement<'a>(&'a watch::Sender<usize>);

impl<'a> Retirement<'a> {
    fn begin(scope: &'a watch::Sender<usize>) -> Self {
        scope.send_modify(|n| *n += 1);
        Self(scope)
    }
}

impl Drop for Retirement<'_> {
    fn drop(&mut self) {
        self.0.send_modify(|n| *n -= 1);
    }
}

fn session_current(scope: &watch::Receiver<usize>) -> bool {
    *scope.borrow() == 0 && !scope.has_changed().unwrap_or(true)
}

/// Close both directions and prevent reopening while the caller is replacing
/// credentials. The guard also unblocks a new connection after a failed logout,
/// without restoring any previous viewer, clipboard lease or input stream.
pub(crate) async fn retire_account_sessions() -> impl Drop {
    stop_desktop_sessions(device::remote_control_allowed().unwrap_or(false)).await
}

pub(crate) async fn stop_desktop_sessions(allowed: bool) -> impl Drop {
    let retirement = Retirement::begin(&RETIRING);
    tokio::join!(
        host_manager().close_all(allowed),
        viewer_manager().close_all()
    );
    retirement
}

struct DesktopLinkProvider;

impl LinkProvider for DesktopLinkProvider {
    fn link(&self) -> Option<Arc<Link>> {
        crate::mesh::global().map(|rt| rt.link())
    }
}

fn host_manager() -> &'static Arc<RemoteDesktopHostManager> {
    static MANAGER: OnceLock<Arc<RemoteDesktopHostManager>> = OnceLock::new();
    MANAGER.get_or_init(|| {
        let mgr = Arc::new(RemoteDesktopHostManager::with_permission_check(|| {
            *RETIRING.borrow() == 0 && device::remote_control_allowed().unwrap_or(false)
        }));
        mgr.set_indicator_callback(Arc::new(|status| {
            if let Some(app) = crate::api::remote_connect_api::account_app_handle() {
                if let Err(err) = app.emit(REMOTE_DESKTOP_HOST_INDICATOR_EVENT, status) {
                    log::warn!(
                        "Failed to emit {}: {}",
                        REMOTE_DESKTOP_HOST_INDICATOR_EVENT,
                        err
                    );
                }
            }
        }));
        mgr
    })
}

fn viewer_manager() -> &'static Arc<RemoteDesktopViewerManager> {
    static MANAGER: OnceLock<Arc<RemoteDesktopViewerManager>> = OnceLock::new();
    MANAGER.get_or_init(|| Arc::new(RemoteDesktopViewerManager::default()))
}

/// Turning off incoming control does not end outbound viewing sessions.
pub(super) async fn close_all_host_sessions() {
    host_manager().close_all(false).await;
}

/// A transfer issues multiple RPCs, including cleanup after cancellation. Bind
/// each one to the original account, including a change and immediate sign-in.
async fn scoped_call<T>(
    mut scope: watch::Receiver<usize>,
    rpc: impl std::future::Future<Output = Result<T, String>>,
) -> Result<T, String> {
    if !session_current(&scope) {
        return Err("desktop_account_changed".into());
    }
    tokio::select! {
        biased;
        _ = scope.changed() => Err("desktop_account_changed".into()),
        value = rpc => value,
    }
}

/// Reports the installed engines and OS permissions without starting capture.
// @backend-command
pub async fn remote_desktop_capabilities(
    request: RemoteDesktopCapabilitiesRequest,
) -> Result<RemoteDesktopCapabilities, String> {
    let allowed = device::remote_control_allowed().unwrap_or(false);
    Ok(host_manager()
        .inspect(allowed, request.include_displays)
        .await)
}

/// Opens a new incoming Remote Desktop session on this controlled host.
// @backend-command
pub async fn remote_desktop_open(
    request: RemoteDesktopOpenRequest,
) -> Result<RemoteDesktopOpenResponse, String> {
    let allowed = device::remote_control_allowed().unwrap_or(false);
    let provider = DesktopLinkProvider;
    host_manager()
        .open_session(request, allowed, Some(&provider))
        .await
}

/// Applies live controls (zero-PIN pairing, stats polling, and optional remote unlock).
// @backend-command
pub async fn remote_desktop_control(
    request: RemoteDesktopControlRequest,
) -> Result<RemoteDesktopControlResponse, String> {
    let allowed = device::remote_control_allowed().unwrap_or(false);
    let provider = DesktopLinkProvider;
    host_manager()
        .control_session(request, allowed, Some(&provider))
        .await
}

/// Closes an active incoming Remote Desktop session.
// @backend-command
pub async fn remote_desktop_close(
    request: RemoteDesktopCloseRequest,
) -> Result<RemoteDesktopCloseResponse, String> {
    let allowed = device::remote_control_allowed().unwrap_or(false);
    Ok(host_manager().close_session(request, allowed).await)
}

/// Returns active incoming sessions controlling THIS device (`ControllerLocal`).
// @backend-command
pub async fn remote_desktop_host_status() -> Result<RemoteDesktopHostStatusResponse, String> {
    let allowed = device::remote_control_allowed().unwrap_or(false);
    Ok(host_manager().host_status(allowed))
}

/// Local-only preflight for the media helper. Peer capability probes never prompt.
// @backend-command
pub async fn remote_desktop_local_setup(
    request: RemoteDesktopLocalSetupRequest,
) -> Result<RemoteDesktopLocalSetupStatus, String> {
    let allowed = device::remote_control_allowed().unwrap_or(false);
    openbitfun_remote_desktop::local_setup(allowed, request.action).await
}

/// Returns non-sensitive local "Allow unlocking this device" status (`ControllerLocal`).
// @backend-command
pub async fn remote_desktop_unlock_status() -> Result<RemoteDesktopUnlockStatusResponse, String> {
    Ok(host_manager().unlock_manager().status().await)
}

/// Enables or disables local "Allow unlocking this device" (`ControllerLocal`).
/// Password is validated locally, encrypted strictly on this device, and wiped immediately on disable.
// @backend-command
pub async fn remote_desktop_set_unlock(
    request: RemoteDesktopSetUnlockRequest,
) -> Result<RemoteDesktopUnlockStatusResponse, String> {
    host_manager().unlock_manager().configure(request).await
}

/// The controller owns the loopback listener. Only a v1 reply takes the pairing path.
// @backend-command
pub async fn remote_desktop_local_viewer_open(
    request: RemoteDesktopLocalViewerOpenRequest,
) -> Result<RemoteDesktopLocalViewerOpenResponse, String> {
    let scope = RETIRING.subscribe();
    if !session_current(&scope) {
        return Err("desktop_account_changed".into());
    }
    let target_id = request.target_device_id.trim().to_string();
    if target_id.is_empty() {
        return Err("targetDeviceId is required".to_string());
    }

    let mut config = request.config.clone();
    // V1 hosts ignore additional fields. A view-only request must fail closed
    // even if a stale capability cache is followed by an older device build.
    config.transport_mode = if config.view_only {
        RemoteDesktopTransportMode::GlassLink
    } else {
        RemoteDesktopTransportMode::SunshineMoonlight
    };

    let link = crate::mesh::global().map(|rt| rt.link());
    let local_device_id = crate::mesh::global().and_then(|rt| rt.status().device_id);
    let same_host = local_device_id.as_deref() == Some(target_id.as_str());
    if link.is_none() && !same_host {
        return Err("link_unavailable".into());
    }
    let offer_glass_link = request.offer_glass_link && !same_host;
    if config.view_only && !offer_glass_link {
        return Err("view_only_unsupported".into());
    }
    let controller_name = device::DeviceIdentity::from_current_machine()
        .ok()
        .map(|d| d.device_name)
        .filter(|s| !s.trim().is_empty());

    // Suggest a locally free Sunshine base port slot so Controller and Host never collide on 127.0.0.1.
    let preferred_slot = pick_free_local_slot(None).ok();

    let open_req = RemoteDesktopOpenRequest {
        controller_name: controller_name.clone(),
        controller_device_id: local_device_id,
        sunshine_base_port: preferred_slot,
        host_viewer: false,
        offer_glass_link,
        config: config.clone(),
    };

    let fleet_resp = crate::fleet::fleet_api::fleet_call_typed(FleetCallRequest {
        target: Some(target_id.clone()),
        command: "remote_desktop_open".to_string(),
        args: json!({ "request": open_req }),
    })
    .await
    .map_err(|err| err.into_message())?;

    if !session_current(&scope) {
        return Err("desktop_account_changed".into());
    }
    let opened: RemoteDesktopOpenResponse = serde_json::from_value(fleet_resp)
        .map_err(|e| format!("invalid remote_desktop_open response: {e}"))?;

    let tunnel_link = if same_host { None } else { link };
    let session_id = opened.session_id.clone();
    let target_for_pin = target_id.clone();
    let session_for_pin = session_id.clone();
    let controller_for_pin = controller_name.clone();
    let pairing_scope = scope.clone();

    let open_result = viewer_manager()
        .open(
            tunnel_link,
            target_id.clone(),
            &opened,
            &config,
            offer_glass_link,
            move |pin| async move {
                if !session_current(&pairing_scope) {
                    return Err("desktop_account_changed".into());
                }
                let ctrl_req = RemoteDesktopControlRequest {
                    session_id: session_for_pin,
                    control: RemoteDesktopControlAction::SubmitPairPin {
                        pin,
                        client_name: controller_for_pin,
                    },
                };
                crate::fleet::fleet_api::fleet_call_typed(FleetCallRequest {
                    target: Some(target_for_pin),
                    command: "remote_desktop_control".to_string(),
                    args: json!({ "request": ctrl_req }),
                })
                .await
                .map(|_| ())
                .map_err(|err| err.into_message())
            },
        )
        .await;

    if !session_current(&scope) {
        if let Ok((id, _, _)) = open_result {
            viewer_manager().close(&id).await;
        }
        // The target is no longer in our authority. Do not forward a
        // session ID or a cleanup request through a replacement account.
        return Err("desktop_account_changed".into());
    }
    let (viewer_id, viewer_url, clipboard_channel_connected) = match open_result {
        Ok(triple) => triple,
        Err(err) => {
            // A failed controller must not strand a capture process on the host.
            notify_host_closed(scope, target_id, session_id, "viewer_open_failed").await;
            return Err(err);
        }
    };

    Ok(RemoteDesktopLocalViewerOpenResponse {
        viewer_id,
        session_id: opened.session_id,
        viewer_url,
        transport_mode: opened.transport_mode,
        route_tier: opened.route_tier,
        codec: opened.codec,
        chroma_444: opened.chroma_444,
        active_display: opened.active_display,
        displays: opened.displays,
        unlocked_automatically: opened.unlocked_automatically,
        allow_unlock_device: opened.capabilities.allow_unlock_device,
        clipboard_channel_connected,
        supports_lock_and_disconnect: opened.transport_mode
            == RemoteDesktopTransportMode::GlassLink
            && opened.capabilities.supports_lock_and_disconnect
            && !config.view_only,
        supports_file_transfer: opened.transport_mode == RemoteDesktopTransportMode::GlassLink
            && opened.capabilities.supports_file_transfer
            && !config.view_only,
    })
}

/// A paste can proceed only after the controlled OS applied the latest copy.
/// Clipboard contents stay on the independent Link stream.
// @backend-command
pub async fn remote_desktop_local_prepare_paste(
    request: RemoteDesktopLocalPreparePasteRequest,
) -> Result<bool, String> {
    scoped_call(
        RETIRING.subscribe(),
        viewer_manager().prepare_paste(&request.viewer_id),
    )
    .await?;
    Ok(true)
}

/// The controller opens native files. Only a scoped transfer and file content
/// reach the host, via the original viewer's target and session id.
// @backend-command
pub async fn remote_desktop_local_transfer(
    request: RemoteDesktopLocalTransferRequest,
) -> Result<RemoteDesktopTransferStatus, String> {
    let scope = RETIRING.subscribe();
    if !session_current(&scope) {
        return Err("desktop_account_changed".into());
    }
    viewer_manager().transfer(request, move |target, request| {
        scoped_call(scope.clone(), async move {
            let response = crate::fleet::fleet_api::fleet_call_typed(FleetCallRequest {
                target: Some(target),
                command: "remote_desktop_control".into(),
                args: json!({"request":request}),
            })
            .await
            .map_err(|e| e.into_message())?;
            let response: RemoteDesktopControlResponse =
                serde_json::from_value(response).map_err(|_| "transfer_invalid_receipt")?;
            if !response.ok {
                return Err(response
                    .notice
                    .unwrap_or_else(|| "transfer_unavailable".into()));
            }
            response
                .transfer
                .ok_or_else(|| "transfer_invalid_receipt".into())
        })
    })
}

// Local listeners and clipboard operations must finish before the next dial.
// The peer may already have revoked its route, however. Waiting for a full
// fleet RPC timeout here would also block the next viewer on a different host.
async fn await_close_receipt(
    scope: watch::Receiver<usize>,
    rpc: impl std::future::Future<Output = Result<(), String>>,
) -> Result<(), String> {
    tokio::time::timeout(
        std::time::Duration::from_millis(1250),
        scoped_call(scope, rpc),
    )
    .await
    .map_err(|_| "remote_close_unconfirmed")?
}

async fn notify_host_closed(
    scope: watch::Receiver<usize>,
    target: String,
    session_id: String,
    reason: &'static str,
) {
    let result = await_close_receipt(scope, async move {
        let reply = crate::fleet::fleet_api::fleet_call_typed(FleetCallRequest {
            target: Some(target),
            command: "remote_desktop_close".into(),
            args: json!({ "request": RemoteDesktopCloseRequest {
                session_id,
                reason: Some(reason.into()),
            }}),
        })
        .await
        .map_err(|_| "remote_close_unconfirmed")?;
        // A host that has already removed the session can return closed=false.
        serde_json::from_value::<RemoteDesktopCloseResponse>(reply)
            .map(|_| ())
            .map_err(|_| "invalid_close_receipt".into())
    })
    .await;
    if result.is_err() {
        // Never include RPC data or device identifiers. The local close
        // response only attests to teardown on this controller.
        log::warn!("Remote desktop host cleanup was not confirmed");
    }
}

/// Closes the loopback viewer bridge and its corresponding remote session.
// @backend-command
pub async fn remote_desktop_local_viewer_close(
    request: RemoteDesktopLocalViewerCloseRequest,
) -> Result<RemoteDesktopLocalViewerCloseResponse, String> {
    let scope = RETIRING.subscribe();
    let target = viewer_manager().session_target(&request.viewer_id);
    let closed = viewer_manager().close(&request.viewer_id).await;
    if let Some((session_id, target_device_id)) = target {
        notify_host_closed(scope, target_device_id, session_id, "viewer_closed").await;
    }
    Ok(RemoteDesktopLocalViewerCloseResponse { closed })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_lost_close_receipt_does_not_block_the_next_viewer() {
        let scope = watch::channel(0).0;
        let lease = scope.subscribe();
        let (sender, receiver) = tokio::sync::oneshot::channel::<()>();
        let attempt = await_close_receipt(lease.clone(), async move {
            receiver.await.map_err(|_| "closed".into())
        });
        assert_eq!(
            tokio::time::timeout(std::time::Duration::from_secs(3), attempt)
                .await
                .unwrap()
                .unwrap_err(),
            "remote_close_unconfirmed"
        );
        assert!(sender.is_closed());
        assert_eq!(
            await_close_receipt(lease.clone(), async { Ok(()) }).await,
            Ok(())
        );
        drop(Retirement::begin(&scope));
        assert_eq!(
            await_close_receipt(lease, async { panic!("retired close was sent") })
                .await
                .unwrap_err(),
            "desktop_account_changed"
        );
    }

    #[tokio::test]
    async fn sign_out_cancels_pending_transfer_and_rejects_delayed_cleanup() {
        let scope = watch::channel(0).0;
        let lease = scope.subscribe();
        let attempt = scoped_call(lease.clone(), async {
            drop(Retirement::begin(&scope));
            std::future::pending::<Result<(), String>>().await
        });
        let error = tokio::time::timeout(std::time::Duration::from_secs(1), attempt)
            .await
            .unwrap()
            .unwrap_err();
        assert_eq!(error, "desktop_account_changed");
        assert_eq!(
            scoped_call::<()>(lease.clone(), async { panic!("old RPC ran") })
                .await
                .unwrap_err(),
            error
        );
        assert!(scoped_call(scope.subscribe(), async { Ok(()) })
            .await
            .is_ok());
    }

    #[tokio::test]
    async fn a_failed_sign_out_allows_new_opens_but_never_restores_the_old_lease() {
        let scope = watch::channel(0).0;
        let old = scope.subscribe();
        let mut during = None;
        let result: Result<(), &str> = async {
            let _guard = Retirement::begin(&scope);
            tokio::task::yield_now().await;
            during = Some(scope.subscribe());
            Err("identity unavailable")?;
            Ok(())
        }
        .await;
        assert_eq!(result, Err("identity unavailable"));
        assert!(!session_current(&old));
        assert!(!session_current(&during.unwrap()));
        assert!(session_current(&scope.subscribe()));
    }

    #[test]
    fn viewer_open_cannot_cross_retirement_or_overlap_cleanup() {
        let scope = watch::channel(0).0;
        let original = scope.subscribe();
        assert!(session_current(&original));
        let a = Retirement::begin(&scope);
        let queued = scope.subscribe();
        assert!(!session_current(&queued));
        let b = Retirement::begin(&scope);
        drop(a);
        assert!(!session_current(&scope.subscribe()));
        drop(b);
        assert!(!session_current(&original));
        assert!(!session_current(&queued));
        assert!(session_current(&scope.subscribe()));
    }
}

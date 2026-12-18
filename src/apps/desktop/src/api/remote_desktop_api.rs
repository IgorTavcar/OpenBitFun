//! Desktop backend commands for multi-device Remote Desktop powered by managed
//! Sunshine (host) + Moonlight-Web (viewer) sidecars over OpenBitFun Link.
//!
//! - Host side (`remote_desktop_capabilities`, `remote_desktop_open`,
//!   `remote_desktop_control`, `remote_desktop_close`)
//!   enforces the existing `device::remote_control_allowed()` setting ("允许其他设备控制本机").
//! - Controlled-device indicator (`remote_desktop_host_status`, `ControllerLocal`) exposes
//!   active incoming sessions so this machine can show a live indicator banner with one-click
//!   disconnect.
//! - Native Desktop viewer (`remote_desktop_local_viewer_open/close`, `ControllerLocal`)
//!   tunnels target Sunshine TCP/UDP ports over OpenBitFun Link, spawns local `moonlight-web`,
//!   auto-pairs via OBP `SubmitPairPin` (zero PIN prompt), and returns the direct stream URL
//!   for the standalone NSH OS window.

use std::sync::{Arc, OnceLock};

use openbitfun_link::Link;
use openbitfun_product_domains::fleet::FleetCallRequest;
use openbitfun_product_domains::remote_desktop::{
    RemoteDesktopCapabilities, RemoteDesktopCapabilitiesRequest, RemoteDesktopCloseRequest,
    RemoteDesktopCloseResponse, RemoteDesktopControlAction, RemoteDesktopControlRequest,
    RemoteDesktopControlResponse, RemoteDesktopHostStatusResponse,
    RemoteDesktopLocalViewerCloseRequest, RemoteDesktopLocalViewerCloseResponse,
    RemoteDesktopLocalViewerOpenRequest, RemoteDesktopLocalViewerOpenResponse,
    RemoteDesktopOpenRequest, RemoteDesktopOpenResponse, RemoteDesktopSetUnlockRequest,
    RemoteDesktopTransportMode, RemoteDesktopUnlockStatusResponse,
    REMOTE_DESKTOP_HOST_INDICATOR_EVENT,
};
use openbitfun_remote_desktop::host::{LinkProvider, RemoteDesktopHostManager};
use openbitfun_remote_desktop::moonlight_viewer::MoonlightViewerManager;
use openbitfun_remote_desktop::ports::pick_free_local_slot;
use openbitfun_services_integrations::remote_connect::device;
use serde_json::json;

struct DesktopLinkProvider;

impl LinkProvider for DesktopLinkProvider {
    fn link(&self) -> Option<Arc<Link>> {
        crate::mesh::global().map(|rt| rt.link())
    }
}

fn host_manager() -> &'static Arc<RemoteDesktopHostManager> {
    static MANAGER: OnceLock<Arc<RemoteDesktopHostManager>> = OnceLock::new();
    MANAGER.get_or_init(|| {
        let mgr = Arc::new(RemoteDesktopHostManager::new());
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

fn viewer_manager() -> &'static Arc<MoonlightViewerManager> {
    static MANAGER: OnceLock<Arc<MoonlightViewerManager>> = OnceLock::new();
    MANAGER.get_or_init(|| Arc::new(MoonlightViewerManager::new()))
}

/// Immediately terminates any active incoming Remote Desktop sessions (called when the
/// user turns off "Allow other devices to control this device" or during host shutdown).
pub fn close_all_host_sessions(remote_control_allowed: bool) {
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        let mgr = Arc::clone(host_manager());
        handle.spawn(async move {
            mgr.close_all(remote_control_allowed).await;
        });
    } else {
        host_manager().close_all_sync(remote_control_allowed);
    }
}

/// Closes any outbound local Moonlight-Web viewer bridges (e.g. on sign-out or quit).
pub fn close_all_local_viewers() {
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        let mgr = Arc::clone(viewer_manager());
        handle.spawn(async move {
            mgr.close_all().await;
        });
    } else {
        viewer_manager().close_all_sync();
    }
}

/// Reports host Remote Desktop capabilities and Sunshine/Moonlight sidecar availability.
// @backend-command
pub async fn remote_desktop_capabilities(
    request: RemoteDesktopCapabilitiesRequest,
) -> Result<RemoteDesktopCapabilities, String> {
    let allowed = device::remote_control_allowed().unwrap_or(false);
    Ok(host_manager().capabilities(allowed, request.include_displays))
}

/// Opens a new incoming Remote Desktop session on this controlled host (starts Sunshine + Link tunnel).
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

/// Opens a local Moonlight-Web viewer (`ControllerLocal`) connected to `request.target_device_id`'s
/// Sunshine host over OpenBitFun Link virtual TCP/UDP with zero-PIN automatic pairing.
// @backend-command
pub async fn remote_desktop_local_viewer_open(
    request: RemoteDesktopLocalViewerOpenRequest,
) -> Result<RemoteDesktopLocalViewerOpenResponse, String> {
    let target_id = request.target_device_id.trim().to_string();
    if target_id.is_empty() {
        return Err("targetDeviceId is required".to_string());
    }

    let mut config = request.config.clone();
    config.transport_mode = RemoteDesktopTransportMode::SunshineMoonlight;

    let link = crate::mesh::global().map(|rt| rt.link());
    let local_device_id = crate::mesh::global().and_then(|rt| rt.status().device_id);
    let same_host = local_device_id.as_deref() == Some(target_id.as_str());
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
        config: config.clone(),
    };

    let fleet_resp = crate::fleet::fleet_api::fleet_call_typed(FleetCallRequest {
        target: Some(target_id.clone()),
        command: "remote_desktop_open".to_string(),
        args: json!({ "request": open_req }),
    })
    .await
    .map_err(|err| err.into_message())?;

    let opened: RemoteDesktopOpenResponse = serde_json::from_value(fleet_resp)
        .map_err(|e| format!("invalid remote_desktop_open response: {e}"))?;

    let sunshine_base_port = opened
        .sunshine_base_port
        .ok_or_else(|| "target host did not return a Sunshine base port".to_string())?;

    let tunnel_link = if same_host { None } else { link };
    let clipboard_endpoint = if same_host {
        None
    } else {
        opened.clipboard_port.zip(opened.clipboard_token)
    };
    let session_id = opened.session_id.clone();
    let target_for_pin = target_id.clone();
    let session_for_pin = session_id.clone();
    let controller_for_pin = controller_name.clone();

    let open_result = viewer_manager()
        .open_viewer(
            tunnel_link,
            session_id.clone(),
            target_id.clone(),
            sunshine_base_port,
            clipboard_endpoint,
            &config,
            move |pin| async move {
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

    let (viewer_id, viewer_url, clipboard_channel_connected) = match open_result {
        Ok(triple) => triple,
        Err(err) => {
            // Clean up host session on viewer setup failure so Sunshine does not stay orphaned.
            let _ = crate::fleet::fleet_api::fleet_call_typed(FleetCallRequest {
                target: Some(target_id),
                command: "remote_desktop_close".to_string(),
                args: json!({
                    "request": RemoteDesktopCloseRequest {
                        session_id,
                        reason: Some("viewer_open_failed".to_string()),
                    }
                }),
            })
            .await;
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
    })
}

/// Closes a local Moonlight-Web viewer bridge and cleanly shuts down the remote host session.
// @backend-command
pub async fn remote_desktop_local_viewer_close(
    request: RemoteDesktopLocalViewerCloseRequest,
) -> Result<RemoteDesktopLocalViewerCloseResponse, String> {
    let target = viewer_manager().session_target(&request.viewer_id);
    let closed = viewer_manager().close(&request.viewer_id).await;
    if let Some((session_id, target_device_id)) = target {
        let _ = crate::fleet::fleet_api::fleet_call_typed(FleetCallRequest {
            target: Some(target_device_id),
            command: "remote_desktop_close".to_string(),
            args: json!({
                "request": RemoteDesktopCloseRequest {
                    session_id,
                    reason: Some("viewer_closed".to_string()),
                }
            }),
        })
        .await;
    }
    Ok(RemoteDesktopLocalViewerCloseResponse { closed })
}

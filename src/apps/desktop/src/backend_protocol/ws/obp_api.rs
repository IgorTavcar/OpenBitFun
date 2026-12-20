//! Owner commands of the browser/phone listeners (Devices scene). All are
//! `ControllerLocal` in the Product Operation Registry: a paired client can
//! never mint pairing codes, list or revoke other clients, or read the owner
//! link. The LAN listener and its switch (`obp_set_lan_enabled`) were
//! retired: phones pair over the account device mesh.
//!
//! One command here is `Proxied` instead: `ui_bundle_manifest`, the web UI
//! bundle (`nsh-web`) a browser loads from this device. The browser calls it
//! over the end-to-end channel (`account-device` scope), so the device key
//! authenticates the manifest; the files then come by hash through the
//! server's pool, which pulls them from this device's mesh listener
//! (`GET /obp-ui/v1/<sha256>`, `openbitfun_obp::server`).

use std::sync::{Arc, OnceLock};

use serde::Deserialize;
use serde_json::Value;

use super::{
    default_web_root, global_server, unavailable_status, ObpStatus, PairingOffer, UiBundleSource,
};

fn unavailable() -> String {
    unavailable_status()
        .unavailable_reason
        .unwrap_or_else(|| "obp_unavailable".to_string())
}

/// The listeners, pairings and connections.
// @backend-command
pub async fn obp_get_status() -> Result<ObpStatus, String> {
    Ok(match global_server() {
        Some(server) => server.status(),
        None => unavailable_status(),
    })
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ObpCreatePairingRequest {
    /// What the desktop lists the new client as (default "Phone or browser").
    pub name: Option<String>,
    /// Where the phone reaches this device: `mesh` (the default and the only
    /// route; the phone joined the account device mesh). `lan` was retired.
    pub via: Option<String>,
}

/// A one-time pairing QR for the device-mesh listener (valid for five minutes).
// @backend-command
pub async fn obp_create_pairing(request: ObpCreatePairingRequest) -> Result<PairingOffer, String> {
    let via = request.via.as_deref().map(str::trim).unwrap_or("mesh");
    let server = global_server().ok_or_else(unavailable)?;
    match via {
        "" | "mesh" => {
            let status = crate::mesh::global()
                .map(|runtime| runtime.status())
                .ok_or_else(|| {
                    "mesh_unavailable: this host does not run the device mesh; use the native desktop app"
                        .to_string()
                })?;
            let virtual_ip = status.virtual_ip.ok_or_else(|| {
                format!(
                    "mesh_unavailable: the device mesh is not connected ({:?}){}",
                    status.state,
                    status
                        .reason
                        .map(|reason| format!("; {reason}"))
                        .unwrap_or_default()
                )
            })?;
            server.create_mesh_pairing(request.name, &virtual_ip)
        }
        other => Err(format!(
            "unsupported pairing route '{other}'; expected \"mesh\""
        )),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObpRevokePairedClientRequest {
    pub client_id: String,
}

/// Revokes a paired client and closes its open connections.
// @backend-command
pub async fn obp_revoke_paired_client(
    request: ObpRevokePairedClientRequest,
) -> Result<ObpStatus, String> {
    let server = global_server().ok_or_else(unavailable)?;
    server.revoke(&request.client_id)?;
    Ok(server.status())
}

/// `ui_bundle_manifest` takes an empty request (`{ request: {} }`).
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct UiBundleManifestRequest {}

/// The bundle when this process runs no OBP server (its listener is off):
/// the same web root the server would use.
fn standalone_source() -> Arc<UiBundleSource> {
    static SOURCE: OnceLock<Arc<UiBundleSource>> = OnceLock::new();
    Arc::clone(SOURCE.get_or_init(|| {
        Arc::new(match default_web_root() {
            Some(root) => UiBundleSource::directory(root),
            None => UiBundleSource::unavailable(
                "this desktop build ships no web UI bundle (nsh-web); update OpenBitFun on this device",
            ),
        })
    }))
}

/// The web UI manifest this device ships and its bundle id
/// (`{manifest, bundleId}`), or `ui_bundle_unavailable: <reason>`.
// @backend-command
pub async fn ui_bundle_manifest(request: UiBundleManifestRequest) -> Result<Value, String> {
    let UiBundleManifestRequest {} = request;
    match global_server() {
        Some(server) => server.ui_bundle_manifest().await,
        None => openbitfun_obp::server::ui_bundle_manifest(standalone_source()).await,
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadBundledRendererAssetRequest {
    pub asset_path: String,
}

/// Reads a packaged vendor renderer asset (e.g. `"assets/vendor/session-whiteboard.js"`)
/// from the desktop host's single `nsh-web` bundle (decompressing `.br` on demand),
/// with a debug-build fallback to `src/nsh-ui/assets/vendor`.
pub(crate) fn read_bundled_vendor_asset(logical_path: &str) -> Result<String, String> {
    let rel = logical_path.trim_start_matches('/');
    if !rel.starts_with("assets/vendor/") || !openbitfun_obp::ui_bundle::is_valid_bundle_path(rel) {
        return Err(format!("invalid renderer asset path: {logical_path}"));
    }
    if let Ok(bundle) = standalone_source().current() {
        if let Some(text) = bundle.read_vendor_asset_text(rel) {
            return Ok(text);
        }
    }
    if cfg!(debug_assertions) {
        let dev_path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../nsh-ui")
            .join(rel);
        if dev_path.is_file() {
            return std::fs::read_to_string(&dev_path)
                .map_err(|error| format!("read {}: {error}", dev_path.display()));
        }
    }
    Err(format!(
        "bundled renderer asset unavailable: {logical_path}"
    ))
}

/// Reads a single text document/whiteboard renderer asset from this desktop
/// controller's bundled `nsh-web` resources (`ControllerLocal`).
// @backend-command
pub async fn read_bundled_renderer_asset(
    request: ReadBundledRendererAssetRequest,
) -> Result<String, String> {
    let path = request.asset_path;
    tokio::task::spawn_blocking(move || read_bundled_vendor_asset(&path))
        .await
        .map_err(|error| format!("read_bundled_renderer_asset join failed: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Through the generated dispatcher, as a browser's call arrives: the
    /// manifest with its recomputed id, or the explicit unavailable state
    /// (this build's web root may have no bundle or no manifest).
    #[tokio::test]
    async fn the_web_ui_manifest_is_served_or_explicitly_unavailable() {
        match ui_bundle_manifest(UiBundleManifestRequest {}).await {
            Ok(answer) => assert_eq!(
                answer["bundleId"],
                openbitfun_obp::ui_bundle::bundle_id(&answer["manifest"]).unwrap()
            ),
            Err(reason) => assert!(reason.starts_with("ui_bundle_unavailable: "), "{reason}"),
        }
        let request: UiBundleManifestRequest =
            serde_json::from_value(serde_json::json!({})).unwrap();
        let UiBundleManifestRequest {} = request;
    }
}

//! CLI Peer Host handlers for Remote Desktop (`remote_desktop_*`).
//!
//! Enforces `device::remote_control_allowed()` identically to the desktop host.
//! Headless CLI hosts degrade loudly with explicit `linux_headless_no_display` /
//! `remote_control_disabled` states instead of returning fake success.

use std::sync::Arc;

use openbitfun_link::Link;
use openbitfun_product_domains::remote_desktop::{
    RemoteDesktopCapabilitiesRequest, RemoteDesktopCloseRequest, RemoteDesktopControlRequest,
    RemoteDesktopOpenRequest,
};
use openbitfun_remote_desktop::host::LinkProvider;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::obp_host::remote_desktop_host;

struct CliLinkProvider;

impl LinkProvider for CliLinkProvider {
    fn link(&self) -> Option<Arc<Link>> {
        crate::obp_host::current_link()
    }
}

fn parse_request<T: DeserializeOwned + Default>(args: &Value) -> Result<T, String> {
    match args.get("request") {
        Some(v) => serde_json::from_value(v.clone()).map_err(|e| format!("invalid request: {e}")),
        None if args.is_null() || args.as_object().is_some_and(|m| m.is_empty()) => {
            Ok(T::default())
        }
        None => serde_json::from_value(args.clone()).map_err(|e| format!("invalid request: {e}")),
    }
}

pub(crate) async fn remote_desktop_capabilities(args: &Value) -> Result<Value, String> {
    let req: RemoteDesktopCapabilitiesRequest = parse_request(args)?;
    let (manager, allowed) = remote_desktop_host()?;
    let caps = manager.inspect(allowed, req.include_displays).await;
    serde_json::to_value(caps).map_err(|e| e.to_string())
}

pub(crate) async fn remote_desktop_open(args: &Value) -> Result<Value, String> {
    let req: RemoteDesktopOpenRequest = parse_request(args)?;
    let (manager, allowed) = remote_desktop_host()?;
    let provider = CliLinkProvider;
    let resp = manager.open_session(req, allowed, Some(&provider)).await?;
    serde_json::to_value(resp).map_err(|e| e.to_string())
}

pub(crate) async fn remote_desktop_control(args: &Value) -> Result<Value, String> {
    let req: RemoteDesktopControlRequest = match args.get("request") {
        Some(v) => {
            serde_json::from_value(v.clone()).map_err(|e| format!("invalid request: {e}"))?
        }
        None => {
            serde_json::from_value(args.clone()).map_err(|e| format!("invalid request: {e}"))?
        }
    };
    let (manager, allowed) = remote_desktop_host()?;
    let provider = CliLinkProvider;
    let resp = manager
        .control_session(req, allowed, Some(&provider))
        .await?;
    serde_json::to_value(resp).map_err(|e| e.to_string())
}

pub(crate) async fn remote_desktop_close(args: &Value) -> Result<Value, String> {
    let req: RemoteDesktopCloseRequest = parse_request(args)?;
    let (manager, allowed) = remote_desktop_host()?;
    let resp = manager.close_session(req, allowed).await;
    serde_json::to_value(resp).map_err(|e| e.to_string())
}

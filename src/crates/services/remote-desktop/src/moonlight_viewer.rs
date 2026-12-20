//! Controller-side Moonlight-Web manager & zero-PIN auto-pairing orchestrator.
//!
//! Spawns a managed `moonlight-web` (`web-server`) process bound strictly to `127.0.0.1`,
//! tunnels the target host's Sunshine TCP/UDP ports through `openbitfun-link` onto matching
//! `127.0.0.1` loopback ports, automatically logs in and pairs via OBP (zero PIN prompt),
//! and returns a single authenticated `/api/session-login?...` URL for OpenBitFun's
//! standalone NSH `<WebView>` window.

use std::collections::HashMap;
use std::future::Future;
use std::net::{Ipv4Addr, TcpListener};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use openbitfun_link::Link;
use openbitfun_product_domains::remote_desktop::RemoteDesktopSessionConfig;
use openbitfun_services_core::process_manager::create_tokio_command;
use openbitfun_services_core::process_tree::ProcessTreeChild;
use rand::RngCore;
use serde::Deserialize;
use serde_json::json;

use crate::binaries::{find_moonlight_web_binary, runtime_state_dir};
use crate::clipboard_channel::ControllerClipboardBridge;
use crate::ports::SunshinePorts;
use crate::tunnel::ControllerSunshineTunnel;

// Each legacy server gets its own keys, paired clients and login state. In
// particular, a host serving a phone must never expose the profiles or session
// cookies of a local controller. Leave existing persistent profiles untouched.
pub(crate) fn legacy_session_dir(parent: &std::path::Path) -> Result<tempfile::TempDir, String> {
    std::fs::create_dir_all(parent)
        .map_err(|e| format!("failed to create legacy state directory: {e}"))?;
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    builder
        .prefix("session-")
        .tempdir_in(parent)
        .map_err(|e| format!("failed to create legacy session directory: {e}"))
}

struct ManagedMoonlightWeb {
    web_port: u16,
    session_token: String,
    child: ProcessTreeChild,
    _state_dir: tempfile::TempDir,
}

struct ActiveViewerSession {
    session_id: String,
    target_device_id: String,
    tunnel: Option<ControllerSunshineTunnel>,
    clipboard_bridge: Option<ControllerClipboardBridge>,
}

/// Manages local `moonlight-web` child process and active per-session Link tunnels.
pub struct MoonlightViewerManager {
    server: tokio::sync::Mutex<Option<ManagedMoonlightWeb>>,
    sessions: Mutex<HashMap<String, ActiveViewerSession>>,
    /// Maps local Sunshine loopback slot (`http_port`) -> `(target_device_id, moonlight_host_id)`
    /// so switching to a different remote device on the same slot cleanly replaces stale certs.
    slot_owners: Mutex<HashMap<u16, (String, u32)>>,
    http: reqwest::Client,
}

impl Default for MoonlightViewerManager {
    fn default() -> Self {
        Self::new()
    }
}

impl MoonlightViewerManager {
    pub fn new() -> Self {
        openbitfun_services_core::tls_provider::ensure_ring_crypto_provider();
        let http = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(20))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            server: tokio::sync::Mutex::new(None),
            sessions: Mutex::new(HashMap::new()),
            slot_owners: Mutex::new(HashMap::new()),
            http,
        }
    }

    /// Starts the EasyTier TCP/UDP tunnel to `target_device_id`'s Sunshine slot, connects the
    /// full-duplex clipboard & file streaming channel when available, ensures `moonlight-web` is
    /// running, pairs automatically with zero PIN entry, and returns
    /// `(viewer_id, viewer_url, clipboard_channel_connected)` ready for the standalone NSH window.
    #[allow(clippy::too_many_arguments)]
    pub async fn open_viewer<F, Fut>(
        &self,
        link: Option<Arc<Link>>,
        session_id: String,
        target_device_id: String,
        sunshine_base_port: u16,
        clipboard_endpoint: Option<(u16, String)>,
        config: &RemoteDesktopSessionConfig,
        submit_pin: F,
    ) -> Result<(String, String, bool), String>
    where
        F: FnOnce(String) -> Fut,
        Fut: Future<Output = Result<(), String>>,
    {
        let (viewer_id, web_port, login_path, clipboard_connected) = self
            .open_viewer_inner(
                link,
                session_id,
                target_device_id,
                sunshine_base_port,
                clipboard_endpoint,
                config,
                "auto",
                submit_pin,
            )
            .await?;
        let viewer_url = format!("http://127.0.0.1:{web_port}{login_path}");
        Ok((viewer_id, viewer_url, clipboard_connected))
    }

    /// Starts `moonlight-web` on the controlled host itself against its own loopback Sunshine
    /// slot (zero Link UDP proxy needed), pairs in-process, and returns
    /// `(viewer_id, local_web_port, relative_login_path)` with `dataTransport=websocket` so
    /// mobile controllers (iOS / Android / HarmonyOS) connect smoothly over a single Link TCP tunnel.
    #[allow(clippy::too_many_arguments)]
    pub async fn open_host_viewer<F, Fut>(
        &self,
        session_id: String,
        sunshine_base_port: u16,
        config: &RemoteDesktopSessionConfig,
        submit_pin: F,
    ) -> Result<(String, u16, String), String>
    where
        F: FnOnce(String) -> Fut,
        Fut: Future<Output = Result<(), String>>,
    {
        let (viewer_id, web_port, login_path, _) = self
            .open_viewer_inner(
                None,
                session_id,
                "__self_host__".to_string(),
                sunshine_base_port,
                None,
                config,
                "websocket",
                submit_pin,
            )
            .await?;
        Ok((viewer_id, web_port, login_path))
    }

    #[allow(clippy::too_many_arguments)]
    async fn open_viewer_inner<F, Fut>(
        &self,
        link: Option<Arc<Link>>,
        session_id: String,
        target_device_id: String,
        sunshine_base_port: u16,
        clipboard_endpoint: Option<(u16, String)>,
        config: &RemoteDesktopSessionConfig,
        data_transport: &str,
        submit_pin: F,
    ) -> Result<(String, u16, String, bool), String>
    where
        F: FnOnce(String) -> Fut,
        Fut: Future<Output = Result<(), String>>,
    {
        let ports = SunshinePorts::from_base(sunshine_base_port)?;
        let tunnel = match link.as_ref() {
            Some(l) => Some(
                ControllerSunshineTunnel::start(Arc::clone(l), target_device_id.clone(), ports)
                    .await?,
            ),
            None => None,
        };
        let clipboard_bridge = match (link.as_ref(), clipboard_endpoint) {
            (Some(l), Some((clip_port, clip_token))) => {
                match ControllerClipboardBridge::connect(
                    Arc::clone(l),
                    target_device_id.clone(),
                    clip_port,
                    clip_token,
                    config.enable_clipboard,
                )
                .await
                {
                    Ok(bridge) => Some(bridge),
                    Err(err) => {
                        log::warn!(
                            "Failed to connect desktop clipboard/file channel to {target_device_id}:{clip_port}: {err}"
                        );
                        None
                    }
                }
            }
            _ => None,
        };
        let clipboard_connected = clipboard_bridge.is_some();

        let (web_port, token) = self.ensure_moonlight_web().await?;
        let base_url = format!("http://127.0.0.1:{web_port}");

        // 1. Add (or reuse if owned by the same target device) 127.0.0.1:<sunshine_base_port>.
        let mut host = self
            .add_or_find_host(&base_url, &token, &target_device_id, sunshine_base_port)
            .await?;

        // 2. Pair automatically via NDJSON stream + OBP PIN submission if not yet paired,
        //    and verify live app listing (re-pairing once if the target rotated its cert).
        let mut submit_pin_opt = Some(submit_pin);
        if host.paired != "Paired" {
            if let Some(cb) = submit_pin_opt.take() {
                self.auto_pair_host(&base_url, &token, host.host_id, cb)
                    .await?;
            }
        }

        let app_id = match self
            .resolve_desktop_app_id(&base_url, &token, host.host_id)
            .await
        {
            Ok(id) => id,
            Err(_) if submit_pin_opt.is_some() => {
                // Target host likely rotated its Sunshine cert; delete stale host, re-add & pair.
                self.delete_host(&base_url, &token, host.host_id).await;
                host = self.add_host(&base_url, &token, sunshine_base_port).await?;
                if let Some(cb) = submit_pin_opt.take() {
                    self.auto_pair_host(&base_url, &token, host.host_id, cb)
                        .await?;
                }
                self.resolve_desktop_app_id(&base_url, &token, host.host_id)
                    .await?
            }
            Err(e) => return Err(e),
        };

        if let Ok(mut owners) = self.slot_owners.lock() {
            owners.insert(sunshine_base_port, (target_device_id.clone(), host.host_id));
        }

        // 4. Build the direct zero-login stream path (sets HttpOnly cookie via /api/session-login).
        // Default profile: 1080p / 15fps / 4000 kbps (4 Mbps) with HEVC preferred via role defaults.
        let video_size = match (config.max_width, config.max_height) {
            (w, h) if w <= 1280 && h <= 720 => "720p",
            (w, h) if w >= 3840 || h >= 2160 => "4k",
            (w, h) if w >= 2560 || h >= 1440 => "1440p",
            _ => "1080p",
        };
        let fps = if config.target_fps > 0 {
            config.target_fps
        } else {
            15
        };
        let bitrate = if config.bitrate_kbps > 0 {
            config.bitrate_kbps
        } else {
            4000
        };
        let stream_path = format!(
            "/stream.html?hostId={}&appId={}&videoSize={}&fps={}&bitrate={}&dataTransport={}",
            host.host_id, app_id, video_size, fps, bitrate, data_transport
        );
        let login_path = format!(
            "/api/session-login?token={}&redirect={}",
            percent_encode(&token),
            percent_encode(&stream_path),
        );

        let viewer_id = format!("rdv-{}", uuid::Uuid::new_v4().simple());
        if let Ok(mut map) = self.sessions.lock() {
            map.insert(
                viewer_id.clone(),
                ActiveViewerSession {
                    session_id,
                    target_device_id,
                    tunnel,
                    clipboard_bridge,
                },
            );
        }

        Ok((viewer_id, web_port, login_path, clipboard_connected))
    }

    async fn ensure_moonlight_web(&self) -> Result<(u16, String), String> {
        let mut guard = self.server.lock().await;
        if let Some(running) = guard.as_mut() {
            if matches!(running.child.try_wait(), Ok(None)) {
                return Ok((running.web_port, running.session_token.clone()));
            }
            guard.take();
        }

        let bin = find_moonlight_web_binary().ok_or_else(|| {
            "moonlight_web_not_installed: Moonlight-Web binary is not installed; run `pnpm run remote-desktop:install`"
                .to_string()
        })?;

        let web_port = pick_free_loopback_tcp_port()?;
        let state_dir = legacy_session_dir(&runtime_state_dir("moonlight-web"))?;
        let data_path = state_dir.path().join("data.json");
        let config_path = state_dir.path().join("config.json");
        let norm = |p: &PathBuf| p.to_string_lossy().replace('\\', "/");

        let config_json = json!({
            "data_storage": {
                "type": "json",
                "path": norm(&data_path),
                "session_expiration_check_interval": { "secs": 300, "nanos": 0 }
            },
            "webrtc": {
                "ice_servers": [],
                "include_loopback_candidates": true
            },
            "web_server": {
                "bind_address": format!("127.0.0.1:{web_port}"),
                "url_path_prefix": "",
                "session_cookie_secure": false,
                "first_login_create_admin": true,
                "first_login_assign_global_hosts": true
            },
            "moonlight": {
                "default_http_port": 47989,
                "pair_device_name": "OpenBitFun"
            }
        });
        std::fs::write(
            &config_path,
            serde_json::to_string_pretty(&config_json).unwrap_or_default(),
        )
        .map_err(|e| format!("failed to write moonlight-web config.json: {e}"))?;

        let mut cmd = create_tokio_command(&bin.executable);
        cmd.current_dir(&bin.work_dir)
            .arg("-c")
            .arg(&config_path)
            .arg("--bind-address")
            .arg(format!("127.0.0.1:{web_port}"))
            .arg("--disable-default-webrtc-ice-servers")
            .arg("--webrtc-include-loopback-candidates")
            .arg("true")
            .kill_on_drop(true);
        let mut child = ProcessTreeChild::spawn(&mut cmd)
            .await
            .map_err(|e| format!("failed to spawn moonlight-web process: {e}"))?;

        // The current process alone owns this fresh database. Its first login
        // creates the administrator. No shared password file is necessary.
        let password = random_hex(24);
        let login_url = format!("http://127.0.0.1:{web_port}/api/login");
        let mut session_token: Option<String> = None;
        for _ in 0..40 {
            if let Ok(Some(exit)) = child.try_wait() {
                return Err(format!(
                    "moonlight-web exited prematurely with status {exit}"
                ));
            }
            if let Ok(resp) = self
                .http
                .post(&login_url)
                .json(&json!({ "name": "openbitfun", "password": password }))
                .send()
                .await
            {
                if resp.status().is_success() {
                    if let Some(tok) = extract_ml_session_cookie(&resp) {
                        session_token = Some(tok);
                        break;
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }

        let Some(token) = session_token else {
            let _ = child.terminate(Duration::from_millis(200)).await;
            return Err(format!(
                "moonlight-web did not respond with a session cookie on 127.0.0.1:{web_port}"
            ));
        };

        // Configure Moonlight-Web's role defaults so streams prefer HEVC (with seamless H.264
        // fallback when host/WebView lacks HEVC), default to 1080p / 15fps / 4 Mbps, and allow
        // user-selected high bitrates (15/30 Mbps) without an artificial 10 Mbps role cap.
        let base_url = format!("http://127.0.0.1:{web_port}");
        if let Err(err) = self
            .configure_hevc_preferred_defaults(&base_url, &token)
            .await
        {
            log::warn!("Failed to apply HEVC-preferred role defaults on moonlight-web: {err}");
        }

        log::info!("Moonlight-Web local bridge ready on 127.0.0.1:{web_port}");
        *guard = Some(ManagedMoonlightWeb {
            web_port,
            session_token: token.clone(),
            child,
            _state_dir: state_dir,
        });
        Ok((web_port, token))
    }

    async fn configure_hevc_preferred_defaults(
        &self,
        base_url: &str,
        token: &str,
    ) -> Result<(), String> {
        let auth = format!("Bearer {token}");
        let role_resp = self
            .http
            .get(format!("{base_url}/api/role"))
            .header("Authorization", &auth)
            .send()
            .await
            .map_err(|e| format!("GET /api/role failed: {e}"))?;
        if !role_resp.status().is_success() {
            return Err(format!(
                "GET /api/role returned HTTP {}",
                role_resp.status()
            ));
        }
        let body: serde_json::Value = role_resp
            .json()
            .await
            .map_err(|e| format!("invalid GET /api/role json: {e}"))?;
        let Some(role) = body.get("role") else {
            return Err("GET /api/role response missing role object".to_string());
        };
        let Some(role_id) = role.get("id").and_then(|v| v.as_u64()) else {
            return Err("GET /api/role response missing role.id".to_string());
        };
        let role_ty = role.get("ty").cloned().unwrap_or_else(|| json!("Admin"));

        let mut default_settings = role
            .get("default_settings")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        // `videoCodec: "auto"` + `allow_codec_h265: true` + `allow_codec_h264: true` +
        // `allow_codec_av1: false` makes moonlight-common-rust's `select_video_format()` pick
        // HEVC first whenever both host GPU and client WebView support HEVC, while falling back
        // cleanly to H.264 if either side lacks HEVC.
        default_settings.insert("videoCodec".to_string(), json!("auto"));
        default_settings.insert("videoSize".to_string(), json!("1080p"));
        default_settings.insert("fps".to_string(), json!(15));
        default_settings.insert("bitrate".to_string(), json!(4000));

        let mut permissions = role
            .get("permissions")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        permissions.insert("allow_add_hosts".to_string(), json!(true));
        permissions.insert("maximum_bitrate_kbps".to_string(), serde_json::Value::Null);
        permissions.insert("allow_codec_h264".to_string(), json!(true));
        permissions.insert("allow_codec_h265".to_string(), json!(true));
        permissions.insert("allow_codec_av1".to_string(), json!(false));
        permissions.insert("allow_hdr".to_string(), json!(true));
        permissions.insert("allow_transport_webrtc".to_string(), json!(true));
        permissions.insert("allow_transport_websockets".to_string(), json!(true));

        let patch_body = json!({
            "id": role_id,
            "name": serde_json::Value::Null,
            "ty": role_ty,
            "default_settings": default_settings,
            "permissions": permissions,
        });
        let patch_resp = self
            .http
            .patch(format!("{base_url}/api/role"))
            .header("Authorization", &auth)
            .json(&patch_body)
            .send()
            .await
            .map_err(|e| format!("PATCH /api/role failed: {e}"))?;
        if !patch_resp.status().is_success() {
            let status = patch_resp.status();
            let text = patch_resp.text().await.unwrap_or_default();
            return Err(format!("PATCH /api/role returned HTTP {status}: {text}"));
        }
        Ok(())
    }

    async fn delete_host(&self, base_url: &str, token: &str, host_id: u32) {
        let auth = format!("Bearer {token}");
        let _ = self
            .http
            .delete(format!("{base_url}/api/host?host_id={host_id}"))
            .header("Authorization", &auth)
            .send()
            .await;
    }

    async fn add_host(
        &self,
        base_url: &str,
        token: &str,
        http_port: u16,
    ) -> Result<MoonlightHostRow, String> {
        let auth = format!("Bearer {token}");
        let resp = self
            .http
            .post(format!("{base_url}/api/host"))
            .header("Authorization", &auth)
            .json(&json!({ "address": "127.0.0.1", "http_port": http_port }))
            .send()
            .await
            .map_err(|e| format!("failed to add Sunshine host to moonlight-web: {e}"))?;

        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            return Err(format!(
                "moonlight-web POST /api/host failed (HTTP {status}): {body}"
            ));
        }

        let parsed: GetHostResp = resp
            .json()
            .await
            .map_err(|e| format!("invalid moonlight-web POST /api/host response: {e}"))?;
        Ok(parsed.host)
    }

    async fn add_or_find_host(
        &self,
        base_url: &str,
        token: &str,
        target_device_id: &str,
        http_port: u16,
    ) -> Result<MoonlightHostRow, String> {
        let auth = format!("Bearer {token}");
        let known_owner_host_id = self
            .slot_owners
            .lock()
            .ok()
            .and_then(|m| m.get(&http_port).cloned())
            .and_then(|(dev_id, host_id)| (dev_id == target_device_id).then_some(host_id));

        if let Ok(resp) = self
            .http
            .get(format!("{base_url}/api/hosts"))
            .header("Authorization", &auth)
            .send()
            .await
        {
            if let Ok(text) = resp.text().await {
                if let Some(first_line) = text.lines().next() {
                    if let Ok(parsed) = serde_json::from_str::<GetHostsLine>(first_line) {
                        for h in parsed.hosts {
                            if let Ok(detail_resp) = self
                                .http
                                .get(format!("{base_url}/api/host?host_id={}", h.host_id))
                                .header("Authorization", &auth)
                                .send()
                                .await
                            {
                                if let Ok(detail) = detail_resp.json::<GetHostResp>().await {
                                    if detail.host.address == "127.0.0.1"
                                        && detail.host.http_port == http_port
                                    {
                                        if known_owner_host_id == Some(detail.host.host_id)
                                            && detail.host.paired == "Paired"
                                        {
                                            return Ok(detail.host);
                                        }
                                        self.delete_host(base_url, token, detail.host.host_id)
                                            .await;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        self.add_host(base_url, token, http_port).await
    }

    async fn auto_pair_host<F, Fut>(
        &self,
        base_url: &str,
        token: &str,
        host_id: u32,
        submit_pin: F,
    ) -> Result<(), String>
    where
        F: FnOnce(String) -> Fut,
        Fut: Future<Output = Result<(), String>>,
    {
        let auth = format!("Bearer {token}");
        let mut resp = self
            .http
            .post(format!("{base_url}/api/pair"))
            .header("Authorization", &auth)
            .json(&json!({ "host_id": host_id }))
            .send()
            .await
            .map_err(|e| format!("failed to initiate moonlight-web pairing: {e}"))?;

        if !resp.status().is_success() {
            return Err(format!(
                "moonlight-web POST /api/pair returned HTTP {}",
                resp.status()
            ));
        }

        // NDJSON line 1: `{"Pin":"1234"}\n`
        let mut buf = String::new();
        let pin = loop {
            if let Some(pos) = buf.find('\n') {
                let line = buf[..pos].trim().to_string();
                buf.drain(..=pos);
                let val: serde_json::Value = serde_json::from_str(&line)
                    .map_err(|e| format!("invalid moonlight-web pair line 1: {e}"))?;
                if let Some(pin) = val.get("Pin").and_then(|v| v.as_str()) {
                    break pin.to_string();
                }
                return Err(format!("moonlight-web pairing failed early: {line}"));
            }
            match resp
                .chunk()
                .await
                .map_err(|e| format!("failed reading moonlight-web pair stream: {e}"))?
            {
                Some(chunk) => buf.push_str(&String::from_utf8_lossy(&chunk)),
                None => return Err("moonlight-web pair stream closed before PIN".to_string()),
            }
        };

        // Submit the PIN to the remote host's Sunshine over authenticated OBP fleet_call.
        submit_pin(pin).await?;

        // NDJSON line 2: `{"Paired":{...}}\n`
        loop {
            if let Some(pos) = buf.find('\n') {
                let line = buf[..pos].trim().to_string();
                buf.drain(..=pos);
                let val: serde_json::Value = serde_json::from_str(&line)
                    .map_err(|e| format!("invalid moonlight-web pair line 2: {e}"))?;
                if val.get("Paired").is_some() {
                    return Ok(());
                }
                return Err(format!("moonlight-web pairing failed: {line}"));
            }
            match resp
                .chunk()
                .await
                .map_err(|e| format!("failed reading moonlight-web pair result: {e}"))?
            {
                Some(chunk) => buf.push_str(&String::from_utf8_lossy(&chunk)),
                None => {
                    if buf.contains("\"Paired\"") {
                        return Ok(());
                    }
                    return Err("moonlight-web pair stream closed without confirmation".to_string());
                }
            }
        }
    }

    async fn resolve_desktop_app_id(
        &self,
        base_url: &str,
        token: &str,
        host_id: u32,
    ) -> Result<u32, String> {
        let auth = format!("Bearer {token}");
        let resp = self
            .http
            .get(format!("{base_url}/api/apps?host_id={host_id}"))
            .header("Authorization", &auth)
            .send()
            .await
            .map_err(|e| format!("failed to list Sunshine apps: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("GET /api/apps failed with HTTP {}", resp.status()));
        }
        let parsed: GetAppsResp = resp
            .json()
            .await
            .map_err(|e| format!("invalid GET /api/apps response: {e}"))?;
        parsed
            .apps
            .iter()
            .find(|a| a.title.eq_ignore_ascii_case("desktop"))
            .or_else(|| parsed.apps.first())
            .map(|a| a.app_id)
            .ok_or_else(|| "Sunshine returned no streamable apps".to_string())
    }

    pub fn session_target(&self, viewer_id: &str) -> Option<(String, String)> {
        self.sessions
            .lock()
            .ok()?
            .get(viewer_id)
            .map(|s| (s.session_id.clone(), s.target_device_id.clone()))
    }

    pub async fn close(&self, viewer_id: &str) -> bool {
        let removed = self
            .sessions
            .lock()
            .ok()
            .and_then(|mut m| m.remove(viewer_id));
        let Some(mut sess) = removed else {
            return false;
        };
        if let Some(bridge) = sess.clipboard_bridge.take() {
            bridge.shutdown().await;
        }
        if let Some(tunnel) = sess.tunnel.take() {
            tunnel.shutdown().await;
        }
        true
    }

    pub async fn close_all(&self) {
        let drained: Vec<ActiveViewerSession> = self
            .sessions
            .lock()
            .ok()
            .map(|mut map| map.drain().map(|(_, v)| v).collect())
            .unwrap_or_default();
        for mut sess in drained {
            if let Some(bridge) = sess.clipboard_bridge.take() {
                bridge.shutdown().await;
            }
            if let Some(tunnel) = sess.tunnel.take() {
                tunnel.shutdown().await;
            }
        }
        if let Ok(mut owners) = self.slot_owners.lock() {
            owners.clear();
        }
        if let Some(mut srv) = self.server.lock().await.take() {
            let _ = srv.child.terminate(Duration::from_millis(200)).await;
        }
    }

    pub fn close_all_sync(&self) {
        if let Ok(mut map) = self.sessions.lock() {
            map.clear();
        }
        if let Ok(mut owners) = self.slot_owners.lock() {
            owners.clear();
        }
        if let Ok(mut guard) = self.server.try_lock() {
            guard.take();
        }
    }
}

#[derive(Deserialize)]
struct GetHostsLine {
    #[serde(default)]
    hosts: Vec<UndetailedHostRow>,
}

#[derive(Deserialize)]
struct UndetailedHostRow {
    host_id: u32,
}

#[derive(Deserialize)]
struct GetHostResp {
    host: MoonlightHostRow,
}

#[derive(Deserialize)]
struct MoonlightHostRow {
    host_id: u32,
    address: String,
    http_port: u16,
    paired: String,
}

#[derive(Deserialize)]
struct GetAppsResp {
    #[serde(default)]
    apps: Vec<MoonlightAppRow>,
}

#[derive(Deserialize)]
struct MoonlightAppRow {
    app_id: u32,
    title: String,
}

fn extract_ml_session_cookie(resp: &reqwest::Response) -> Option<String> {
    for val in resp.headers().get_all(reqwest::header::SET_COOKIE) {
        let Ok(s) = val.to_str() else { continue };
        for part in s.split(';') {
            let trimmed = part.trim();
            if let Some(tok) = trimmed.strip_prefix("mlSession=") {
                if !tok.is_empty() {
                    return Some(tok.to_string());
                }
            }
        }
    }
    None
}

fn pick_free_loopback_tcp_port() -> Result<u16, String> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .map_err(|e| format!("failed to allocate loopback port for moonlight-web: {e}"))?;
    listener
        .local_addr()
        .map(|a| a.port())
        .map_err(|e| format!("failed to read loopback port: {e}"))
}

fn random_hex(byte_len: usize) -> String {
    let mut bytes = vec![0u8; byte_len];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    let mut s = String::with_capacity(byte_len * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    for &b in input.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            use std::fmt::Write;
            let _ = write!(&mut out, "%{b:02X}");
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosted_and_local_viewers_do_not_share_login_state() {
        let root = tempfile::tempdir().unwrap();
        let files = ["admin.secret", "data.json", "config.json"];
        let local = legacy_session_dir(root.path()).unwrap();
        for file in files {
            std::fs::write(root.path().join(file), b"old").unwrap();
            std::fs::write(local.path().join(file), b"controller").unwrap();
        }
        let hosted = legacy_session_dir(root.path()).unwrap();
        assert_eq!(std::fs::read_dir(hosted.path()).unwrap().count(), 0);
        std::fs::write(hosted.path().join("data.json"), b"hosted").unwrap();
        drop(hosted);
        for file in files {
            assert_eq!(std::fs::read(root.path().join(file)).unwrap(), b"old");
            assert_eq!(
                std::fs::read(local.path().join(file)).unwrap(),
                b"controller"
            );
        }
    }

    #[test]
    fn percent_encode_escapes_query_characters() {
        assert_eq!(
            percent_encode("/stream.html?hostId=0&appId=1"),
            "%2Fstream.html%3FhostId%3D0%26appId%3D1"
        );
    }
}

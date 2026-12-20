//! Controlled-host Remote Desktop manager powered by a managed Sunshine sidecar
//! tunneled over `openbitfun-link` (EasyTier virtual TCP/UDP).
//!
//! Security guarantees:
//! - Enforces OpenBitFun's "Allow other devices to control this device" setting
//!   (`remote_control_allowed`); turning it off refuses new sessions and immediately
//!   terminates Sunshine and all Link port tunnels.
//! - Sunshine's WebUI (`base + 1`) stays strictly on `127.0.0.1` (`origin_web_ui_allowed = pc`)
//!   and is NEVER forwarded over Link.
//! - Zero-PIN automatic pairing runs exclusively through OpenBitFun's authenticated OBP
//!   `remote_desktop_control(SubmitPairPin)` handler.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use openbitfun_link::{Link, MeshRoute};
use openbitfun_product_domains::remote_desktop::{
    RemoteDesktopCapabilities, RemoteDesktopCloseRequest, RemoteDesktopCloseResponse,
    RemoteDesktopCodec, RemoteDesktopControlAction, RemoteDesktopControlRequest,
    RemoteDesktopControlResponse, RemoteDesktopHostSessionInfo, RemoteDesktopHostStatusResponse,
    RemoteDesktopOpenRequest, RemoteDesktopOpenResponse, RemoteDesktopRouteTier,
    RemoteDesktopStats, RemoteDesktopTransportMode,
};
use openbitfun_services_core::process_manager::create_tokio_command;
use rand::RngCore;
use serde::Deserialize;
use serde_json::json;
use tokio::process::Child;

use crate::binaries::{find_moonlight_web_binary, find_sunshine_binary, runtime_state_dir};
use crate::clipboard::HostClipboardManager;
use crate::clipboard_channel::HostClipboardServer;
use crate::moonlight_viewer::MoonlightViewerManager;
use crate::ports::{is_local_slot_free, route_tier_from_mesh, SunshinePorts, SUNSHINE_BASE_SLOTS};
use crate::system_service;
use crate::tunnel::{HostSunshineTunnel, HostViewerTcpTunnel};
use crate::unlock::RemoteUnlockManager;

/// Callback invoked whenever incoming host sessions start or end so the controlled
/// desktop UI can display a live indicator banner with one-click disconnect.
pub type HostIndicatorCallback = Arc<dyn Fn(RemoteDesktopHostStatusResponse) + Send + Sync>;

/// Provider trait decoupling the service crate from desktop/CLI mesh globals.
pub trait LinkProvider: Send + Sync {
    fn link(&self) -> Option<Arc<Link>>;
    fn peer_route(&self, device_id: &str) -> Option<MeshRoute> {
        self.link().and_then(|l| l.peer_route(device_id))
    }
}

struct ManagedSunshine {
    ports: SunshinePorts,
    user: String,
    pass: String,
    clipboard_token: String,
    child: Option<Child>,
    managed_by_system_service: bool,
    tunnel: Option<HostSunshineTunnel>,
    clipboard_server: Option<HostClipboardServer>,
    host_viewer_tunnel: Option<HostViewerTcpTunnel>,
    _state_dir: PathBuf,
}

impl ManagedSunshine {
    /// Cleanly tears down all EasyTier virtual port listeners and terminates Sunshine,
    /// awaiting task & process exit so ports are 100% free before the next session opens.
    async fn shutdown(mut self) {
        if let Some(t) = self.host_viewer_tunnel.take() {
            t.shutdown().await;
        }
        if let Some(c) = self.clipboard_server.take() {
            c.shutdown().await;
        }
        if let Some(t) = self.tunnel.take() {
            t.shutdown().await;
        }
        if self.managed_by_system_service {
            let _ = system_service::stop_sunshine_via_service().await;
        }
        if let Some(mut child) = self.child.take() {
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
        }
    }
}

impl Drop for ManagedSunshine {
    fn drop(&mut self) {
        self.host_viewer_tunnel.take();
        self.clipboard_server.take();
        self.tunnel.take();
        if let Some(mut child) = self.child.take() {
            let _ = child.start_kill();
        }
    }
}

struct ActiveSession {
    info: RemoteDesktopHostSessionInfo,
    controller_device_id: Option<String>,
    host_viewer_id: Option<String>,
}

/// Manages the host-side Sunshine sidecar, Link tunnels, optional host-hosted Moonlight-Web
/// proxy (for mobile controllers), local-only lock-screen unlock, and active remote sessions.
pub struct RemoteDesktopHostManager {
    sessions: Mutex<HashMap<String, ActiveSession>>,
    sunshine: tokio::sync::Mutex<Option<ManagedSunshine>>,
    host_viewer: Arc<MoonlightViewerManager>,
    unlock: Arc<RemoteUnlockManager>,
    clipboard: HostClipboardManager,
    indicator_cb: Mutex<Option<HostIndicatorCallback>>,
    loopback_http: reqwest::Client,
}

impl Default for RemoteDesktopHostManager {
    fn default() -> Self {
        Self::new()
    }
}

impl RemoteDesktopHostManager {
    pub fn new() -> Self {
        openbitfun_services_core::tls_provider::ensure_ring_crypto_provider();
        // Loopback-only client talking exclusively to 127.0.0.1 Sunshine WebUI (self-signed cert).
        let loopback_http = reqwest::Client::builder()
            .danger_accept_invalid_certs(true)
            .no_proxy()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            sessions: Mutex::new(HashMap::new()),
            sunshine: tokio::sync::Mutex::new(None),
            host_viewer: Arc::new(MoonlightViewerManager::new()),
            unlock: Arc::new(RemoteUnlockManager::new()),
            clipboard: HostClipboardManager::new(),
            indicator_cb: Mutex::new(None),
            loopback_http,
        }
    }

    pub fn unlock_manager(&self) -> &Arc<RemoteUnlockManager> {
        &self.unlock
    }

    pub fn set_indicator_callback(&self, cb: HostIndicatorCallback) {
        if let Ok(mut guard) = self.indicator_cb.lock() {
            *guard = Some(cb);
        }
    }

    fn emit_indicator(&self, remote_control_allowed: bool) {
        let status = self.host_status(remote_control_allowed);
        if let Ok(guard) = self.indicator_cb.lock() {
            if let Some(cb) = guard.as_ref() {
                cb(status);
            }
        }
    }

    pub fn host_status(&self, remote_control_allowed: bool) -> RemoteDesktopHostStatusResponse {
        let active_sessions = self
            .sessions
            .lock()
            .map(|m| m.values().map(|s| s.info.clone()).collect())
            .unwrap_or_default();
        RemoteDesktopHostStatusResponse {
            remote_control_allowed,
            active_sessions,
        }
    }

    pub fn capabilities(
        &self,
        remote_control_allowed: bool,
        _include_displays: bool,
    ) -> RemoteDesktopCapabilities {
        let sunshine_installed = find_sunshine_binary().is_some();
        let moonlight_installed = find_moonlight_web_binary().is_some();
        let active_sessions = self.sessions.lock().map(|m| m.len() as u32).unwrap_or(0);
        let permission_reason = if !remote_control_allowed {
            Some("remote_control_disabled".to_string())
        } else if !sunshine_installed {
            Some("sunshine_not_installed".to_string())
        } else {
            None
        };
        RemoteDesktopCapabilities {
            supported: sunshine_installed,
            remote_control_allowed,
            permissions_granted: remote_control_allowed && sunshine_installed,
            screen_recording_granted: sunshine_installed,
            input_control_granted: sunshine_installed,
            permission_reason,
            platform: std::env::consts::OS.to_string(),
            codecs: vec![
                RemoteDesktopCodec::H264,
                RemoteDesktopCodec::Hevc,
                RemoteDesktopCodec::Av1,
            ],
            supports_444: true,
            supports_audio: true,
            supports_clipboard: true,
            supports_virtual_display: cfg!(target_os = "windows"),
            supports_privacy_screen: false,
            supports_link_udp: true,
            displays: Vec::new(),
            active_sessions,
            engine: "sunshine_moonlight".to_string(),
            sunshine_installed,
            moonlight_installed,
            supports_host_viewer: sunshine_installed && moonlight_installed,
            allow_unlock_device: self.unlock.is_enabled(),
            screen_locked: self.unlock.is_screen_locked(),
        }
    }

    /// Starts Sunshine (if not already running), unlocks the device automatically when opted in
    /// and locked, opens Link TCP/UDP tunnels (and host-side Moonlight-Web proxy when requested
    /// by mobile controllers), and registers the incoming session.
    pub async fn open_session(
        &self,
        request: RemoteDesktopOpenRequest,
        remote_control_allowed: bool,
        link_provider: Option<&dyn LinkProvider>,
    ) -> Result<RemoteDesktopOpenResponse, String> {
        if !remote_control_allowed {
            return Err(
                "remote_control_disabled: Allow other devices to control this device is turned off"
                    .to_string(),
            );
        }

        let sunshine_bin = find_sunshine_binary().ok_or_else(|| {
            "sunshine_not_installed: Sunshine host binary is not installed; run `pnpm run remote-desktop:install`"
                .to_string()
        })?;

        if request.host_viewer && find_moonlight_web_binary().is_none() {
            return Err(
                "moonlight_web_not_installed: Moonlight-Web binary is not installed on the target device; run `pnpm run remote-desktop:install`"
                    .to_string(),
            );
        }

        // If this host is currently locked and the user explicitly opted in to
        // "Allow unlocking this device", unlock before capturing so the remote
        // controller lands straight into the active desktop session.
        let mut unlocked_automatically = false;
        if self.unlock.is_screen_locked() && self.unlock.is_enabled() {
            unlocked_automatically = self.unlock.unlock_if_locked(remote_control_allowed).await?;
            if unlocked_automatically {
                tokio::time::sleep(Duration::from_millis(350)).await;
            }
        }

        let route_tier = request
            .controller_device_id
            .as_deref()
            .and_then(|id| link_provider.and_then(|lp| lp.peer_route(id)))
            .map(|r| route_tier_from_mesh(Some(&r)))
            .unwrap_or(RemoteDesktopRouteTier::DirectLan);

        let link = link_provider.and_then(|lp| lp.link());

        // Ensure Sunshine sidecar + Link tunnel + full-duplex clipboard/file channel are running.
        let (ports, clipboard_token) = {
            let mut guard = self.sunshine.lock().await;
            let need_spawn = match guard.as_mut() {
                Some(running) => {
                    if running.managed_by_system_service {
                        !system_service::is_service_running()
                    } else {
                        match running.child.as_mut().map(|c| c.try_wait()) {
                            Some(Ok(None)) => false,
                            _ => true,
                        }
                    }
                }
                None => true,
            };
            if need_spawn {
                if let Some(stale) = guard.take() {
                    stale.shutdown().await;
                }
                let candidates = candidate_slots(request.sunshine_base_port);
                let mut last_err =
                    "no free local Sunshine port slot available on 127.0.0.1".to_string();
                let mut spawned: Option<ManagedSunshine> = None;
                for base in candidates {
                    if !is_local_slot_free(base) {
                        continue;
                    }
                    let Ok(ports) = SunshinePorts::from_base(base) else {
                        continue;
                    };
                    // Bind Link tunnel + clipboard channel first so an `address in use` Link slot
                    // fails fast (without spawning Sunshine) and cleanly falls back to the next slot.
                    let tunnel = match link.clone() {
                        Some(l) => match HostSunshineTunnel::start(l, ports).await {
                            Ok(t) => Some(t),
                            Err(err) if err.to_ascii_lowercase().contains("address in use") => {
                                log::warn!(
                                    "Link slot {base} is busy ({err}); trying next Sunshine slot"
                                );
                                last_err = err;
                                continue;
                            }
                            Err(err) => return Err(err),
                        },
                        None => None,
                    };
                    let clip_token = random_hex(16);
                    let clipboard_server = match link.clone() {
                        Some(l) => match HostClipboardServer::start(
                            l,
                            ports.clipboard_tcp,
                            clip_token.clone(),
                            self.clipboard.os_clipboard(),
                            request.config.enable_clipboard,
                        )
                        .await
                        {
                            Ok(srv) => Some(srv),
                            Err(err) if err.to_ascii_lowercase().contains("address in use") => {
                                if let Some(t) = tunnel {
                                    t.shutdown().await;
                                }
                                log::warn!(
                                    "Link clipboard port {} is busy ({err}); trying next Sunshine slot",
                                    ports.clipboard_tcp
                                );
                                last_err = err;
                                continue;
                            }
                            Err(err) => {
                                if let Some(t) = tunnel {
                                    t.shutdown().await;
                                }
                                return Err(err);
                            }
                        },
                        None => None,
                    };
                    match self
                        .spawn_sunshine(
                            &sunshine_bin.executable,
                            &sunshine_bin.work_dir,
                            ports,
                            clip_token,
                        )
                        .await
                    {
                        Ok(mut s) => {
                            s.tunnel = tunnel;
                            s.clipboard_server = clipboard_server;
                            spawned = Some(s);
                            break;
                        }
                        Err(err) => {
                            if let Some(c) = clipboard_server {
                                c.shutdown().await;
                            }
                            if let Some(t) = tunnel {
                                t.shutdown().await;
                            }
                            return Err(err);
                        }
                    }
                }
                *guard = Some(spawned.ok_or(last_err)?);
            } else if let Some(running) = guard.as_mut() {
                if running.tunnel.is_none() {
                    if let Some(link) = link.clone() {
                        running.tunnel =
                            Some(HostSunshineTunnel::start(link, running.ports).await?);
                    }
                }
                if running.clipboard_server.is_none() {
                    if let Some(link) = link.clone() {
                        running.clipboard_server = Some(
                            HostClipboardServer::start(
                                link,
                                running.ports.clipboard_tcp,
                                running.clipboard_token.clone(),
                                self.clipboard.os_clipboard(),
                                request.config.enable_clipboard,
                            )
                            .await?,
                        );
                    }
                } else if let Some(srv) = running.clipboard_server.as_ref() {
                    srv.set_enabled(request.config.enable_clipboard);
                }
            }
            guard
                .as_ref()
                .map(|s| (s.ports, s.clipboard_token.clone()))
                .ok_or_else(|| "Sunshine sidecar failed to stay running".to_string())?
        };

        let session_id = format!("rd-{}", uuid::Uuid::new_v4().simple());
        let controller_name = request
            .controller_name
            .unwrap_or_else(|| "Remote device".to_string());

        // Optional host-hosted Moonlight-Web proxy for mobile controllers (iOS / Android / HarmonyOS).
        let (host_viewer_id, host_viewer_port, host_viewer_path) = if request.host_viewer {
            let pair_name = controller_name.clone();
            let (viewer_id, local_web_port, login_path) = self
                .host_viewer
                .open_host_viewer(
                    session_id.clone(),
                    ports.base,
                    &request.config,
                    move |pin| async move { self.submit_sunshine_pin(&pin, &pair_name).await },
                )
                .await?;

            if let Some(link) = link {
                let mut guard = self.sunshine.lock().await;
                if let Some(running) = guard.as_mut() {
                    let need_tunnel = match running.host_viewer_tunnel.as_ref() {
                        Some(existing) => existing.local_target_port() != local_web_port,
                        None => true,
                    };
                    if need_tunnel {
                        if let Some(old) = running.host_viewer_tunnel.take() {
                            old.shutdown().await;
                        }
                        running.host_viewer_tunnel = Some(
                            HostViewerTcpTunnel::start(
                                link,
                                running.ports.host_viewer_tcp,
                                local_web_port,
                            )
                            .await?,
                        );
                    }
                }
            }

            (
                Some(viewer_id),
                Some(ports.host_viewer_tcp),
                Some(login_path),
            )
        } else {
            (None, None, None)
        };

        let info = RemoteDesktopHostSessionInfo {
            session_id: session_id.clone(),
            controller_name,
            controller_device_id: request.controller_device_id.clone(),
            started_at_ms: openbitfun_link::now_ms(),
            display_name: "Desktop (Sunshine)".to_string(),
            transport_mode: RemoteDesktopTransportMode::SunshineMoonlight,
            route_tier,
            privacy_screen_active: false,
        };

        if let Ok(mut map) = self.sessions.lock() {
            map.insert(
                session_id.clone(),
                ActiveSession {
                    info,
                    controller_device_id: request.controller_device_id,
                    host_viewer_id,
                },
            );
        }
        self.emit_indicator(remote_control_allowed);

        let caps = self.capabilities(remote_control_allowed, false);
        let has_clipboard_channel = self
            .sunshine
            .lock()
            .await
            .as_ref()
            .is_some_and(|s| s.clipboard_server.is_some());
        Ok(RemoteDesktopOpenResponse {
            session_id,
            transport_mode: RemoteDesktopTransportMode::SunshineMoonlight,
            sunshine_base_port: Some(ports.base),
            host_viewer_port,
            host_viewer_path,
            clipboard_port: has_clipboard_channel.then_some(ports.clipboard_tcp),
            clipboard_token: has_clipboard_channel.then_some(clipboard_token),
            unlocked_automatically,
            codec: request.config.codec,
            chroma_444: request.config.chroma_444,
            active_display: None,
            displays: Vec::new(),
            route_tier,
            capabilities: caps,
        })
    }

    async fn spawn_sunshine(
        &self,
        executable: &PathBuf,
        work_dir: &PathBuf,
        ports: SunshinePorts,
        clipboard_token: String,
    ) -> Result<ManagedSunshine, String> {
        let state_dir = runtime_state_dir("sunshine");
        let creds_dir = state_dir.join("credentials");
        std::fs::create_dir_all(&creds_dir)
            .map_err(|e| format!("failed to create Sunshine state dir: {e}"))?;

        let conf_path = state_dir.join("sunshine.conf");
        let apps_path = state_dir.join("apps.json");
        let state_file = state_dir.join("sunshine_state.json");
        let log_file = state_dir.join("sunshine.log");
        let pkey_file = creds_dir.join("cakey.pem");
        let cert_file = creds_dir.join("cacert.pem");

        // Write isolated Desktop-only apps.json if missing.
        if !apps_path.exists() {
            let apps_json = json!({
                "env": {},
                "apps": [
                    {
                        "name": "Desktop",
                        "image-path": "desktop.png"
                    }
                ]
            });
            std::fs::write(
                &apps_path,
                serde_json::to_string_pretty(&apps_json).unwrap_or_default(),
            )
            .map_err(|e| format!("failed to write Sunshine apps.json: {e}"))?;
        }

        let norm = |p: &PathBuf| p.to_string_lossy().replace('\\', "/");
        let conf_text = format!(
            "port = {port}\n\
             address_family = ipv4\n\
             bind_address = 127.0.0.1\n\
             origin_web_ui_allowed = pc\n\
             system_tray = disabled\n\
             notify_pre_releases = disabled\n\
             upnp = disabled\n\
             lan_encryption_mode = 1\n\
             hevc_mode = 0\n\
             min_log_level = warning\n\
             sunshine_name = OpenBitFun\n\
             file_state = {state}\n\
             credentials_file = {state}\n\
             log_path = {log}\n\
             file_apps = {apps}\n\
             pkey = {pkey}\n\
             cert = {cert}\n",
            port = ports.base,
            state = norm(&state_file),
            log = norm(&log_file),
            apps = norm(&apps_path),
            pkey = norm(&pkey_file),
            cert = norm(&cert_file),
        );
        std::fs::write(&conf_path, conf_text)
            .map_err(|e| format!("failed to write sunshine.conf: {e}"))?;

        let user = "openbitfun".to_string();
        let pass = random_hex(16);

        // On Windows, when OpenBitFun's native SYSTEM service is running, launch Sunshine in
        // the active console session as `NT AUTHORITY\SYSTEM` (matching official SunshineService)
        // so it can capture and control lock screens and UAC prompts directly.
        let mut child: Option<Child> = None;
        let mut managed_by_system_service = false;
        if cfg!(target_os = "windows") && system_service::is_service_running() {
            match system_service::spawn_sunshine_via_service(
                executable, work_dir, &conf_path, &user, &pass,
            )
            .await
            {
                Ok(pid) => {
                    log::info!("Spawned Sunshine via Windows SYSTEM service (pid={pid})");
                    managed_by_system_service = true;
                }
                Err(err) => {
                    log::warn!(
                        "Failed to spawn Sunshine via Windows SYSTEM service ({err}); falling back to user session"
                    );
                }
            }
        }

        if !managed_by_system_service {
            // Programmatically set ephemeral WebUI credentials (`sunshine <conf> --creds <user> <pass>`).
            let mut creds_cmd = create_tokio_command(executable);
            creds_cmd
                .current_dir(work_dir)
                .arg(&conf_path)
                .arg("--creds")
                .arg(&user)
                .arg(&pass);
            let creds_status = tokio::time::timeout(Duration::from_secs(15), creds_cmd.output())
                .await
                .map_err(|_| "timed out configuring Sunshine credentials".to_string())?
                .map_err(|e| format!("failed to run Sunshine --creds: {e}"))?;
            if !creds_status.status.success() {
                let stderr = String::from_utf8_lossy(&creds_status.stderr);
                return Err(format!("Sunshine --creds failed: {}", stderr.trim()));
            }

            // Launch managed Sunshine child process.
            let mut run_cmd = create_tokio_command(executable);
            run_cmd
                .current_dir(work_dir)
                .arg(&conf_path)
                .kill_on_drop(true);
            child = Some(
                run_cmd
                    .spawn()
                    .map_err(|e| format!("failed to spawn Sunshine host process: {e}"))?,
            );
        }

        // Wait for Sunshine's local HTTPS WebUI to become ready.
        let ready_url = format!("https://127.0.0.1:{}/api/pin", ports.webui_https_tcp);
        let auth_hdr = basic_auth_header(&user, &pass);
        let mut ready = false;
        for _ in 0..40 {
            if let Some(c) = child.as_mut() {
                if let Ok(Some(exit)) = c.try_wait() {
                    return Err(format!("Sunshine exited prematurely with status {exit}"));
                }
            }
            if let Ok(resp) = self
                .loopback_http
                .get(&ready_url)
                .header("Authorization", &auth_hdr)
                .send()
                .await
            {
                if resp.status().is_success() {
                    ready = true;
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        if !ready {
            if managed_by_system_service {
                let _ = system_service::stop_sunshine_via_service().await;
            }
            if let Some(mut c) = child.take() {
                let _ = c.start_kill();
                let _ = tokio::time::timeout(Duration::from_secs(2), c.wait()).await;
            }
            return Err(format!(
                "Sunshine did not become ready on 127.0.0.1:{}",
                ports.webui_https_tcp
            ));
        }

        log::info!(
            "Sunshine host ready: base_port={}, webui_port={}, system_service={}",
            ports.base,
            ports.webui_https_tcp,
            managed_by_system_service
        );

        Ok(ManagedSunshine {
            ports,
            user,
            pass,
            clipboard_token,
            child,
            managed_by_system_service,
            tunnel: None,
            clipboard_server: None,
            host_viewer_tunnel: None,
            _state_dir: state_dir,
        })
    }

    pub async fn control_session(
        &self,
        request: RemoteDesktopControlRequest,
        remote_control_allowed: bool,
        link_provider: Option<&dyn LinkProvider>,
    ) -> Result<RemoteDesktopControlResponse, String> {
        let controller_id = {
            let guard = self
                .sessions
                .lock()
                .map_err(|_| "host sessions lock poisoned".to_string())?;
            let sess = guard
                .get(&request.session_id)
                .ok_or_else(|| format!("unknown remote desktop session: {}", request.session_id))?;
            sess.controller_device_id.clone()
        };

        match request.control {
            RemoteDesktopControlAction::SubmitPairPin { pin, client_name } => {
                self.submit_sunshine_pin(&pin, client_name.as_deref().unwrap_or("OpenBitFun"))
                    .await?;
                Ok(RemoteDesktopControlResponse {
                    ok: true,
                    ..Default::default()
                })
            }
            RemoteDesktopControlAction::GetStats => {
                let route = controller_id
                    .as_deref()
                    .and_then(|id| link_provider.and_then(|lp| lp.peer_route(id)));
                let route_tier = route_tier_from_mesh(route.as_ref());
                Ok(RemoteDesktopControlResponse {
                    ok: true,
                    stats: Some(RemoteDesktopStats {
                        route_tier,
                        transport_mode: RemoteDesktopTransportMode::SunshineMoonlight,
                        secure_desktop_active: self.unlock.is_screen_locked(),
                        ..Default::default()
                    }),
                    ..Default::default()
                })
            }
            RemoteDesktopControlAction::Unlock => {
                let unlocked = self.unlock.unlock_now(remote_control_allowed).await?;
                Ok(RemoteDesktopControlResponse {
                    ok: true,
                    notice: Some(if unlocked {
                        "unlocked".to_string()
                    } else {
                        "already_unlocked".to_string()
                    }),
                    ..Default::default()
                })
            }
            RemoteDesktopControlAction::GetClipboard { since_seq } => {
                match self.clipboard.read_if_changed(since_seq).await {
                    Ok(poll) => Ok(RemoteDesktopControlResponse {
                        ok: true,
                        clipboard_text: poll.text,
                        clipboard_image_png_base64: poll.image_png_base64,
                        clipboard_seq: Some(poll.seq),
                        clipboard_changed: poll.changed,
                        ..Default::default()
                    }),
                    Err(err) => {
                        log::debug!("Host clipboard read skipped: {err}");
                        Ok(RemoteDesktopControlResponse {
                            ok: false,
                            clipboard_changed: false,
                            notice: Some(err),
                            ..Default::default()
                        })
                    }
                }
            }
            RemoteDesktopControlAction::SetClipboard {
                text,
                image_png_base64,
            } => {
                let seq = self
                    .clipboard
                    .write_from_controller(text, image_png_base64)
                    .await?;
                Ok(RemoteDesktopControlResponse {
                    ok: true,
                    clipboard_seq: Some(seq),
                    clipboard_changed: false,
                    ..Default::default()
                })
            }
            RemoteDesktopControlAction::SetClipboardSync { enabled } => {
                if let Some(running) = self.sunshine.lock().await.as_ref() {
                    if let Some(srv) = running.clipboard_server.as_ref() {
                        srv.set_enabled(enabled);
                    }
                }
                Ok(RemoteDesktopControlResponse {
                    ok: true,
                    ..Default::default()
                })
            }
        }
    }

    async fn submit_sunshine_pin(&self, pin: &str, client_name: &str) -> Result<(), String> {
        let (webui_port, auth_hdr) = {
            let guard = self.sunshine.lock().await;
            let running = guard
                .as_ref()
                .ok_or_else(|| "Sunshine host is not running".to_string())?;
            (
                running.ports.webui_https_tcp,
                basic_auth_header(&running.user, &running.pass),
            )
        };

        let pin_url = format!("https://127.0.0.1:{webui_port}/api/pin");

        #[derive(Deserialize)]
        struct PendingPairingsResp {
            #[serde(default)]
            pairings: Vec<PendingPairing>,
        }
        #[derive(Deserialize)]
        struct PendingPairing {
            id: String,
        }

        // Poll up to 4 seconds for Sunshine to register the incoming Moonlight pair request.
        let mut pairing_id: Option<String> = None;
        for _ in 0..40 {
            if let Ok(resp) = self
                .loopback_http
                .get(&pin_url)
                .header("Authorization", &auth_hdr)
                .send()
                .await
            {
                if let Ok(parsed) = resp.json::<PendingPairingsResp>().await {
                    if let Some(first) = parsed.pairings.into_iter().next() {
                        pairing_id = Some(first.id);
                        break;
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }

        let body = match pairing_id {
            Some(id) => json!({
                "pairing_id": id,
                "pin": pin,
                "name": client_name,
            }),
            None => json!({
                "pin": pin,
                "name": client_name,
            }),
        };

        let resp = self
            .loopback_http
            .post(&pin_url)
            .header("Authorization", &auth_hdr)
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("failed to submit Sunshine pairing PIN: {e}"))?;

        if !resp.status().is_success() {
            return Err(format!(
                "Sunshine rejected pairing PIN with HTTP {}",
                resp.status()
            ));
        }

        #[derive(Deserialize)]
        struct PinResp {
            #[serde(default)]
            status: bool,
        }
        if let Ok(parsed) = resp.json::<PinResp>().await {
            if !parsed.status {
                return Err("Sunshine pairing handshake returned status=false".to_string());
            }
        }
        Ok(())
    }

    pub async fn close_session(
        &self,
        request: RemoteDesktopCloseRequest,
        remote_control_allowed: bool,
    ) -> RemoteDesktopCloseResponse {
        let (closed, empty, host_viewer_id) = if let Ok(mut map) = self.sessions.lock() {
            let removed = map.remove(&request.session_id);
            let hv_id = removed.as_ref().and_then(|s| s.host_viewer_id.clone());
            (removed.is_some(), map.is_empty(), hv_id)
        } else {
            (false, true, None)
        };
        if let Some(id) = host_viewer_id {
            self.host_viewer.close(&id).await;
        }
        if empty {
            self.host_viewer.close_all().await;
            let managed = self.sunshine.lock().await.take();
            if let Some(m) = managed {
                m.shutdown().await;
            }
        }
        if closed {
            self.emit_indicator(remote_control_allowed);
        }
        RemoteDesktopCloseResponse { closed }
    }

    /// Immediately terminates all sessions, Link tunnels, and Sunshine (called when
    /// "Allow other devices to control this device" is turned off or during app shutdown).
    pub async fn close_all(&self, remote_control_allowed: bool) {
        if let Ok(mut map) = self.sessions.lock() {
            map.clear();
        }
        self.host_viewer.close_all().await;
        let managed = self.sunshine.lock().await.take();
        if let Some(m) = managed {
            m.shutdown().await;
        }
        self.emit_indicator(remote_control_allowed);
    }

    /// Best-effort synchronous teardown used only during process exit when no async
    /// runtime is available to await shutdown.
    pub fn close_all_sync(&self, remote_control_allowed: bool) {
        if let Ok(mut map) = self.sessions.lock() {
            map.clear();
        }
        self.host_viewer.close_all_sync();
        if let Ok(mut guard) = self.sunshine.try_lock() {
            guard.take();
        }
        self.emit_indicator(remote_control_allowed);
    }
}

fn candidate_slots(preferred: Option<u16>) -> Vec<u16> {
    let mut order = Vec::with_capacity(SUNSHINE_BASE_SLOTS.len());
    if let Some(p) = preferred {
        if SUNSHINE_BASE_SLOTS.contains(&p) {
            order.push(p);
        }
    }
    for &slot in &SUNSHINE_BASE_SLOTS {
        if !order.contains(&slot) {
            order.push(slot);
        }
    }
    order
}

fn basic_auth_header(user: &str, pass: &str) -> String {
    let raw = format!("{user}:{pass}");
    let encoded = base64::engine::general_purpose::STANDARD.encode(raw.as_bytes());
    format!("Basic {encoded}")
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn host_refuses_open_when_remote_control_is_disabled() {
        let mgr = RemoteDesktopHostManager::new();
        let err = mgr
            .open_session(RemoteDesktopOpenRequest::default(), false, None)
            .await
            .unwrap_err();
        assert!(err.contains("remote_control_disabled"), "got: {err}");
    }

    #[test]
    fn candidate_slots_prioritize_preferred_and_cover_all_fallbacks() {
        let slots = candidate_slots(Some(48069));
        assert_eq!(slots.first().copied(), Some(48069));
        assert_eq!(slots.len(), SUNSHINE_BASE_SLOTS.len());
        for &slot in &SUNSHINE_BASE_SLOTS {
            assert!(slots.contains(&slot));
        }
    }
}

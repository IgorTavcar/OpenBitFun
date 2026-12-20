//! Host manager for negotiated Link sessions and the v1 Sunshine compatibility path.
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
use std::sync::atomic::{AtomicU64, Ordering};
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
use openbitfun_services_core::process_tree::ProcessTreeChild;
use rand::RngCore;
use serde::Deserialize;
use serde_json::json;

use crate::binaries::{
    find_moonlight_web_binary, find_stream_bundle, find_sunshine_binary, runtime_state_dir,
    ResolvedBinary, StreamBundle,
};
use crate::clipboard::HostClipboardManager;
use crate::clipboard_channel::HostClipboardServer;
use crate::moonlight_viewer::{legacy_session_dir, MoonlightViewerManager};
use crate::ports::{is_local_slot_free, route_tier_from_mesh, SunshinePorts, SUNSHINE_BASE_SLOTS};
use crate::stream_host::{self, PermissionCheck, StreamHost};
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
    session_id: String,
    generation: u64,
    ports: SunshinePorts,
    user: String,
    pass: String,
    clipboard_token: String,
    child: Option<ProcessTreeChild>,
    tunnel: Option<HostSunshineTunnel>,
    clipboard_server: Option<HostClipboardServer>,
    host_viewer_tunnel: Option<HostViewerTcpTunnel>,
    _state_dir: tempfile::TempDir,
}

impl ManagedSunshine {
    /// The Linux AppImage starts Sunshine from an AppRun shell. Stopping only
    /// that shell leaves a paired server alive on the previous session's ports.
    async fn shutdown(mut self) {
        if let Some(server) = &self.clipboard_server {
            server.set_enabled(false);
        }
        let process = async {
            if let Some(mut child) = self.child.take() {
                let _ = child.terminate(Duration::from_millis(200)).await;
            }
        };
        let listeners = async {
            if let Some(t) = self.host_viewer_tunnel.take() {
                t.shutdown().await;
            }
            if let Some(c) = self.clipboard_server.take() {
                c.shutdown().await;
            }
            if let Some(t) = self.tunnel.take() {
                t.shutdown().await;
            }
        };
        tokio::join!(process, listeners);
    }
}

#[derive(Clone, Copy)]
enum HostWrite {
    ClipboardChannel,
    ClipboardCommand(u64),
    File,
}

struct ActiveSession {
    info: RemoteDesktopHostSessionInfo,
    controller_device_id: Option<String>,
    stream: Option<StreamHost>,
    clipboard: ClipboardAccess,
}

/// The controller cannot rewind the cursor past its own admission, reattach
/// or enable event. A v1 controller's first poll establishes the same baseline.
#[derive(Default)]
struct ClipboardAccess {
    enabled: bool,
    baseline: Option<u64>,
    revision: u64,
}

impl ClipboardAccess {
    fn new(enabled: bool) -> Self {
        Self {
            enabled,
            ..Self::default()
        }
    }

    fn reset(&mut self, enabled: bool) {
        self.enabled = enabled;
        self.baseline = None;
        self.revision = self.revision.wrapping_add(1);
    }

    fn cursor(&self, since: u64) -> u64 {
        self.baseline.map_or(u64::MAX, |base| since.max(base))
    }
}

impl ActiveSession {
    fn require_clipboard(&self) -> Result<(), String> {
        if !self.clipboard.enabled {
            return Err("clipboard_disabled".into());
        }
        if self
            .stream
            .as_ref()
            .is_some_and(|stream| !stream.attached())
        {
            return Err("waiting_for_viewer".into());
        }
        Ok(())
    }
}

/// Manages the host-side Sunshine sidecar, Link tunnels, optional host-hosted Moonlight-Web
/// proxy (for mobile controllers), local-only lock-screen unlock, and active remote sessions.
pub struct RemoteDesktopHostManager {
    sessions: Arc<Mutex<HashMap<String, ActiveSession>>>,
    opening: tokio::sync::Mutex<()>,
    legacy_lifecycle: tokio::sync::Mutex<()>,
    revoked: Arc<AtomicU64>,
    permission: PermissionCheck,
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
        Self::with_permission_check(|| true)
    }

    /// The app supplies its device-scoped switch. A daemon and a desktop can share
    /// that switch without sharing an async runtime or an in-memory manager.
    pub fn with_permission_check(check: impl Fn() -> bool + Send + Sync + 'static) -> Self {
        openbitfun_services_core::tls_provider::ensure_ring_crypto_provider();
        // Loopback-only client talking exclusively to 127.0.0.1 Sunshine WebUI (self-signed cert).
        let loopback_http = reqwest::Client::builder()
            .danger_accept_invalid_certs(true)
            .no_proxy()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            opening: tokio::sync::Mutex::new(()),
            legacy_lifecycle: tokio::sync::Mutex::new(()),
            revoked: Arc::new(AtomicU64::new(0)),
            permission: Arc::new(check),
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
        let callback = self.indicator_cb.lock().ok().and_then(|c| c.clone());
        if let Some(cb) = callback {
            cb(status);
        }
    }

    pub fn host_status(&self, remote_control_allowed: bool) -> RemoteDesktopHostStatusResponse {
        let mut active_sessions: Vec<_> = self
            .sessions
            .lock()
            .map(|m| m.values().map(|s| s.info.clone()).collect())
            .unwrap_or_default();
        // Keep close actions under the same controller when another
        // session arrives or leaves. Clock ties are possible on fast dials.
        active_sessions.sort_unstable_by(|a, b| {
            a.started_at_ms
                .cmp(&b.started_at_ms)
                .then_with(|| a.session_id.cmp(&b.session_id))
        });
        RemoteDesktopHostStatusResponse {
            remote_control_allowed,
            active_sessions,
        }
    }

    pub fn capabilities(
        &self,
        remote_control_allowed: bool,
        include_displays: bool,
    ) -> RemoteDesktopCapabilities {
        let sunshine_installed = find_sunshine_binary().is_some();
        let moonlight_installed = find_moonlight_web_binary().is_some();
        let glass = find_stream_bundle().is_some();
        let supported = glass || sunshine_installed;
        let display_error = self.unlock.display_error();
        let available = supported && display_error.is_none();
        let displays = if include_displays {
            self.sessions
                .lock()
                .ok()
                .and_then(|sessions| {
                    sessions
                        .values()
                        .filter_map(|s| s.stream.as_ref())
                        .find_map(|s| {
                            s.stats(RemoteDesktopRouteTier::Unknown, false)
                                .ok()?
                                .displays
                                .filter(|d| !d.is_empty())
                        })
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let active_sessions = self.sessions.lock().map(|m| m.len() as u32).unwrap_or(0);
        let permission_reason = if !remote_control_allowed {
            Some("remote_control_disabled".to_string())
        } else if let Some(code) = display_error {
            Some(code.to_string())
        } else if !supported {
            Some("stream_not_installed".to_string())
        } else {
            None
        };
        RemoteDesktopCapabilities {
            supported,
            remote_control_allowed,
            permissions_granted: remote_control_allowed && available,
            screen_recording_granted: available,
            input_control_granted: available,
            permission_reason,
            platform: std::env::consts::OS.to_string(),
            codecs: if glass {
                vec![RemoteDesktopCodec::H264]
            } else {
                vec![
                    RemoteDesktopCodec::H264,
                    RemoteDesktopCodec::Hevc,
                    RemoteDesktopCodec::Av1,
                ]
            },
            supports_444: !glass && sunshine_installed,
            supports_audio: true,
            supports_clipboard: true,
            mobile_clipboard_limits: Some(crate::clipboard::MOBILE_LIMITS),
            supports_virtual_display: !glass && sunshine_installed && cfg!(target_os = "windows"),
            supports_privacy_screen: false,
            supports_link_udp: !glass && sunshine_installed,
            displays,
            active_sessions,
            engine: if glass {
                "glass_link"
            } else {
                "sunshine_moonlight"
            }
            .to_string(),
            sunshine_installed,
            moonlight_installed,
            supports_host_viewer: glass || (sunshine_installed && moonlight_installed),
            supports_glass_link: glass,
            supports_file_transfer: glass,
            supports_lock_and_disconnect: false,
            allow_unlock_device: display_error.is_none() && self.unlock.is_enabled(),
            screen_locked: display_error.is_none() && self.unlock.is_screen_locked(),
        }
    }

    /// Passive preflight runs inside the exact executable that needs OS permission.
    pub async fn inspect(&self, allowed: bool, displays: bool) -> RemoteDesktopCapabilities {
        if self.unlock.display_error().is_some() {
            return self.capabilities(allowed, displays);
        }
        self.unlock.refresh().await;
        let mut caps = self.capabilities(allowed, displays);
        caps.allow_unlock_device = allowed && self.unlock.can_unlock().await;
        if !allowed {
            return caps;
        }
        let Some(bundle) = find_stream_bundle() else {
            return caps;
        };
        match stream_host::probe(&bundle).await {
            Ok(p) => {
                caps.screen_recording_granted = p.screen;
                caps.input_control_granted = p.input;
                caps.permissions_granted = p.screen && p.input;
                if p.hevc {
                    caps.codecs.push(RemoteDesktopCodec::Hevc);
                }
                caps.permission_reason = stream_host::permission_reason(&p).map(str::to_owned);
            }
            Err(code) => {
                caps.permissions_granted = false;
                caps.screen_recording_granted = false;
                caps.input_control_granted = false;
                caps.permission_reason = Some(code);
            }
        }
        caps
    }

    pub async fn open_session(
        self: &Arc<Self>,
        request: RemoteDesktopOpenRequest,
        remote_control_allowed: bool,
        link_provider: Option<&dyn LinkProvider>,
    ) -> Result<RemoteDesktopOpenResponse, String> {
        let generation = self.revoked.load(Ordering::Acquire);
        let _opening = self.opening.lock().await;
        if !remote_control_allowed || !(self.permission)() {
            return Err(
                "remote_control_disabled: Allow other devices to control this device is turned off"
                    .to_string(),
            );
        }

        if generation != self.revoked.load(Ordering::Acquire) {
            return Err("lock_session_changed".into());
        }
        let targeted_lock = self.unlock.preflight(request.config.view_only).await?;
        if request.offer_glass_link {
            if let Some(bundle) = find_stream_bundle() {
                return self
                    .open_stream(request, link_provider, bundle, generation, targeted_lock)
                    .await;
            }
        }
        if request.config.view_only
            || request.config.transport_mode == RemoteDesktopTransportMode::GlassLink
        {
            return Err("stream_not_installed".into());
        }

        let _legacy = self.legacy_lifecycle.lock().await;
        // Legacy Sunshine has a single shared clipboard listener and token.
        // Never hand that token to a second independently authorized session.
        if self
            .sessions
            .lock()
            .map_err(|_| "host_state_failed")?
            .values()
            .any(|s| s.stream.is_none())
        {
            return Err("stream_slots_busy".into());
        }
        let result = self
            .open_legacy(request, link_provider, generation, targeted_lock)
            .await;
        if result.is_err() {
            // A failed viewer handshake must not leave a reachable legacy host.
            self.stop_legacy().await;
        }
        result
    }

    async fn stop_legacy(&self) {
        let managed = self.sunshine.lock().await.take();
        if let Some(host) = managed {
            host.shutdown().await;
        }
        self.host_viewer.close_all().await;
    }

    async fn open_legacy(
        self: &Arc<Self>,
        request: RemoteDesktopOpenRequest,
        link_provider: Option<&dyn LinkProvider>,
        generation: u64,
        targeted_lock: bool,
    ) -> Result<RemoteDesktopOpenResponse, String> {
        let sunshine_bin =
            legacy_host_binary(&request, find_sunshine_binary(), find_moonlight_web_binary)?;

        let allowed = || generation == self.revoked.load(Ordering::Acquire) && (self.permission)();
        let link = link_provider.and_then(|lp| lp.link());
        if targeted_lock && link.is_none() {
            return Err("link_unavailable".into());
        }
        if !allowed() {
            return Err("remote_control_disabled".into());
        }

        let route_tier = request
            .controller_device_id
            .as_deref()
            .and_then(|id| link_provider.and_then(|lp| lp.peer_route(id)))
            .map(|r| route_tier_from_mesh(Some(&r)))
            .unwrap_or(RemoteDesktopRouteTier::DirectLan);

        let session_id = format!("rd-{}", uuid::Uuid::new_v4().simple());
        // Ensure Sunshine sidecar + Link tunnel + full-duplex clipboard/file channel are running.
        let (ports, clipboard_token) = {
            let mut guard = self.sunshine.lock().await;
            if let Some(stale) = guard.take() {
                stale.shutdown().await;
            }
            let candidates = candidate_slots(request.sunshine_base_port);
            let mut last_err =
                "no free local Sunshine port slot available on 127.0.0.1".to_string();
            let mut spawned: Option<ManagedSunshine> = None;
            for base in candidates {
                if !allowed() {
                    return Err("remote_control_disabled".into());
                }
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
                        self.guarded_clipboard(
                            &session_id,
                            generation,
                            HostWrite::ClipboardChannel,
                        )
                        .os_clipboard(),
                        false, // Admission follows OS unlock and the final policy check.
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
                        &session_id,
                        generation,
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
            guard
                .as_ref()
                .map(|s| (s.ports, s.clipboard_token.clone()))
                .ok_or_else(|| "Sunshine sidecar failed to stay running".to_string())?
        };

        // Verify all private endpoints before sending any credential. If the
        // user locked during startup this request must not undo that action.
        let unlocked_automatically = self.unlock.unlock_guarded(!targeted_lock, allowed).await?;
        let controller_name = request
            .controller_name
            .unwrap_or_else(|| "Remote device".to_string());

        // Optional host-hosted Moonlight-Web proxy for mobile controllers (iOS / Android / HarmonyOS).
        let (host_viewer_port, host_viewer_path) = if request.host_viewer {
            let pair_name = controller_name.clone();
            let pair_session_id = session_id.clone();
            let (_, local_web_port, login_path) = self
                .host_viewer
                .open_host_viewer(
                    session_id.clone(),
                    ports.base,
                    &request.config,
                    move |pin| async move {
                        self.submit_sunshine_pin(&pair_session_id, &pin, &pair_name)
                            .await
                    },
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

            (Some(ports.host_viewer_tcp), Some(login_path))
        } else {
            (None, None)
        };

        let info = RemoteDesktopHostSessionInfo {
            session_id: session_id.clone(),
            view_only: Some(false),
            controller_name,
            controller_device_id: request.controller_device_id.clone(),
            started_at_ms: openbitfun_link::now_ms(),
            display_name: "Desktop (Sunshine)".to_string(),
            transport_mode: RemoteDesktopTransportMode::SunshineMoonlight,
            route_tier,
            privacy_screen_active: false,
        };

        self.unlock.refresh().await;
        let has_clipboard_channel = {
            let guard = self.sunshine.lock().await;
            let running = guard.as_ref().ok_or("unknown_session")?;
            let mut map = self.sessions.lock().map_err(|_| "host_state_failed")?;
            if !allowed() {
                return Err("remote_control_disabled".into());
            }
            if self.unlock.is_screen_locked() {
                return Err("unlock_not_confirmed".into());
            }
            map.insert(
                session_id.clone(),
                ActiveSession {
                    info,
                    controller_device_id: request.controller_device_id,
                    stream: None,
                    clipboard: ClipboardAccess::new(request.config.enable_clipboard),
                },
            );
            if let Some(server) = &running.clipboard_server {
                server.set_enabled(request.config.enable_clipboard);
            }
            running.clipboard_server.is_some()
        };
        self.watch_legacy(session_id.clone(), generation);
        self.emit_indicator(true);

        let caps = self.capabilities(true, false);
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
        session_id: &str,
        generation: u64,
        ports: SunshinePorts,
        clipboard_token: String,
    ) -> Result<ManagedSunshine, String> {
        let session_dir = legacy_session_dir(&runtime_state_dir("sunshine"))?;
        let state_dir = session_dir.path();
        let creds_dir = state_dir.join("credentials");
        std::fs::create_dir_all(&creds_dir)
            .map_err(|e| format!("failed to create Sunshine state dir: {e}"))?;

        let conf_path = state_dir.join("sunshine.conf");
        let apps_path = state_dir.join("apps.json");
        let state_file = state_dir.join("sunshine_state.json");
        let log_file = state_dir.join("sunshine.log");
        let pkey_file = creds_dir.join("cakey.pem");
        let cert_file = creds_dir.join("cacert.pem");

        let apps = json!({
            "env": {},
            "apps": [{ "name": "Desktop", "image-path": "desktop.png" }]
        });
        std::fs::write(&apps_path, apps.to_string())
            .map_err(|e| format!("failed to write Sunshine apps.json: {e}"))?;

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

        // Capture and input always run as the requesting interactive user.
        // The privileged unlock helper must never start a caller-supplied program.
        // Programmatically set ephemeral WebUI credentials (`sunshine <conf> --creds <user> <pass>`).
        let mut creds_cmd = create_tokio_command(executable);
        creds_cmd
            .current_dir(work_dir)
            .arg(&conf_path)
            .arg("--creds")
            .arg(&user)
            .arg(&pass)
            .kill_on_drop(true);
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
        let mut child = ProcessTreeChild::spawn(&mut run_cmd)
            .await
            .map_err(|e| format!("failed to spawn Sunshine host process: {e}"))?;

        // Wait for Sunshine's local HTTPS WebUI to become ready.
        let ready_url = format!("https://127.0.0.1:{}/api/pin", ports.webui_https_tcp);
        let auth_hdr = basic_auth_header(&user, &pass);
        let mut ready = false;
        for _ in 0..40 {
            if let Ok(Some(exit)) = child.try_wait() {
                return Err(format!("Sunshine exited prematurely with status {exit}"));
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
            let _ = child.terminate(Duration::from_millis(200)).await;
            return Err(format!(
                "Sunshine did not become ready on 127.0.0.1:{}",
                ports.webui_https_tcp
            ));
        }

        log::info!(
            "Sunshine host ready: base_port={}, webui_port={}",
            ports.base,
            ports.webui_https_tcp,
        );

        Ok(ManagedSunshine {
            session_id: session_id.to_string(),
            generation,
            ports,
            user,
            pass,
            clipboard_token,
            child: Some(child),
            tunnel: None,
            clipboard_server: None,
            host_viewer_tunnel: None,
            _state_dir: session_dir,
        })
    }

    /// Stop the original authorization when the screen locks, switches users
    /// or becomes unavailable. A relock is never a request to unlock again.
    /// The return value represents the host switch for the local indicator.
    async fn access_expired(
        weak: std::sync::Weak<Self>,
        session_id: String,
        generation: u64,
    ) -> bool {
        let mut poll = tokio::time::interval(Duration::from_millis(125));
        poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            poll.tick().await;
            let Some(host) = weak.upgrade() else {
                return false;
            };
            if generation != host.revoked.load(Ordering::Acquire) || !(host.permission)() {
                return false;
            }
            if !host
                .sessions
                .lock()
                .is_ok_and(|m| m.contains_key(&session_id))
            {
                return true;
            }
            host.unlock.refresh().await;
            if host.unlock.is_screen_locked() {
                return true;
            }
        }
    }

    fn watch_legacy(self: &Arc<Self>, id: String, generation: u64) {
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            let allowed = Self::access_expired(weak.clone(), id.clone(), generation).await;
            if let Some(host) = weak.upgrade() {
                host.close_session(
                    RemoteDesktopCloseRequest {
                        session_id: id,
                        reason: None,
                    },
                    allowed,
                )
                .await;
            }
        });
    }

    async fn open_stream(
        self: &Arc<Self>,
        request: RemoteDesktopOpenRequest,
        provider: Option<&dyn LinkProvider>,
        bundle: StreamBundle,
        generation: u64,
        targeted_lock: bool,
    ) -> Result<RemoteDesktopOpenResponse, String> {
        if request.config.privacy_screen || request.config.virtual_display {
            return Err("display_mode_unsupported".into());
        }
        if request.config.chroma_444 {
            return Err("chroma_444_unsupported".into());
        }
        let link = provider
            .and_then(LinkProvider::link)
            .ok_or("link_unavailable")?;
        let route = request
            .controller_device_id
            .as_deref()
            .and_then(|id| provider.and_then(|p| p.peer_route(id)));
        let route_tier = route_tier_from_mesh(route.as_ref());
        let port = {
            let sessions = self.sessions.lock().map_err(|_| "host_state_failed")?;
            crate::ports::STREAM_SLOTS
                .into_iter()
                .find(|port| {
                    !sessions
                        .values()
                        .any(|s| s.stream.as_ref().is_some_and(|v| v.port == *port))
                })
                .ok_or("stream_slots_busy")?
        };
        let allowed = || generation == self.revoked.load(Ordering::Acquire) && (self.permission)();
        let session_id = format!("rd-{}", uuid::Uuid::new_v4().simple());
        // Validate the helper and bind the private endpoints first. A missing
        // bundle or an unavailable Link must not unlock the machine.
        let stream_host::Launch {
            mut host,
            watcher,
            path,
            clipboard_token,
            codec,
        } = StreamHost::launch(
            bundle,
            &request,
            link,
            port,
            self.guarded_clipboard(&session_id, generation, HostWrite::ClipboardChannel)
                .os_clipboard(),
        )
        .await?;
        if !allowed() {
            return Err("remote_control_disabled".into());
        }
        let unlocked = self
            .unlock
            .unlock_guarded(!targeted_lock || request.config.view_only, allowed)
            .await?;
        // Explicit file exchange has its own user action. Lock and permission
        // checks still apply even when automatic clipboard sync is disabled.
        host.init_files(
            self.guarded_clipboard(&session_id, generation, HostWrite::File)
                .os_clipboard(),
        )
        .await;
        self.unlock.refresh().await;
        if self.unlock.is_screen_locked() {
            return Err("unlock_not_confirmed".into());
        }

        let info = RemoteDesktopHostSessionInfo {
            session_id: session_id.clone(),
            view_only: Some(request.config.view_only),
            controller_name: request
                .controller_name
                .unwrap_or_else(|| "Remote device".into()),
            controller_device_id: request.controller_device_id.clone(),
            started_at_ms: openbitfun_link::now_ms(),
            display_name: "Desktop".into(),
            transport_mode: RemoteDesktopTransportMode::GlassLink,
            route_tier,
            privacy_screen_active: false,
        };
        {
            let mut sessions = self.sessions.lock().map_err(|_| "host_state_failed")?;
            if !allowed() {
                return Err("remote_control_disabled".into());
            }
            sessions.insert(
                session_id.clone(),
                ActiveSession {
                    info,
                    controller_device_id: request.controller_device_id,
                    clipboard: ClipboardAccess::new(host.clipboard_enabled),
                    stream: Some(host),
                },
            );
        }
        let manager = Arc::downgrade(self);
        let id = session_id.clone();
        let expired = Self::access_expired(manager.clone(), id.clone(), generation);
        let attachment_owner = manager.clone();
        let attachment_id = id.clone();
        let attachment_changed = move || {
            let Some(manager) = attachment_owner.upgrade() else {
                return;
            };
            if let Ok(mut map) = manager.sessions.lock() {
                if let Some(session) = map.get_mut(&attachment_id) {
                    session.clipboard.reset(session.clipboard.enabled);
                    if let Some(stream) = &session.stream {
                        stream.attachment_changed();
                    }
                }
            };
        };
        tokio::spawn(watcher.run(expired, attachment_changed, move |allowed| {
            if let Some(manager) = manager.upgrade() {
                let session = manager
                    .sessions
                    .lock()
                    .ok()
                    .and_then(|mut map| map.remove(&id));
                if session.is_some() {
                    drop(session);
                    manager.emit_indicator(allowed);
                }
            }
        }));
        self.emit_indicator(true);
        let mut caps = self.capabilities(true, false);
        if codec == RemoteDesktopCodec::Hevc {
            caps.codecs.push(codec);
        }
        caps.supports_clipboard = !request.config.view_only;
        caps.supports_file_transfer = !request.config.view_only;
        caps.supports_lock_and_disconnect =
            !request.config.view_only && self.unlock.supports_lock();
        Ok(RemoteDesktopOpenResponse {
            session_id,
            transport_mode: RemoteDesktopTransportMode::GlassLink,
            host_viewer_port: Some(port),
            host_viewer_path: Some(path),
            clipboard_port: clipboard_token.as_ref().map(|_| port + 1),
            clipboard_token,
            unlocked_automatically: unlocked,
            codec,
            route_tier,
            capabilities: caps,
            ..Default::default()
        })
    }

    /// The session map is drained before asynchronous channel shutdown. Check
    /// its membership at the OS write or final file publish, even while workers
    /// still hold their old channel. Never keep the session alive via this guard.
    fn guarded_clipboard(
        &self,
        session_id: &str,
        generation: u64,
        scope: HostWrite,
    ) -> HostClipboardManager {
        let permission = self.permission.clone();
        let unlock = Arc::downgrade(&self.unlock);
        let sessions = Arc::downgrade(&self.sessions);
        let revoked = self.revoked.clone();
        let id = session_id.to_owned();
        self.clipboard.guard_writes(move || {
            permission()
                && unlock.upgrade().is_some_and(|u| !u.is_screen_locked())
                && sessions.upgrade().is_some_and(|sessions| {
                    sessions.lock().is_ok_and(|map| {
                        generation == revoked.load(Ordering::Acquire)
                            && map.get(&id).is_some_and(|s| match scope {
                                HostWrite::ClipboardChannel => s.require_clipboard().is_ok(),
                                HostWrite::ClipboardCommand(revision) => {
                                    s.clipboard.revision == revision
                                        && s.require_clipboard().is_ok()
                                }
                                // Explicit transfers are independent of clipboard sync.
                                // SessionFiles checks attachment separately so a temporary
                                // detach can preserve the upload for an authenticated retry.
                                HostWrite::File => s.stream.as_ref().is_some_and(|v| !v.view_only),
                            })
                    })
                })
        })
    }

    /// A clipboard read may block behind the OS pasteboard or image encoder.
    /// Validate the session again before any result is sent over OBP.
    fn finish_clipboard(
        &self,
        session_id: &str,
        revision: u64,
        baseline: Option<u64>,
    ) -> Result<(), String> {
        if !(self.permission)() {
            return Err("remote_control_disabled".into());
        }
        if self.unlock.is_screen_locked() {
            return Err("unlock_not_confirmed".into());
        }
        let mut sessions = self
            .sessions
            .lock()
            .map_err(|_| "session_state_unavailable")?;
        let session = sessions.get_mut(session_id).ok_or("unknown_session")?;
        session.require_clipboard()?;
        if session.clipboard.revision != revision {
            return Err("clipboard_disabled".into());
        }
        if let Some(seq) = baseline {
            session.clipboard.baseline =
                Some(session.clipboard.baseline.unwrap_or_default().max(seq));
        }
        Ok(())
    }

    /// Lock is never a close reason. A transport retry, stale viewer, or a
    /// view-only participant cannot request it. Hold the open gate until the
    /// platform confirms the lock and the old stream has been retired.
    async fn lock_and_disconnect(
        &self,
        session_id: String,
    ) -> Result<RemoteDesktopControlResponse, String> {
        let _gate = self.opening.try_lock().map_err(|_| "lock_session_busy")?;
        let generation = self.revoked.load(Ordering::Acquire);
        let attachment = || {
            let sessions = self
                .sessions
                .lock()
                .map_err(|_| "session_state_unavailable")?;
            let session = sessions.get(&session_id).ok_or("unknown_session")?;
            let stream = session.stream.as_ref().ok_or("lock_unsupported")?;
            let socket = stream.attachment();
            authorize_session_lock(stream.view_only, socket.is_some(), sessions.len())?;
            socket.ok_or("viewer_disconnected".to_owned())
        };
        let initial = attachment()?;
        self.unlock.refresh().await;
        if !(self.permission)() {
            return Err("remote_control_disabled".into());
        }
        if !self.unlock.supports_lock() {
            return Err("lock_unsupported".into());
        }
        // Disconnect and revocation are deliberately free to run while we
        // await the OS. Only the same live controller may finish the action.
        self.unlock
            .lock_current(|| {
                (self.permission)()
                    && attachment() == Ok(initial)
                    && self.revoked.load(Ordering::Acquire) == generation
            })
            .await?;
        // The independent access watcher may already have removed this
        // session after seeing the same confirmed lock.
        self.close_session(
            RemoteDesktopCloseRequest {
                session_id,
                reason: None,
            },
            (self.permission)(),
        )
        .await;
        // Invalidate opens that started before the lock completed. Otherwise
        // a reconnect waiting on 'opening' could immediately auto-unlock it.
        self.revoked.fetch_add(1, Ordering::AcqRel);
        Ok(RemoteDesktopControlResponse {
            ok: true,
            ..Default::default()
        })
    }

    pub async fn control_session(
        &self,
        request: RemoteDesktopControlRequest,
        remote_control_allowed: bool,
        link_provider: Option<&dyn LinkProvider>,
    ) -> Result<RemoteDesktopControlResponse, String> {
        let generation = self.revoked.load(Ordering::Acquire);
        if !remote_control_allowed || !(self.permission)() {
            self.close_all(false).await;
            return Err("remote_control_disabled".into());
        }
        let locked = self.unlock.is_screen_locked();
        if let RemoteDesktopControlAction::FileTransfer {
            transfer_id,
            request: action,
        } = request.control
        {
            use openbitfun_product_domains::remote_desktop::RemoteDesktopFileAction;
            let release = matches!(action, RemoteDesktopFileAction::Release);
            let selecting = matches!(action, RemoteDesktopFileAction::Offer);
            if locked && !release {
                return Err("transfer_locked".into());
            }
            let operation = {
                let sessions = self
                    .sessions
                    .lock()
                    .map_err(|_| "session_state_unavailable")?;
                sessions
                    .get(&request.session_id)
                    .ok_or("unknown_session")?
                    .stream
                    .as_ref()
                    .ok_or("transfer_unavailable")?
                    .file_request(release)?
            };
            let receipt = operation.run(transfer_id, action).await?;
            if !release {
                if !(self.permission)() {
                    return Err("remote_control_disabled".into());
                }
                if self.unlock.is_screen_locked() {
                    return Err("transfer_locked".into());
                }
                let sessions = self
                    .sessions
                    .lock()
                    .map_err(|_| "session_state_unavailable")?;
                let stream = sessions
                    .get(&request.session_id)
                    .and_then(|s| s.stream.as_ref())
                    .ok_or("transfer_cancelled")?;
                if !stream.attached() {
                    // A detached viewer may retry the same cursor on the
                    // original session. Never replay a new clipboard selection.
                    return Err(if selecting {
                        "transfer_cancelled"
                    } else {
                        "waiting_for_viewer"
                    }
                    .into());
                }
            }
            return Ok(RemoteDesktopControlResponse {
                ok: true,
                transfer: Some(receipt),
                ..Default::default()
            });
        }
        if locked && !matches!(request.control, RemoteDesktopControlAction::GetStats) {
            return Err("unlock_not_confirmed: reconnect after the screen locked".into());
        }
        let (controller_id, revision, cursor) = {
            let mut guard = self
                .sessions
                .lock()
                .map_err(|_| "host sessions lock poisoned".to_string())?;
            let sess = guard
                .get_mut(&request.session_id)
                .ok_or_else(|| format!("unknown remote desktop session: {}", request.session_id))?;
            if let Some(stream) = sess.stream.as_mut() {
                match &request.control {
                    RemoteDesktopControlAction::GetStats => {
                        let route = sess
                            .controller_device_id
                            .as_deref()
                            .and_then(|id| link_provider.and_then(|p| p.peer_route(id)));
                        return stream.stats(route_tier_from_mesh(route.as_ref()), locked);
                    }
                    _ if stream.view_only => return Err("view_only".into()),
                    RemoteDesktopControlAction::SubmitPairPin { .. } => {
                        return Err("pairing_unsupported".into());
                    }
                    RemoteDesktopControlAction::SetClipboardSync { enabled } => {
                        sess.clipboard.reset(*enabled);
                        stream.set_clipboard(*enabled);
                        return Ok(RemoteDesktopControlResponse {
                            ok: true,
                            ..Default::default()
                        });
                    }
                    _ => {}
                }
            }
            let cursor = match &request.control {
                RemoteDesktopControlAction::SetClipboardSync { enabled } => {
                    sess.clipboard.reset(*enabled);
                    None
                }
                RemoteDesktopControlAction::ClipboardCursor
                | RemoteDesktopControlAction::GetClipboard { .. } => {
                    if sess.clipboard.enabled && sess.stream.as_ref().is_some_and(|s| !s.attached())
                    {
                        return Ok(RemoteDesktopControlResponse {
                            ok: true,
                            clipboard_seq: Some(0),
                            notice: Some("waiting_for_viewer".into()),
                            ..Default::default()
                        });
                    }
                    sess.require_clipboard()?;
                    let since = match request.control {
                        RemoteDesktopControlAction::GetClipboard { since_seq } => since_seq,
                        _ => u64::MAX,
                    };
                    Some(sess.clipboard.cursor(since))
                }
                RemoteDesktopControlAction::SetClipboard { .. } => {
                    sess.require_clipboard()?;
                    None
                }
                _ => None,
            };
            (
                sess.controller_device_id.clone(),
                sess.clipboard.revision,
                cursor,
            )
        };

        match request.control {
            RemoteDesktopControlAction::LockAndDisconnect => {
                self.lock_and_disconnect(request.session_id).await
            }
            RemoteDesktopControlAction::FileTransfer { .. } => Err("transfer_unavailable".into()),
            RemoteDesktopControlAction::SubmitPairPin { pin, client_name } => {
                self.submit_sunshine_pin(
                    &request.session_id,
                    &pin,
                    client_name.as_deref().unwrap_or("OpenBitFun"),
                )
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
                        secure_desktop_active: locked,
                        ..Default::default()
                    }),
                    ..Default::default()
                })
            }
            RemoteDesktopControlAction::Unlock => {
                // This session is already on an interactive desktop. After a
                // relock only a new, authenticated open can request an unlock.
                Ok(RemoteDesktopControlResponse {
                    ok: true,
                    notice: Some("already_unlocked".into()),
                    ..Default::default()
                })
            }
            RemoteDesktopControlAction::ClipboardCursor
            | RemoteDesktopControlAction::GetClipboard { .. } => {
                let since = cursor.ok_or("clipboard_disabled")?;
                match self.clipboard.read_if_changed(since).await {
                    Ok(poll) => {
                        self.finish_clipboard(
                            &request.session_id,
                            revision,
                            (since == u64::MAX).then_some(poll.seq),
                        )?;
                        Ok(RemoteDesktopControlResponse {
                            ok: true,
                            clipboard_text: poll.text,
                            clipboard_image_png_base64: poll.image_png_base64,
                            clipboard_seq: Some(poll.seq),
                            clipboard_changed: poll.changed,
                            notice: poll.too_large.then(|| "clipboard_too_large".to_owned()),
                            ..Default::default()
                        })
                    }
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
                    .guarded_clipboard(
                        &request.session_id,
                        generation,
                        HostWrite::ClipboardCommand(revision),
                    )
                    .write_from_controller(text, image_png_base64)
                    .await?;
                self.finish_clipboard(&request.session_id, revision, Some(seq))?;
                Ok(RemoteDesktopControlResponse {
                    ok: true,
                    clipboard_seq: Some(seq),
                    clipboard_changed: false,
                    ..Default::default()
                })
            }
            RemoteDesktopControlAction::SetClipboardSync { enabled } => {
                if let Some(running) = self.sunshine.lock().await.as_ref() {
                    let sessions = self
                        .sessions
                        .lock()
                        .map_err(|_| "session_state_unavailable")?;
                    if !sessions
                        .get(&request.session_id)
                        .is_some_and(|s| s.clipboard.revision == revision)
                    {
                        return Err("unknown_session".into());
                    }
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

    async fn pairing_target(&self, session_id: &str) -> Result<(u16, String), String> {
        self.unlock.refresh().await;
        let guard = self.sunshine.lock().await;
        let running = guard
            .as_ref()
            .filter(|s| s.session_id == session_id)
            .ok_or("unknown_session")?;
        if !(self.permission)() || running.generation != self.revoked.load(Ordering::Acquire) {
            return Err("remote_control_disabled".into());
        }
        if self.unlock.is_screen_locked() {
            return Err("unlock_not_confirmed".into());
        }
        Ok((
            running.ports.webui_https_tcp,
            basic_auth_header(&running.user, &running.pass),
        ))
    }

    async fn submit_sunshine_pin(
        &self,
        session_id: &str,
        pin: &str,
        client_name: &str,
    ) -> Result<(), String> {
        let (webui_port, auth_hdr) = self.pairing_target(session_id).await?;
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
        let pairing_id = tokio::time::timeout(Duration::from_secs(4), async {
            loop {
                if let Ok(resp) = self
                    .loopback_http
                    .get(&pin_url)
                    .header("Authorization", &auth_hdr)
                    .send()
                    .await
                {
                    if let Ok(parsed) = resp.json::<PendingPairingsResp>().await {
                        if let Some(first) = parsed.pairings.into_iter().next() {
                            return first.id;
                        }
                    }
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .ok();
        // The controller can disconnect, or the desktop can relock, while
        // waiting for Moonlight. Never send the PIN to a replacement session.
        self.pairing_target(session_id).await?;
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
        // A legacy open must not reuse ports while its predecessor is closing.
        let legacy = self.sessions.lock().is_ok_and(|m| {
            m.get(&request.session_id)
                .is_some_and(|s| s.stream.is_none())
        });
        // A busy Glass launch (e.g. a pending screen-share dialog) must
        // never postpone cleanup after the legacy session has lost access.
        let _legacy = if legacy {
            Some(self.legacy_lifecycle.lock().await)
        } else {
            None
        };
        let (removed, last_legacy) = if let Ok(mut map) = self.sessions.lock() {
            let removed = map.remove(&request.session_id);
            (removed, map.values().all(|s| s.stream.is_some()))
        } else {
            (None, false)
        };
        let Some(removed) = removed else {
            return RemoteDesktopCloseResponse { closed: false };
        };
        if let Some(stream) = removed.stream {
            stream.shutdown().await;
        } else if last_legacy {
            self.stop_legacy().await;
        }
        self.emit_indicator(remote_control_allowed);
        RemoteDesktopCloseResponse { closed: true }
    }

    /// Immediately terminates all sessions, Link tunnels, and Sunshine (called when
    /// "Allow other devices to control this device" is turned off or during app shutdown).
    pub async fn close_all(&self, remote_control_allowed: bool) {
        self.revoked.fetch_add(1, Ordering::AcqRel);
        let streams: Vec<_> = self
            .sessions
            .lock()
            .map(|mut map| map.drain().filter_map(|(_, s)| s.stream).collect())
            .unwrap_or_default();
        let mut closing = tokio::task::JoinSet::new();
        for stream in streams {
            closing.spawn(stream.shutdown());
        }
        self.stop_legacy().await;
        while closing.join_next().await.is_some() {}
        self.emit_indicator(remote_control_allowed);
    }

    /// Best-effort synchronous teardown used only during process exit when no async
    /// runtime is available to await shutdown.
    pub fn close_all_sync(&self, remote_control_allowed: bool) {
        self.revoked.fetch_add(1, Ordering::AcqRel);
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

/// Both ends can use Glass, but this installation may have lost its media
/// bundle during an upgrade. Only suggest the old installer to an old peer.
/// Desktop controllers provide their own legacy viewer.
fn legacy_host_binary(
    request: &RemoteDesktopOpenRequest,
    host: Option<ResolvedBinary>,
    viewer: impl FnOnce() -> Option<ResolvedBinary>,
) -> Result<ResolvedBinary, &'static str> {
    match host {
        Some(binary) if !request.host_viewer || viewer().is_some() => Ok(binary),
        _ if request.offer_glass_link => Err("stream_not_installed"),
        None => Err("sunshine_not_installed: Sunshine host binary is not installed; run `pnpm run remote-desktop:install`"),
        Some(_) => Err("moonlight_web_not_installed: Moonlight-Web binary is not installed on the target device; run `pnpm run remote-desktop:install`"),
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

fn authorize_session_lock(
    view_only: bool,
    attached: bool,
    session_count: usize,
) -> Result<(), String> {
    if view_only {
        Err("view_only".into())
    } else if !attached {
        Err("viewer_disconnected".into())
    } else if session_count != 1 {
        Err("lock_session_busy".into())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_indicator_orders_by_arrival_and_preserves_each_access_mode() {
        let dir = tempfile::tempdir().unwrap();
        let host = fixture(
            Arc::new(true.into()),
            Arc::new(false.into()),
            dir.path().into(),
        );
        for (name, at, view_only) in [("z", 2, true), ("a", 3, true), ("b", 2, false)] {
            host.sessions.lock().unwrap().insert(
                name.into(),
                ActiveSession {
                    info: RemoteDesktopHostSessionInfo {
                        session_id: name.into(),
                        started_at_ms: at,
                        view_only: Some(view_only),
                        ..Default::default()
                    },
                    controller_device_id: None,
                    stream: None,
                    clipboard: ClipboardAccess::new(false),
                },
            );
        }
        let status = host.host_status(true);
        assert_eq!(
            status
                .active_sessions
                .iter()
                .map(|s| (s.session_id.as_str(), s.view_only))
                .collect::<Vec<_>>(),
            [
                ("fixture", None),
                ("b", Some(false)),
                ("z", Some(true)),
                ("a", Some(true))
            ]
        );
    }

    #[tokio::test]
    async fn lock_requires_exclusive_attached_control_and_never_runs_on_legacy_close() {
        assert_eq!(
            authorize_session_lock(true, true, 1).unwrap_err(),
            "view_only"
        );
        assert_eq!(
            authorize_session_lock(false, false, 1).unwrap_err(),
            "viewer_disconnected"
        );
        assert_eq!(
            authorize_session_lock(false, true, 2).unwrap_err(),
            "lock_session_busy"
        );
        authorize_session_lock(false, true, 1).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let allowed = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let locked = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let host = fixture(allowed, locked.clone(), dir.path().into());
        let req = || control(RemoteDesktopControlAction::LockAndDisconnect);
        {
            let _opening = host.opening.lock().await;
            assert_eq!(
                host.control_session(req(), true, None).await.unwrap_err(),
                "lock_session_busy"
            );
        }
        assert_eq!(
            host.control_session(req(), true, None).await.unwrap_err(),
            "lock_unsupported"
        );
        host.close_session(
            RemoteDesktopCloseRequest {
                session_id: "fixture".into(),
                reason: Some("lock_and_disconnect".into()),
            },
            true,
        )
        .await;
        assert!(!locked.load(Ordering::Acquire));
        assert!(host.control_session(req(), true, None).await.is_err());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn lock_cannot_outlive_its_attachment_or_reopen_the_screen_from_the_queue() {
        use crate::unlock::ScreenState;
        use std::sync::atomic::{AtomicBool, AtomicUsize};
        use tokio::time::timeout;

        for action in ["close", "revoke", "detach", "redial", "pending_open"] {
            let dir = tempfile::tempdir().unwrap();
            let mut unlock = RemoteUnlockManager::with_dir(dir.path().into());
            let allowed = Arc::new(AtomicBool::new(true));
            // Hold the check for OS support while the user's intent changes.
            let (started, mut start) = tokio::sync::mpsc::channel(1);
            let (resume, resumed) = std::sync::mpsc::sync_channel(1);
            let resumed = Mutex::new(resumed);
            let calls = Arc::new(AtomicUsize::new(0));
            let n = calls.clone();
            unlock.screen_override =
                Some(Arc::new(move || match n.fetch_add(1, Ordering::AcqRel) {
                    0 => ScreenState::Available,
                    1 => {
                        started.try_send(()).unwrap();
                        resumed
                            .lock()
                            .unwrap()
                            .recv_timeout(Duration::from_secs(5))
                            .unwrap();
                        ScreenState::Available
                    }
                    _ => ScreenState::Locked,
                }));
            let host = fixture_with_unlock(allowed.clone(), unlock);
            host.sessions
                .lock()
                .unwrap()
                .get_mut("fixture")
                .unwrap()
                .stream = Some(StreamHost::test_stream());
            let mgr = host.clone();
            let pending = tokio::spawn(async move {
                mgr.control_session(
                    control(RemoteDesktopControlAction::LockAndDisconnect),
                    true,
                    None,
                )
                .await
            });
            timeout(Duration::from_secs(4), start.recv())
                .await
                .unwrap()
                .unwrap();
            let mut open =
                Box::pin(host.open_session(RemoteDesktopOpenRequest::default(), true, None));
            match action {
                "close" => {
                    let request = RemoteDesktopCloseRequest {
                        session_id: "fixture".into(),
                        reason: None,
                    };
                    assert!(host.close_session(request, true).await.closed);
                }
                "revoke" => {
                    allowed.store(false, Ordering::Release);
                    host.close_all(false).await;
                }
                "detach" | "redial" => {
                    host.sessions.lock().unwrap()["fixture"]
                        .stream
                        .as_ref()
                        .unwrap()
                        .simulate_detach(action == "redial");
                }
                "pending_open" => {
                    // Poll once while 'opening' is held so it captures the old generation.
                    std::future::poll_fn(|cx| {
                        use std::future::Future;
                        assert!(open.as_mut().poll(cx).is_pending());
                        std::task::Poll::Ready(())
                    })
                    .await;
                }
                _ => unreachable!(),
            }
            resume.send(()).unwrap();
            let outcome = pending.await.unwrap();
            if action == "pending_open" {
                assert!(outcome.unwrap().ok);
                assert_eq!(open.await.unwrap_err(), "lock_session_changed");
                assert!(host.host_status(true).active_sessions.is_empty());
                assert_eq!(calls.load(Ordering::Acquire), 3);
            } else {
                assert_eq!(outcome.unwrap_err(), "lock_session_changed", "{action}");
                assert_eq!(calls.load(Ordering::Acquire), 2, "{action}");
            }
        }
    }

    #[test]
    fn missing_media_only_suggests_legacy_components_to_old_peers() {
        let binary = || {
            Some(ResolvedBinary {
                executable: "fixture".into(),
                work_dir: "fixtures".into(),
            })
        };
        for offer_glass_link in [false, true] {
            let mut request = RemoteDesktopOpenRequest {
                offer_glass_link,
                ..Default::default()
            };
            let missing = legacy_host_binary(&request, None, binary).unwrap_err();
            assert!(missing.starts_with(if offer_glass_link {
                "stream_not_installed"
            } else {
                "sunshine_not_installed"
            }));
            // The desktop can use its own old viewer even if none is on the host.
            legacy_host_binary(&request, binary(), || None).unwrap();
            request.host_viewer = true;
            let missing = legacy_host_binary(&request, binary(), || None).unwrap_err();
            assert!(missing.starts_with(if offer_glass_link {
                "stream_not_installed"
            } else {
                "moonlight_web_not_installed"
            }));
            legacy_host_binary(&request, binary(), binary).unwrap();
        }
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn headless_cli_reports_no_display_before_unlock_or_component_discovery() {
        // Do not change the environment shared by parallel tests on a desktop.
        if std::env::var_os("DISPLAY").is_some() || std::env::var_os("WAYLAND_DISPLAY").is_some() {
            let child = openbitfun_services_core::process_manager::create_command(
                std::env::current_exe().unwrap(),
            )
            .arg("headless_cli_reports_no_display_before_unlock_or_component_discovery")
            .env_remove("DISPLAY")
            .env_remove("WAYLAND_DISPLAY")
            .output()
            .unwrap();
            assert!(child.status.success(), "headless check failed: {child:?}");
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let mut manager = RemoteDesktopHostManager::new();
        manager.unlock = Arc::new(RemoteUnlockManager::with_dir(dir.path().to_owned()));
        let host = Arc::new(manager);
        let caps = host.inspect(true, false).await;
        assert_eq!(
            caps.permission_reason.as_deref(),
            Some("linux_headless_no_display")
        );
        assert!(!caps.screen_locked && !caps.allow_unlock_device);
        assert!(
            !caps.permissions_granted
                && !caps.screen_recording_granted
                && !caps.input_control_granted
        );
        assert_eq!(
            host.inspect(false, false)
                .await
                .permission_reason
                .as_deref(),
            Some("remote_control_disabled")
        );
        for offer_glass_link in [false, true] {
            let request = RemoteDesktopOpenRequest {
                offer_glass_link,
                ..Default::default()
            };
            assert_eq!(
                host.open_session(request, true, None).await.unwrap_err(),
                "linux_headless_no_display"
            );
        }
        assert!(host.host_status(true).active_sessions.is_empty());
    }

    #[test]
    fn legacy_pairings_are_private_per_session_and_preserve_the_old_profile() {
        let root = tempfile::tempdir().unwrap();
        let old = root.path().join("sunshine_state.json");
        std::fs::write(&old, b"legacy").unwrap();
        let first = legacy_session_dir(root.path()).unwrap();
        let state = first.path().join("sunshine_state.json");
        assert!(!state.exists());
        std::fs::write(&state, b"paired").unwrap();
        let second = legacy_session_dir(root.path()).unwrap();
        assert_ne!(first.path(), second.path());
        assert!(!second.path().join("sunshine_state.json").exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(first.path())
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o077,
                0
            );
        }
        drop(first);
        assert!(!state.exists());
        assert_eq!(std::fs::read(old).unwrap(), b"legacy");
    }

    fn legacy_fixture(dir: &std::path::Path) -> ManagedSunshine {
        ManagedSunshine {
            session_id: "fixture".into(),
            generation: 0,
            ports: SunshinePorts::from_base(SUNSHINE_BASE_SLOTS[0]).unwrap(),
            user: String::new(),
            pass: String::new(),
            clipboard_token: String::new(),
            child: None,
            tunnel: None,
            clipboard_server: None,
            host_viewer_tunnel: None,
            _state_dir: legacy_session_dir(dir).unwrap(),
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shutdown_stops_the_appimage_wrapper_and_the_server_it_started() {
        use tokio::io::{AsyncBufReadExt, BufReader};
        let root = tempfile::tempdir().unwrap();
        let mut running = legacy_fixture(root.path());
        let mut cmd = create_tokio_command("/bin/sh");
        cmd.current_dir(root.path())
            .args(["-c", "sleep 10 & echo ready; wait"])
            .stdout(std::process::Stdio::piped());
        let mut child = ProcessTreeChild::spawn(&mut cmd).await.unwrap();
        let mut output = BufReader::new(child.take_stdout().unwrap()).lines();
        running.child = Some(child);
        assert_eq!(output.next_line().await.unwrap().as_deref(), Some("ready"));
        running.shutdown().await;
        // The wrapper and descendant both hold the write end of stdout.
        assert!(
            tokio::time::timeout(Duration::from_secs(2), output.next_line())
                .await
                .unwrap()
                .unwrap()
                .is_none()
        );
    }

    #[tokio::test]
    async fn legacy_pairing_is_bound_to_one_authorized_unlocked_session() {
        let dir = tempfile::tempdir().unwrap();
        let locked = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let allowed = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let host = fixture(allowed.clone(), locked.clone(), dir.path().into());
        *host.sunshine.lock().await = Some(legacy_fixture(dir.path()));
        assert!(host.pairing_target("fixture").await.is_ok());
        assert_eq!(
            host.pairing_target("previous").await.unwrap_err(),
            "unknown_session"
        );
        locked.store(true, Ordering::Release);
        assert_eq!(
            host.pairing_target("fixture").await.unwrap_err(),
            "unlock_not_confirmed"
        );
        locked.store(false, Ordering::Release);
        allowed.store(false, Ordering::Release);
        assert_eq!(
            host.pairing_target("fixture").await.unwrap_err(),
            "remote_control_disabled"
        );
        host.revoked.fetch_add(1, Ordering::AcqRel);
        allowed.store(true, Ordering::Release);
        assert_eq!(
            host.pairing_target("fixture").await.unwrap_err(),
            "remote_control_disabled"
        );
    }

    #[tokio::test]
    async fn host_refuses_open_when_remote_control_is_disabled() {
        let mgr = Arc::new(RemoteDesktopHostManager::new());
        let err = mgr
            .open_session(RemoteDesktopOpenRequest::default(), false, None)
            .await
            .unwrap_err();
        assert!(err.contains("remote_control_disabled"), "got: {err}");
    }

    fn fixture(
        allowed: Arc<std::sync::atomic::AtomicBool>,
        locked: Arc<std::sync::atomic::AtomicBool>,
        path: PathBuf,
    ) -> Arc<RemoteDesktopHostManager> {
        let mut unlock = RemoteUnlockManager::with_dir(path);
        unlock.screen_override = Some(Arc::new(move || {
            if locked.load(Ordering::Acquire) {
                crate::unlock::ScreenState::Locked
            } else {
                crate::unlock::ScreenState::Available
            }
        }));
        fixture_with_unlock(allowed, unlock)
    }

    fn fixture_with_unlock(
        allowed: Arc<std::sync::atomic::AtomicBool>,
        unlock: RemoteUnlockManager,
    ) -> Arc<RemoteDesktopHostManager> {
        let mut host = RemoteDesktopHostManager::with_permission_check(move || {
            allowed.load(Ordering::Acquire)
        });
        host.unlock = Arc::new(unlock);
        let id = "fixture".to_owned();
        host.sessions.lock().unwrap().insert(
            id.clone(),
            ActiveSession {
                info: RemoteDesktopHostSessionInfo {
                    session_id: id,
                    ..Default::default()
                },
                controller_device_id: None,
                stream: None,
                clipboard: ClipboardAccess::new(true),
            },
        );
        Arc::new(host)
    }

    fn control(control: RemoteDesktopControlAction) -> RemoteDesktopControlRequest {
        RemoteDesktopControlRequest {
            session_id: "fixture".into(),
            control,
        }
    }

    /// Run only in an isolated Linux VM from the disposable deskfixture user's
    /// active X11 session with xfce4-screensaver running. This locks that desktop.
    /// Pipe the temporary password on stdin, never pass it in argv or the environment.
    /// OPENBITFUN_RD_LOCK_TEST=disposable-vm cargo test -p openbitfun-remote-desktop
    ///     --features host,viewer --lib xfce_vm_relock -- --ignored --nocapture
    #[cfg(target_os = "linux")]
    #[tokio::test]
    #[ignore = "locks an explicitly opted-in disposable Xfce VM and verifies PAM/logind unlock"]
    async fn xfce_vm_relock_stops_remote_access_and_requires_fresh_authorization() {
        use openbitfun_product_domains::remote_desktop::{
            RemoteDesktopFileAction, RemoteDesktopSetUnlockRequest,
        };
        use std::io::IsTerminal;
        assert_eq!(
            std::env::var("OPENBITFUN_RD_LOCK_TEST").as_deref(),
            Ok("disposable-vm")
        );
        assert_eq!(std::env::var("XDG_SESSION_TYPE").as_deref(), Ok("x11"));
        assert!(create_tokio_command("/usr/bin/systemd-detect-virt")
            .args(["--vm", "--quiet"])
            .status()
            .await
            .unwrap()
            .success());
        let dir = tempfile::tempdir().unwrap();
        let host = fixture_with_unlock(
            Arc::new(true.into()),
            RemoteUnlockManager::with_dir(dir.path().into()),
        );
        let manager = host.unlock_manager();
        let status = manager.status().await;
        assert_eq!(status.username, "deskfixture");
        assert!(!status.screen_locked && status.helper_ready);
        let bus = zbus::Connection::session().await.unwrap();
        let saver = zbus::Proxy::new(
            &bus,
            "org.xfce.ScreenSaver",
            "/org/xfce/ScreenSaver",
            "org.xfce.ScreenSaver",
        )
        .await
        .unwrap();
        assert!(!saver.call::<_, _, bool>("GetActive", &()).await.unwrap());

        assert!(!std::io::stdin().is_terminal());
        let mut password = zeroize::Zeroizing::new(String::new());
        std::io::stdin().read_line(&mut password).unwrap();
        let enabled = manager
            .configure(RemoteDesktopSetUnlockRequest {
                enabled: true,
                username: Some(status.username),
                password: Some(password.trim_end_matches(['\r', '\n']).to_owned()),
            })
            .await
            .unwrap();
        drop(password);
        assert!(enabled.enabled && !enabled.screen_locked);
        host.watch_legacy("fixture".into(), 0);
        saver.call::<_, _, ()>("Lock", &()).await.unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            while !host.host_status(true).active_sessions.is_empty() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        assert!(saver.call::<_, _, bool>("GetActive", &()).await.unwrap());
        assert!(manager
            .preflight(true)
            .await
            .unwrap_err()
            .starts_with("unlock_disabled"));
        assert!(manager
            .unlock_now(false)
            .await
            .unwrap_err()
            .starts_with("remote_control_disabled"));
        for op in [
            RemoteDesktopControlAction::ClipboardCursor,
            RemoteDesktopControlAction::FileTransfer {
                transfer_id: "fixture".into(),
                request: RemoteDesktopFileAction::Offer,
            },
        ] {
            assert!(host.control_session(control(op), true, None).await.is_err());
        }
        assert!(saver.call::<_, _, bool>("GetActive", &()).await.unwrap());
        assert!(manager.unlock_now(true).await.unwrap());
        assert!(!saver.call::<_, _, bool>("GetActive", &()).await.unwrap());
        assert!(host.host_status(true).active_sessions.is_empty());
        manager.disable_and_wipe().await.unwrap();
        assert!(!manager.status().await.has_password);
    }

    #[tokio::test]
    async fn locked_host_refuses_open_before_bundle_discovery_or_transport() {
        let dir = tempfile::tempdir().unwrap();
        let host = fixture(
            Arc::new(true.into()),
            Arc::new(true.into()),
            dir.path().into(),
        );
        for glass in [true, false] {
            for view_only in [false, true] {
                let mut request = RemoteDesktopOpenRequest::default();
                request.offer_glass_link = glass;
                request.config.view_only = view_only;
                let result = host.open_session(request, true, None).await.unwrap_err();
                assert!(result.starts_with("unlock_disabled"));
            }
        }
        assert!(host.sunshine.lock().await.is_none());
    }

    #[tokio::test]
    async fn relock_blocks_clipboard_and_file_io_before_access_and_closes_the_session() {
        use openbitfun_product_domains::remote_desktop::RemoteDesktopFileAction;
        let dir = tempfile::tempdir().unwrap();
        let locked = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let host = fixture(Arc::new(true.into()), locked.clone(), dir.path().into());
        host.watch_legacy("fixture".into(), 0);
        tokio::task::yield_now().await;
        locked.store(true, Ordering::Release);
        for intent in [
            RemoteDesktopControlAction::ClipboardCursor,
            RemoteDesktopControlAction::GetClipboard { since_seq: 0 },
            RemoteDesktopControlAction::SetClipboard {
                text: None,
                image_png_base64: None,
            },
            RemoteDesktopControlAction::SetClipboardSync { enabled: true },
            RemoteDesktopControlAction::Unlock,
        ] {
            let result = host.control_session(control(intent), true, None).await;
            assert!(result.unwrap_err().starts_with("unlock_not_confirmed"));
        }
        let file = RemoteDesktopControlAction::FileTransfer {
            transfer_id: "fixture".into(),
            request: RemoteDesktopFileAction::Offer,
        };
        assert_eq!(
            host.control_session(control(file), true, None)
                .await
                .unwrap_err(),
            "transfer_locked"
        );
        assert!(host.finish_clipboard("fixture", 0, Some(12)).is_err());
        tokio::time::timeout(Duration::from_millis(800), async {
            while !host.host_status(true).active_sessions.is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn revoked_permission_terminates_idle_sessions_and_denies_pending_io() {
        let dir = tempfile::tempdir().unwrap();
        let allowed = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let host = fixture(allowed.clone(), Arc::new(false.into()), dir.path().into());
        let _other_stream_opening = host.opening.lock().await;
        host.watch_legacy("fixture".into(), 0);
        allowed.store(false, Ordering::Release);
        assert_eq!(
            host.finish_clipboard("fixture", 0, None).unwrap_err(),
            "remote_control_disabled"
        );
        tokio::time::timeout(Duration::from_millis(800), async {
            while !host.host_status(false).active_sessions.is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            host.control_session(
                control(RemoteDesktopControlAction::ClipboardCursor),
                true,
                None
            )
            .await
            .unwrap_err(),
            "remote_control_disabled"
        );
    }

    #[tokio::test]
    async fn retiring_a_session_blocks_writes_before_any_worker_shutdown() {
        let dir = tempfile::tempdir().unwrap();
        let host = fixture(
            Arc::new(true.into()),
            Arc::new(false.into()),
            dir.path().into(),
        );
        let channel = host
            .guarded_clipboard("fixture", 0, HostWrite::ClipboardChannel)
            .os_clipboard();
        let file = host
            .guarded_clipboard("fixture", 0, HostWrite::File)
            .os_clipboard();
        assert!(channel.writes_allowed());
        assert!(!file.writes_allowed()); // legacy
        {
            let mut map = host.sessions.lock().unwrap();
            let session = map.get_mut("fixture").unwrap();
            session.stream = Some(StreamHost::test_stream());
            session.clipboard.reset(false);
        }
        assert!(!channel.writes_allowed());
        assert!(file.writes_allowed()); // explicit upload with clipboard sync off
        host.sessions
            .lock()
            .unwrap()
            .get_mut("fixture")
            .unwrap()
            .clipboard
            .reset(true);
        assert!(channel.writes_allowed());
        let session = host.sessions.lock().unwrap().remove("fixture").unwrap();
        // Keep all workers alive. Neither a pending clipboard write nor a
        // post-fsync rename can still rely on the old channel.
        assert!(!channel.writes_allowed());
        assert!(!file.writes_allowed());
        host.sessions
            .lock()
            .unwrap()
            .insert("fixture".into(), session);
        host.revoked.fetch_add(1, Ordering::AcqRel);
        assert!(!channel.writes_allowed());
        assert!(!file.writes_allowed());
    }

    #[tokio::test]
    async fn pending_controller_writes_expire_on_lock_revocation_reattach_and_close() {
        let dir = tempfile::tempdir().unwrap();
        let allowed = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let locked = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let host = fixture(allowed.clone(), locked.clone(), dir.path().into());
        let pending = |rev| host.guarded_clipboard("fixture", 0, HostWrite::ClipboardCommand(rev));
        let previous = pending(0);
        assert!(previous.os_clipboard().writes_allowed());
        locked.store(true, Ordering::Release);
        assert!(!previous.os_clipboard().writes_allowed());
        locked.store(false, Ordering::Release);
        allowed.store(false, Ordering::Release);
        assert!(!previous.os_clipboard().writes_allowed());
        allowed.store(true, Ordering::Release);
        host.sessions
            .lock()
            .unwrap()
            .get_mut("fixture")
            .unwrap()
            .clipboard
            .reset(true);
        assert!(!previous.os_clipboard().writes_allowed());
        let fresh = pending(1);
        assert!(fresh.os_clipboard().writes_allowed());
        host.close_all(true).await;
        assert!(!fresh.os_clipboard().writes_allowed());
    }

    #[tokio::test]
    async fn clipboard_cursor_never_rewinds_or_survives_a_sync_toggle() {
        let dir = tempfile::tempdir().unwrap();
        let host = fixture(
            Arc::new(true.into()),
            Arc::new(false.into()),
            dir.path().into(),
        );
        let cursor = |since| {
            host.sessions.lock().unwrap()["fixture"]
                .clipboard
                .cursor(since)
        };
        assert_eq!(cursor(0), u64::MAX);
        host.finish_clipboard("fixture", 0, Some(35)).unwrap();
        assert_eq!(cursor(0), 35);
        assert_eq!(cursor(37), 37);
        for enabled in [false, true] {
            let intent = RemoteDesktopControlAction::SetClipboardSync { enabled };
            host.control_session(control(intent), true, None)
                .await
                .unwrap();
            assert!(host.finish_clipboard("fixture", 0, Some(38)).is_err());
            assert_eq!(cursor(0), u64::MAX);
        }
        host.finish_clipboard("fixture", 2, Some(50)).unwrap();
        assert_eq!(cursor(0), 50);
        host.close_all(true).await;
        assert!(host.finish_clipboard("fixture", 2, None).is_err());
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

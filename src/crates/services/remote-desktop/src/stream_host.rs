//! Supervise the version-matched, unprivileged media process. Only the parent can
//! open Link endpoints, read the local unlock vault or access file/clipboard IO.

use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use openbitfun_link::Link;
use openbitfun_product_domains::remote_desktop::{
    RemoteDesktopCodec, RemoteDesktopControlResponse, RemoteDesktopDisplayInfo,
    RemoteDesktopLocalSetupStatus as SetupStatus, RemoteDesktopOpenRequest, RemoteDesktopRouteTier,
    RemoteDesktopSetupAction as SetupAction, RemoteDesktopStats, RemoteDesktopTransportMode,
};
use openbitfun_rd_stream::{Display, Event, Probe, Start, Telemetry, PROTOCOL};
use openbitfun_services_core::process_manager::create_tokio_command;
use rand::RngCore;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout};
use tokio::sync::oneshot;
use tokio::time::timeout;

use crate::binaries::StreamBundle;
use crate::clipboard::OsClipboard;
use crate::clipboard_channel::HostClipboardServer;
use crate::tunnel::HostViewerTcpTunnel;

const START_LIMIT: Duration = Duration::from_secs(8);
pub(crate) type PermissionCheck = Arc<dyn Fn() -> bool + Send + Sync>;

fn secret() -> String {
    let mut token = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut token);
    token.iter().map(|b| format!("{b:02x}")).collect()
}

#[derive(Default)]
struct Snapshot {
    stats: Telemetry,
    displays: Vec<RemoteDesktopDisplayInfo>,
    active: Option<RemoteDesktopDisplayInfo>,
    error: Option<String>,
    attached: bool,
    attachment: u64,
}

fn describe(d: Display) -> RemoteDesktopDisplayInfo {
    RemoteDesktopDisplayInfo {
        id: d.id.to_string(),
        name: format!("{} × {}", d.width, d.height),
        width: d.width,
        height: d.height,
        scale_factor: d.scale,
        is_primary: d.primary,
        origin_x: d.x,
        origin_y: d.y,
        ..Default::default()
    }
}

impl Snapshot {
    fn update(&mut self, event: Event) {
        match event {
            Event::Layout { active, displays } => {
                self.active = displays
                    .iter()
                    .find(|d| d.id == active)
                    .cloned()
                    .map(describe);
                self.displays = displays.into_iter().map(describe).collect();
                if !self.attached {
                    self.attachment = self.attachment.wrapping_add(1);
                }
                self.attached = true;
                self.error = None;
            }
            Event::Stats { stats } => self.stats = stats,
            Event::Error { code } => self.error = Some(code),
            Event::Detached => {
                self.attached = false;
                self.stats = Telemetry::default();
            }
            Event::Ready { .. } => {}
        }
    }

    fn response(
        &self,
        route_tier: RemoteDesktopRouteTier,
        locked: bool,
    ) -> RemoteDesktopControlResponse {
        let s = &self.stats;
        RemoteDesktopControlResponse {
            ok: true,
            active_display: self.active.clone(),
            displays: Some(self.displays.clone()),
            notice: self
                .error
                .clone()
                .or_else(|| (!self.attached).then(|| "waiting_for_viewer".into())),
            stats: Some(RemoteDesktopStats {
                codec: match s.codec.as_str() {
                    "hevc" => RemoteDesktopCodec::Hevc,
                    "jpeg" => RemoteDesktopCodec::Jpeg,
                    _ => RemoteDesktopCodec::H264,
                },
                route_tier,
                transport_mode: RemoteDesktopTransportMode::GlassLink,
                secure_desktop_active: locked,
                fps: s.fps,
                bitrate_kbps: s.bitrate_kbps,
                target_kbps: s.target_kbps,
                rtt_ms: s.rtt_ms,
                width: s.width,
                height: s.height,
                hardware_encoder: (s.frames_encoded > 0).then_some(s.hardware_encoder),
                encode_ms: s.encode_ms,
                decode_ms: s.decode_ms,
                frames_encoded: s.frames_encoded,
                frames_presented: s.frames_presented,
                frames_dropped: s.frames_dropped,
                audio_enabled: s.audio,
                ..Default::default()
            }),
            ..Default::default()
        }
    }
}

pub(crate) async fn probe(bundle: &StreamBundle) -> Result<Probe, String> {
    run_probe(bundle, SetupAction::Check).await
}

/// Local device settings are the sole caller allowed to request access.
/// Probe the installed capture process itself, not the desktop supervisor.
pub async fn local_setup(allowed: bool, action: SetupAction) -> Result<SetupStatus, String> {
    if !allowed {
        return Err("remote_control_disabled".into());
    }
    let bundle = crate::binaries::find_stream_bundle().ok_or("stream_not_installed")?;
    let result = run_probe(&bundle, action).await?;
    setup_status(&result, cfg!(target_os = "macos"))
}

pub(crate) fn permission_reason(p: &Probe) -> Option<&'static str> {
    // The Wayland portal asks at attachment time. Neither grant can be
    // inferred from the idle X11 permission probes before that dialogue.
    match (p.portal, p.screen, p.input) {
        (true, _, _) => Some("screen_share_consent"),
        (_, false, _) => Some("screen_recording_required"),
        (_, _, false) => Some("input_permission_required"),
        _ => None,
    }
}

fn setup_status(p: &Probe, macos: bool) -> Result<SetupStatus, String> {
    match (macos, p.screen, p.input, p.portal) {
        (true, false, _, _) => Ok(SetupStatus::NeedsScreen),
        (true, true, false, _) => Ok(SetupStatus::NeedsInput),
        (false, _, _, true) => Ok(SetupStatus::PortalConsent),
        (false, false, _, _) => Err("linux_headless_no_display".into()),
        (false, true, false, _) => Err("input_unavailable".into()),
        _ => Ok(SetupStatus::Ready),
    }
}

// Only classify a dynamic loader failure. Driver diagnostics can also
// mention PipeWire on a working system. Never send stderr to a controller.
fn probe_failure(exit_code: Option<i32>, stderr: &[u8]) -> &'static str {
    if exit_code == Some(127) && String::from_utf8_lossy(stderr).contains("libpipewire-0.3.so") {
        "stream_pipewire_missing"
    } else {
        "stream_probe_failed"
    }
}

async fn run_probe(bundle: &StreamBundle, action: SetupAction) -> Result<Probe, String> {
    let (flag, budget) = match action {
        SetupAction::Check => ("--probe", 4),
        SetupAction::RequestScreen if cfg!(target_os = "macos") => ("--request-screen", 120),
        SetupAction::RequestInput if cfg!(target_os = "macos") => ("--request-input", 30),
        _ => return Err("permission_request_unsupported".into()),
    };
    let mut command = create_tokio_command(&bundle.executable);
    command
        .arg(flag)
        .stdin(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let out = timeout(Duration::from_secs(budget), command.output())
        .await
        .map_err(|_| "stream_probe_timeout")?
        .map_err(|_| "stream_start_failed")?;
    let result: Probe = serde_json::from_slice(&out.stdout)
        .map_err(|_| probe_failure(out.status.code(), &out.stderr))?;
    if !out.status.success() || result.protocol != PROTOCOL {
        return Err("unsupported_protocol".into());
    }
    Ok(result)
}

/// These guards are dropped together when the owner revokes access, the process
/// exits or the viewer closes. Dropping the stop sender also handles runtime exit.
pub(crate) struct StreamHost {
    pub(crate) port: u16,
    pub(crate) view_only: bool,
    pub(crate) clipboard_enabled: bool,
    clipboard: Option<HostClipboardServer>,
    files: Option<crate::transfer_host::SessionFiles>,
    tunnel: HostViewerTcpTunnel,
    status: Arc<Mutex<Snapshot>>,
    stop: oneshot::Sender<()>,
    done: oneshot::Receiver<()>,
}

pub(crate) struct Launch {
    pub(crate) host: StreamHost,
    pub(crate) watcher: Watcher,
    pub(crate) path: String,
    pub(crate) clipboard_token: Option<String>,
    pub(crate) codec: RemoteDesktopCodec,
}

pub(crate) struct Watcher {
    child: Child,
    input: ChildStdin,
    output: Lines<BufReader<ChildStdout>>,
    status: Arc<Mutex<Snapshot>>,
    stop: oneshot::Receiver<()>,
    done: oneshot::Sender<()>,
}

fn authorization_ended(code: &str) -> bool {
    matches!(
        code,
        "screen_recording_required"
            | "input_permission_required"
            | "screen_share_denied"
            | "screen_share_timeout"
    )
}

impl Watcher {
    pub(crate) async fn run(
        mut self,
        expired: impl std::future::Future<Output = bool>,
        attachment_changed: impl Fn(),
        finished: impl FnOnce(bool),
    ) {
        // Keep the authorization future alive across media events. Otherwise
        // constant telemetry can starve a slower asynchronous lock-state probe.
        tokio::pin!(expired);
        let mut allowed = true;
        loop {
            tokio::select! {
                biased;
                _ = &mut self.stop => break,
                remote_control_allowed = &mut expired => {
                    allowed = remote_control_allowed;
                    break;
                }
                event = next_event(&mut self.output) => {
                    let Ok(event) = event else { break };
                    // Permission loss is terminal even if process teardown is
                    // still releasing mouse buttons or native capture buffers.
                    if matches!(&event, Event::Error { code } if authorization_ended(code)) {
                        break;
                    }
                    let changed = if let Ok(mut state) = self.status.lock() {
                        let before = state.attached;
                        state.update(event);
                        before != state.attached
                    } else { break };
                    if changed { attachment_changed(); }
                }
            }
        }
        // Release the Link listeners before waiting for the child. Closing stdin
        // gives the input thread a chance to release all depressed keys first.
        finished(allowed);
        drop(self.input);
        if timeout(Duration::from_secs(2), self.child.wait())
            .await
            .is_err()
        {
            let _ = self.child.kill().await;
        }
        let _ = self.done.send(());
    }
}

async fn next_event(output: &mut Lines<BufReader<ChildStdout>>) -> Result<Event, String> {
    let line = output
        .next_line()
        .await
        .map_err(|_| "stream_pipe_failed")?
        .ok_or("stream_process_exited")?;
    serde_json::from_str(&line).map_err(|_| "invalid_stream_event".into())
}

fn authorize_transfer(view_only: bool, attached: bool, release: bool) -> Result<(), String> {
    if view_only {
        return Err("view_only".into());
    }
    if !attached && !release {
        return Err("waiting_for_viewer".into());
    }
    Ok(())
}

impl StreamHost {
    pub(crate) async fn launch(
        bundle: StreamBundle,
        request: &RemoteDesktopOpenRequest,
        link: Arc<Link>,
        port: u16,
        os: OsClipboard,
    ) -> Result<Launch, String> {
        let config = &request.config;
        let display_id = config
            .display_id
            .as_deref()
            .filter(|v| !v.is_empty())
            .map(str::parse)
            .transpose()
            .map_err(|_| "display_unavailable")?;
        let start = Start {
            protocol: PROTOCOL,
            token: secret(),
            viewer_dir: bundle.viewer.clone(),
            display_id,
            max_width: config.max_width,
            max_height: config.max_height,
            fps: config.target_fps,
            bitrate_kbps: config.bitrate_kbps,
            prefer_hevc: config.codec == RemoteDesktopCodec::Hevc,
            audio: config.enable_audio,
            view_only: config.view_only,
            swap_cmd_ctrl: config.swap_cmd_ctrl,
        };
        let mut child = create_tokio_command(&bundle.executable)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|_| "stream_start_failed")?;
        let mut input = child.stdin.take().ok_or("stream_pipe_failed")?;
        let mut output = BufReader::new(child.stdout.take().ok_or("stream_pipe_failed")?).lines();
        let mut payload = serde_json::to_vec(&start).map_err(|_| "stream_init_failed")?;
        payload.push(b'\n');
        let ready = timeout(START_LIMIT, async {
            input
                .write_all(&payload)
                .await
                .map_err(|_| "stream_pipe_failed")?;
            next_event(&mut output).await
        })
        .await
        .map_err(|_| "stream_start_timeout")?;
        let ready = match ready {
            // A missing shared library can close either pipe first. Run the
            // short, noninteractive probe only after a broken startup so the
            // live media process never needs a stderr reader.
            #[cfg(target_os = "linux")]
            Err(code)
                if matches!(
                    code.as_str(),
                    "stream_pipe_failed" | "stream_process_exited"
                ) =>
            {
                drop(child);
                return Err(match probe(&bundle).await {
                    Err(detail) if detail == "stream_pipewire_missing" => detail,
                    _ => code,
                });
            }
            other => other?,
        };
        let (local_port, hevc) = match ready {
            Event::Ready {
                protocol: PROTOCOL,
                port,
                input,
                hevc,
            } if port != 0 && (input || start.view_only) => (port, hevc),
            Event::Error { code } => return Err(code),
            _ => return Err("unsupported_protocol".into()),
        };
        let tunnel = HostViewerTcpTunnel::start(link.clone(), port, local_port).await?;
        // A phone uses OBP clipboard intents. It must never be able to start the
        // desktop's background file synchronizer by acquiring an unused port.
        let clipboard_enabled = !start.view_only && config.enable_clipboard;

        let (clipboard, clipboard_token) = if start.view_only || request.host_viewer {
            (None, None)
        } else {
            let key = secret();
            let server = HostClipboardServer::start(link, port + 1, key.clone(), os, false).await?;
            (Some(server), Some(key))
        };
        let (stop, stopped) = oneshot::channel();
        let (done, finished) = oneshot::channel();
        let status = Arc::new(Mutex::new(Snapshot::default()));
        Ok(Launch {
            host: Self {
                port,
                clipboard,
                files: None,
                clipboard_enabled,
                view_only: start.view_only,
                tunnel,
                status: status.clone(),
                stop,
                done: finished,
            },
            watcher: Watcher {
                child,
                input,
                output,
                status,
                stop: stopped,
                done,
            },
            path: format!("/#{}", start.token),
            clipboard_token,
            codec: if hevc && start.prefer_hevc {
                RemoteDesktopCodec::Hevc
            } else {
                RemoteDesktopCodec::H264
            },
        })
    }

    pub(crate) async fn init_files(&mut self, os: OsClipboard) {
        if !self.view_only {
            self.files = Some(crate::transfer_host::SessionFiles::new(os).await);
        }
    }

    pub(crate) fn attached(&self) -> bool {
        self.attachment().is_some()
    }

    /// A reconnect reuses the stream ID. Intent from a previous socket
    /// must not carry across a detach, even if it redials immediately.
    pub(crate) fn attachment(&self) -> Option<u64> {
        let state = self.status.lock().ok()?;
        state.attached.then_some(state.attachment)
    }

    pub(crate) fn file_request(
        &self,
        release: bool,
    ) -> Result<crate::transfer_host::FileRequest, String> {
        authorize_transfer(self.view_only, self.attached(), release)?;
        self.files
            .as_ref()
            .map(|files| files.request())
            .ok_or_else(|| "transfer_unavailable".into())
    }

    pub(crate) fn set_clipboard(&mut self, enabled: bool) {
        self.clipboard_enabled = enabled;
        self.sync_clipboard();
    }

    pub(crate) fn attachment_changed(&self) {
        if let Some(files) = &self.files {
            files.attachment_changed(self.attached());
        }
        self.sync_clipboard();
    }

    fn sync_clipboard(&self) {
        if let Some(channel) = &self.clipboard {
            channel.set_enabled(self.clipboard_enabled && self.attached());
        }
    }

    pub(crate) fn stats(
        &self,
        route: RemoteDesktopRouteTier,
        locked: bool,
    ) -> Result<RemoteDesktopControlResponse, String> {
        Ok(self
            .status
            .lock()
            .map_err(|_| "stream_status_unavailable")?
            .response(route, locked))
    }

    pub(crate) async fn shutdown(self) {
        if let Some(channel) = &self.clipboard {
            channel.set_enabled(false);
        }
        drop(self.files);
        let _ = self.stop.send(());
        self.tunnel.shutdown().await;
        if let Some(channel) = self.clipboard {
            channel.shutdown().await;
        }
        let _ = timeout(Duration::from_secs(3), self.done).await;
    }
}

#[cfg(test)]
impl StreamHost {
    pub(crate) fn test_stream() -> Self {
        Self {
            port: 0,
            view_only: false,
            clipboard_enabled: false,
            clipboard: None,
            files: None,
            tunnel: HostViewerTcpTunnel::test_tunnel(),
            status: Arc::new(Mutex::new(Snapshot {
                attached: true,
                ..Default::default()
            })),
            stop: oneshot::channel().0,
            done: oneshot::channel().1,
        }
    }

    pub(crate) fn simulate_detach(&self, redial: bool) {
        let mut state = self.status.lock().unwrap();
        state.update(Event::Detached);
        if redial {
            state.update(Event::Layout {
                active: 1,
                displays: vec![],
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loader_diagnostics_stay_local_and_only_missing_pipewire_is_actionable() {
        let detail =
            b"local/path: error while loading shared libraries: libpipewire-0.3.so.0: unavailable";
        assert_eq!(probe_failure(Some(127), detail), "stream_pipewire_missing");
        assert_eq!(probe_failure(Some(1), detail), "stream_probe_failed");
        assert_eq!(
            probe_failure(Some(127), b"missing libother"),
            "stream_probe_failed"
        );
    }

    #[tokio::test]
    async fn disabled_host_never_launches_setup_and_probe_states_are_actionable() {
        for action in [
            SetupAction::Check,
            SetupAction::RequestInput,
            SetupAction::RequestScreen,
        ] {
            assert_eq!(
                local_setup(false, action).await.unwrap_err(),
                "remote_control_disabled"
            );
        }
        let mut p = Probe {
            protocol: PROTOCOL,
            screen: false,
            input: false,
            portal: false,
            hevc: false,
        };
        assert_eq!(setup_status(&p, true), Ok(SetupStatus::NeedsScreen));
        assert_eq!(
            setup_status(&p, false).unwrap_err(),
            "linux_headless_no_display"
        );
        assert_eq!(permission_reason(&p), Some("screen_recording_required"));
        p.portal = true;
        assert_eq!(permission_reason(&p), Some("screen_share_consent"));
        assert_eq!(setup_status(&p, false), Ok(SetupStatus::PortalConsent));
        p.portal = false;
        p.screen = true;
        assert_eq!(permission_reason(&p), Some("input_permission_required"));
        assert_eq!(setup_status(&p, true), Ok(SetupStatus::NeedsInput));
        assert_eq!(setup_status(&p, false).unwrap_err(), "input_unavailable");
        p.input = true;
        assert_eq!(permission_reason(&p), None);
        assert_eq!(setup_status(&p, true), Ok(SetupStatus::Ready));
        assert_eq!(setup_status(&p, false), Ok(SetupStatus::Ready));
    }

    #[test]
    fn refused_or_expired_consent_cannot_keep_the_host_open_for_reconnect() {
        for code in [
            "screen_recording_required",
            "input_permission_required",
            "screen_share_denied",
            "screen_share_timeout",
        ] {
            assert!(authorization_ended(code), "{code}");
        }
        for code in ["viewer_disconnected", "send_timeout", "display_unavailable"] {
            assert!(!authorization_ended(code), "{code}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn revocation_stops_an_idle_process_without_a_media_event() {
        let tmp = tempfile::tempdir().unwrap();
        let mut child = create_tokio_command("/bin/cat")
            .current_dir(tmp.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let input = child.stdin.take().unwrap();
        let output = BufReader::new(child.stdout.take().unwrap()).lines();
        let (_stop, stop) = oneshot::channel();
        let (done, finished) = oneshot::channel();
        let watcher = Watcher {
            child,
            input,
            output,
            status: Arc::new(Mutex::new(Snapshot::default())),
            stop,
            done,
        };
        let mut allowed = true;
        let revoked = async {
            tokio::time::sleep(Duration::from_millis(20)).await;
            false
        };
        timeout(
            Duration::from_secs(1),
            watcher.run(
                revoked,
                || panic!("unexpected media attachment"),
                |value| allowed = value,
            ),
        )
        .await
        .unwrap();
        finished.await.unwrap();
        assert!(!allowed);
    }

    #[test]
    fn detached_controller_can_only_release_an_existing_transfer() {
        assert!(authorize_transfer(false, false, true).is_ok());
        assert_eq!(
            authorize_transfer(false, false, false).unwrap_err(),
            "waiting_for_viewer"
        );
        for release in [false, true] {
            assert!(authorize_transfer(false, true, release).is_ok());
            for attached in [false, true] {
                assert_eq!(
                    authorize_transfer(true, attached, release).unwrap_err(),
                    "view_only"
                );
            }
        }
    }

    #[test]
    fn a_disconnected_transport_does_not_report_old_frames_as_live() {
        let mut state = Snapshot::default();
        state.update(Event::Layout {
            active: 7,
            displays: vec![Display {
                id: 7,
                width: 800,
                x: -800,
                ..Default::default()
            }],
        });
        state.update(Event::Stats {
            stats: Telemetry {
                codec: "jpeg".into(),
                frames_encoded: 9,
                frames_presented: 8,
                ..Default::default()
            },
        });
        let active = state.response(RemoteDesktopRouteTier::RelayedPeer, true);
        assert_eq!(active.active_display.unwrap().origin_x, -800);
        let stats = active.stats.unwrap();
        assert!(stats.secure_desktop_active);
        assert_eq!(stats.codec, RemoteDesktopCodec::Jpeg);
        assert_eq!(stats.frames_presented, 8);
        state.update(Event::Detached);
        let detached = state.response(RemoteDesktopRouteTier::Unknown, false);
        assert_eq!(detached.stats.unwrap().frames_presented, 0);
        assert_eq!(detached.notice.as_deref(), Some("waiting_for_viewer"));
    }
}

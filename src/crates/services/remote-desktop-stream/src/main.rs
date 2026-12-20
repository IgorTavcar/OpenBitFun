//! A single interactive-user media session. No service installation, listener on the LAN,
//! OS authentication, file access API, or account store. The supervisor owns the lifetime.
mod adaptive;
mod capture;
mod input;
mod session;
mod viewer;

use std::io::{BufRead, Write};
use std::net::Ipv4Addr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{ensure, Context, Result};
use axum::serve::ListenerExt;
use openbitfun_rd_stream::{Event, Start, PROTOCOL, TOKEN_LEN};
use tokio::sync::{watch, OnceCell, Semaphore};

struct Host {
    start: Start,
    viewer: viewer::Assets,
    // The first authenticated connection initializes native APIs. Re-attachments reuse them.
    capture: OnceCell<Arc<capture::Desktop>>,
    viewer_slot: Semaphore,
    handshakes: Arc<Semaphore>,
    stop: watch::Sender<bool>,
    detached: watch::Sender<Option<Instant>>,
}

fn emit(event: &Event) {
    let mut stdout = std::io::stdout().lock();
    if serde_json::to_writer(&mut stdout, event).is_ok() {
        let _ = stdout.write_all(b"\n");
        let _ = stdout.flush();
    }
}

fn main() {
    if let Err(e) = run() {
        // Never echo the request, credentials or a decoder payload.
        let code = e
            .downcast_ref::<StartupError>()
            .map(|e| e.0)
            .unwrap_or("stream_start_failed");
        emit(&Event::Error { code: code.into() });
        std::process::exit(1);
    }
}

#[derive(Debug)]
struct StartupError(&'static str);
impl std::fmt::Display for StartupError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for StartupError {}

fn run() -> Result<()> {
    let mode = std::env::args_os().nth(1);
    let probe = match mode.as_deref().and_then(std::ffi::OsStr::to_str) {
        Some("--probe") => true,
        #[cfg(target_os = "macos")]
        Some("--request-screen") => {
            glass_media::platform::permissions::request_screen_recording();
            true
        }
        #[cfg(target_os = "macos")]
        Some("--request-input") => {
            glass_media::platform::permissions::request_accessibility();
            true
        }
        _ => false,
    };
    if probe {
        #[cfg(target_os = "macos")]
        let (screen, portal) = (
            glass_media::platform::permissions::has_screen_recording(),
            false,
        );
        #[cfg(target_os = "linux")]
        let (screen, portal) = (glass_media::platform::is_x11(), wayland_display_set());
        #[cfg(windows)]
        let (screen, portal) = (true, false);
        serde_json::to_writer(
            std::io::stdout().lock(),
            &openbitfun_rd_stream::Probe {
                protocol: PROTOCOL,
                input: glass_media::input::has_accessibility(),
                screen,
                portal,
                hevc: capture::hevc_available(),
            },
        )?;
        return Ok(());
    }
    let mut line = String::new();
    use std::io::Read;
    std::io::stdin()
        .lock()
        .take(16 * 1024)
        .read_line(&mut line)?;
    ensure!(line.ends_with('\n'));
    let start: Start = serde_json::from_str(&line)?;
    drop(line);
    ensure!(start.protocol == PROTOCOL && start.token.len() == TOKEN_LEN);
    ensure!(start.token.bytes().all(|b| b.is_ascii_hexdigit()));
    let viewer = viewer::Assets::load(&start.viewer_dir)
        .map_err(|_| StartupError("stream_viewer_missing"))?;
    let (stop, _) = watch::channel(false);
    let (detached, _) = watch::channel(Some(Instant::now()));
    let host = Arc::new(Host {
        start,
        viewer,
        capture: OnceCell::new(),
        viewer_slot: Semaphore::new(1),
        handshakes: Arc::new(Semaphore::new(8)),
        stop: stop.clone(),
        detached,
    });
    // A pipe closes even on parent crashes. Avoid tokio::io::stdin, whose blocked read
    // would keep the runtime alive when the viewer exits first.
    std::thread::Builder::new()
        .name("rd-parent".into())
        .spawn(move || {
            let _ = std::io::stdin().read(&mut [0]);
            stop.send_replace(true);
        })?;
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;
    let result = rt.block_on(serve(host));
    rt.shutdown_timeout(Duration::from_millis(400));
    result
}

fn denied(view_only: bool, recording: bool, input: bool) -> Option<&'static str> {
    if !recording {
        Some("screen_recording_required")
    } else if !view_only && !input {
        Some("input_permission_required")
    } else {
        None
    }
}

/// The OS permission belongs to this executable. Checking it from the
/// supervisor would inspect the wrong identity on macOS. Never prompt here.
async fn permission_revoked(view_only: bool) -> &'static str {
    #[cfg(windows)]
    {
        // WTS and input desktop transitions are monitored by the host.
        let _ = view_only;
        std::future::pending().await
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        #[cfg(target_os = "linux")]
        if glass_media::platform::is_x11() {
            // X11 has no portal grant. The host watches this logind session.
            return std::future::pending().await;
        }
        #[cfg(target_os = "macos")]
        let mut next_layout = std::time::Instant::now() + Duration::from_secs(1);
        loop {
            #[cfg(target_os = "linux")]
            let recording = {
                tokio::time::sleep(Duration::from_millis(100)).await;
                !glass_media::platform::permissions::screen_cast_ended()
            };
            #[cfg(target_os = "macos")]
            let recording = {
                tokio::time::sleep(Duration::from_millis(500)).await;
                if !view_only && std::time::Instant::now() >= next_layout {
                    glass_media::input::refresh_shortcut_keys();
                    next_layout = std::time::Instant::now() + Duration::from_secs(1);
                }
                glass_media::platform::permissions::has_screen_recording()
            };
            if let Some(code) = denied(
                view_only,
                recording,
                view_only || glass_media::input::has_accessibility(),
            ) {
                return code;
            }
        }
    }
}

#[cfg(target_os = "linux")]
fn wayland_display_set() -> bool {
    std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty())
}

async fn serve(host: Arc<Host>) -> Result<()> {
    let mut stop = host.stop.subscribe();
    #[cfg(target_os = "linux")]
    if !glass_media::platform::is_x11() && !wayland_display_set() {
        return Err(StartupError("linux_headless_no_display").into());
    }
    // A view-only Wayland share never requests portal input devices.
    let input = (!cfg!(target_os = "linux") || !host.start.view_only)
        && glass_media::input::has_accessibility();
    #[cfg(target_os = "macos")]
    let recording = glass_media::platform::permissions::has_screen_recording();
    #[cfg(not(target_os = "macos"))]
    let recording = true;
    if let Some(reason) = denied(host.start.view_only, recording, input) {
        return Err(StartupError(reason).into());
    }
    // TIS input-source APIs must stay on the main thread. This future
    // runs directly under main's block_on, as does permission_revoked.
    #[cfg(target_os = "macos")]
    if !host.start.view_only {
        glass_media::input::refresh_shortcut_keys();
    }
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let port = listener.local_addr()?.port();
    let listener = listener.tap_io(|s| {
        let _ = s.set_nodelay(true);
    });
    let router = viewer::routes(host.clone());
    emit(&Event::Ready {
        port,
        protocol: PROTOCOL,
        input,
        hevc: capture::hevc_available(),
    });
    let mut detached = host.detached.subscribe();
    let idle = async {
        // A failed controller launch or network partition cannot leave an orphan session.
        loop {
            let since = *detached.borrow_and_update();
            match since {
                Some(since) => {
                    let ttl = if host.capture.initialized() { 25 } else { 45 };
                    tokio::select! {
                        _ = tokio::time::sleep_until((since + Duration::from_secs(ttl)).into()) => break,
                        _ = detached.changed() => {}
                    }
                }
                None => {
                    let _ = detached.changed().await;
                }
            }
        }
    };
    #[cfg(target_os = "macos")]
    let layout_updates = input::refresh_shortcuts();
    #[cfg(not(target_os = "macos"))]
    let layout_updates = std::future::pending::<()>();
    tokio::select! {
        _ = layout_updates, if !host.start.view_only => {},
        _ = stop.wait_for(|v| *v) => {},
        _ = idle => {},
        code = permission_revoked(host.start.view_only) => {
            emit(&Event::Error { code: code.into() });
        }
        res = axum::serve(listener, router).into_future() => res.context("viewer listener")?,
    }
    host.stop.send_replace(true);
    #[cfg(target_os = "linux")]
    if !glass_media::platform::is_x11()
        && !glass_media::platform::permissions::has_screen_recording()
    {
        glass_media::platform::portal::cancel_pending();
    }
    // An active reader owns the input guard. Let it release keys and buttons before exit.
    let _ = tokio::time::timeout(Duration::from_millis(750), host.viewer_slot.acquire()).await;
    Ok(())
}

use std::future::IntoFuture;

#[cfg(test)]
mod permission_tests {
    use super::denied;

    #[test]
    fn revoking_recording_always_closes_and_view_only_does_not_require_input() {
        for view_only in [false, true] {
            for input in [false, true] {
                assert_eq!(
                    denied(view_only, false, input),
                    Some("screen_recording_required")
                );
            }
        }
        assert_eq!(
            denied(false, true, false),
            Some("input_permission_required")
        );
        assert_eq!(denied(true, true, false), None);
        assert_eq!(denied(false, true, true), None);
    }
}

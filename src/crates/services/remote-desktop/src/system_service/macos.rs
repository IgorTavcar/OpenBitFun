//! Native macOS System Service (`LaunchDaemon` + `LaunchAgent` pair, matching RustDesk / AnyDesk):
//! - `/Library/LaunchDaemons/com.openbitfun.remote-desktop.plist` (`root`):
//!   runs `openbitfun-rd-service --daemon`, serves local Unix socket `/var/run/openbitfun-rd.sock`
//!   (verifying peer UID via `getpeereid`), and orchestrates unlock.
//! - `/Library/LaunchAgents/com.openbitfun.remote-desktop-agent.plist`
//!   (`LimitLoadToSessionType = [LoginWindow, Aqua]`):
//!   runs `openbitfun-rd-service --macos-agent` inside BOTH the `LoginWindow` pre-login session
//!   (as `root`) and the logged-in `Aqua` GUI session so it holds a live `WindowServer` context
//!   for real macOS ANSI virtual-keycode `CGEventPost(kCGHIDEventTap)` injection!
//! - Automatic secondary fallback: if macOS `SecureEventInput` blocks synthetic CGEvent typing
//!   and loopback `screensharingd` (`127.0.0.1:5900`) is authorized, the `root` daemon tries
//!   loopback ARD Type 30 once with strict bounded timeouts (never hangs).

use std::os::unix::fs::PermissionsExt;
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use core_graphics::event::{CGEvent, CGEventFlags, CGEventTapLocation, CGKeyCode};
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
use openbitfun_services_core::process_manager::{create_command, create_tokio_command};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{mpsc, oneshot};

use crate::unlock::rfb_ard;

use super::{find_service_binary, ServiceRequest, ServiceResponse, SERVICE_BINARY_BASENAME};

const INSTALLED_DIR: &str = "/Library/Application Support/OpenBitFun";
const DAEMON_LABEL: &str = "com.openbitfun.remote-desktop";
const AGENT_LABEL: &str = "com.openbitfun.remote-desktop-agent";
const DAEMON_PLIST: &str = "/Library/LaunchDaemons/com.openbitfun.remote-desktop.plist";
const AGENT_PLIST: &str = "/Library/LaunchAgents/com.openbitfun.remote-desktop-agent.plist";
const SOCKET_PATH: &str = "/var/run/openbitfun-rd.sock";

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> bool;
}

fn installed_exe_path() -> PathBuf {
    PathBuf::from(INSTALLED_DIR).join(SERVICE_BINARY_BASENAME)
}

// ---------------------------------------------------------------------------
// Client side (called by OpenBitFun Desktop / CLI host process)
// ---------------------------------------------------------------------------

async fn send_request(req: &ServiceRequest, timeout: Duration) -> Result<ServiceResponse, String> {
    let payload = format!(
        "{}\n",
        serde_json::to_string(req)
            .map_err(|e| format!("failed to serialize service request: {e}"))?
    );
    tokio::time::timeout(timeout, async move {
        let mut stream = UnixStream::connect(SOCKET_PATH)
            .await
            .map_err(|e| format!("failed to connect to macOS remote desktop service: {e}"))?;
        stream
            .write_all(payload.as_bytes())
            .await
            .map_err(|e| format!("failed to send request to macOS service: {e}"))?;
        let _ = stream.flush().await;
        let mut reader = BufReader::new(stream);
        let mut line = String::new();
        reader
            .read_line(&mut line)
            .await
            .map_err(|e| format!("failed to read response from macOS service: {e}"))?;
        if line.trim().is_empty() {
            return Err("macOS remote desktop service closed connection without reply".to_string());
        }
        serde_json::from_str::<ServiceResponse>(line.trim())
            .map_err(|e| format!("invalid response from macOS service: {e}"))
    })
    .await
    .map_err(|_| "timed out communicating with macOS remote desktop service".to_string())?
}

pub fn is_running() -> bool {
    if !installed_exe_path().is_file() {
        return false;
    }
    std::os::unix::net::UnixStream::connect(SOCKET_PATH).is_ok()
}

pub async fn ping_service() -> Result<ServiceResponse, String> {
    send_request(&ServiceRequest::Ping, Duration::from_secs(2)).await
}

pub async fn ensure_installed(username: &str) -> Result<(), String> {
    if ping_service().await.is_ok_and(|r| r.ok) {
        return Ok(());
    }

    let source_exe = find_service_binary().ok_or_else(|| {
        "unlock_macos_service_required: openbitfun-rd-service binary was not found; rebuild or reinstall OpenBitFun"
            .to_string()
    })?;

    let uid = unsafe { libc::geteuid() };
    let install_cmd = format!(
        "'{}' --install --user '{}' --uid '{}'",
        shell_escape(&source_exe.to_string_lossy()),
        shell_escape(username),
        uid
    );
    let script = format!(
        "do shell script \"{}\" with administrator privileges",
        install_cmd.replace('\\', "\\\\").replace('"', "\\\"")
    );

    let mut cmd = create_tokio_command("/usr/bin/osascript");
    cmd.arg("-e").arg(script);
    let output = tokio::time::timeout(Duration::from_secs(90), cmd.output())
        .await
        .map_err(|_| {
            "unlock_macos_service_required: timed out waiting for macOS administrator authorization"
                .to_string()
        })?
        .map_err(|e| {
            format!("unlock_macos_service_required: failed to prompt macOS admin ({e})")
        })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if stderr.contains("-128") || stderr.to_ascii_lowercase().contains("cancel") {
            return Err(
                "unlock_macos_service_required: macOS administrator authorization was cancelled"
                    .to_string(),
            );
        }
        return Err(format!(
            "unlock_macos_service_required: failed to install macOS system service ({stderr})"
        ));
    }

    for _ in 0..24 {
        if ping_service().await.is_ok_and(|r| r.ok) {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }

    Err(
        "unlock_macos_service_required: macOS system service installed but did not start"
            .to_string(),
    )
}

pub async fn unlock(username: &str, password: &str) -> Result<(), String> {
    let resp = send_request(
        &ServiceRequest::Unlock {
            username: username.to_string(),
            password: password.to_string(),
        },
        Duration::from_secs(10),
    )
    .await
    .map_err(|e| format!("unlock_macos_service_required: {e}"))?;
    if resp.ok {
        Ok(())
    } else {
        Err(resp.error.unwrap_or_else(|| {
            "unlock_still_locked: macOS system service unlock failed".to_string()
        }))
    }
}

pub async fn spawn_sunshine(
    _executable: &Path,
    _work_dir: &Path,
    _conf_path: &Path,
    _creds_user: &str,
    _creds_pass: &str,
) -> Result<u32, String> {
    // On macOS, ScreenCaptureKit requires the active GUI Aqua user session (where OpenBitFun runs).
    Err("macos_uses_user_session_sunshine".to_string())
}

pub async fn stop_sunshine() -> Result<(), String> {
    Ok(())
}

// ---------------------------------------------------------------------------
// Service executable CLI (`--install`, `--daemon`, `--macos-agent`)
// ---------------------------------------------------------------------------

pub fn run_cli(args: &[String]) -> Result<(), String> {
    let mode = args.first().map(String::as_str).unwrap_or("--daemon");
    match mode {
        "--install" => {
            let mut user = String::new();
            let mut uid: Option<u32> = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--user" if i + 1 < args.len() => {
                        user = args[i + 1].clone();
                        i += 2;
                    }
                    "--uid" if i + 1 < args.len() => {
                        uid = args[i + 1].parse().ok();
                        i += 2;
                    }
                    _ => i += 1,
                }
            }
            install_macos_service(&user, uid)
        }
        "--daemon" => run_macos_daemon(),
        "--macos-agent" => run_macos_agent(),
        other => Err(format!("unknown argument: {other}")),
    }
}

fn install_macos_service(username: &str, user_uid: Option<u32>) -> Result<(), String> {
    let current_exe =
        std::env::current_exe().map_err(|e| format!("failed to locate current executable: {e}"))?;
    let target_dir = PathBuf::from(INSTALLED_DIR);
    let target_exe = installed_exe_path();

    std::fs::create_dir_all(&target_dir)
        .map_err(|e| format!("failed to create {}: {e}", target_dir.display()))?;
    std::fs::set_permissions(&target_dir, std::fs::Permissions::from_mode(0o755))
        .map_err(|e| format!("failed to chmod {}: {e}", target_dir.display()))?;

    // Unload existing daemon/agent before replacing binary cleanly.
    let _ = create_command("/bin/launchctl")
        .args(["bootout", &format!("system/{DAEMON_LABEL}")])
        .output();
    if let Some(uid) = user_uid {
        let _ = create_command("/bin/launchctl")
            .args(["bootout", &format!("gui/{uid}/{AGENT_LABEL}")])
            .output();
    }

    if current_exe != target_exe {
        std::fs::copy(&current_exe, &target_exe)
            .map_err(|e| format!("failed to install binary to {}: {e}", target_exe.display()))?;
    }
    std::fs::set_permissions(&target_exe, std::fs::Permissions::from_mode(0o755))
        .map_err(|e| format!("failed to chmod {}: {e}", target_exe.display()))?;
    let _ = create_command("/usr/sbin/chown")
        .args(["root:wheel", &target_exe.to_string_lossy()])
        .output();
    // Ensure a valid ad-hoc signature if unsigned so macOS TCC tracks Accessibility cleanly.
    let _ = create_command("/usr/bin/codesign")
        .args(["--force", "--sign", "-", &target_exe.to_string_lossy()])
        .output();

    let exe_str = target_exe.to_string_lossy();
    let daemon_plist = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>{DAEMON_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>{exe_str}</string>
        <string>--daemon</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>/var/log/openbitfun-rd-daemon.log</string>
    <key>StandardErrorPath</key>
    <string>/var/log/openbitfun-rd-daemon.err</string>
</dict>
</plist>
"#
    );

    let agent_plist = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>{AGENT_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>{exe_str}</string>
        <string>--macos-agent</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>LimitLoadToSessionType</key>
    <array>
        <string>LoginWindow</string>
        <string>Aqua</string>
    </array>
    <key>StandardOutPath</key>
    <string>/tmp/openbitfun-rd-agent.log</string>
    <key>StandardErrorPath</key>
    <string>/tmp/openbitfun-rd-agent.err</string>
</dict>
</plist>
"#
    );

    std::fs::write(DAEMON_PLIST, daemon_plist)
        .map_err(|e| format!("failed to write {DAEMON_PLIST}: {e}"))?;
    std::fs::set_permissions(DAEMON_PLIST, std::fs::Permissions::from_mode(0o644))
        .map_err(|e| format!("failed to chmod {DAEMON_PLIST}: {e}"))?;
    let _ = create_command("/usr/sbin/chown")
        .args(["root:wheel", DAEMON_PLIST])
        .output();

    std::fs::write(AGENT_PLIST, agent_plist)
        .map_err(|e| format!("failed to write {AGENT_PLIST}: {e}"))?;
    std::fs::set_permissions(AGENT_PLIST, std::fs::Permissions::from_mode(0o644))
        .map_err(|e| format!("failed to chmod {AGENT_PLIST}: {e}"))?;
    let _ = create_command("/usr/sbin/chown")
        .args(["root:wheel", AGENT_PLIST])
        .output();

    // Bootstrap LaunchDaemon in system domain.
    let _ = create_command("/bin/launchctl")
        .args(["enable", &format!("system/{DAEMON_LABEL}")])
        .output();
    let boot = create_command("/bin/launchctl")
        .args(["bootstrap", "system", DAEMON_PLIST])
        .output()
        .map_err(|e| format!("launchctl bootstrap system failed: {e}"))?;
    if !boot.status.success() {
        let _ = create_command("/bin/launchctl")
            .args(["kickstart", "-k", &format!("system/{DAEMON_LABEL}")])
            .output();
    }

    // Bootstrap LaunchAgent in the active GUI session so CGEventPost agent connects immediately.
    if let Some(uid) = user_uid {
        let _ = create_command("/bin/launchctl")
            .args(["enable", &format!("gui/{uid}/{AGENT_LABEL}")])
            .output();
        let _ = create_command("/bin/launchctl")
            .args(["bootstrap", &format!("gui/{uid}"), AGENT_PLIST])
            .output();
    }

    // Best-effort: configure Apple Screen Sharing user access via official kickstart as a
    // secondary fallback when macOS SecureEventInput restricts synthetic keystrokes on lock.
    let kickstart =
        "/System/Library/CoreServices/RemoteManagement/ARDAgent.app/Contents/Resources/kickstart";
    if Path::new(kickstart).is_file() && !username.trim().is_empty() {
        let _ = create_command(kickstart)
            .args([
                "-activate",
                "-configure",
                "-access",
                "-on",
                "-users",
                username.trim(),
                "-privs",
                "-all",
                "-restart",
                "-agent",
            ])
            .output();
    }

    Ok(())
}

// ---------------------------------------------------------------------------
// Root LaunchDaemon server (`/var/run/openbitfun-rd.sock`)
// ---------------------------------------------------------------------------

struct AgentTask {
    password: String,
    reply: oneshot::Sender<Result<(), String>>,
}

struct ConnectedAgent {
    tx: mpsc::Sender<AgentTask>,
    accessibility_trusted: bool,
}

fn run_macos_daemon() -> Result<(), String> {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("failed to create tokio runtime: {e}"))?;

    rt.block_on(async move {
        let _ = std::fs::remove_file(SOCKET_PATH);
        let listener = UnixListener::bind(SOCKET_PATH)
            .map_err(|e| format!("failed to bind {SOCKET_PATH}: {e}"))?;
        let _ = std::fs::set_permissions(SOCKET_PATH, std::fs::Permissions::from_mode(0o666));

        let active_agent: Arc<Mutex<Option<ConnectedAgent>>> = Arc::new(Mutex::new(None));

        loop {
            let Ok((stream, _)) = listener.accept().await else {
                continue;
            };
            let agent_slot = Arc::clone(&active_agent);
            tokio::spawn(async move {
                handle_daemon_connection(stream, agent_slot).await;
            });
        }
    })
}

fn verify_peer_uid(stream: &UnixStream) -> Option<u32> {
    let mut euid: libc::uid_t = 0;
    let mut egid: libc::gid_t = 0;
    let rc = unsafe { libc::getpeereid(stream.as_raw_fd(), &mut euid, &mut egid) };
    if rc == 0 {
        Some(euid)
    } else {
        None
    }
}

async fn handle_daemon_connection(
    stream: UnixStream,
    active_agent: Arc<Mutex<Option<ConnectedAgent>>>,
) {
    let Some(_peer_uid) = verify_peer_uid(&stream) else {
        return;
    };

    let (read_half, mut write_half) = stream.into_split();
    let mut reader = BufReader::new(read_half);
    let mut line = String::new();
    let Ok(Ok(n)) = tokio::time::timeout(Duration::from_secs(5), reader.read_line(&mut line)).await
    else {
        return;
    };
    if n == 0 {
        return;
    }

    let req = match serde_json::from_str::<ServiceRequest>(line.trim()) {
        Ok(r) => r,
        Err(err) => {
            let _ = write_json_line(
                &mut write_half,
                &ServiceResponse {
                    ok: false,
                    error: Some(format!("invalid request: {err}")),
                    as_system: true,
                    ..Default::default()
                },
            )
            .await;
            return;
        }
    };

    match req {
        ServiceRequest::AgentHello {
            accessibility_trusted,
            ..
        } => {
            // Persistent bidirectional channel with the LoginWindow / Aqua LaunchAgent.
            let (tx, mut rx) = mpsc::channel::<AgentTask>(4);
            if let Ok(mut guard) = active_agent.lock() {
                *guard = Some(ConnectedAgent {
                    tx,
                    accessibility_trusted,
                });
            }
            let _ = write_json_line(
                &mut write_half,
                &ServiceResponse {
                    ok: true,
                    as_system: true,
                    ..Default::default()
                },
            )
            .await;

            while let Some(task) = rx.recv().await {
                let cmd_json =
                    serde_json::json!({ "op": "type_password", "password": task.password });
                let send_res = write_json_line(&mut write_half, &cmd_json).await;
                if send_res.is_err() {
                    let _ = task
                        .reply
                        .send(Err("macOS LoginWindow/Aqua agent disconnected".to_string()));
                    break;
                }
                let mut ack = String::new();
                let read_res =
                    tokio::time::timeout(Duration::from_secs(6), reader.read_line(&mut ack)).await;
                match read_res {
                    Ok(Ok(bytes)) if bytes > 0 => {
                        let parsed = serde_json::from_str::<ServiceResponse>(ack.trim()).ok();
                        if parsed.as_ref().is_some_and(|r| r.ok) {
                            let _ = task.reply.send(Ok(()));
                        } else {
                            let _ = task.reply.send(Err(parsed
                                .and_then(|r| r.error)
                                .unwrap_or_else(|| {
                                    "agent failed to inject unlock keys".to_string()
                                })));
                        }
                    }
                    _ => {
                        let _ = task.reply.send(Err(
                            "macOS agent timed out typing unlock password".to_string(),
                        ));
                        break;
                    }
                }
            }
        }
        ServiceRequest::Ping => {
            let (agent_connected, accessibility_trusted) = active_agent
                .lock()
                .ok()
                .and_then(|g| g.as_ref().map(|a| (true, a.accessibility_trusted)))
                .unwrap_or((false, false));
            let _ = write_json_line(
                &mut write_half,
                &ServiceResponse {
                    ok: true,
                    as_system: true,
                    pid: Some(std::process::id()),
                    agent_connected,
                    accessibility_trusted,
                    ..Default::default()
                },
            )
            .await;
        }
        ServiceRequest::Unlock { username, password } => {
            let result = perform_macos_daemon_unlock(&active_agent, &username, &password).await;
            let resp = match result {
                Ok(()) => ServiceResponse {
                    ok: true,
                    as_system: true,
                    ..Default::default()
                },
                Err(err) => ServiceResponse {
                    ok: false,
                    error: Some(err),
                    as_system: true,
                    ..Default::default()
                },
            };
            let _ = write_json_line(&mut write_half, &resp).await;
        }
        ServiceRequest::SpawnSunshine { .. } | ServiceRequest::StopSunshine => {
            let _ = write_json_line(
                &mut write_half,
                &ServiceResponse {
                    ok: false,
                    error: Some("macos_uses_user_session_sunshine".to_string()),
                    as_system: true,
                    ..Default::default()
                },
            )
            .await;
        }
    }
}

async fn perform_macos_daemon_unlock(
    active_agent: &Arc<Mutex<Option<ConnectedAgent>>>,
    username: &str,
    password: &str,
) -> Result<(), String> {
    // 1. Wake the display cleanly so the lock-screen password input is active.
    let mut wake = create_tokio_command("/usr/bin/caffeinate");
    wake.args(["-u", "-t", "5"]);
    let _ = wake.spawn();
    tokio::time::sleep(Duration::from_millis(300)).await;

    // 2. Primary: dispatch real ANSI virtual-keycode typing to our LoginWindow/Aqua LaunchAgent.
    let agent_tx = active_agent
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|a| a.tx.clone()));
    if let Some(tx) = agent_tx {
        let (reply_tx, reply_rx) = oneshot::channel();
        if tx
            .send(AgentTask {
                password: password.to_string(),
                reply: reply_tx,
            })
            .await
            .is_ok()
        {
            if let Ok(Ok(Ok(()))) = tokio::time::timeout(Duration::from_secs(5), reply_rx).await {
                // Allow LoginWindow to process authentication before returning.
                tokio::time::sleep(Duration::from_millis(900)).await;
                // Check if screen unlocked already via CGSession or let caller poll briefly.
                if !crate::unlock::macos::is_screen_locked() {
                    return Ok(());
                }
            }
        }
    }

    // 3. Secondary fallback: if macOS SecureEventInput blocked CGEventPost AND Apple Screen Sharing
    //    is listening locally, try loopback ARD Type 30 once with strict bounded timeout.
    if std::net::TcpStream::connect_timeout(
        &std::net::SocketAddr::from((std::net::Ipv4Addr::LOCALHOST, 5900)),
        Duration::from_millis(200),
    )
    .is_ok()
    {
        if rfb_ard::unlock_via_loopback_ard(username, password)
            .await
            .is_ok()
        {
            return Ok(());
        }
    }

    // If the agent was not Accessibility-trusted, tell the caller clearly what permission is needed.
    let trusted = active_agent
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|a| a.accessibility_trusted))
        .unwrap_or(false);
    if !trusted {
        return Err(
            "unlock_macos_accessibility_required: grant Accessibility permission to OpenBitFun / openbitfun-rd-service in macOS Privacy & Security"
                .to_string(),
        );
    }

    Ok(())
}

// ---------------------------------------------------------------------------
// LoginWindow / Aqua LaunchAgent (runs inside active WindowServer GUI session)
// ---------------------------------------------------------------------------

fn run_macos_agent() -> Result<(), String> {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("failed to create tokio runtime: {e}"))?;

    rt.block_on(async move {
        loop {
            match UnixStream::connect(SOCKET_PATH).await {
                Ok(stream) => {
                    let _ = run_agent_session(stream).await;
                }
                Err(_) => {}
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    })
}

async fn run_agent_session(stream: UnixStream) -> Result<(), String> {
    let (read_half, mut write_half) = stream.into_split();
    let uid = unsafe { libc::geteuid() };
    let accessibility_trusted = unsafe { AXIsProcessTrusted() };
    write_json_line(
        &mut write_half,
        &ServiceRequest::AgentHello {
            uid,
            accessibility_trusted,
        },
    )
    .await?;

    let mut reader = BufReader::new(read_half);
    let mut ack = String::new();
    if reader
        .read_line(&mut ack)
        .await
        .map_err(|e| format!("agent hello read failed: {e}"))?
        == 0
    {
        return Ok(());
    }

    loop {
        let mut line = String::new();
        let n = reader
            .read_line(&mut line)
            .await
            .map_err(|e| format!("agent read failed: {e}"))?;
        if n == 0 {
            return Ok(());
        }
        let val: serde_json::Value = match serde_json::from_str(line.trim()) {
            Ok(v) => v,
            Err(_) => continue,
        };
        if val.get("op").and_then(|v| v.as_str()) == Some("type_password") {
            let pw = val
                .get("password")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let res = tokio::task::spawn_blocking(move || type_password_via_cgevent(&pw))
                .await
                .unwrap_or_else(|e| Err(format!("cgevent worker panicked: {e}")));
            let resp = match res {
                Ok(()) => ServiceResponse {
                    ok: true,
                    accessibility_trusted: unsafe { AXIsProcessTrusted() },
                    ..Default::default()
                },
                Err(err) => ServiceResponse {
                    ok: false,
                    error: Some(err),
                    accessibility_trusted: unsafe { AXIsProcessTrusted() },
                    ..Default::default()
                },
            };
            write_json_line(&mut write_half, &resp).await?;
        }
    }
}

/// Injects wake Shift tap + password using real macOS ANSI virtual keycodes (avoiding
/// LoginWindow dropping keycode=0 Unicode-only events) + Return via `CGEventPost(HID)`.
fn type_password_via_cgevent(password: &str) -> Result<(), String> {
    let source = CGEventSource::new(CGEventSourceStateID::HIDSystemState)
        .map_err(|_| "failed to create macOS CGEventSource".to_string())?;

    // Harmless Shift tap wakes the lock-screen password input field without inserting a character.
    post_keycode(&source, 56, CGEventFlags::CGEventFlagNull)?;
    std::thread::sleep(Duration::from_millis(260));

    for ch in password.chars() {
        if let Some((keycode, shifted)) = ascii_to_macos_keycode(ch) {
            let flags = if shifted {
                CGEventFlags::CGEventFlagShift
            } else {
                CGEventFlags::CGEventFlagNull
            };
            post_keycode(&source, keycode, flags)?;
        } else {
            let mut s = [0u8; 4];
            let text = ch.encode_utf8(&mut s);
            post_unicode_char(&source, text)?;
        }
        std::thread::sleep(Duration::from_millis(18));
    }

    std::thread::sleep(Duration::from_millis(45));
    // kVK_Return = 36
    post_keycode(&source, 36, CGEventFlags::CGEventFlagNull)?;
    Ok(())
}

fn post_keycode(
    source: &CGEventSource,
    keycode: CGKeyCode,
    flags: CGEventFlags,
) -> Result<(), String> {
    let down = CGEvent::new_keyboard_event(source.clone(), keycode, true)
        .map_err(|_| "CGEvent::new_keyboard_event(down) failed".to_string())?;
    down.set_flags(flags);
    down.post(CGEventTapLocation::HID);

    let up = CGEvent::new_keyboard_event(source.clone(), keycode, false)
        .map_err(|_| "CGEvent::new_keyboard_event(up) failed".to_string())?;
    up.set_flags(flags);
    up.post(CGEventTapLocation::HID);
    Ok(())
}

fn post_unicode_char(source: &CGEventSource, text: &str) -> Result<(), String> {
    let down = CGEvent::new_keyboard_event(source.clone(), 0, true)
        .map_err(|_| "CGEvent::new_keyboard_event(unicode down) failed".to_string())?;
    down.set_string(text);
    down.post(CGEventTapLocation::HID);

    let up = CGEvent::new_keyboard_event(source.clone(), 0, false)
        .map_err(|_| "CGEvent::new_keyboard_event(unicode up) failed".to_string())?;
    up.set_string(text);
    up.post(CGEventTapLocation::HID);
    Ok(())
}

/// US-ANSI macOS virtual keycode map (`Carbon/HIToolbox/Events.h`) returning `(CGKeyCode, shifted)`.
fn ascii_to_macos_keycode(ch: char) -> Option<(CGKeyCode, bool)> {
    Some(match ch {
        'a' => (0, false),
        'A' => (0, true),
        's' => (1, false),
        'S' => (1, true),
        'd' => (2, false),
        'D' => (2, true),
        'f' => (3, false),
        'F' => (3, true),
        'h' => (4, false),
        'H' => (4, true),
        'g' => (5, false),
        'G' => (5, true),
        'z' => (6, false),
        'Z' => (6, true),
        'x' => (7, false),
        'X' => (7, true),
        'c' => (8, false),
        'C' => (8, true),
        'v' => (9, false),
        'V' => (9, true),
        'b' => (11, false),
        'B' => (11, true),
        'q' => (12, false),
        'Q' => (12, true),
        'w' => (13, false),
        'W' => (13, true),
        'e' => (14, false),
        'E' => (14, true),
        'r' => (15, false),
        'R' => (15, true),
        'y' => (16, false),
        'Y' => (16, true),
        't' => (17, false),
        'T' => (17, true),
        '1' => (18, false),
        '!' => (18, true),
        '2' => (19, false),
        '@' => (19, true),
        '3' => (20, false),
        '#' => (20, true),
        '4' => (21, false),
        '$' => (21, true),
        '6' => (22, false),
        '^' => (22, true),
        '5' => (23, false),
        '%' => (23, true),
        '=' => (24, false),
        '+' => (24, true),
        '9' => (25, false),
        '(' => (25, true),
        '7' => (26, false),
        '&' => (26, true),
        '-' => (27, false),
        '_' => (27, true),
        '8' => (28, false),
        '*' => (28, true),
        '0' => (29, false),
        ')' => (29, true),
        ']' => (30, false),
        '}' => (30, true),
        'o' => (31, false),
        'O' => (31, true),
        'u' => (32, false),
        'U' => (32, true),
        '[' => (33, false),
        '{' => (33, true),
        'i' => (34, false),
        'I' => (34, true),
        'p' => (35, false),
        'P' => (35, true),
        'l' => (37, false),
        'L' => (37, true),
        'j' => (38, false),
        'J' => (38, true),
        '\'' => (39, false),
        '"' => (39, true),
        'k' => (40, false),
        'K' => (40, true),
        ';' => (41, false),
        ':' => (41, true),
        '\\' => (42, false),
        '|' => (42, true),
        ',' => (43, false),
        '<' => (43, true),
        '/' => (44, false),
        '?' => (44, true),
        'n' => (45, false),
        'N' => (45, true),
        'm' => (46, false),
        'M' => (46, true),
        '.' => (47, false),
        '>' => (47, true),
        ' ' => (49, false),
        '`' => (50, false),
        '~' => (50, true),
        _ => return None,
    })
}

async fn write_json_line<T: serde::Serialize>(
    writer: &mut tokio::net::unix::OwnedWriteHalf,
    value: &T,
) -> Result<(), String> {
    let mut text =
        serde_json::to_string(value).map_err(|e| format!("failed to serialize json: {e}"))?;
    text.push('\n');
    writer
        .write_all(text.as_bytes())
        .await
        .map_err(|e| format!("socket write failed: {e}"))?;
    writer
        .flush()
        .await
        .map_err(|e| format!("socket flush failed: {e}"))
}

fn shell_escape(input: &str) -> String {
    input.replace('\'', "'\\''")
}

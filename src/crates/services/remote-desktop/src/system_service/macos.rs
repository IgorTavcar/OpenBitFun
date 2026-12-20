//! Local opt-in macOS helper. Only the installing console user's Aqua agent
//! may register. Both sides check the kernel peer credentials and the agent
//! executable. No LoginWindow agent, system Screen Sharing activation or
//! fallback to a listener on a local TCP port.

use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use core_graphics::event::{CGEvent, CGEventFlags, CGEventTapLocation, CGKeyCode};
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
use openbitfun_services_core::process_manager::{create_command, create_tokio_command};
use tokio::io::{AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{mpsc, oneshot};

use crate::unlock::{self, ScreenState};
use zeroize::Zeroizing;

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

async fn send_request(
    req: &ServiceRequest,
    timeout: Duration,
    expected_pid: Option<u32>,
    allowed: &(dyn Fn() -> bool + Sync),
) -> Result<ServiceResponse, String> {
    let mut payload =
        Zeroizing::new(serde_json::to_vec(req).map_err(|_| "service_ipc_encode_failed")?);
    payload.push(b'\n');
    tokio::time::timeout(timeout, async move {
        let mut stream = UnixStream::connect(SOCKET_PATH)
            .await
            .map_err(|e| format!("failed to connect to macOS remote desktop service: {e}"))?;
        let pid = trusted_daemon(&stream).ok_or("unverified macOS remote desktop service")?;
        if expected_pid.is_some_and(|expected| pid != expected) {
            return Err("macOS remote desktop service changed".into());
        }
        if !allowed() {
            return Err("unlock_disabled".into());
        }
        stream
            .write_all(&payload)
            .await
            .map_err(|e| format!("failed to send request to macOS service: {e}"))?;
        let _ = stream.flush().await;
        let mut reader = BufReader::new(stream);
        let line = super::read_frame(&mut reader).await?;
        let response: ServiceResponse =
            serde_json::from_str(line.trim()).map_err(|_| "invalid service response")?;
        if matches!(req, ServiceRequest::Ping) && response.pid != Some(pid) {
            return Err("unexpected service identity".into());
        }
        Ok(response)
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
    send_request(&ServiceRequest::Ping, Duration::from_secs(2), None, &|| {
        true
    })
    .await
}

impl ServiceResponse {
    pub(crate) fn has_aqua_agent(&self) -> bool {
        self.supports_unlock() && self.agent_connected
    }
}

async fn wait_for_agent(limit: Duration) -> bool {
    tokio::time::timeout(limit, async {
        loop {
            tokio::time::sleep(Duration::from_millis(250)).await;
            if ping_service().await.is_ok_and(|s| s.has_aqua_agent()) {
                break;
            }
        }
    })
    .await
    .is_ok()
}

pub async fn ensure_installed(username: &str) -> Result<(), String> {
    if let Ok(service) = ping_service().await {
        // The Aqua agent briefly reconnects after a privacy setting changes.
        // A live daemon on its own cannot perform a session-bound unlock.
        if service.has_aqua_agent()
            || (service.supports_unlock() && wait_for_agent(Duration::from_secs(2)).await)
        {
            return Ok(());
        }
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

    // Accessibility is a separate user grant, reported by setup_reason.
    // Never present another admin prompt merely because that grant is missing.
    if wait_for_agent(Duration::from_secs(6)).await {
        return Ok(());
    }
    Err("unlock_macos_service_required: the macOS desktop agent did not connect".into())
}

pub(super) async fn unlock(
    username: &str,
    password: &str,
    allowed: &(dyn Fn() -> bool + Sync),
) -> Result<(), String> {
    let helper = ping_service()
        .await
        .map_err(|_| "unlock_macos_service_required")?;
    if !helper.has_aqua_agent() {
        return Err("unlock_macos_service_required".into());
    }
    if !helper.accessibility_trusted {
        return Err("unlock_macos_accessibility_required".into());
    }
    if unlock::macos::screen_state() != ScreenState::Locked {
        return Err("unlock_not_confirmed".into());
    }
    let resp = send_request(
        &Zeroizing::new(ServiceRequest::Unlock {
            username: username.to_string(),
            password: password.to_string(),
        }),
        Duration::from_secs(10),
        helper.pid,
        allowed,
    )
    .await
    .map_err(|e| super::service_error("unlock_macos_service_required", e))?;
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
        "--daemon" => {
            let uid = args
                .windows(2)
                .find(|pair| pair[0] == "--uid")
                .and_then(|pair| pair[1].parse::<u32>().ok())
                .filter(|uid| *uid != 0)
                .ok_or("unlock_macos_service_required: reinstall for the active user")?;
            run_macos_daemon(uid)
        }
        "--macos-agent" => run_macos_agent(),
        other => Err(format!("unknown argument: {other}")),
    }
}

fn install_macos_service(username: &str, user_uid: Option<u32>) -> Result<(), String> {
    let owner = user_uid
        .filter(|uid| *uid != 0 && console_owner() == Some(*uid))
        .ok_or("unlock_invalid_username: no active console account")?;
    if unlock::username_for_uid(owner).as_deref() != Some(username) {
        return Err("unlock_invalid_username".into());
    }
    let current_exe =
        std::env::current_exe().map_err(|e| format!("failed to locate current executable: {e}"))?;
    let target_dir = PathBuf::from(INSTALLED_DIR);
    let target_exe = installed_exe_path();

    std::fs::create_dir_all(&target_dir)
        .map_err(|e| format!("failed to create {}: {e}", target_dir.display()))?;
    let dir = std::fs::symlink_metadata(&target_dir).map_err(|_| "untrusted helper directory")?;
    if !dir.is_dir() || dir.uid() != 0 || dir.mode() & 0o022 != 0 {
        return Err("untrusted helper directory".into());
    }
    if std::fs::symlink_metadata(&target_exe).is_ok_and(|f| !f.is_file() || f.uid() != 0) {
        return Err("untrusted installed helper".into());
    }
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
    // Preserve the bundled signature and its existing TCC identity.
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
        <string>--uid</string>
        <string>{owner}</string>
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
        <string>Aqua</string>
    </array>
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

    Ok(())
}

// ---------------------------------------------------------------------------
// Root LaunchDaemon server (`/var/run/openbitfun-rd.sock`)
// ---------------------------------------------------------------------------

struct AgentTask {
    password: Zeroizing<String>,
    reply: oneshot::Sender<Result<(), String>>,
}

struct ConnectedAgent {
    tx: mpsc::Sender<AgentTask>,
    accessibility_trusted: bool,
}

fn run_macos_daemon(owner: u32) -> Result<(), String> {
    if unsafe { libc::geteuid() } != 0 || owner == 0 {
        return Err("invalid macOS helper owner".into());
    }
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("failed to create tokio runtime: {e}"))?;

    rt.block_on(async move {
        let _ = std::fs::remove_file(SOCKET_PATH);
        let listener = UnixListener::bind(SOCKET_PATH)
            .map_err(|e| format!("failed to bind {SOCKET_PATH}: {e}"))?;
        std::fs::set_permissions(SOCKET_PATH, std::fs::Permissions::from_mode(0o600))
            .map_err(|_| "failed to restrict macOS helper socket")?;
        std::os::unix::fs::chown(SOCKET_PATH, Some(owner), None)
            .map_err(|_| "failed to bind macOS helper to installing account")?;

        let active_agent: Arc<Mutex<Option<ConnectedAgent>>> = Arc::new(Mutex::new(None));

        loop {
            let Ok((stream, _)) = listener.accept().await else {
                continue;
            };
            let agent_slot = Arc::clone(&active_agent);
            tokio::spawn(async move {
                handle_daemon_connection(stream, agent_slot, owner).await;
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

fn console_owner() -> Option<u32> {
    std::fs::metadata("/dev/console")
        .ok()
        .map(|m| m.uid())
        .filter(|uid| *uid != 0)
}

fn trusted_executable(stream: &UnixStream) -> Option<u32> {
    let expected = installed_exe_path();
    for path in [expected.parent()?, &expected] {
        let metadata = std::fs::symlink_metadata(path).ok()?;
        if metadata.is_symlink() || metadata.uid() != 0 || metadata.mode() & 0o022 != 0 {
            return None;
        }
    }
    let mut pid: libc::pid_t = 0;
    let mut len = std::mem::size_of_val(&pid) as libc::socklen_t;
    let mut path = [0u8; 4096];
    // SAFETY: buffers use the Darwin LOCAL_PEERPID and proc_pidpath ABIs;
    // the returned length is checked before accessing the path.
    unsafe {
        if libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_LOCAL,
            libc::LOCAL_PEERPID,
            std::ptr::from_mut(&mut pid).cast(),
            &mut len,
        ) != 0
            || pid <= 0
        {
            return None;
        }
        let n = libc::proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32);
        (n > 0 && path.get(..n as usize) == Some(expected.as_os_str().as_bytes()))
            .then_some(pid as u32)
    }
}

fn trusted_daemon(stream: &UnixStream) -> Option<u32> {
    if verify_peer_uid(stream) != Some(0) {
        return None;
    }
    trusted_executable(stream)
}

async fn handle_daemon_connection(
    stream: UnixStream,
    active_agent: Arc<Mutex<Option<ConnectedAgent>>>,
    owner: u32,
) {
    if owner == 0 || verify_peer_uid(&stream) != Some(owner) {
        return;
    }
    let trusted_agent = trusted_executable(&stream).is_some();
    let (read_half, mut write_half) = stream.into_split();
    let mut reader = BufReader::new(read_half);
    let Ok(Ok(line)) =
        tokio::time::timeout(Duration::from_secs(5), super::read_frame(&mut reader)).await
    else {
        return;
    };
    let req = match serde_json::from_str::<ServiceRequest>(line.trim()) {
        Ok(r) => r,
        Err(_) => {
            let _ = write_json_line(
                &mut write_half,
                &ServiceResponse {
                    ok: false,
                    error: Some("invalid service request".into()),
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
            uid,
        } => {
            if uid != owner || !trusted_agent {
                return;
            }
            // Only the installed Aqua agent for this socket's owner can register.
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

            loop {
                let task = tokio::select! {
                    _ = super::read_frame(&mut reader) => break,
                    next = rx.recv() => match next { Some(task) => task, None => break },
                };
                if console_owner() != Some(owner) || task.reply.is_closed() {
                    let _ = task.reply.send(Err("unlock_not_confirmed".into()));
                    continue;
                }
                #[derive(serde::Serialize)]
                struct AgentCommand<'a> {
                    op: &'static str,
                    password: &'a str,
                }
                let command = AgentCommand {
                    op: "type_password",
                    password: task.password.as_str(),
                };
                let send_res = write_json_line(&mut write_half, &command).await;
                if send_res.is_err() {
                    let _ = task
                        .reply
                        .send(Err("macOS Aqua agent disconnected".to_string()));
                    break;
                }
                let read_res =
                    tokio::time::timeout(Duration::from_secs(6), super::read_frame(&mut reader))
                        .await;
                match read_res {
                    Ok(Ok(ack)) => {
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
                .and_then(|g| {
                    g.as_ref()
                        .filter(|a| !a.tx.is_closed())
                        .map(|a| (true, a.accessibility_trusted))
                })
                .unwrap_or((false, false));
            let _ = write_json_line(
                &mut write_half,
                &ServiceResponse {
                    ok: true,
                    as_system: true,
                    pid: Some(std::process::id()),
                    session_bound_unlock: true,
                    agent_connected,
                    accessibility_trusted,
                    ..Default::default()
                },
            )
            .await;
        }
        ServiceRequest::Unlock { username, password } => {
            let result = perform_macos_daemon_unlock(
                &active_agent,
                owner,
                &username,
                Zeroizing::new(password),
            )
            .await;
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
    owner: u32,
    username: &str,
    password: Zeroizing<String>,
) -> Result<(), String> {
    if console_owner() != Some(owner)
        || unlock::username_for_uid(owner).as_deref() != Some(username)
    {
        return Err("unlock_auth_failed".into());
    }
    unlock::check_password(&password)?;
    let tx = {
        let guard = active_agent
            .lock()
            .map_err(|_| "unlock_macos_service_required")?;
        let agent = guard
            .as_ref()
            .filter(|agent| !agent.tx.is_closed())
            .ok_or("unlock_macos_service_required")?;
        if !agent.accessibility_trusted {
            return Err("unlock_macos_accessibility_required".into());
        }
        agent.tx.clone()
    };
    let (reply, response) = oneshot::channel();
    tx.try_send(AgentTask { password, reply })
        .map_err(|_| "unlock_macos_service_required")?;
    tokio::time::timeout(Duration::from_secs(6), response)
        .await
        .map_err(|_| "unlock_not_confirmed: agent timeout")?
        .map_err(|_| "unlock_macos_service_required")?
}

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
    trusted_daemon(&stream).ok_or("unverified macOS daemon")?;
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
    let ack = super::read_frame(&mut reader).await?;
    if !serde_json::from_str::<ServiceResponse>(&ack).is_ok_and(|r| r.ok && r.as_system) {
        return Err("macOS agent registration refused".into());
    }

    loop {
        #[derive(serde::Deserialize)]
        struct Command {
            op: String,
            password: String,
        }
        let line = {
            let read = super::read_frame(&mut reader);
            tokio::pin!(read);
            loop {
                tokio::select! {
                    line = &mut read => break line?,
                    _ = tokio::time::sleep(Duration::from_secs(2)) => {
                        // Refresh the daemon's status after TCC changes without
                        // requiring an app restart or invoking an OS prompt.
                        if unsafe { AXIsProcessTrusted() } != accessibility_trusted {
                            return Ok(());
                        }
                    }
                }
            }
        };
        let command: Command =
            serde_json::from_str(&line).map_err(|_| "invalid service command")?;
        let pw = Zeroizing::new(command.password);
        if command.op == "type_password" {
            let res = tokio::task::spawn_blocking(move || type_password_via_cgevent(&pw))
                .await
                .unwrap_or_else(|_| Err("unlock_not_confirmed".into()));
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
    unlock::check_password(password)?;
    let check = || {
        if !unsafe { AXIsProcessTrusted() } {
            return Err("unlock_macos_accessibility_required".to_string());
        }
        if console_owner() != Some(unsafe { libc::geteuid() })
            || unlock::macos::screen_state() != ScreenState::Locked
        {
            return Err("unlock_not_confirmed".into());
        }
        Ok(())
    };
    check()?;
    let source = CGEventSource::new(CGEventSourceStateID::HIDSystemState)
        .map_err(|_| "failed to create macOS CGEventSource".to_string())?;

    // Harmless Shift tap wakes the lock-screen password input field without inserting a character.
    post_keycode(&source, 56, CGEventFlags::CGEventFlagNull)?;
    std::thread::sleep(Duration::from_millis(260));

    for ch in password.chars() {
        check()?;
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
    check()?;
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
    let mut text = Zeroizing::new(
        serde_json::to_string(value).map_err(|_| "failed to serialize helper message")?,
    );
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn untrusted_daemon_never_receives_an_agent_hello() {
        use tokio::io::AsyncReadExt;
        let (mut peer, agent) = UnixStream::pair().unwrap();
        let error = tokio::time::timeout(Duration::from_secs(1), run_agent_session(agent))
            .await
            .unwrap()
            .unwrap_err();
        assert_eq!(error, "unverified macOS daemon");
        assert_eq!(peer.read(&mut [0]).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn ping_reports_agent_disconnect_and_accessibility_without_authentication() {
        let uid = unsafe { libc::geteuid() };
        if uid == 0 {
            // The daemon refuses root as an interactive console owner.
            return;
        }
        let dir = tempfile::tempdir_in("/tmp").unwrap();
        let path = dir.path().join("rd.sock");
        let listener = UnixListener::bind(&path).unwrap();
        for (connected, trusted) in [(true, false), (true, true), (false, true)] {
            let (tx, mut rx) = mpsc::channel(1);
            if !connected {
                rx.close();
            }
            let agent = Arc::new(Mutex::new(Some(ConnectedAgent {
                tx,
                accessibility_trusted: trusted,
            })));
            let (client, mut output) = UnixStream::connect(&path).await.unwrap().into_split();
            let (server, _) = listener.accept().await.unwrap();
            assert_eq!(verify_peer_uid(&server), Some(uid));
            write_json_line(&mut output, &ServiceRequest::Ping)
                .await
                .unwrap();
            tokio::time::timeout(
                Duration::from_secs(1),
                handle_daemon_connection(server, agent, uid),
            )
            .await
            .unwrap();
            let line = super::super::read_frame(&mut BufReader::new(client))
                .await
                .unwrap();
            let status: ServiceResponse = serde_json::from_str(&line).unwrap();
            assert!(status.supports_unlock());
            assert_eq!(status.has_aqua_agent(), connected);
            assert_eq!(status.agent_connected, connected);
            assert_eq!(status.accessibility_trusted, connected && trusted);
            assert!(rx.try_recv().is_err());
        }
    }

    #[tokio::test]
    async fn wrong_owner_and_untrusted_process_cannot_register_an_agent() {
        let uid = unsafe { libc::geteuid() };
        let agent = Arc::new(Mutex::new(None));
        for owner in [uid, uid.saturating_add(1)] {
            let (mut client, server) = UnixStream::pair().unwrap();
            let mut hello = serde_json::to_vec(&ServiceRequest::AgentHello {
                uid: owner,
                accessibility_trusted: true,
            })
            .unwrap();
            hello.push(b'\n');
            client.write_all(&hello).await.unwrap();
            client.shutdown().await.unwrap();
            tokio::time::timeout(
                Duration::from_secs(1),
                handle_daemon_connection(server, agent.clone(), owner),
            )
            .await
            .unwrap();
            assert!(agent.lock().unwrap().is_none());
        }
    }
}

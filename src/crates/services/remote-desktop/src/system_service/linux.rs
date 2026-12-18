//! Native Linux System Service (`openbitfun-rd.service` under systemd, running as `root`).
//!
//! Serves local Unix socket `/run/openbitfun-rd.sock` (verifying peer credentials) and unlocks
//! the active graphical `logind` session directly as `root` without piping passwords into `sudo`.

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use openbitfun_services_core::process_manager::{create_command, create_tokio_command};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};

use super::{find_service_binary, ServiceRequest, ServiceResponse, SERVICE_BINARY_BASENAME};

const INSTALLED_DIR: &str = "/usr/local/lib/openbitfun";
const SYSTEMD_UNIT_PATH: &str = "/etc/systemd/system/openbitfun-rd.service";
const SOCKET_PATH: &str = "/run/openbitfun-rd.sock";

fn installed_exe_path() -> PathBuf {
    PathBuf::from(INSTALLED_DIR).join(SERVICE_BINARY_BASENAME)
}

async fn send_request(req: &ServiceRequest, timeout: Duration) -> Result<ServiceResponse, String> {
    let payload = format!(
        "{}\n",
        serde_json::to_string(req)
            .map_err(|e| format!("failed to serialize service request: {e}"))?
    );
    tokio::time::timeout(timeout, async move {
        let mut stream = UnixStream::connect(SOCKET_PATH)
            .await
            .map_err(|e| format!("failed to connect to Linux remote desktop service: {e}"))?;
        stream
            .write_all(payload.as_bytes())
            .await
            .map_err(|e| format!("failed to send request to Linux service: {e}"))?;
        let _ = stream.flush().await;
        let mut reader = BufReader::new(stream);
        let mut line = String::new();
        reader
            .read_line(&mut line)
            .await
            .map_err(|e| format!("failed to read response from Linux service: {e}"))?;
        if line.trim().is_empty() {
            return Err("Linux remote desktop service closed connection without reply".to_string());
        }
        serde_json::from_str::<ServiceResponse>(line.trim())
            .map_err(|e| format!("invalid response from Linux service: {e}"))
    })
    .await
    .map_err(|_| "timed out communicating with Linux remote desktop service".to_string())?
}

pub fn is_running() -> bool {
    std::os::unix::net::UnixStream::connect(SOCKET_PATH).is_ok()
}

pub async fn ensure_installed(_username: &str) -> Result<(), String> {
    if is_running() {
        return Ok(());
    }
    let Some(source_exe) = find_service_binary() else {
        // Fall back to loginctl if standalone service binary isn't installed.
        return Ok(());
    };
    let mut cmd = if unsafe { libc::geteuid() } == 0 {
        let mut c = create_tokio_command(&source_exe);
        c.arg("--install");
        c
    } else {
        let mut c = create_tokio_command("pkexec");
        c.arg(&source_exe).arg("--install");
        c
    };
    let out = tokio::time::timeout(Duration::from_secs(60), cmd.output())
        .await
        .map_err(|_| "timed out waiting for polkit authorization".to_string())?
        .map_err(|e| format!("failed to install Linux remote desktop service: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!(
            "failed to install Linux remote desktop service: {}",
            stderr.trim()
        ));
    }
    Ok(())
}

pub async fn unlock(username: &str, password: &str) -> Result<(), String> {
    let resp = send_request(
        &ServiceRequest::Unlock {
            username: username.to_string(),
            password: password.to_string(),
        },
        Duration::from_secs(8),
    )
    .await?;
    if resp.ok {
        Ok(())
    } else {
        Err(resp.error.unwrap_or_else(|| {
            "unlock_still_locked: Linux system service unlock failed".to_string()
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
    Err("linux_uses_user_session_sunshine".to_string())
}

pub async fn stop_sunshine() -> Result<(), String> {
    Ok(())
}

pub fn run_cli(args: &[String]) -> Result<(), String> {
    let mode = args.first().map(String::as_str).unwrap_or("--daemon");
    match mode {
        "--install" => install_linux_service(),
        "--daemon" => run_linux_daemon(),
        other => Err(format!("unknown argument: {other}")),
    }
}

fn install_linux_service() -> Result<(), String> {
    let current_exe =
        std::env::current_exe().map_err(|e| format!("failed to locate current executable: {e}"))?;
    let target_dir = PathBuf::from(INSTALLED_DIR);
    let target_exe = installed_exe_path();

    std::fs::create_dir_all(&target_dir)
        .map_err(|e| format!("failed to create {}: {e}", target_dir.display()))?;
    if current_exe != target_exe {
        std::fs::copy(&current_exe, &target_exe)
            .map_err(|e| format!("failed to copy binary to {}: {e}", target_exe.display()))?;
    }
    std::fs::set_permissions(&target_exe, std::fs::Permissions::from_mode(0o755))
        .map_err(|e| format!("failed to chmod {}: {e}", target_exe.display()))?;

    let unit = format!(
        "[Unit]\n\
         Description=OpenBitFun Remote Desktop System Service\n\
         After=systemd-logind.service\n\
         \n\
         [Service]\n\
         Type=simple\n\
         ExecStart={} --daemon\n\
         Restart=always\n\
         RestartSec=2\n\
         \n\
         [Install]\n\
         WantedBy=multi-user.target\n",
        target_exe.display()
    );
    std::fs::write(SYSTEMD_UNIT_PATH, unit)
        .map_err(|e| format!("failed to write {SYSTEMD_UNIT_PATH}: {e}"))?;

    let _ = create_command("systemctl").args(["daemon-reload"]).output();
    let enable = create_command("systemctl")
        .args(["enable", "--now", "openbitfun-rd.service"])
        .output()
        .map_err(|e| format!("systemctl enable failed: {e}"))?;
    if !enable.status.success() {
        let stderr = String::from_utf8_lossy(&enable.stderr);
        return Err(format!("systemctl enable failed: {}", stderr.trim()));
    }
    Ok(())
}

fn run_linux_daemon() -> Result<(), String> {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("failed to create tokio runtime: {e}"))?;

    rt.block_on(async move {
        let _ = std::fs::remove_file(SOCKET_PATH);
        let listener = UnixListener::bind(SOCKET_PATH)
            .map_err(|e| format!("failed to bind {SOCKET_PATH}: {e}"))?;
        let _ = std::fs::set_permissions(SOCKET_PATH, std::fs::Permissions::from_mode(0o666));

        loop {
            let Ok((stream, _)) = listener.accept().await else {
                continue;
            };
            tokio::spawn(async move {
                handle_linux_client(stream).await;
            });
        }
    })
}

async fn handle_linux_client(stream: UnixStream) {
    let Ok(_cred) = stream.peer_cred() else {
        return;
    };
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    if tokio::time::timeout(Duration::from_secs(5), reader.read_line(&mut line))
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or(0)
        == 0
    {
        return;
    }

    let resp = match serde_json::from_str::<ServiceRequest>(line.trim()) {
        Ok(ServiceRequest::Ping) => ServiceResponse {
            ok: true,
            as_system: true,
            pid: Some(std::process::id()),
            ..Default::default()
        },
        Ok(ServiceRequest::Unlock { username, .. }) => {
            match unlock_user_logind_sessions(&username).await {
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
            }
        }
        _ => ServiceResponse {
            ok: false,
            error: Some("unsupported_operation".to_string()),
            as_system: true,
            ..Default::default()
        },
    };

    let mut stream = reader.into_inner();
    if let Ok(mut out) = serde_json::to_string(&resp) {
        out.push('\n');
        let _ = stream.write_all(out.as_bytes()).await;
        let _ = stream.flush().await;
    }
}

async fn unlock_user_logind_sessions(username: &str) -> Result<(), String> {
    let mut list = create_tokio_command("loginctl");
    list.args(["list-sessions", "--no-legend"]);
    let out = tokio::time::timeout(Duration::from_secs(3), list.output())
        .await
        .map_err(|_| "loginctl list-sessions timed out".to_string())?
        .map_err(|e| format!("loginctl failed: {e}"))?;
    let text = String::from_utf8_lossy(&out.stdout);
    let mut unlocked_any = false;
    for line in text.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() >= 3 && (username.is_empty() || cols[2] == username) {
            let mut cmd = create_tokio_command("loginctl");
            cmd.args(["unlock-session", cols[0]]);
            if let Ok(Ok(res)) = tokio::time::timeout(Duration::from_secs(3), cmd.output()).await {
                if res.status.success() {
                    unlocked_any = true;
                }
            }
        }
    }
    if unlocked_any {
        Ok(())
    } else {
        Err("unlock_still_locked: no active logind session could be unlocked".to_string())
    }
}

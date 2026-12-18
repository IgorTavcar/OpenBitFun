//! Linux lock-screen detection and unlock via `loginctl` (with stdin-only `sudo -S` fallback).

use std::process::Stdio;
use std::time::Duration;

use openbitfun_services_core::process_manager::{create_command, create_tokio_command};
use tokio::io::AsyncWriteExt;

pub(super) fn is_supported() -> bool {
    true
}

pub(super) fn current_username() -> String {
    std::env::var("USER")
        .or_else(|_| std::env::var("LOGNAME"))
        .ok()
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

fn current_session_id() -> Option<String> {
    if let Ok(id) = std::env::var("XDG_SESSION_ID") {
        let t = id.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    let user = current_username();
    if user.is_empty() {
        return None;
    }
    let mut cmd = create_command("loginctl");
    cmd.args(["list-sessions", "--no-legend"]);
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    for line in text.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() >= 3 && cols[2] == user {
            return Some(cols[0].to_string());
        }
    }
    None
}

pub(super) fn is_screen_locked() -> bool {
    let Some(session_id) = current_session_id() else {
        return false;
    };
    let mut cmd = create_command("loginctl");
    cmd.args(["show-session", &session_id, "-p", "LockedHint", "--value"]);
    cmd.output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim() == "yes")
        .unwrap_or(false)
}

pub(super) fn verify_local_password(_username: &str, password: &str) -> Result<(), String> {
    if password.is_empty() {
        return Err("unlock_password_required: enter this device's login password".to_string());
    }
    Ok(())
}

pub(super) fn is_helper_ready() -> bool {
    let mut cmd = create_command("loginctl");
    cmd.arg("--version");
    cmd.output().map(|o| o.status.success()).unwrap_or(false)
}

pub(super) fn setup_reason() -> Option<String> {
    if is_helper_ready() {
        None
    } else {
        Some("unlock_linux_loginctl_required".to_string())
    }
}

pub(super) async fn ensure_helper_ready(username: &str) -> Result<(), String> {
    if !is_helper_ready() {
        return Err(
            "unlock_linux_loginctl_required: systemd-logind (`loginctl`) is required to unlock Linux sessions remotely"
                .to_string(),
        );
    }
    // Best-effort: install root systemd daemon so unlocking needs no sudo password pipe.
    if let Err(err) = crate::system_service::ensure_service_installed(username).await {
        log::warn!(
            "Linux systemd remote desktop service not installed ({err}); falling back to loginctl"
        );
    }
    Ok(())
}

pub(super) async fn unlock_screen(username: &str, password: &str) -> Result<(), String> {
    if !is_screen_locked() {
        return Ok(());
    }
    // 0. Prefer the root systemd daemon when installed.
    if crate::system_service::is_service_running() {
        if crate::system_service::unlock_via_service(username, password)
            .await
            .is_ok()
        {
            for _ in 0..12 {
                tokio::time::sleep(Duration::from_millis(200)).await;
                if !is_screen_locked() {
                    return Ok(());
                }
            }
        }
    }
    let session_id = current_session_id().ok_or_else(|| {
        "unlock_linux_loginctl_required: could not resolve active logind session".to_string()
    })?;

    // 1. Try passwordless `loginctl unlock-session` first (works when polkit allows own session).
    let mut direct = create_tokio_command("loginctl");
    direct.args(["unlock-session", &session_id]);
    let _ = tokio::time::timeout(Duration::from_secs(3), direct.output()).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    if !is_screen_locked() {
        return Ok(());
    }

    // 2. Fallback: `sudo -S -k loginctl unlock-session <id>` with password strictly via stdin.
    let mut sudo = create_tokio_command("sudo");
    sudo.args(["-S", "-k", "loginctl", "unlock-session", &session_id])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let mut child = sudo
        .spawn()
        .map_err(|e| format!("unlock_sudo_failed: failed to spawn sudo ({e})"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let mut buf = Vec::with_capacity(password.len() + 1);
        buf.extend_from_slice(password.as_bytes());
        buf.push(b'\n');
        let _ = stdin.write_all(&buf).await;
        for b in &mut buf {
            *b = 0;
        }
    }
    let _ = tokio::time::timeout(Duration::from_secs(5), child.wait_with_output()).await;

    for _ in 0..16 {
        tokio::time::sleep(Duration::from_millis(250)).await;
        if !is_screen_locked() {
            return Ok(());
        }
    }
    Err(
        "unlock_still_locked: Linux session remained locked after unlock attempt; verify your password in Settings"
            .to_string(),
    )
}

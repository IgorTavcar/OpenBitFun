//! Native system-level Remote Desktop service (`openbitfun-rd-service`).
//!
//! Replaces fragile user-mode unlock workarounds with a real OS-native privileged service:
//! - Windows: `OpenBitFunRemoteDesktopService` (`NT AUTHORITY\SYSTEM`, Session 0 Windows Service)
//!   installed once via native Win32 `ShellExecuteExW("runas")`. Handles `WinSta0\Winlogon`
//!   lock-screen unlock (`SendSAS` + `CreateProcessAsUserW` + `SendInput`) and can launch
//!   Sunshine in the active console session as `SYSTEM` so lock screen & UAC prompts are visible.
//! - macOS: `/Library/LaunchDaemons/com.openbitfun.remote-desktop.plist` (`root`) paired with
//!   `/Library/LaunchAgents/com.openbitfun.remote-desktop-agent.plist`
//!   (`LimitLoadToSessionType = [LoginWindow, Aqua]`) for live WindowServer virtual-keycode
//!   injection + automatic ARD fallback.
//! - Linux: `/etc/systemd/system/openbitfun-rd.service` (`root`) for `loginctl unlock-session`.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[cfg(target_os = "windows")]
pub mod windows;
#[cfg(target_os = "windows")]
use windows as platform;

#[cfg(target_os = "macos")]
pub mod macos;
#[cfg(target_os = "macos")]
use macos as platform;

#[cfg(target_os = "linux")]
pub mod linux;
#[cfg(target_os = "linux")]
use linux as platform;

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
mod platform {
    use super::*;

    pub fn is_running() -> bool {
        false
    }
    pub async fn ensure_installed(_username: &str) -> Result<(), String> {
        Err("unlock_unsupported_platform: system remote desktop service is not supported on this OS".to_string())
    }
    pub async fn unlock(_username: &str, _password: &str) -> Result<(), String> {
        Err("unlock_unsupported_platform: system remote desktop service is not supported on this OS".to_string())
    }
    pub async fn spawn_sunshine(
        _executable: &Path,
        _work_dir: &Path,
        _conf_path: &Path,
        _creds_user: &str,
        _creds_pass: &str,
    ) -> Result<u32, String> {
        Err("system_service_unsupported".to_string())
    }
    pub async fn stop_sunshine() -> Result<(), String> {
        Ok(())
    }
    pub fn run_cli(_args: &[String]) -> Result<(), String> {
        Err("system remote desktop service is not supported on this OS".to_string())
    }
}

pub const SERVICE_BINARY_BASENAME: &str = if cfg!(windows) {
    "openbitfun-rd-service.exe"
} else {
    "openbitfun-rd-service"
};

/// Local-only JSON-line IPC request sent from OpenBitFun host to the privileged system service.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum ServiceRequest {
    Ping,
    Unlock {
        username: String,
        password: String,
    },
    SpawnSunshine {
        executable: String,
        work_dir: String,
        conf_path: String,
        creds_user: String,
        creds_pass: String,
    },
    StopSunshine,
    AgentHello {
        uid: u32,
        accessibility_trusted: bool,
    },
}

/// Local-only JSON-line IPC response returned by the privileged system service.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ServiceResponse {
    pub ok: bool,
    pub error: Option<String>,
    pub as_system: bool,
    pub pid: Option<u32>,
    pub agent_connected: bool,
    pub accessibility_trusted: bool,
}

/// Returns `true` when the native privileged system service is installed and answering pings.
pub fn is_service_running() -> bool {
    platform::is_running()
}

/// Installs (via one-time OS admin elevation) and starts the native system-level service if not
/// already running.
pub async fn ensure_service_installed(username: &str) -> Result<(), String> {
    platform::ensure_installed(username).await
}

/// Requests the native privileged system service to unlock the host lock screen.
pub async fn unlock_via_service(username: &str, password: &str) -> Result<(), String> {
    platform::unlock(username, password).await
}

/// Launches Sunshine through the privileged system service (Windows `SYSTEM` in console session)
/// when installed, returning the spawned PID so Sunshine can capture lock screen & UAC desktops.
pub async fn spawn_sunshine_via_service(
    executable: &Path,
    work_dir: &Path,
    conf_path: &Path,
    creds_user: &str,
    creds_pass: &str,
) -> Result<u32, String> {
    platform::spawn_sunshine(executable, work_dir, conf_path, creds_user, creds_pass).await
}

/// Stops any Sunshine instance managed by the privileged system service.
pub async fn stop_sunshine_via_service() -> Result<(), String> {
    platform::stop_sunshine().await
}

/// Entrypoint invoked by `src/bin/openbitfun-rd-service.rs`.
pub fn run_service_cli(args: &[String]) -> Result<(), String> {
    platform::run_cli(args)
}

/// Locates the bundled or dev-built `openbitfun-rd-service` executable.
pub fn find_service_binary() -> Option<PathBuf> {
    if let Ok(override_path) = std::env::var("OPENBITFUN_RD_SERVICE_BIN") {
        let trimmed = override_path.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_file() {
                return Some(p);
            }
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            // Packaged & dev layout: sibling next to `openbitfun-nsh` / `OpenBitFun` / `openbitfun`.
            let sibling = dir.join(SERVICE_BINARY_BASENAME);
            if sibling.is_file() {
                return Some(sibling);
            }
            // Test binaries live in `target/<profile>/deps/`; check parent profile dir too.
            if let Some(parent) = dir.parent() {
                let parent_cand = parent.join(SERVICE_BINARY_BASENAME);
                if parent_cand.is_file() {
                    return Some(parent_cand);
                }
                let resources_cand = parent
                    .join("Resources")
                    .join("remote-desktop")
                    .join(SERVICE_BINARY_BASENAME);
                if resources_cand.is_file() {
                    return Some(resources_cand);
                }
            }
        }
    }

    // Check workspace target dirs during local development (`cargo run` / `pnpm run desktop:dev`).
    if let Ok(cwd) = std::env::current_dir() {
        for profile in ["desktop-dev", "debug", "release", "release-fast"] {
            let cand = cwd
                .join("target")
                .join(profile)
                .join(SERVICE_BINARY_BASENAME);
            if cand.is_file() {
                return Some(cand);
            }
        }
    }

    // Already installed system-wide path.
    #[cfg(target_os = "windows")]
    {
        let base = std::env::var("ProgramData").unwrap_or_else(|_| r"C:\ProgramData".to_string());
        let installed = PathBuf::from(base)
            .join("OpenBitFun")
            .join("service")
            .join(SERVICE_BINARY_BASENAME);
        if installed.is_file() {
            return Some(installed);
        }
    }
    #[cfg(target_os = "macos")]
    {
        let installed =
            PathBuf::from("/Library/Application Support/OpenBitFun").join(SERVICE_BINARY_BASENAME);
        if installed.is_file() {
            return Some(installed);
        }
    }
    #[cfg(target_os = "linux")]
    {
        let installed = PathBuf::from("/usr/local/lib/openbitfun").join(SERVICE_BINARY_BASENAME);
        if installed.is_file() {
            return Some(installed);
        }
    }

    None
}

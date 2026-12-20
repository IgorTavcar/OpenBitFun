//! Native system-level Remote Desktop service (`openbitfun-rd-service`).
//!
//! The privileged helper is limited to the local, verified, locked console.
//! Capture and input remain in the requesting interactive user session.
//! Older IPC shapes are tolerated, but a helper must explicitly advertise
//! session-bound unlock before a saved credential is transmitted.
//! Linux uses non-privileged logind D-Bus and Linux-PAM without this helper.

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
#[derive(Clone, Serialize, Deserialize)]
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

// The client owns an additional copy until the IPC future is released.
// Wipe it on completion, cancellation, and early returns before a write.
impl zeroize::Zeroize for ServiceRequest {
    fn zeroize(&mut self) {
        match self {
            Self::Unlock { password, .. } => password.zeroize(),
            Self::SpawnSunshine { creds_pass, .. } => creds_pass.zeroize(),
            _ => {}
        }
    }
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
fn service_error(code: &str, error: String) -> String {
    if error.starts_with("unlock_") {
        error
    } else {
        format!("{code}: {error}")
    }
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
    pub session_bound_unlock: bool,
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
impl ServiceResponse {
    pub(crate) fn supports_unlock(&self) -> bool {
        self.ok
            && self.as_system
            && self.session_bound_unlock
            && self.pid.is_some_and(|pid| pid > 0)
    }
}

/// Bound request and reply memory before decoding local IPC. Missing newlines
/// and partial frames (including EOF after a valid-looking prefix) are errors.
#[cfg(any(target_os = "macos", target_os = "windows", test))]
async fn read_frame<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
) -> Result<zeroize::Zeroizing<String>, String> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt};
    const MAX: usize = 8192;
    let mut line = zeroize::Zeroizing::new(String::new());
    let bytes = reader
        .take((MAX + 1) as u64)
        .read_line(&mut line)
        .await
        .map_err(|_| "service_ipc_read_failed")?;
    if bytes == 0 || bytes > MAX || !line.ends_with('\n') {
        return Err("invalid_service_frame".into());
    }
    Ok(line)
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

/// If the local opt-in or device control is revoked during the capability
/// handshake, no credential may depart on the IPC connection.
#[cfg(any(target_os = "windows", target_os = "macos"))]
pub(crate) async fn unlock_via_service(
    username: &str,
    password: &str,
    allowed: &(dyn Fn() -> bool + Sync),
) -> Result<(), String> {
    platform::unlock(username, password, allowed).await
}

/// Legacy surface. Starting a caller-supplied executable with elevated rights is refused.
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

/// A locally confirmed install may elevate this executable. Only use the
/// helper shipped next to this application. An already installed daemon is
/// never an upgrade source, nor is the repository currently open in the UI.
pub fn find_service_binary() -> Option<PathBuf> {
    bundled_service_binary(&crate::binaries::package_entrypoint()?)
}

fn bundled_service_binary(executable: &Path) -> Option<PathBuf> {
    let dir = executable.parent()?;
    #[cfg(debug_assertions)]
    let dir = if dir.ends_with("deps") || dir.ends_with("examples") {
        dir.parent()?
    } else {
        dir
    };
    let helper = dir.join(SERVICE_BINARY_BASENAME);
    // Unlike development media assets, this helper can request elevation.
    crate::binaries::packaged_executable(&helper, false).then_some(helper)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn service_upgrade_requires_the_packaged_sibling() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("app");
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("OpenBitFun");
        let helper = dir.join(SERVICE_BINARY_BASENAME);
        let other = temp.path().join(SERVICE_BINARY_BASENAME);
        std::fs::write(&other, b"older helper").unwrap();
        assert!(bundled_service_binary(&exe).is_none());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&other, &helper).unwrap();
            assert!(bundled_service_binary(&exe).is_none());
            std::fs::remove_file(&helper).unwrap();
        }
        std::fs::write(&helper, b"current helper").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert_eq!(bundled_service_binary(&exe), Some(helper));
    }

    #[test]
    fn cancellation_is_not_an_install_prompt_and_an_ipc_copy_can_be_wiped() {
        use zeroize::Zeroize;
        assert_eq!(
            service_error("unlock_windows_setup_required", "unlock_disabled".into()),
            "unlock_disabled"
        );
        assert_eq!(
            service_error("unlock_macos_service_required", "offline".into()),
            "unlock_macos_service_required: offline"
        );
        let mut request = ServiceRequest::Unlock {
            username: "fixture".into(),
            password: "sample".into(),
        };
        request.zeroize();
        assert!(matches!(request, ServiceRequest::Unlock {password,..} if password.is_empty()));
    }

    #[test]
    fn older_helper_never_receives_stored_credentials() {
        let mut old: ServiceResponse =
            serde_json::from_str(r#"{"ok":true,"asSystem":true,"pid":78}"#).unwrap();
        assert!(!old.supports_unlock());
        old.session_bound_unlock = true;
        assert!(old.supports_unlock());
        old.as_system = false;
        assert!(!old.supports_unlock());
    }

    #[tokio::test]
    async fn ipc_rejects_overlong_or_partial_frames() {
        let mut input: &[u8] = b"test\npartial";
        assert_eq!(read_frame(&mut input).await.unwrap().as_str(), "test\n");
        assert!(read_frame(&mut input).await.is_err());
        let oversized = "x".repeat(8192) + "\n";
        assert!(read_frame(&mut oversized.as_bytes()).await.is_err());
    }
}

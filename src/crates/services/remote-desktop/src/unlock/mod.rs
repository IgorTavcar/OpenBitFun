//! Host-local encrypted device unlock manager ("允许解锁设备").
//!
//! Security & privacy invariants:
//! - Disabled (`false`) by default; enabled only by an explicit local user action on THIS device.
//! - The device password is encrypted locally via `openbitfun_services_core::credential_vault`
//!   (AES-256-GCM, `0600` key + vault files in the local OpenBitFun home directory).
//! - The password is NEVER synced, NEVER logged, NEVER sent over OBP, and NEVER returned by any
//!   status endpoint. Turning the setting off immediately deletes both the opt-in marker and the
//!   encrypted vault entry.

use std::path::{Path, PathBuf};

use openbitfun_product_domains::remote_desktop::{
    RemoteDesktopSetUnlockRequest, RemoteDesktopUnlockStatusResponse,
};
use openbitfun_services_core::credential_vault::CredentialVault;
use serde::{Deserialize, Serialize};

pub mod rfb_ard;

#[cfg(target_os = "macos")]
pub(crate) mod macos;
#[cfg(target_os = "macos")]
use macos as platform;

#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
use windows as platform;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
use linux as platform;

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
mod platform {
    pub fn is_supported() -> bool {
        false
    }
    pub fn current_username() -> String {
        String::new()
    }
    pub fn is_screen_locked() -> bool {
        false
    }
    pub fn verify_local_password(_username: &str, _password: &str) -> Result<(), String> {
        Err(
            "unlock_unsupported_platform: remote device unlock is not supported on this OS"
                .to_string(),
        )
    }
    pub fn is_helper_ready() -> bool {
        false
    }
    pub fn setup_reason() -> Option<String> {
        Some("unlock_unsupported_platform".to_string())
    }
    pub async fn ensure_helper_ready(_username: &str) -> Result<(), String> {
        Err(
            "unlock_unsupported_platform: remote device unlock is not supported on this OS"
                .to_string(),
        )
    }
    pub async fn unlock_screen(_username: &str, _password: &str) -> Result<(), String> {
        Err(
            "unlock_unsupported_platform: remote device unlock is not supported on this OS"
                .to_string(),
        )
    }
}

const VAULT_ENTRY: &str = "local_unlock_credential";
const ENABLED_MARKER_FILE: &str = "device_identity.remote-unlock-enabled";

#[derive(Serialize, Deserialize)]
struct StoredUnlockCredential {
    username: String,
    password: String,
}

impl std::fmt::Debug for StoredUnlockCredential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StoredUnlockCredential")
            .field("username", &self.username)
            .field("password", &"[REDACTED]")
            .finish()
    }
}

/// Manages local-only opt-in state, encrypted password storage, and OS lock-screen unlock.
pub struct RemoteUnlockManager {
    root_dir: PathBuf,
    vault: CredentialVault,
}

impl Default for RemoteUnlockManager {
    fn default() -> Self {
        Self::new()
    }
}

impl RemoteUnlockManager {
    pub fn new() -> Self {
        Self::with_dir(resolve_unlock_home_dir())
    }

    pub fn with_dir(root_dir: PathBuf) -> Self {
        let key_path = root_dir.join("remote_unlock.key");
        let vault_path = root_dir.join("remote_unlock.vault");
        Self {
            root_dir,
            vault: CredentialVault::new(key_path, vault_path),
        }
    }

    fn marker_path(&self) -> PathBuf {
        self.root_dir.join(ENABLED_MARKER_FILE)
    }

    /// Returns `true` when the user opted in locally on this device (default: `false`).
    pub fn is_enabled(&self) -> bool {
        self.marker_path().is_file()
    }

    /// Returns `true` when the OS currently reports an active lock screen / secure desktop.
    pub fn is_screen_locked(&self) -> bool {
        platform::is_screen_locked()
    }

    /// Reads the non-sensitive local unlock status (never includes the password).
    pub async fn status(&self) -> RemoteDesktopUnlockStatusResponse {
        let enabled = self.is_enabled();
        let stored = self.load_credential().await.ok().flatten();
        let has_password = stored.is_some();
        let username = stored
            .map(|c| c.username)
            .filter(|u| !u.is_empty())
            .unwrap_or_else(platform::current_username);
        RemoteDesktopUnlockStatusResponse {
            enabled: enabled && has_password,
            has_password,
            supported: platform::is_supported(),
            helper_ready: platform::is_helper_ready(),
            setup_reason: platform::setup_reason(),
            username,
            platform: std::env::consts::OS.to_string(),
            screen_locked: platform::is_screen_locked(),
        }
    }

    /// Enables or disables "Allow unlocking this device".
    ///
    /// - Disabling immediately wipes both the opt-in marker and encrypted password.
    /// - Enabling verifies the password locally, ensures the OS unlock prerequisite is ready,
    ///   encrypts the credential strictly on this machine, and creates the opt-in marker.
    pub async fn configure(
        &self,
        request: RemoteDesktopSetUnlockRequest,
    ) -> Result<RemoteDesktopUnlockStatusResponse, String> {
        if !request.enabled {
            self.disable_and_wipe().await?;
            return Ok(self.status().await);
        }

        if !platform::is_supported() {
            return Err(
                "unlock_unsupported_platform: remote device unlock is not supported on this OS"
                    .to_string(),
            );
        }

        let existing = self.load_credential().await.ok().flatten();
        let username = request
            .username
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| {
                existing
                    .as_ref()
                    .map(|c| c.username.clone())
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or_else(platform::current_username);

        let password = match request.password.filter(|p| !p.is_empty()) {
            Some(p) => p,
            None => match existing {
                Some(c) if !c.password.is_empty() => c.password,
                _ => {
                    return Err(
                        "unlock_password_required: please enter this device's login password"
                            .to_string(),
                    );
                }
            },
        };

        // 1. Validate password locally before persisting.
        let verify_user = username.clone();
        let verify_pass = password.clone();
        tokio::task::spawn_blocking(move || {
            platform::verify_local_password(&verify_user, &verify_pass)
        })
        .await
        .map_err(|e| format!("password verification task failed: {e}"))??;

        // 2. Ensure OS lock-screen unlock prerequisite (macOS Screen Sharing / Windows UAC helper / Linux loginctl).
        platform::ensure_helper_ready(&username).await?;

        // 3. Encrypt and persist strictly locally on this device.
        self.store_credential(&StoredUnlockCredential { username, password })
            .await?;
        self.write_marker()?;

        log::info!("Local remote device unlock enabled (credential encrypted on this device only)");
        Ok(self.status().await)
    }

    /// Immediately disables remote unlock and deletes the encrypted password from disk.
    pub async fn disable_and_wipe(&self) -> Result<(), String> {
        let marker = self.marker_path();
        if let Err(err) = std::fs::remove_file(&marker) {
            if err.kind() != std::io::ErrorKind::NotFound {
                return Err(format!("failed to clear remote unlock marker: {err}"));
            }
        }
        self.vault
            .remove(VAULT_ENTRY)
            .await
            .map_err(|e| format!("failed to wipe stored unlock credential: {e}"))?;
        log::info!("Local remote device unlock disabled and credential wiped");
        Ok(())
    }

    /// Unlocks this host if it is currently locked and both `remote_control_allowed` and
    /// local "Allow unlocking this device" are enabled.
    ///
    /// Returns `Ok(true)` if an unlock was performed, `Ok(false)` if the screen was already unlocked.
    pub async fn unlock_if_locked(&self, remote_control_allowed: bool) -> Result<bool, String> {
        if !self.is_screen_locked() {
            return Ok(false);
        }
        self.unlock_now(remote_control_allowed).await
    }

    /// Explicitly attempts to unlock this host using its locally stored credential.
    pub async fn unlock_now(&self, remote_control_allowed: bool) -> Result<bool, String> {
        if !remote_control_allowed {
            return Err(
                "remote_control_disabled: Allow other devices to control this device is turned off"
                    .to_string(),
            );
        }
        if !self.is_screen_locked() {
            return Ok(false);
        }
        if !self.is_enabled() {
            return Err(
                "unlock_disabled: target device is locked and Allow unlocking this device is turned off"
                    .to_string(),
            );
        }
        let cred = self
            .load_credential()
            .await
            .map_err(|e| format!("unlock_credential_unreadable: {e}"))?
            .ok_or_else(|| {
                "unlock_disabled: no local device password is stored on this device".to_string()
            })?;
        platform::unlock_screen(&cred.username, &cred.password).await?;
        Ok(true)
    }

    async fn store_credential(&self, cred: &StoredUnlockCredential) -> Result<(), String> {
        let payload = serde_json::to_vec(cred)
            .map_err(|e| format!("failed to encode unlock credential: {e}"))?;
        self.vault
            .set(VAULT_ENTRY, &payload)
            .await
            .map_err(|e| format!("failed to encrypt local unlock credential: {e}"))
    }

    async fn load_credential(&self) -> Result<Option<StoredUnlockCredential>, String> {
        let raw = self
            .vault
            .get(VAULT_ENTRY)
            .await
            .map_err(|e| format!("failed to read local unlock credential: {e}"))?;
        let Some(bytes) = raw else {
            return Ok(None);
        };
        let cred: StoredUnlockCredential = serde_json::from_slice(&bytes)
            .map_err(|e| format!("failed to decode local unlock credential: {e}"))?;
        Ok(Some(cred))
    }

    fn write_marker(&self) -> Result<(), String> {
        if let Some(parent) = self.marker_path().parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create unlock config dir: {e}"))?;
        }
        write_private_marker(&self.marker_path())
    }
}

fn write_private_marker(path: &Path) -> Result<(), String> {
    std::fs::write(path, b"1").map_err(|e| format!("failed to write remote unlock marker: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn resolve_unlock_home_dir() -> PathBuf {
    if let Ok(path) = std::env::var("OPENBITFUN_DEVICE_IDENTITY_PATH") {
        let trimmed = path.trim();
        if !trimmed.is_empty() {
            if let Some(parent) = Path::new(trimmed).parent() {
                return parent.to_path_buf();
            }
        }
    }
    if let Ok(home) = std::env::var("OPENBITFUN_HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    dirs::home_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join(".openbitfun")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn defaults_to_disabled_and_wipes_credential_on_disable() {
        let dir = tempfile::tempdir().unwrap();
        let mgr = RemoteUnlockManager::with_dir(dir.path().to_path_buf());

        let initial = mgr.status().await;
        assert!(!initial.enabled);
        assert!(!initial.has_password);

        // Simulate storing an encrypted credential + marker, then disabling.
        mgr.store_credential(&StoredUnlockCredential {
            username: "tester".to_string(),
            password: "secret-password".to_string(),
        })
        .await
        .unwrap();
        mgr.write_marker().unwrap();

        let enabled = mgr.status().await;
        assert!(enabled.enabled);
        assert!(enabled.has_password);
        assert_eq!(enabled.username, "tester");

        // Vault file on disk must never contain plaintext password.
        let vault_text = std::fs::read_to_string(dir.path().join("remote_unlock.vault")).unwrap();
        assert!(!vault_text.contains("secret-password"));

        let after_disable = mgr
            .configure(RemoteDesktopSetUnlockRequest {
                enabled: false,
                password: None,
                username: None,
            })
            .await
            .unwrap();
        assert!(!after_disable.enabled);
        assert!(!after_disable.has_password);
        assert!(!dir.path().join(ENABLED_MARKER_FILE).exists());
        assert!(!dir.path().join("remote_unlock.vault").exists());
    }

    #[tokio::test]
    async fn enabling_without_password_returns_explicit_error() {
        let dir = tempfile::tempdir().unwrap();
        let mgr = RemoteUnlockManager::with_dir(dir.path().to_path_buf());
        let err = mgr
            .configure(RemoteDesktopSetUnlockRequest {
                enabled: true,
                password: None,
                username: None,
            })
            .await
            .unwrap_err();
        assert!(err.contains("unlock_password_required"), "got: {err}");
        assert!(!mgr.is_enabled());
    }
}

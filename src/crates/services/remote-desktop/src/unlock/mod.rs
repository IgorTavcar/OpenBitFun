//! Host-local encrypted device unlock manager ("允许解锁设备").
//!
//! Security & privacy invariants:
//! - Disabled (`false`) by default; enabled only by an explicit local user action on THIS device.
//! - The device password is encrypted locally via `openbitfun_services_core::credential_vault`
//!   (AES-256-GCM, `0600` key + vault files in the local OpenBitFun home directory).
//! - The native UI submits the password in-process. The host never sends the
//!   saved password to a controller, logs it or returns it in a status reply.
//!   Disabling deletes both the opt-in marker and encrypted vault entry.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use openbitfun_product_domains::remote_desktop::{
    RemoteDesktopSetUnlockRequest, RemoteDesktopUnlockStatusResponse,
};
use openbitfun_services_core::credential_vault::CredentialVault;
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;
use zeroize::{Zeroize, Zeroizing};

#[cfg(target_os = "macos")]
pub(crate) mod macos;
#[cfg(target_os = "macos")]
use macos as platform;

#[cfg(target_os = "windows")]
pub(crate) mod windows;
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
    pub(super) fn screen_state() -> super::ScreenState {
        super::ScreenState::Unavailable
    }
    pub fn verify_local_password(_username: &str, _password: &str) -> Result<(), String> {
        Err(
            "unlock_unsupported_platform: remote device unlock is not supported on this OS"
                .to_string(),
        )
    }
    pub async fn setup_reason() -> Option<String> {
        Some("unlock_unsupported_platform".to_string())
    }
    pub async fn ensure_helper_ready(_username: &str) -> Result<(), String> {
        Err(
            "unlock_unsupported_platform: remote device unlock is not supported on this OS"
                .to_string(),
        )
    }
    pub async fn unlock_screen(
        _username: &str,
        _password: &str,
        _allowed: &(dyn Fn() -> bool + Sync),
    ) -> Result<(), String> {
        Err(
            "unlock_unsupported_platform: remote device unlock is not supported on this OS"
                .to_string(),
        )
    }
}

const VAULT_ENTRY: &str = "local_unlock_credential";
const ENABLED_MARKER_FILE: &str = "device_identity.remote-unlock-enabled";

/// Only a confirmed lock of this account can be an unlock target. An inactive
/// session, an unknown desktop or a UAC prompt must never receive a credential.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ScreenState {
    Available,
    Locked,
    Unavailable,
}

impl ScreenState {
    fn needs_unlock(self) -> Result<bool, String> {
        match self {
            Self::Available => Ok(false),
            Self::Locked => Ok(true),
            Self::Unavailable => {
                Err("unlock_not_confirmed: interactive session unavailable".into())
            }
        }
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(crate) fn username_for_uid(uid: libc::uid_t) -> Option<String> {
    // getpwuid shares storage across threads. The login name comes from the OS
    // account database, not a caller-controlled USER or LOGNAME environment.
    let mut storage = vec![0u8; 16384];
    let mut record = std::mem::MaybeUninit::<libc::passwd>::uninit();
    let mut result = std::ptr::null_mut();
    // SAFETY: getpwuid_r populates record with pointers into storage. Both
    // remain alive until the name has been copied.
    unsafe {
        if libc::getpwuid_r(
            uid,
            record.as_mut_ptr(),
            storage.as_mut_ptr().cast(),
            storage.len(),
            &mut result,
        ) != 0
            || result.is_null()
            || (*result).pw_name.is_null()
        {
            return None;
        }
        std::ffi::CStr::from_ptr((*result).pw_name)
            .to_str()
            .ok()
            .filter(|name| !name.is_empty())
            .map(str::to_owned)
    }
}

fn check_account(username: &str, current: &str) -> Result<(), String> {
    if current.is_empty()
        || !(username == current || (cfg!(windows) && username.eq_ignore_ascii_case(current)))
    {
        return Err("unlock_invalid_username: only the current OS account can opt in".into());
    }
    Ok(())
}

pub(crate) fn check_password(password: &str) -> Result<(), String> {
    // Older native helpers used line-delimited input. Never send a truncated
    // credential or multiple control sequences to an authentication provider.
    if password.is_empty() || password.len() > 1024 || password.contains(['\0', '\r', '\n']) {
        return Err("unlock_password_required: enter a valid local login password".into());
    }
    Ok(())
}

/// Revalidate the original controller immediately before issuing an OS lock.
/// A successful lock can itself retire that session while awaiting confirmation.
fn require_lock_session(allowed: &(dyn Fn() -> bool + Send + Sync)) -> Result<(), String> {
    if allowed() {
        Ok(())
    } else {
        Err("lock_session_changed".into())
    }
}

#[derive(Serialize, Deserialize)]
struct StoredUnlockCredential {
    username: String,
    password: String,
}

impl Drop for StoredUnlockCredential {
    fn drop(&mut self) {
        self.password.zeroize();
    }
}

impl std::fmt::Debug for StoredUnlockCredential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StoredUnlockCredential")
            .field("username", &self.username)
            .field("password", &"[REDACTED]")
            .finish()
    }
}

struct LocalStorage {
    dir: PathBuf,
    vault: CredentialVault,
}

/// Manages local-only opt-in state, encrypted password storage, and OS lock-screen unlock.
pub struct RemoteUnlockManager {
    storage: Option<LocalStorage>,
    revision: AtomicU64,
    commit: Mutex<()>,
    #[cfg(test)]
    pub(crate) screen_override: Option<std::sync::Arc<dyn Fn() -> ScreenState + Send + Sync>>,
}

impl Default for RemoteUnlockManager {
    fn default() -> Self {
        Self::new()
    }
}

impl RemoteUnlockManager {
    pub fn new() -> Self {
        Self::with_home(resolve_unlock_home_dir(
            std::env::var("OPENBITFUN_DEVICE_IDENTITY_PATH")
                .ok()
                .as_deref(),
            std::env::var_os("OPENBITFUN_HOME").map(PathBuf::from),
            std::env::var_os("OPENBITFUN_E2E_HOME").map(PathBuf::from),
            dirs::home_dir(),
        ))
    }

    pub fn with_dir(root_dir: PathBuf) -> Self {
        Self::with_home(Some(root_dir))
    }

    fn with_home(home: Option<PathBuf>) -> Self {
        Self {
            storage: home.map(|dir| LocalStorage {
                vault: CredentialVault::new(
                    dir.join("remote_unlock.key"),
                    dir.join("remote_unlock.vault"),
                ),
                dir,
            }),
            revision: AtomicU64::new(0),
            commit: Mutex::new(()),
            #[cfg(test)]
            screen_override: None,
        }
    }

    fn storage(&self) -> Result<&LocalStorage, String> {
        self.storage
            .as_ref()
            .ok_or_else(|| "unlock_credential_unreadable: device home unavailable".into())
    }

    fn marker_path(&self) -> Result<PathBuf, String> {
        Ok(self.storage()?.dir.join(ENABLED_MARKER_FILE))
    }

    /// Returns `true` when the user opted in locally on this device (default: `false`).
    pub fn is_enabled(&self) -> bool {
        let Ok(marker) = self.marker_path() else {
            return false;
        };
        std::fs::symlink_metadata(&marker).is_ok_and(|m| m.is_file() && m.len() == 1)
            && std::fs::read(&marker).is_ok_and(|bytes| bytes == b"1")
    }

    fn current_username(&self) -> String {
        // An injected session must not depend on who is logged into the
        // test runner, or on any interactive user being present at all.
        #[cfg(test)]
        if self.screen_override.is_some() {
            return "remote-qa".into();
        }
        platform::current_username()
    }

    async fn setup_reason(&self) -> Option<String> {
        #[cfg(test)]
        if self.screen_override.is_some() {
            return None;
        }
        platform::setup_reason().await
    }

    fn screen_state(&self) -> ScreenState {
        #[cfg(test)]
        if let Some(state) = &self.screen_override {
            return state();
        }
        platform::screen_state()
    }

    /// Refresh the Linux logind snapshot once for concurrent controllers.
    /// File and clipboard requests only consult the bounded, cached snapshot.
    pub(crate) async fn refresh(&self) {
        #[cfg(test)]
        if self.screen_override.is_some() {
            return;
        }
        #[cfg(target_os = "linux")]
        linux::refresh().await;
    }

    /// Returns `true` when the OS currently reports an active lock screen / secure desktop.
    pub fn is_screen_locked(&self) -> bool {
        self.screen_state() != ScreenState::Available
    }

    /// Availability for the current interactive login. Refresh the Linux
    /// snapshot before advertising it. Locking needs no stored password.
    pub(crate) fn supports_lock(&self) -> bool {
        #[cfg(test)]
        if self.screen_override.is_some() {
            return self.screen_state() != ScreenState::Unavailable;
        }
        #[cfg(any(target_os = "windows", target_os = "linux"))]
        return platform::supports_lock();
        // macOS display sleep and the screensaver do not guarantee a lock.
        #[cfg(not(any(target_os = "windows", target_os = "linux")))]
        false
    }

    /// Lock only this process's active graphical login. The caller owns
    /// control authorization. Never use a credential, service or hotkey.
    pub(crate) async fn lock_current(
        &self,
        allowed: impl Fn() -> bool + Send + Sync,
    ) -> Result<(), String> {
        require_lock_session(&allowed)?;
        #[cfg(test)]
        {
            if let Some(screen) = &self.screen_override {
                let state = screen();
                require_lock_session(&allowed)?;
                return match state {
                    ScreenState::Locked => Ok(()),
                    ScreenState::Available => Err("lock_not_confirmed".into()),
                    ScreenState::Unavailable => Err("lock_unsupported".into()),
                };
            }
            // Ordinary unit tests must not lock the developer's machine.
            if !cfg!(target_os = "linux")
                || std::env::var("OPENBITFUN_RD_LOCK_TEST").as_deref() != Ok("disposable-vm")
                || self.current_username() != "deskfixture"
            {
                return Err("lock_unsupported".into());
            }
        }
        #[cfg(any(target_os = "windows", target_os = "linux"))]
        {
            // Serialize with automatic unlock in both the desktop and CLI.
            let _attempt = self.exclusive_attempt().map_err(|_| "lock_failed")?;
            tokio::time::timeout(
                std::time::Duration::from_secs(5),
                platform::lock_current(&allowed),
            )
            .await
            .map_err(|_| "lock_not_confirmed")?
        }
        #[cfg(not(any(target_os = "windows", target_os = "linux")))]
        Err("lock_unsupported".into())
    }

    /// A headless daemon cannot capture a desktop, even when another process
    /// belonging to this account has an active graphical login.
    pub(crate) fn display_error(&self) -> Option<&'static str> {
        #[cfg(target_os = "linux")]
        {
            #[cfg(test)]
            if self.screen_override.is_some() {
                return None;
            }
            if linux::headless() {
                return Some("linux_headless_no_display");
            }
        }
        None
    }

    pub(crate) async fn can_unlock(&self) -> bool {
        if !self.is_enabled() {
            return false;
        }
        let status = self.status().await;
        status.enabled && status.helper_ready
    }

    /// Refuse a protected, view-only or non-consenting host before creating
    /// media endpoints. Return whether this open actually targeted a lock.
    pub(crate) async fn preflight(&self, view_only: bool) -> Result<bool, String> {
        if let Some(code) = self.display_error() {
            return Err(code.into());
        }
        self.refresh().await;
        if !self.screen_state().needs_unlock()? {
            return Ok(false);
        }
        if view_only || !self.is_enabled() {
            return Err(
                "unlock_disabled: automatic unlock is unavailable for this connection".into(),
            );
        }
        Ok(true)
    }

    /// Reads the non-sensitive local unlock status (never includes the password).
    pub async fn status(&self) -> RemoteDesktopUnlockStatusResponse {
        self.refresh().await;
        let enabled = self.is_enabled();
        let stored = self.load_credential().await;
        let username = self.current_username();
        let helper_reason = self.setup_reason().await;
        let helper_ready = helper_reason.is_none();
        let (has_password, setup_reason) = match stored {
            Err(_) => (false, Some("unlock_credential_unreadable".into())),
            Ok(Some(cred)) if check_account(&cred.username, &username).is_err() => {
                (false, Some("unlock_invalid_username".into()))
            }
            Ok(Some(cred)) if check_password(&cred.password).is_err() => {
                (false, Some("unlock_credential_unreadable".into()))
            }
            Ok(Some(_)) if !enabled => (true, Some("unlock_reconfirmation_required".into())),
            Ok(Some(_)) => (true, helper_reason),
            Ok(None) => (false, helper_reason),
        };
        RemoteDesktopUnlockStatusResponse {
            enabled: enabled && has_password,
            has_password,
            supported: platform::is_supported(),
            helper_ready,
            setup_reason,
            username,
            platform: std::env::consts::OS.to_string(),
            screen_locked: self.is_screen_locked(),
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

        self.storage()?;
        if !platform::is_supported() {
            return Err(
                "unlock_unsupported_platform: remote device unlock is not supported on this OS"
                    .to_string(),
            );
        }

        let revision = self.revision.load(Ordering::Acquire);
        let username = self.current_username();
        if let Some(name) = request
            .username
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            check_account(name, &username)?;
        }

        let password = match request.password.filter(|p| !p.is_empty()) {
            Some(p) => p,
            None => match self.load_credential().await? {
                Some(mut c) if check_account(&c.username, &username).is_ok() => {
                    std::mem::take(&mut c.password)
                }
                _ => {
                    return Err(
                        "unlock_password_required: please enter this device's login password"
                            .to_string(),
                    );
                }
            },
        };
        let credential = StoredUnlockCredential { username, password };
        if credential.username.is_empty() {
            return Err("unlock_invalid_username".into());
        }
        check_password(&credential.password)?;
        self.refresh().await;
        if self.is_screen_locked() {
            return Err("unlock_not_confirmed".into());
        }

        #[cfg(test)]
        if self.screen_override.is_some() {
            return Err("fixture refused access to real OS authentication".into());
        }

        // 1. Validate password locally before persisting.
        let verify_user = credential.username.clone();
        let verify_pass = Zeroizing::new(credential.password.clone());
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            tokio::task::spawn_blocking(move || {
                platform::verify_local_password(&verify_user, &verify_pass)
            }),
        )
        .await
        .map_err(|_| "unlock_auth_failed: password verification timed out")?
        .map_err(|_| "unlock_auth_failed: password verification worker failed")??;

        // 2. A disable while the OS prompt is open always wins.
        self.require_revision(revision)?;
        platform::ensure_helper_ready(&credential.username).await?;
        self.refresh().await;
        if self.is_screen_locked() {
            return Err("unlock_not_confirmed".into());
        }

        // 3. Encrypt and persist strictly locally on this device.
        let _commit = self.commit.lock().await;
        let _attempt = self.exclusive_attempt()?;
        self.require_revision(revision)?;
        self.store_credential(&credential).await?;
        self.require_revision(revision)?;
        self.write_marker()?;
        self.revision.fetch_add(1, Ordering::AcqRel);
        drop(_attempt);
        drop(_commit);

        log::info!("Local remote device unlock enabled (credential encrypted on this device only)");
        Ok(self.status().await)
    }

    fn exclusive_attempt(&self) -> Result<std::fs::File, String> {
        // CLI and desktop hosts can share the same vault. The advisory lock
        // prevents a second process from replaying the same OS challenge.
        let dir = &self.storage()?.dir;
        std::fs::create_dir_all(dir)
            .map_err(|_| "unlock_credential_unreadable: device home unavailable")?;
        let mut options = std::fs::OpenOptions::new();
        options.read(true).write(true).create(true).truncate(false);
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
        }
        // The vault itself already owns remote_unlock.lock and update.lock.
        let lock = options
            .open(dir.join("remote_unlock.attempt.lock"))
            .map_err(|_| "unlock_not_confirmed: unlock coordination unavailable")?;
        fs2::FileExt::try_lock_exclusive(&lock)
            .map_err(|_| "unlock_not_confirmed: unlock already in progress")?;
        Ok(lock)
    }

    fn require_revision(&self, expected: u64) -> Result<(), String> {
        if self.revision.load(Ordering::Acquire) == expected {
            Ok(())
        } else {
            Err("unlock_disabled: unlock settings changed".into())
        }
    }

    /// Immediately disables remote unlock and deletes the encrypted password from disk.
    pub async fn disable_and_wipe(&self) -> Result<(), String> {
        self.revision.fetch_add(1, Ordering::AcqRel);
        let _commit = self.commit.lock().await;
        let marker = std::fs::remove_file(self.marker_path()?);
        // Even when the marker is malformed or unwritable, attempt credential
        // removal independently. Either failure still reaches the local user.
        self.storage()?
            .vault
            .remove(VAULT_ENTRY)
            .await
            .map_err(|e| format!("failed to wipe stored unlock credential: {e}"))?;
        if let Err(err) = marker {
            if err.kind() != std::io::ErrorKind::NotFound {
                return Err(format!("failed to clear remote unlock marker: {err}"));
            }
        }
        log::info!("Local remote device unlock disabled and credential wiped");
        Ok(())
    }

    /// Unlocks this host if it is currently locked and both `remote_control_allowed` and
    /// local "Allow unlocking this device" are enabled.
    ///
    /// Returns `Ok(true)` if an unlock was performed, `Ok(false)` if the screen was already unlocked.
    pub async fn unlock_if_locked(&self, remote_control_allowed: bool) -> Result<bool, String> {
        self.unlock_now(remote_control_allowed).await
    }

    /// Explicitly attempts to unlock this host using its locally stored credential.
    pub async fn unlock_now(&self, remote_control_allowed: bool) -> Result<bool, String> {
        self.unlock_guarded(false, || remote_control_allowed).await
    }

    pub(crate) async fn unlock_guarded(
        &self,
        view_only: bool,
        allowed: impl Fn() -> bool + Sync,
    ) -> Result<bool, String> {
        if !allowed() {
            return Err(
                "remote_control_disabled: Allow other devices to control this device is turned off"
                    .to_string(),
            );
        }
        let revision = self.revision.load(Ordering::Acquire);
        if !self.preflight(view_only).await? {
            return Ok(false);
        }
        let _attempt = self.exclusive_attempt()?;
        let cred = self
            .load_credential()
            .await
            .map_err(|e| format!("unlock_credential_unreadable: {e}"))?
            .ok_or_else(|| {
                "unlock_disabled: no local device password is stored on this device".to_string()
            })?;
        check_account(&cred.username, &self.current_username())?;
        check_password(&cred.password)?;
        let authorized =
            || allowed() && self.require_revision(revision).is_ok() && self.is_enabled();
        if !authorized() {
            return Err("unlock_disabled".into());
        }
        if !self.screen_state().needs_unlock()? {
            return Ok(false);
        }
        #[cfg(test)]
        if self.screen_override.is_some() {
            return Err("fixture refused access to real OS authentication".into());
        }
        let result = platform::unlock_screen(&cred.username, &cred.password, &authorized).await;
        if let Err(error) = result {
            self.suspend_rejected_credential(revision, &error).await?;
            return Err(error);
        }
        if !authorized() || self.is_screen_locked() {
            return Err("unlock_not_confirmed".into());
        }
        Ok(true)
    }

    /// A stale password must not be replayed by transport retries. Suspend the
    /// opt-in after a negative OS response while retaining the encrypted vault
    /// for explicit local reconfiguration. A transient IPC failure is distinct.
    async fn suspend_rejected_credential(&self, revision: u64, error: &str) -> Result<(), String> {
        if !error.starts_with("unlock_invalid_password")
            && !error.starts_with("unlock_still_locked")
        {
            return Ok(());
        }
        let _commit = self.commit.lock().await;
        if self.require_revision(revision).is_ok() && self.is_enabled() {
            std::fs::remove_file(self.marker_path()?)
                .map_err(|_| "unlock_auth_failed: could not suspend the rejected credential")?;
            self.revision.fetch_add(1, Ordering::AcqRel);
        }
        Ok(())
    }

    async fn store_credential(&self, cred: &StoredUnlockCredential) -> Result<(), String> {
        let payload = Zeroizing::new(
            serde_json::to_vec(cred)
                .map_err(|e| format!("failed to encode unlock credential: {e}"))?,
        );
        self.storage()?
            .vault
            .set(VAULT_ENTRY, &payload)
            .await
            .map_err(|e| format!("failed to encrypt local unlock credential: {e}"))
    }

    async fn load_credential(&self) -> Result<Option<StoredUnlockCredential>, String> {
        let raw = self
            .storage()?
            .vault
            .get(VAULT_ENTRY)
            .await
            .map_err(|e| format!("failed to read local unlock credential: {e}"))?;
        let Some(bytes) = raw else {
            return Ok(None);
        };
        let bytes = Zeroizing::new(bytes);
        let cred: StoredUnlockCredential = serde_json::from_slice(&bytes)
            .map_err(|e| format!("failed to decode local unlock credential: {e}"))?;
        Ok(Some(cred))
    }

    fn write_marker(&self) -> Result<(), String> {
        let marker = self.marker_path()?;
        if let Some(parent) = marker.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create unlock config dir: {e}"))?;
        }
        write_private_marker(&marker)
    }
}

fn write_private_marker(path: &Path) -> Result<(), String> {
    use std::io::Write;
    let mut staged = tempfile::NamedTempFile::new_in(path.parent().ok_or("invalid unlock path")?)
        .map_err(|e| format!("failed to stage remote unlock marker: {e}"))?;
    staged
        .write_all(b"1")
        .map_err(|e| format!("failed to write remote unlock marker: {e}"))?;
    staged
        .persist(path)
        .map_err(|e| format!("failed to commit remote unlock marker: {e}"))?;
    Ok(())
}

/// Match the device identity's product namespace and explicit profile paths.
/// A profile without a user home cannot borrow another user's temp directory
/// or the default product's saved login. Existing default paths are unchanged.
fn resolve_unlock_home_dir(
    identity: Option<&str>,
    home: Option<PathBuf>,
    e2e_home: Option<PathBuf>,
    user_home: Option<PathBuf>,
) -> Option<PathBuf> {
    if let Some(path) = identity.map(str::trim).filter(|s| !s.is_empty()) {
        return Path::new(path).parent().map(Path::to_path_buf);
    }
    home.filter(|p| !p.as_os_str().is_empty())
        .or_else(|| e2e_home.filter(|p| !p.as_os_str().is_empty()))
        .or_else(|| {
            user_home.map(|p| {
                p.join(openbitfun_services_core::product_identity::hidden_data_directory())
            })
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn lock_needs_a_confirmed_session_lock_and_no_unlock_credential() {
        let dir = tempfile::tempdir().unwrap();
        let mut mgr = RemoteUnlockManager::with_dir(dir.path().into());
        for (state, supported, expected) in [
            (ScreenState::Available, true, Err("lock_not_confirmed")),
            (ScreenState::Locked, true, Ok(())),
            (ScreenState::Unavailable, false, Err("lock_unsupported")),
        ] {
            mgr.screen_override = Some(std::sync::Arc::new(move || state));
            assert_eq!(mgr.supports_lock(), supported);
            assert_eq!(
                mgr.lock_current(|| true).await,
                expected.map_err(str::to_owned)
            );
        }
        assert!(std::fs::read_dir(dir.path()).unwrap().next().is_none());
    }

    #[tokio::test]
    async fn lock_rechecks_the_same_controller_after_the_os_probe() {
        use std::sync::{atomic::AtomicBool, Arc};

        let dir = tempfile::tempdir().unwrap();
        let mut mgr = RemoteUnlockManager::with_dir(dir.path().into());
        mgr.screen_override = Some(Arc::new(|| panic!("revoked before probing the desktop")));
        assert_eq!(
            mgr.lock_current(|| false).await.unwrap_err(),
            "lock_session_changed"
        );

        let active = Arc::new(AtomicBool::new(true));
        let during_probe = active.clone();
        mgr.screen_override = Some(Arc::new(move || {
            during_probe.store(false, Ordering::Release);
            ScreenState::Locked
        }));
        assert_eq!(
            mgr.lock_current(|| active.load(Ordering::Acquire))
                .await
                .unwrap_err(),
            "lock_session_changed"
        );
        assert!(std::fs::read_dir(dir.path()).unwrap().next().is_none());
    }

    fn interactive_session(dir: &std::path::Path) -> RemoteUnlockManager {
        let mut mgr = RemoteUnlockManager::with_dir(dir.to_owned());
        mgr.screen_override = Some(std::sync::Arc::new(|| ScreenState::Available));
        mgr
    }

    #[tokio::test]
    async fn isolated_profile_never_inherits_the_default_profiles_consent() {
        let root = tempfile::tempdir().unwrap();
        let user = root.path().to_owned();
        let default = resolve_unlock_home_dir(None, None, None, Some(user.clone())).unwrap();
        assert_eq!(
            default,
            user.join(openbitfun_services_core::product_identity::hidden_data_directory())
        );
        let source = RemoteUnlockManager::with_dir(default);
        source.write_marker().unwrap();
        let isolated = user.join("isolated");
        let e2e = resolve_unlock_home_dir(None, None, Some(isolated.clone()), Some(user.clone()));
        assert_eq!(e2e.as_ref(), Some(&isolated));
        let mgr = RemoteUnlockManager::with_home(e2e);
        assert!(!mgr.is_enabled());
        assert!(mgr.exclusive_attempt().is_ok());
        assert!(!mgr.is_enabled());
        assert!(source.is_enabled());
        assert_eq!(
            resolve_unlock_home_dir(None, Some(user.clone()), Some(isolated.clone()), None),
            Some(user.clone())
        );
        assert_eq!(
            resolve_unlock_home_dir(
                isolated.join("device_identity.json").to_str(),
                Some(user),
                None,
                None
            ),
            Some(isolated)
        );
        let missing =
            RemoteUnlockManager::with_home(resolve_unlock_home_dir(None, None, None, None));
        assert!(!missing.is_enabled());
        assert!(missing.disable_and_wipe().await.is_err());
        assert!(missing.write_marker().is_err());
        assert!(missing.load_credential().await.is_err());
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    #[tokio::test]
    #[ignore = "requires a logged-in foreground desktop; read-only, no credentials"]
    async fn foreground_session_preflight_is_passive() {
        let dir = tempfile::tempdir().unwrap();
        let mgr = RemoteUnlockManager::with_dir(dir.path().into());
        assert_eq!(mgr.screen_state(), ScreenState::Available);
        assert!(!mgr.preflight(false).await.unwrap());
        assert!(!mgr.preflight(true).await.unwrap());
        assert!(std::fs::read_dir(dir.path()).unwrap().next().is_none());
    }

    #[tokio::test]
    async fn defaults_to_disabled_and_wipes_credential_on_disable() {
        let dir = tempfile::tempdir().unwrap();
        let mgr = interactive_session(dir.path());

        let initial = mgr.status().await;
        assert!(!initial.enabled);
        assert!(!initial.has_password);

        // Simulate storing an encrypted credential + marker, then disabling.
        mgr.store_credential(&StoredUnlockCredential {
            username: mgr.current_username(),
            password: "secret-password".to_string(),
        })
        .await
        .unwrap();
        mgr.write_marker().unwrap();

        let enabled = mgr.status().await;
        assert!(enabled.enabled);
        assert!(enabled.has_password);
        assert_eq!(enabled.username, mgr.current_username());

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
    async fn account_switch_and_revocation_stop_before_any_os_authentication() {
        let dir = tempfile::tempdir().unwrap();
        let mut mgr = RemoteUnlockManager::with_dir(dir.path().into());
        mgr.screen_override = Some(std::sync::Arc::new(|| ScreenState::Locked));
        let other = format!("{}-other", mgr.current_username());
        let wrong = mgr
            .configure(RemoteDesktopSetUnlockRequest {
                username: Some(other.clone()),
                password: Some("fixture".into()),
                enabled: true,
            })
            .await
            .unwrap_err();
        assert!(wrong.starts_with("unlock_invalid_username"));
        mgr.store_credential(&StoredUnlockCredential {
            username: other,
            password: "fixture".into(),
        })
        .await
        .unwrap();
        mgr.write_marker().unwrap();
        assert!(mgr
            .unlock_now(true)
            .await
            .unwrap_err()
            .starts_with("unlock_invalid_username"));
        assert!(mgr
            .unlock_guarded(true, || true)
            .await
            .unwrap_err()
            .starts_with("unlock_disabled"));
        assert!(mgr
            .unlock_now(false)
            .await
            .unwrap_err()
            .starts_with("remote_control_disabled"));
        // A valid opt-in must be rechecked after loading the encrypted record.
        mgr.store_credential(&StoredUnlockCredential {
            username: mgr.current_username(),
            password: "fixture".into(),
        })
        .await
        .unwrap();
        let count = AtomicU64::new(0);
        assert_eq!(
            mgr.unlock_guarded(false, || count.fetch_add(1, Ordering::SeqCst) == 0)
                .await
                .unwrap_err(),
            "unlock_disabled"
        );
        assert_eq!(count.load(Ordering::SeqCst), 2);
        let revision = mgr.revision.load(Ordering::Acquire);
        mgr.disable_and_wipe().await.unwrap();
        assert!(mgr.require_revision(revision).is_err());
        assert!(!mgr.is_enabled());
    }

    #[test]
    fn desktop_and_cli_cannot_replay_a_concurrent_unlock() {
        let dir = tempfile::tempdir().unwrap();
        let desktop = RemoteUnlockManager::with_dir(dir.path().into());
        let cli = RemoteUnlockManager::with_dir(dir.path().into());
        let active = desktop.exclusive_attempt().unwrap();
        assert!(cli.exclusive_attempt().is_err());
        drop(active);
        assert!(cli.exclusive_attempt().is_ok());
    }

    #[tokio::test]
    async fn rejected_credential_requires_local_reconfirmation_and_retains_the_vault() {
        let dir = tempfile::tempdir().unwrap();
        let mgr = interactive_session(dir.path());
        mgr.store_credential(&StoredUnlockCredential {
            username: mgr.current_username(),
            password: "fixture".into(),
        })
        .await
        .unwrap();
        mgr.write_marker().unwrap();
        mgr.suspend_rejected_credential(0, "service_ipc_read_failed")
            .await
            .unwrap();
        assert!(mgr.is_enabled());
        mgr.suspend_rejected_credential(0, "unlock_invalid_password")
            .await
            .unwrap();
        assert!(!mgr.is_enabled());
        assert!(mgr.load_credential().await.unwrap().is_some());
        let paused = mgr.status().await;
        assert!(paused.has_password && !paused.enabled);
        assert_eq!(
            paused.setup_reason.as_deref(),
            Some("unlock_reconfirmation_required")
        );
        mgr.write_marker().unwrap();
        mgr.suspend_rejected_credential(0, "unlock_still_locked")
            .await
            .unwrap();
        assert!(
            mgr.is_enabled(),
            "a stale completion must not cancel a later opt-in"
        );
    }

    #[tokio::test]
    async fn unknown_session_and_invalid_markers_fail_closed_without_authentication() {
        let dir = tempfile::tempdir().unwrap();
        let mut mgr = RemoteUnlockManager::with_dir(dir.path().into());
        mgr.screen_override = Some(std::sync::Arc::new(|| ScreenState::Unavailable));
        assert!(mgr
            .unlock_now(true)
            .await
            .unwrap_err()
            .starts_with("unlock_not_confirmed"));
        mgr.screen_override = Some(std::sync::Arc::new(|| ScreenState::Available));
        assert!(!mgr.unlock_now(true).await.unwrap());
        mgr.screen_override = Some(std::sync::Arc::new(|| ScreenState::Locked));
        for bytes in [b"".as_slice(), b"0", b"true", b"1\n"] {
            std::fs::write(mgr.marker_path().unwrap(), bytes).unwrap();
            assert!(!mgr.is_enabled());
            assert!(mgr
                .unlock_now(true)
                .await
                .unwrap_err()
                .starts_with("unlock_disabled"));
        }
        for malformed in ["", "one\ntwo", "one\rtwo", "left\0right"] {
            assert!(check_password(malformed).is_err());
        }
    }

    #[tokio::test]
    async fn existing_local_record_and_consent_remain_readable_after_upgrade() {
        let dir = tempfile::tempdir().unwrap();
        let mgr = interactive_session(dir.path());
        let legacy = serde_json::to_vec(&serde_json::json!({
            "username": mgr.current_username(), "password": "fixture", "newerField": true,
        }))
        .unwrap();
        mgr.storage()
            .unwrap()
            .vault
            .set("local_unlock_credential", &legacy)
            .await
            .unwrap();
        std::fs::write(
            dir.path().join("device_identity.remote-unlock-enabled"),
            b"1",
        )
        .unwrap();
        let upgraded = interactive_session(dir.path());
        let status = upgraded.status().await;
        assert!(status.enabled && status.has_password);
        assert!(!serde_json::to_string(&status).unwrap().contains("fixture"));
        assert_eq!(
            upgraded
                .storage()
                .unwrap()
                .vault
                .get(VAULT_ENTRY)
                .await
                .unwrap(),
            Some(legacy)
        );
        // An unparseable future record is reported, never reset by status.
        let bytes = b"{future";
        upgraded
            .storage()
            .unwrap()
            .vault
            .set(VAULT_ENTRY, bytes)
            .await
            .unwrap();
        let status = upgraded.status().await;
        assert!(!status.enabled);
        assert_eq!(
            status.setup_reason.as_deref(),
            Some("unlock_credential_unreadable")
        );
        assert_eq!(
            upgraded
                .storage()
                .unwrap()
                .vault
                .get(VAULT_ENTRY)
                .await
                .unwrap()
                .unwrap(),
            bytes
        );
        assert!(
            upgraded.is_enabled(),
            "reading a bad record must retain the original marker"
        );
    }

    #[cfg(unix)]
    #[test]
    fn marker_never_follows_a_link_to_another_file() {
        let dir = tempfile::tempdir().unwrap();
        let mgr = RemoteUnlockManager::with_dir(dir.path().into());
        let unrelated = dir.path().join("other");
        std::fs::write(&unrelated, b"1").unwrap();
        std::os::unix::fs::symlink(&unrelated, mgr.marker_path().unwrap()).unwrap();
        assert!(!mgr.is_enabled());
        mgr.write_marker().unwrap();
        assert!(mgr.is_enabled());
        assert!(!mgr.marker_path().unwrap().is_symlink());
        assert_eq!(std::fs::read(&unrelated).unwrap(), b"1");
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

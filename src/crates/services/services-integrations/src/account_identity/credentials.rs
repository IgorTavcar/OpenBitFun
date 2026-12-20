use openbitfun_services_core::credential_vault::CredentialVault;
use serde::{Deserialize, Serialize};
use std::future::Future;

#[cfg(any(
    target_os = "windows",
    all(
        unix,
        not(any(target_os = "macos", target_os = "ios", target_os = "android"))
    )
))]
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex, OnceLock,
};

#[cfg(any(
    target_os = "windows",
    all(
        unix,
        not(any(target_os = "macos", target_os = "ios", target_os = "android"))
    )
))]
const KEYRING_SERVICE: &str = "openbitfun.miniapp-market.v1";
const CREDENTIAL_ENTRY: &str = "github-oauth";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredMarketCredentials {
    pub access_token: String,
    pub access_expires_at: i64,
    pub refresh_token: String,
    pub refresh_expires_at: i64,
}

#[allow(dead_code)]
#[derive(Debug, PartialEq, Eq)]
enum LegacyKeyringRead {
    Found(Vec<u8>),
    Missing,
    Unavailable(String),
}

fn custom_user_root() -> Option<std::path::PathBuf> {
    ["OPENBITFUN_USER_ROOT", "OPENBITFUN_E2E_USER_ROOT"]
        .iter()
        .filter_map(|name| std::env::var_os(name))
        .find(|value| !value.is_empty())
        .map(std::path::PathBuf::from)
}

#[cfg(any(
    target_os = "windows",
    all(
        unix,
        not(any(target_os = "macos", target_os = "ios", target_os = "android"))
    )
))]
fn legacy_keyring_allowed() -> bool {
    custom_user_root().is_none()
}

#[cfg(not(any(
    target_os = "windows",
    all(
        unix,
        not(any(target_os = "macos", target_os = "ios", target_os = "android"))
    )
)))]
fn legacy_keyring_allowed() -> bool {
    false
}

#[cfg(any(
    target_os = "windows",
    all(
        unix,
        not(any(target_os = "macos", target_os = "ios", target_os = "android"))
    )
))]
fn keyring_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

#[cfg(any(
    target_os = "windows",
    all(
        unix,
        not(any(target_os = "macos", target_os = "ios", target_os = "android"))
    )
))]
static LEGACY_KEYRING_UNAVAILABLE: AtomicBool = AtomicBool::new(false);

#[cfg(any(
    target_os = "windows",
    all(
        unix,
        not(any(target_os = "macos", target_os = "ios", target_os = "android"))
    )
))]
fn open_legacy_entry() -> Result<keyring_core::Entry, String> {
    if LEGACY_KEYRING_UNAVAILABLE.load(Ordering::Acquire) {
        return Err("legacy OS keyring previously reported unavailable".to_string());
    }
    if keyring_core::get_default_store().is_none() {
        #[cfg(target_os = "windows")]
        let store = windows_native_keyring_store::Store::new();
        #[cfg(all(
            unix,
            not(any(target_os = "macos", target_os = "ios", target_os = "android"))
        ))]
        let store = zbus_secret_service_keyring_store::Store::new();

        let store = match store {
            Ok(store) => store,
            Err(error) => {
                LEGACY_KEYRING_UNAVAILABLE.store(true, Ordering::Release);
                return Err(format!("initialize legacy OS keyring: {error}"));
            }
        };
        keyring_core::set_default_store(store);
    }
    keyring_core::Entry::new(KEYRING_SERVICE, CREDENTIAL_ENTRY)
        .map_err(|error| format!("open legacy OS keyring entry: {error}"))
}

#[cfg(any(
    target_os = "windows",
    all(
        unix,
        not(any(target_os = "macos", target_os = "ios", target_os = "android"))
    )
))]
const LEGACY_KEYRING_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

#[cfg(any(
    target_os = "windows",
    all(
        unix,
        not(any(target_os = "macos", target_os = "ios", target_os = "android"))
    )
))]
fn run_legacy_keyring_op<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> Result<T, &'static str> {
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    std::thread::Builder::new()
        .name("obf-legacy-keyring".to_string())
        .spawn(move || {
            let _ = tx.send(work());
        })
        .map_err(|_| "spawn legacy keyring thread failed")?;
    rx.recv_timeout(LEGACY_KEYRING_TIMEOUT)
        .map_err(|_| "timed out querying legacy OS keyring")
}

#[cfg(any(
    target_os = "windows",
    all(
        unix,
        not(any(target_os = "macos", target_os = "ios", target_os = "android"))
    )
))]
async fn load_legacy_keyring_entry() -> LegacyKeyringRead {
    if LEGACY_KEYRING_UNAVAILABLE.load(Ordering::Acquire) {
        return LegacyKeyringRead::Unavailable(
            "legacy OS keyring previously reported unavailable".to_string(),
        );
    }
    match tokio::task::spawn_blocking(move || {
        run_legacy_keyring_op(|| {
            let _guard = match keyring_lock().lock() {
                Ok(guard) => guard,
                Err(_) => {
                    return LegacyKeyringRead::Unavailable(
                        "legacy OS keyring lock poisoned".to_string(),
                    )
                }
            };
            let entry = match open_legacy_entry() {
                Ok(entry) => entry,
                Err(error) => return LegacyKeyringRead::Unavailable(error),
            };
            match entry.get_secret() {
                Ok(secret) => LegacyKeyringRead::Found(secret),
                Err(keyring_core::Error::NoEntry) => LegacyKeyringRead::Missing,
                Err(error) => {
                    LEGACY_KEYRING_UNAVAILABLE.store(true, Ordering::Release);
                    LegacyKeyringRead::Unavailable(format!("read legacy OS keyring: {error}"))
                }
            }
        })
    })
    .await
    {
        Ok(Ok(result)) => result,
        Ok(Err(timeout_msg)) => {
            LEGACY_KEYRING_UNAVAILABLE.store(true, Ordering::Release);
            LegacyKeyringRead::Unavailable(timeout_msg.to_string())
        }
        Err(error) => LegacyKeyringRead::Unavailable(format!("join legacy keyring read: {error}")),
    }
}

#[cfg(not(any(
    target_os = "windows",
    all(
        unix,
        not(any(target_os = "macos", target_os = "ios", target_os = "android"))
    )
)))]
async fn load_legacy_keyring_entry() -> LegacyKeyringRead {
    LegacyKeyringRead::Missing
}

#[cfg(any(
    target_os = "windows",
    all(
        unix,
        not(any(target_os = "macos", target_os = "ios", target_os = "android"))
    )
))]
async fn delete_legacy_keyring_entry() -> Result<(), String> {
    if LEGACY_KEYRING_UNAVAILABLE.load(Ordering::Acquire) {
        return Ok(());
    }
    match tokio::task::spawn_blocking(move || {
        run_legacy_keyring_op(|| {
            let _guard = keyring_lock()
                .lock()
                .map_err(|_| "legacy OS keyring lock poisoned".to_string())?;
            let entry = open_legacy_entry()?;
            match entry.delete_credential() {
                Ok(()) | Err(keyring_core::Error::NoEntry) => Ok(()),
                Err(error) => Err(format!("delete legacy OS keyring entry: {error}")),
            }
        })
    })
    .await
    {
        Ok(Ok(result)) => result,
        Ok(Err(timeout_msg)) => {
            LEGACY_KEYRING_UNAVAILABLE.store(true, Ordering::Release);
            Err(timeout_msg.to_string())
        }
        Err(error) => Err(format!("join legacy keyring delete: {error}")),
    }
}

#[cfg(not(any(
    target_os = "windows",
    all(
        unix,
        not(any(target_os = "macos", target_os = "ios", target_os = "android"))
    )
)))]
async fn delete_legacy_keyring_entry() -> Result<(), String> {
    Ok(())
}

/// The profile's prompt-free local credential vault (`<user root>/data`).
///
/// Desktop, CLI, and app-server keep both the account token pair and host
/// directory sessions here on every OS (macOS, Windows, and Linux), avoiding OS
/// keyring prompts, D-Bus Secret Service dependencies on headless servers, and
/// cross-profile credential bleed.
pub(crate) fn profile_credential_vault() -> Result<CredentialVault, String> {
    // A profile with its own user root (`OPENBITFUN_USER_ROOT`, as the path
    // manager resolves it) keeps its account sign-in there, so a scratch or
    // test profile never reads, replaces or deletes the default profile's.
    let base = match custom_user_root() {
        Some(root) => root,
        None => dirs::config_dir()
            .ok_or_else(|| "system config directory unavailable".to_string())?
            .join(openbitfun_services_core::product_identity::data_namespace()),
    }
    .join("data");
    Ok(CredentialVault::new(
        base.join(".market_credentials_vault.key"),
        base.join("market_credentials_vault.json"),
    ))
}

async fn load_with_legacy_migration<L, LFut, D, DFut>(
    vault: &CredentialVault,
    allow_legacy_fallback: bool,
    load_legacy: L,
    delete_legacy: D,
) -> Result<Option<StoredMarketCredentials>, String>
where
    L: FnOnce() -> LFut,
    LFut: Future<Output = LegacyKeyringRead>,
    D: FnOnce() -> DFut,
    DFut: Future<Output = Result<(), String>>,
{
    if let Some(secret) = vault
        .get(CREDENTIAL_ENTRY)
        .await
        .map_err(|error| format!("read market credentials: {error:#}"))?
    {
        return serde_json::from_slice(&secret)
            .map(Some)
            .map_err(|error| format!("parse market credentials: {error}"));
    }

    if !allow_legacy_fallback {
        return Ok(None);
    }

    let secret = match load_legacy().await {
        LegacyKeyringRead::Found(secret) => secret,
        LegacyKeyringRead::Missing => return Ok(None),
        LegacyKeyringRead::Unavailable(reason) => {
            log::debug!("Skipping legacy OS keyring migration: {reason}");
            return Ok(None);
        }
    };

    let credentials: StoredMarketCredentials = match serde_json::from_slice(&secret) {
        Ok(credentials) => credentials,
        Err(error) => {
            log::warn!(
                "Ignoring unreadable legacy OS keyring credentials without deleting them: {error}"
            );
            return Ok(None);
        }
    };

    match vault.set(CREDENTIAL_ENTRY, &secret).await {
        Ok(()) => {
            log::info!(
                "Migrated account credentials from legacy OS keyring to local credential vault"
            );
            if let Err(error) = delete_legacy().await {
                log::warn!("Legacy OS keyring cleanup failed after migration: {error}");
            }
        }
        Err(error) => {
            log::warn!(
                "Failed to persist migrated account credentials to local vault; keeping legacy OS keyring entry: {error:#}"
            );
        }
    }

    Ok(Some(credentials))
}

async fn clear_with_legacy_cleanup<D, DFut>(
    vault: &CredentialVault,
    allow_legacy_fallback: bool,
    delete_legacy: D,
) -> Result<(), String>
where
    D: FnOnce() -> DFut,
    DFut: Future<Output = Result<(), String>>,
{
    vault
        .remove(CREDENTIAL_ENTRY)
        .await
        .map_err(|error| format!("delete market credentials: {error:#}"))?;
    if allow_legacy_fallback {
        if let Err(error) = delete_legacy().await {
            log::debug!("Ignoring legacy OS keyring cleanup failure during sign-out: {error}");
        }
    }
    Ok(())
}

pub async fn load_market_credentials() -> Result<Option<StoredMarketCredentials>, String> {
    let vault = profile_credential_vault()?;
    load_with_legacy_migration(
        &vault,
        legacy_keyring_allowed(),
        load_legacy_keyring_entry,
        delete_legacy_keyring_entry,
    )
    .await
}

pub async fn save_market_credentials(credentials: &StoredMarketCredentials) -> Result<(), String> {
    let secret = serde_json::to_vec(credentials)
        .map_err(|error| format!("serialize market credentials: {error}"))?;
    profile_credential_vault()?
        .set(CREDENTIAL_ENTRY, &secret)
        .await
        .map_err(|error| format!("write market credentials: {error:#}"))
}

pub async fn clear_market_credentials() -> Result<(), String> {
    let vault = profile_credential_vault()?;
    clear_with_legacy_cleanup(
        &vault,
        legacy_keyring_allowed(),
        delete_legacy_keyring_entry,
    )
    .await
}

/// Where a client keeps its account sign-in. `Profile` is the local encrypted
/// profile vault on every desktop/CLI OS (with one-time silent migration from
/// legacy Windows/Linux OS keyrings on the default profile); a test uses a
/// vault of its own.
#[derive(Debug, Clone, Default)]
pub(crate) enum CredentialStore {
    #[default]
    Profile,
    #[cfg(test)]
    Vault(CredentialVault),
}

impl CredentialStore {
    pub(crate) async fn load(&self) -> Result<Option<StoredMarketCredentials>, String> {
        match self {
            Self::Profile => load_market_credentials().await,
            #[cfg(test)]
            Self::Vault(vault) => match vault
                .get(CREDENTIAL_ENTRY)
                .await
                .map_err(|error| format!("{error:#}"))?
            {
                Some(secret) => serde_json::from_slice(&secret)
                    .map(Some)
                    .map_err(|error| error.to_string()),
                None => Ok(None),
            },
        }
    }

    pub(crate) async fn save(&self, credentials: &StoredMarketCredentials) -> Result<(), String> {
        match self {
            Self::Profile => save_market_credentials(credentials).await,
            #[cfg(test)]
            Self::Vault(vault) => vault
                .set(
                    CREDENTIAL_ENTRY,
                    &serde_json::to_vec(credentials).map_err(|error| error.to_string())?,
                )
                .await
                .map_err(|error| format!("{error:#}")),
        }
    }

    pub(crate) async fn clear(&self) -> Result<(), String> {
        match self {
            Self::Profile => clear_market_credentials().await,
            #[cfg(test)]
            Self::Vault(vault) => vault
                .remove(CREDENTIAL_ENTRY)
                .await
                .map_err(|error| format!("{error:#}")),
        }
    }

    /// Serializes changes to the stored token pair: one task at a time in
    /// this process and one process at a time per profile (the profile
    /// vault's update lock, which a desktop and a CLI daemon on the same
    /// profile share). It is held across a refresh request, so a second
    /// refresher waits and then reads the rotated pair instead of spending the
    /// refresh token the first one already consumed.
    pub(crate) async fn update_guard(&self) -> CredentialUpdateGuard {
        static IN_PROCESS: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
        let in_process = IN_PROCESS
            .get_or_init(|| tokio::sync::Mutex::new(()))
            .lock()
            .await;
        let vault = match self {
            Self::Profile => profile_credential_vault(),
            #[cfg(test)]
            Self::Vault(vault) => Ok(vault.clone()),
        };
        let across_processes = match vault {
            Ok(vault) => match vault.update_lock().await {
                Ok(lock) => Some(lock),
                Err(error) => {
                    log::warn!("Account credential update lock unavailable: {error:#}");
                    None
                }
            },
            Err(error) => {
                log::warn!("Account credential update lock unavailable: {error}");
                None
            }
        };
        CredentialUpdateGuard {
            _across_processes: across_processes,
            _in_process: in_process,
        }
    }
}

/// Held while a client changes the stored token pair; released on drop.
pub(crate) struct CredentialUpdateGuard {
    _across_processes:
        Option<openbitfun_services_core::credential_vault::CredentialVaultUpdateLock>,
    _in_process: tokio::sync::MutexGuard<'static, ()>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    fn sample_credentials(access: &str) -> StoredMarketCredentials {
        StoredMarketCredentials {
            access_token: access.to_string(),
            access_expires_at: 1_900_000_000,
            refresh_token: format!("refresh-{access}"),
            refresh_expires_at: 1_950_000_000,
        }
    }

    fn temp_vault(label: &str) -> (tempfile::TempDir, CredentialVault) {
        let dir = tempfile::Builder::new()
            .prefix(&format!("obf-account-creds-{label}-"))
            .tempdir()
            .unwrap();
        let vault = CredentialVault::new(
            dir.path().join(".market_credentials_vault.key"),
            dir.path().join("market_credentials_vault.json"),
        );
        (dir, vault)
    }

    #[tokio::test]
    async fn vault_hit_skips_legacy_keyring_completely() {
        let (_dir, vault) = temp_vault("vault-hit");
        let expected = sample_credentials("vault-token");
        vault
            .set(CREDENTIAL_ENTRY, &serde_json::to_vec(&expected).unwrap())
            .await
            .unwrap();

        let legacy_reads = Arc::new(AtomicUsize::new(0));
        let legacy_deletes = Arc::new(AtomicUsize::new(0));
        let reads_ref = legacy_reads.clone();
        let deletes_ref = legacy_deletes.clone();

        let loaded = load_with_legacy_migration(
            &vault,
            true,
            move || async move {
                reads_ref.fetch_add(1, Ordering::SeqCst);
                LegacyKeyringRead::Found(b"should-not-be-read".to_vec())
            },
            move || async move {
                deletes_ref.fetch_add(1, Ordering::SeqCst);
                Ok(())
            },
        )
        .await
        .unwrap();

        assert_eq!(loaded, Some(expected));
        assert_eq!(legacy_reads.load(Ordering::SeqCst), 0);
        assert_eq!(legacy_deletes.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn migrates_legacy_keyring_once_and_cleans_up_legacy_entry() {
        let (_dir, vault) = temp_vault("migrate-once");
        let legacy = sample_credentials("legacy-token");
        let legacy_bytes = serde_json::to_vec(&legacy).unwrap();

        let legacy_reads = Arc::new(AtomicUsize::new(0));
        let legacy_deletes = Arc::new(AtomicUsize::new(0));

        let reads_ref = legacy_reads.clone();
        let deletes_ref = legacy_deletes.clone();
        let first = load_with_legacy_migration(
            &vault,
            true,
            move || async move {
                reads_ref.fetch_add(1, Ordering::SeqCst);
                LegacyKeyringRead::Found(legacy_bytes)
            },
            move || async move {
                deletes_ref.fetch_add(1, Ordering::SeqCst);
                Ok(())
            },
        )
        .await
        .unwrap();

        assert_eq!(first, Some(legacy.clone()));
        assert_eq!(legacy_reads.load(Ordering::SeqCst), 1);
        assert_eq!(legacy_deletes.load(Ordering::SeqCst), 1);

        // Subsequent reads serve directly from the local vault without touching the OS keyring.
        let reads_ref = legacy_reads.clone();
        let deletes_ref = legacy_deletes.clone();
        let second = load_with_legacy_migration(
            &vault,
            true,
            move || async move {
                reads_ref.fetch_add(1, Ordering::SeqCst);
                LegacyKeyringRead::Missing
            },
            move || async move {
                deletes_ref.fetch_add(1, Ordering::SeqCst);
                Ok(())
            },
        )
        .await
        .unwrap();

        assert_eq!(second, Some(legacy));
        assert_eq!(legacy_reads.load(Ordering::SeqCst), 1);
        assert_eq!(legacy_deletes.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn isolated_profile_never_reads_or_deletes_legacy_keyring() {
        let (_dir, vault) = temp_vault("isolated");
        let legacy_reads = Arc::new(AtomicUsize::new(0));
        let legacy_deletes = Arc::new(AtomicUsize::new(0));

        let reads_ref = legacy_reads.clone();
        let deletes_ref = legacy_deletes.clone();
        let loaded = load_with_legacy_migration(
            &vault,
            false,
            move || async move {
                reads_ref.fetch_add(1, Ordering::SeqCst);
                LegacyKeyringRead::Found(
                    serde_json::to_vec(&sample_credentials("global-token")).unwrap(),
                )
            },
            move || async move {
                deletes_ref.fetch_add(1, Ordering::SeqCst);
                Ok(())
            },
        )
        .await
        .unwrap();

        assert_eq!(loaded, None);
        assert_eq!(legacy_reads.load(Ordering::SeqCst), 0);
        assert_eq!(legacy_deletes.load(Ordering::SeqCst), 0);

        let deletes_ref = legacy_deletes.clone();
        clear_with_legacy_cleanup(&vault, false, move || async move {
            deletes_ref.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })
        .await
        .unwrap();
        assert_eq!(legacy_deletes.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn unavailable_legacy_keyring_never_blocks_headless_load_or_logout() {
        let (_dir, vault) = temp_vault("headless");
        let deletes = Arc::new(AtomicUsize::new(0));
        let deletes_ref = deletes.clone();

        let loaded = load_with_legacy_migration(
            &vault,
            true,
            || async {
                LegacyKeyringRead::Unavailable("D-Bus session bus unavailable".to_string())
            },
            move || async move {
                deletes_ref.fetch_add(1, Ordering::SeqCst);
                Ok(())
            },
        )
        .await
        .unwrap();

        assert_eq!(loaded, None);
        assert_eq!(deletes.load(Ordering::SeqCst), 0);

        vault
            .set(
                CREDENTIAL_ENTRY,
                &serde_json::to_vec(&sample_credentials("local-token")).unwrap(),
            )
            .await
            .unwrap();
        clear_with_legacy_cleanup(&vault, true, || async {
            Err("D-Bus session bus unavailable".to_string())
        })
        .await
        .unwrap();
        assert_eq!(vault.get(CREDENTIAL_ENTRY).await.unwrap(), None);
    }

    #[tokio::test]
    async fn corrupt_legacy_payload_is_ignored_without_deleting_it() {
        let (_dir, vault) = temp_vault("corrupt-legacy");
        let deletes = Arc::new(AtomicUsize::new(0));
        let deletes_ref = deletes.clone();

        let loaded = load_with_legacy_migration(
            &vault,
            true,
            || async { LegacyKeyringRead::Found(b"{not-valid-json".to_vec()) },
            move || async move {
                deletes_ref.fetch_add(1, Ordering::SeqCst);
                Ok(())
            },
        )
        .await
        .unwrap();

        assert_eq!(loaded, None);
        assert_eq!(deletes.load(Ordering::SeqCst), 0);
        assert_eq!(vault.get(CREDENTIAL_ENTRY).await.unwrap(), None);
    }

    #[tokio::test]
    async fn legacy_delete_failure_still_completes_migration_into_vault() {
        let (_dir, vault) = temp_vault("delete-fail");
        let legacy = sample_credentials("migrated-token");
        let legacy_bytes = serde_json::to_vec(&legacy).unwrap();

        let loaded = load_with_legacy_migration(
            &vault,
            true,
            move || async move { LegacyKeyringRead::Found(legacy_bytes) },
            || async { Err("keyring locked".to_string()) },
        )
        .await
        .unwrap();

        assert_eq!(loaded, Some(legacy.clone()));
        let stored: StoredMarketCredentials =
            serde_json::from_slice(&vault.get(CREDENTIAL_ENTRY).await.unwrap().unwrap()).unwrap();
        assert_eq!(stored, legacy);
    }
}

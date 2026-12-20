//! macOS lock-screen detection, in-process OpenDirectory password verification,
//! and native `LaunchDaemon` + `LaunchAgent` (`Aqua`) automatic unlock.

use std::ffi::c_void;
use std::ptr;
use std::time::Duration;

use core_foundation::base::{CFAllocatorRef, CFRelease, CFType, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
use core_foundation::error::CFErrorRef;
use core_foundation::string::{CFString, CFStringRef};

use crate::system_service;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGSessionCopyCurrentDictionary() -> CFDictionaryRef;
}

const OD_NODE_TYPE_LOCAL_NODES: u32 = 0x2200;
const OD_NODE_TYPE_AUTHENTICATION: u32 = 0x2201;

#[link(name = "OpenDirectory", kind = "framework")]
extern "C" {
    static kODSessionDefault: *const c_void;
    static kODRecordTypeUsers: CFStringRef;

    fn ODNodeCreateWithNodeType(
        allocator: CFAllocatorRef,
        session: *const c_void,
        node_type: u32,
        error: *mut CFErrorRef,
    ) -> *const c_void;

    fn ODNodeCopyRecord(
        node: *const c_void,
        record_type: CFStringRef,
        record_name: CFStringRef,
        attributes: *const c_void,
        error: *mut CFErrorRef,
    ) -> *const c_void;

    fn ODRecordVerifyPassword(
        record: *const c_void,
        password: CFStringRef,
        error: *mut CFErrorRef,
    ) -> bool;
}

pub(super) fn is_supported() -> bool {
    true
}

use super::ScreenState;

pub(super) fn current_username() -> String {
    super::username_for_uid(unsafe { libc::geteuid() }).unwrap_or_default()
}

fn session_state(on_console: Option<bool>, locked: bool) -> ScreenState {
    match (on_console, locked) {
        (Some(true), true) => ScreenState::Locked,
        (Some(true), false) => ScreenState::Available,
        _ => ScreenState::Unavailable,
    }
}

/// A switched-out Aqua session is neither visible nor an unlock target.
pub(crate) fn screen_state() -> ScreenState {
    let raw = unsafe { CGSessionCopyCurrentDictionary() };
    if raw.is_null() {
        return ScreenState::Unavailable;
    }
    // SAFETY: CGSessionCopyCurrentDictionary returned a retained dictionary.
    let dict: CFDictionary<CFString, CFType> = unsafe { CFDictionary::wrap_under_create_rule(raw) };
    let boolean = |name| {
        let key = CFString::from_static_string(name);
        dict.find(&key)
            .and_then(|v| v.downcast::<CFBoolean>().map(bool::from))
    };
    session_state(
        boolean("kCGSSessionOnConsoleKey"),
        boolean("CGSSessionScreenIsLocked").unwrap_or(false),
    )
}

/// Verifies `(username, password)` directly against macOS OpenDirectory in-process
/// (`ODNodeCreateWithNodeType` -> `ODNodeCopyRecord` -> `ODRecordVerifyPassword`).
pub(super) fn verify_local_password(username: &str, password: &str) -> Result<(), String> {
    if username.trim().is_empty() {
        return Err("unlock_invalid_username: could not resolve local macOS username".to_string());
    }
    if password.is_empty() {
        return Err(
            "unlock_password_required: please enter this device's login password".to_string(),
        );
    }

    let cf_user = CFString::new(username);
    let cf_pass = CFString::new(password);

    for node_type in [OD_NODE_TYPE_AUTHENTICATION, OD_NODE_TYPE_LOCAL_NODES] {
        let mut node_err: CFErrorRef = ptr::null_mut();
        let node = unsafe {
            ODNodeCreateWithNodeType(ptr::null(), kODSessionDefault, node_type, &mut node_err)
        };
        if !node_err.is_null() {
            unsafe { CFRelease(node_err as *const c_void) };
        }
        if node.is_null() {
            continue;
        }

        let mut rec_err: CFErrorRef = ptr::null_mut();
        let record = unsafe {
            ODNodeCopyRecord(
                node,
                kODRecordTypeUsers,
                cf_user.as_concrete_TypeRef(),
                ptr::null(),
                &mut rec_err,
            )
        };
        if !rec_err.is_null() {
            unsafe { CFRelease(rec_err as *const c_void) };
        }
        if record.is_null() {
            unsafe { CFRelease(node) };
            continue;
        }

        // Retry lookup on another node only if the record is missing. A second
        // authentication attempt can increment the account lockout counter.
        let mut auth_err: CFErrorRef = ptr::null_mut();
        let ok =
            unsafe { ODRecordVerifyPassword(record, cf_pass.as_concrete_TypeRef(), &mut auth_err) };
        if !auth_err.is_null() {
            unsafe { CFRelease(auth_err as *const c_void) };
        }
        unsafe {
            CFRelease(record);
            CFRelease(node);
        }
        return password_result(ok);
    }
    Err("unlock_invalid_username: could not locate local macOS user record".to_string())
}

fn password_result(verified: bool) -> Result<(), String> {
    if verified {
        Ok(())
    } else {
        Err("unlock_invalid_password: the entered macOS login password is incorrect".to_string())
    }
}

pub(super) async fn setup_reason() -> Option<String> {
    match system_service::macos::ping_service().await {
        Ok(s) if s.has_aqua_agent() && s.accessibility_trusted => None,
        Ok(s) if s.has_aqua_agent() => Some("unlock_macos_accessibility_required".into()),
        _ => Some("unlock_macos_service_required".into()),
    }
}

/// Installs and starts OpenBitFun's native macOS `LaunchDaemon` + `LaunchAgent` (`Aqua`) via one standard macOS administrator authorization prompt.
pub(super) async fn ensure_helper_ready(username: &str) -> Result<(), String> {
    system_service::ensure_service_installed(username).await
}

/// Requests the native macOS `LaunchDaemon` + `Aqua` `LaunchAgent` to unlock the
/// locked Mac with strict bounded timeout (never hangs in "Connecting").
pub(super) async fn unlock_screen(
    username: &str,
    password: &str,
    allowed: &(dyn Fn() -> bool + Sync),
) -> Result<(), String> {
    if !screen_state().needs_unlock()? {
        return Ok(());
    }
    if !allowed() || screen_state() != ScreenState::Locked {
        return Err("unlock_disabled".into());
    }
    system_service::unlock_via_service(username, password, allowed).await?;

    for _ in 0..20 {
        if !allowed() {
            return Err("unlock_disabled".into());
        }
        if screen_state() == ScreenState::Available {
            log::info!("macOS remote unlock succeeded via system LaunchDaemon/LaunchAgent");
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }

    Err(
        "unlock_still_locked: macOS did not unlock after submitting the saved password; check Accessibility permission for openbitfun-rd-service and verify your password in Settings"
            .to_string(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_current_username_and_queries_lock_state() {
        assert!(!current_username().is_empty());
        let _state = screen_state();
    }

    #[test]
    fn missing_or_switched_out_session_is_never_an_unlock_target() {
        for console in [None, Some(false)] {
            for locked in [false, true] {
                assert_eq!(session_state(console, locked), ScreenState::Unavailable);
            }
        }
        assert_eq!(session_state(Some(true), true), ScreenState::Locked);
        assert_eq!(session_state(Some(true), false), ScreenState::Available);
    }

    #[test]
    fn maps_opendirectory_errors_without_authenticating_the_real_user() {
        assert!(password_result(true).is_ok());
        assert!(password_result(false)
            .unwrap_err()
            .starts_with("unlock_invalid_password"));
        assert!(verify_local_password("fixture", "")
            .unwrap_err()
            .starts_with("unlock_password_required"));
        assert!(verify_local_password("", "fixture")
            .unwrap_err()
            .starts_with("unlock_invalid_username"));
    }
}

//! macOS lock-screen detection, in-process OpenDirectory password verification,
//! and native `LaunchDaemon` + `LaunchAgent` (`LoginWindow` + `Aqua`) automatic unlock.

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

pub(super) fn current_username() -> String {
    if let Ok(u) = std::env::var("USER") {
        let t = u.trim();
        if !t.is_empty() {
            return t.to_string();
        }
    }
    unsafe {
        let pw = libc::getpwuid(libc::geteuid());
        if !pw.is_null() && !(*pw).pw_name.is_null() {
            if let Ok(name) = std::ffi::CStr::from_ptr((*pw).pw_name).to_str() {
                if !name.is_empty() {
                    return name.to_string();
                }
            }
        }
    }
    String::new()
}

/// Returns `true` when macOS reports the current GUI session screen is locked or at LoginWindow.
pub(crate) fn is_screen_locked() -> bool {
    unsafe {
        let raw = CGSessionCopyCurrentDictionary();
        if raw.is_null() {
            return false;
        }
        let dict: CFDictionary<CFString, CFType> = CFDictionary::wrap_under_create_rule(raw);
        let locked_key = CFString::from_static_string("CGSSessionScreenIsLocked");
        if let Some(val) = dict.find(&locked_key) {
            if let Some(b) = val.downcast::<CFBoolean>() {
                if bool::from(b) {
                    return true;
                }
            }
        }
        let on_console_key = CFString::from_static_string("kCGSSessionOnConsoleKey");
        if let Some(val) = dict.find(&on_console_key) {
            if let Some(b) = val.downcast::<CFBoolean>() {
                if !bool::from(b) {
                    return true;
                }
            }
        }
        false
    }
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

    let mut saw_record = false;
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

        saw_record = true;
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
        if ok {
            return Ok(());
        }
    }

    if saw_record {
        Err("unlock_invalid_password: the entered macOS login password is incorrect".to_string())
    } else {
        Err("unlock_invalid_username: could not locate local macOS user record".to_string())
    }
}

/// Returns `true` when the macOS `LaunchDaemon` (`com.openbitfun.remote-desktop`) is running.
pub(super) fn is_helper_ready() -> bool {
    system_service::is_service_running()
}

pub(super) fn setup_reason() -> Option<String> {
    if is_helper_ready() {
        None
    } else {
        Some("unlock_macos_service_required".to_string())
    }
}

/// Installs and starts OpenBitFun's native macOS `LaunchDaemon` + `LaunchAgent` (`LoginWindow` &
/// `Aqua`) via one standard macOS administrator authorization prompt.
pub(super) async fn ensure_helper_ready(username: &str) -> Result<(), String> {
    system_service::ensure_service_installed(username).await
}

/// Requests the native macOS `LaunchDaemon` + `LoginWindow`/`Aqua` `LaunchAgent` to unlock the
/// locked Mac with strict bounded timeout (never hangs in "Connecting").
pub(super) async fn unlock_screen(username: &str, password: &str) -> Result<(), String> {
    if !is_screen_locked() {
        return Ok(());
    }
    if !is_helper_ready() {
        return Err(
            "unlock_macos_service_required: OpenBitFun macOS system service is not running; re-enable Allow unlocking this device in Settings"
                .to_string(),
        );
    }

    system_service::unlock_via_service(username, password).await?;

    for _ in 0..20 {
        if !is_screen_locked() {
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
        let _locked = is_screen_locked();
    }

    #[test]
    fn opendirectory_rejects_obviously_invalid_password() {
        let user = current_username();
        let err = verify_local_password(&user, "__openbitfun_definitely_wrong_password_12345__")
            .unwrap_err();
        assert!(err.contains("unlock_invalid_password"), "got: {err}");
    }
}

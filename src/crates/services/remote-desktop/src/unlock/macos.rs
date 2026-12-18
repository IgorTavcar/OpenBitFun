//! macOS lock-screen detection, in-process OpenDirectory password verification,
//! Screen Sharing setup check, and loopback ARD Type-30 automatic unlock.

use std::ffi::c_void;
use std::net::{Ipv4Addr, SocketAddr};
use std::ptr;
use std::time::Duration;

use core_foundation::base::{CFAllocatorRef, CFRelease, CFType, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
use core_foundation::error::CFErrorRef;
use core_foundation::string::{CFString, CFStringRef};
use openbitfun_services_core::process_manager::create_tokio_command;

use super::rfb_ard;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGSessionCopyCurrentDictionary() -> CFDictionaryRef;
}

// ---------------------------------------------------------------------------
// macOS OpenDirectory (`OpenDirectory.framework` / CFOpenDirectory) FFI for
// in-process login password verification (never passes passwords via argv,
// and avoids `/etc/pam.d/checkpw` `use_first_pass` conversation quirks).
// ---------------------------------------------------------------------------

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
pub(super) fn is_screen_locked() -> bool {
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

/// Returns `true` when macOS Screen Sharing (`screensharingd`) is listening on `127.0.0.1:5900`.
pub(super) fn is_helper_ready() -> bool {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, 5900));
    std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok()
}

pub(super) fn setup_reason() -> Option<String> {
    if is_helper_ready() {
        None
    } else {
        Some("unlock_macos_screen_sharing_required".to_string())
    }
}

/// Ensures macOS Screen Sharing is listening on `127.0.0.1:5900`. If not yet enabled,
/// requests one standard macOS administrator authorization to enable Apple Screen Sharing.
pub(super) async fn ensure_helper_ready(_username: &str) -> Result<(), String> {
    if is_helper_ready() {
        return Ok(());
    }

    // Standard Apple launchd enablement of built-in com.apple.screensharing via macOS admin dialog.
    let shell_cmd = "launchctl enable system/com.apple.screensharing >/dev/null 2>&1 || true; \
        launchctl bootstrap system /System/Library/LaunchDaemons/com.apple.screensharing.plist >/dev/null 2>&1 \
        || launchctl load -w /System/Library/LaunchDaemons/com.apple.screensharing.plist >/dev/null 2>&1";
    let script = format!(
        "do shell script \"{}\" with administrator privileges",
        shell_cmd.replace('\\', "\\\\").replace('"', "\\\"")
    );

    let mut cmd = create_tokio_command("/usr/bin/osascript");
    cmd.arg("-e").arg(script);
    let output = tokio::time::timeout(Duration::from_secs(60), cmd.output())
        .await
        .map_err(|_| {
            "unlock_macos_screen_sharing_required: timed out waiting for macOS Screen Sharing authorization"
                .to_string()
        })?
        .map_err(|e| format!("unlock_macos_screen_sharing_required: {e}"))?;

    if !output.status.success() {
        // Open macOS Sharing settings so the user can toggle Screen Sharing manually if preferred.
        let mut open_cmd = create_tokio_command("/usr/bin/open");
        open_cmd.arg("x-apple.systempreferences:com.apple.Sharing-Settings.extension");
        let _ = open_cmd.spawn();
        return Err(
            "unlock_macos_screen_sharing_required: enable macOS Screen Sharing (System Settings -> General -> Sharing -> Screen Sharing) to unlock this Mac remotely"
                .to_string(),
        );
    }

    for _ in 0..15 {
        if is_helper_ready() {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }

    let mut open_cmd = create_tokio_command("/usr/bin/open");
    open_cmd.arg("x-apple.systempreferences:com.apple.Sharing-Settings.extension");
    let _ = open_cmd.spawn();
    Err(
        "unlock_macos_screen_sharing_required: enable macOS Screen Sharing (System Settings -> General -> Sharing -> Screen Sharing) to unlock this Mac remotely"
            .to_string(),
    )
}

/// Wakes the display and unlocks macOS LoginWindow via loopback Apple Remote Desktop (Type 30).
pub(super) async fn unlock_screen(username: &str, password: &str) -> Result<(), String> {
    if !is_screen_locked() {
        return Ok(());
    }
    if !is_helper_ready() {
        return Err(
            "unlock_macos_screen_sharing_required: macOS Screen Sharing is not enabled on this Mac"
                .to_string(),
        );
    }

    // Wake display and LoginWindow before delivering credentials.
    let mut wake = create_tokio_command("/usr/bin/caffeinate");
    wake.args(["-u", "-t", "5"]);
    let _ = wake.spawn();
    tokio::time::sleep(Duration::from_millis(350)).await;

    for attempt in 0..2 {
        rfb_ard::unlock_via_loopback_ard(username, password).await?;
        for _ in 0..25 {
            tokio::time::sleep(Duration::from_millis(200)).await;
            if !is_screen_locked() {
                log::info!("macOS remote unlock succeeded on attempt {}", attempt + 1);
                return Ok(());
            }
        }
        if attempt == 0 {
            log::warn!("macOS screen still locked after first unlock attempt; retrying once");
            tokio::time::sleep(Duration::from_millis(400)).await;
        }
    }

    Err(
        "unlock_still_locked: macOS did not unlock after submitting the saved device password; verify the password in Settings"
            .to_string(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_current_username_and_queries_lock_state() {
        assert!(!current_username().is_empty());
        // Should execute CoreGraphics session probe cleanly without crashing.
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

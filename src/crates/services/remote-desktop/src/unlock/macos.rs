//! macOS lock-screen detection, in-process PAM password verification, Screen Sharing
//! setup check, and loopback ARD Type-30 automatic unlock.

use std::ffi::{c_char, c_int, c_void, CString};
use std::net::{Ipv4Addr, SocketAddr};
use std::ptr;
use std::time::Duration;

use core_foundation::base::{CFType, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
use core_foundation::string::CFString;
use openbitfun_services_core::process_manager::create_tokio_command;

use super::rfb_ard;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGSessionCopyCurrentDictionary() -> CFDictionaryRef;
}

// ---------------------------------------------------------------------------
// macOS OpenPAM (`libpam.2.dylib`) FFI for in-process password verification
// (never passes the user's password on any command line).
// ---------------------------------------------------------------------------

const PAM_SUCCESS: c_int = 0;
const PAM_BUF_ERR: c_int = 5;
const PAM_CONV_ERR: c_int = 6;
const PAM_PROMPT_ECHO_OFF: c_int = 1;

#[repr(C)]
struct PamMessage {
    msg_style: c_int,
    msg: *const c_char,
}

#[repr(C)]
struct PamResponse {
    resp: *mut c_char,
    resp_retcode: c_int,
}

type PamConvFn = unsafe extern "C" fn(
    num_msg: c_int,
    msg: *mut *const PamMessage,
    resp: *mut *mut PamResponse,
    appdata_ptr: *mut c_void,
) -> c_int;

#[repr(C)]
struct PamConv {
    conv: PamConvFn,
    appdata_ptr: *mut c_void,
}

#[repr(C)]
struct PamHandle {
    _opaque: [u8; 0],
}

#[link(name = "pam")]
extern "C" {
    fn pam_start(
        service_name: *const c_char,
        user: *const c_char,
        pam_conversation: *const PamConv,
        pamh: *mut *mut PamHandle,
    ) -> c_int;
    fn pam_authenticate(pamh: *mut PamHandle, flags: c_int) -> c_int;
    fn pam_end(pamh: *mut PamHandle, pam_status: c_int) -> c_int;
}

unsafe extern "C" fn password_pam_conv(
    num_msg: c_int,
    msg: *mut *const PamMessage,
    resp: *mut *mut PamResponse,
    appdata_ptr: *mut c_void,
) -> c_int {
    if num_msg <= 0 || msg.is_null() || resp.is_null() || appdata_ptr.is_null() {
        return PAM_CONV_ERR;
    }
    let count = num_msg as usize;
    let responses =
        unsafe { libc::calloc(count, std::mem::size_of::<PamResponse>()) } as *mut PamResponse;
    if responses.is_null() {
        return PAM_BUF_ERR;
    }
    let password_ptr = appdata_ptr as *const c_char;
    for i in 0..count {
        let message_ptr = unsafe { *msg.add(i) };
        if message_ptr.is_null() {
            continue;
        }
        let style = unsafe { (*message_ptr).msg_style };
        if style == PAM_PROMPT_ECHO_OFF {
            let dup = unsafe { libc::strdup(password_ptr) };
            if dup.is_null() {
                for j in 0..i {
                    let prev = unsafe { (*responses.add(j)).resp };
                    if !prev.is_null() {
                        unsafe { libc::free(prev as *mut c_void) };
                    }
                }
                unsafe { libc::free(responses as *mut c_void) };
                return PAM_BUF_ERR;
            }
            unsafe {
                (*responses.add(i)).resp = dup;
                (*responses.add(i)).resp_retcode = 0;
            }
        }
    }
    unsafe { *resp = responses };
    PAM_SUCCESS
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

/// Verifies `(username, password)` against macOS OpenDirectory via `libpam` (`checkpw`)
/// strictly in-process.
pub(super) fn verify_local_password(username: &str, password: &str) -> Result<(), String> {
    let service = CString::new("checkpw").map_err(|_| "invalid PAM service".to_string())?;
    let c_user = CString::new(username).map_err(|_| "unlock_invalid_username".to_string())?;
    let c_pass = CString::new(password).map_err(|_| "unlock_invalid_password".to_string())?;

    let conv = PamConv {
        conv: password_pam_conv,
        appdata_ptr: c_pass.as_ptr() as *mut c_void,
    };
    let mut handle: *mut PamHandle = ptr::null_mut();
    let start_rc = unsafe { pam_start(service.as_ptr(), c_user.as_ptr(), &conv, &mut handle) };
    if start_rc != PAM_SUCCESS || handle.is_null() {
        return Err(format!("unlock_pam_init_failed: code {start_rc}"));
    }
    let auth_rc = unsafe { pam_authenticate(handle, 0) };
    unsafe { pam_end(handle, auth_rc) };
    if auth_rc == PAM_SUCCESS {
        Ok(())
    } else {
        Err("unlock_invalid_password: the entered macOS login password is incorrect".to_string())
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
    fn pam_rejects_obviously_invalid_password() {
        let user = current_username();
        let err = verify_local_password(&user, "__openbitfun_definitely_wrong_password_12345__")
            .unwrap_err();
        assert!(err.contains("unlock_invalid_password"), "got: {err}");
    }
}

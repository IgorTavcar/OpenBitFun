//! Windows lock-screen detection and system-level unlock backed by the native
//! `OpenBitFunRemoteDesktopService` (`NT AUTHORITY\SYSTEM`, Session 0 Windows Service).

use std::ffi::c_void;
use std::time::Duration;

use windows::core::PWSTR;
use windows::Win32::Foundation::{ERROR_ACCESS_DENIED, HANDLE};
use windows::Win32::System::RemoteDesktop::{
    WTSFreeMemory, WTSQuerySessionInformationW, WTSSessionInfoEx, WTSINFOEXW, WTS_CURRENT_SESSION,
    WTS_SESSIONSTATE_LOCK,
};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, DESKTOP_CONTROL_FLAGS,
    DESKTOP_READOBJECTS, UOI_NAME,
};

use crate::system_service;

pub(super) fn is_supported() -> bool {
    true
}

pub(super) fn current_username() -> String {
    std::env::var("USERNAME")
        .ok()
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

/// Detects Windows lock screen / secure desktop via `WTSSessionInfoEx` + `OpenInputDesktop`.
pub(super) fn is_screen_locked() -> bool {
    unsafe {
        let mut buf = PWSTR::null();
        let mut bytes: u32 = 0;
        if WTSQuerySessionInformationW(
            None,
            WTS_CURRENT_SESSION,
            WTSSessionInfoEx,
            &mut buf,
            &mut bytes,
        )
        .is_ok()
            && !buf.0.is_null()
        {
            let locked = if (bytes as usize) >= std::mem::size_of::<WTSINFOEXW>() {
                let info = &*(buf.0 as *const WTSINFOEXW);
                info.Level == 1
                    && info.Data.WTSInfoExLevel1.SessionFlags == WTS_SESSIONSTATE_LOCK as i32
            } else {
                false
            };
            WTSFreeMemory(buf.0 as *mut c_void);
            if locked {
                return true;
            }
        }

        match OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS) {
            Ok(hdesk) => {
                let mut name_buf = [0u16; 128];
                let mut needed = 0u32;
                let is_winlogon = GetUserObjectInformationW(
                    HANDLE(hdesk.0),
                    UOI_NAME,
                    Some(name_buf.as_mut_ptr() as *mut c_void),
                    (name_buf.len() * 2) as u32,
                    Some(&mut needed),
                )
                .is_ok()
                    && {
                        let end = name_buf
                            .iter()
                            .position(|&c| c == 0)
                            .unwrap_or(name_buf.len());
                        String::from_utf16_lossy(&name_buf[..end]).eq_ignore_ascii_case("Winlogon")
                    };
                let _ = CloseDesktop(hdesk);
                is_winlogon
            }
            Err(err) => err.code() == ERROR_ACCESS_DENIED.to_hresult(),
        }
    }
}

/// Accepts non-empty Windows passwords and Windows Hello PINs (since LogonUserW cannot
/// verify a Windows Hello PIN offline without false negatives).
pub(super) fn verify_local_password(_username: &str, password: &str) -> Result<(), String> {
    if password.is_empty() {
        return Err("unlock_password_required: enter your Windows password or PIN".to_string());
    }
    Ok(())
}

pub(super) fn is_helper_ready() -> bool {
    system_service::is_service_running()
}

pub(super) fn setup_reason() -> Option<String> {
    if is_helper_ready() {
        None
    } else {
        Some("unlock_windows_setup_required".to_string())
    }
}

/// Installs and starts `OpenBitFunRemoteDesktopService` (`LocalSystem`) via one-time native Win32
/// `ShellExecuteExW("runas")` anchored to OpenBitFun's active window.
pub(super) async fn ensure_helper_ready(username: &str) -> Result<(), String> {
    system_service::ensure_service_installed(username).await
}

/// Requests `OpenBitFunRemoteDesktopService` (`NT AUTHORITY\SYSTEM`) to unlock `WinSta0\Winlogon`
/// and waits until Windows leaves the lock screen.
pub(super) async fn unlock_screen(username: &str, password: &str) -> Result<(), String> {
    if !is_screen_locked() {
        return Ok(());
    }
    if !is_helper_ready() {
        return Err(
            "unlock_windows_setup_required: OpenBitFun system service is not running; re-enable Allow unlocking this device in Settings"
                .to_string(),
        );
    }

    system_service::unlock_via_service(username, password).await?;

    for _ in 0..24 {
        tokio::time::sleep(Duration::from_millis(250)).await;
        if !is_screen_locked() {
            log::info!("Windows remote unlock succeeded via OpenBitFunRemoteDesktopService");
            return Ok(());
        }
    }

    Err(
        "unlock_still_locked: Windows did not unlock after submitting the saved password/PIN; verify it in Settings"
            .to_string(),
    )
}

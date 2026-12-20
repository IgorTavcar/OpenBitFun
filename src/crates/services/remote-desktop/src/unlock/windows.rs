//! Windows lock-screen detection and system-level unlock backed by the native
//! `OpenBitFunRemoteDesktopService` (`NT AUTHORITY\SYSTEM`, Session 0 Windows Service).

use std::ffi::c_void;
use std::time::Duration;

use windows::core::{BOOL, PWSTR};
use windows::Win32::Foundation::HANDLE;
use windows::Win32::Security::{CheckTokenMembership, IsValidSid, PSID, SECURITY_MAX_SID_SIZE};
use windows::Win32::System::RemoteDesktop::{
    WTSActive, WTSFreeMemory, WTSGetActiveConsoleSessionId, WTSQuerySessionInformationW,
    WTSSessionInfoEx, WTSINFOEXW, WTSINFOEX_LEVEL1_W, WTS_CURRENT_SESSION, WTS_SESSIONSTATE_LOCK,
    WTS_SESSIONSTATE_UNLOCK,
};
use windows::Win32::System::Shutdown::LockWorkStation;
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, GetProcessWindowStation, GetUserObjectInformationW, OpenInputDesktop,
    DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS, UOI_NAME, UOI_USER_SID,
};

use super::ScreenState;
use crate::system_service;

pub(super) fn is_supported() -> bool {
    true
}

fn session_info(id: u32) -> Option<WTSINFOEX_LEVEL1_W> {
    // SAFETY: validate the level and returned byte count before copying the
    // fixed-size WTS record. WTSFreeMemory owns the returned allocation.
    unsafe {
        let mut buf = PWSTR::null();
        let mut bytes = 0;
        WTSQuerySessionInformationW(None, id, WTSSessionInfoEx, &mut buf, &mut bytes).ok()?;
        if buf.is_null() {
            return None;
        }
        let value = if bytes as usize >= std::mem::size_of::<WTSINFOEXW>() {
            let info = &*buf.0.cast::<WTSINFOEXW>();
            (info.Level == 1).then(|| info.Data.WTSInfoExLevel1)
        } else {
            None
        };
        WTSFreeMemory(buf.0.cast::<c_void>());
        value
    }
}

fn name(text: &[u16]) -> String {
    let end = text.iter().position(|&u| u == 0).unwrap_or(text.len());
    String::from_utf16(&text[..end]).unwrap_or_default()
}

pub(super) fn current_username() -> String {
    session_info(WTS_CURRENT_SESSION)
        .map(|s| name(&s.UserName))
        .unwrap_or_default()
}

fn default_desktop() -> bool {
    unsafe {
        let Ok(desktop) = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS)
        else {
            return false;
        };
        let mut buffer = [0u16; 128];
        let mut bytes = 0;
        let ok = GetUserObjectInformationW(
            HANDLE(desktop.0),
            UOI_NAME,
            Some(buffer.as_mut_ptr().cast()),
            std::mem::size_of_val(&buffer) as u32,
            Some(&mut bytes),
        )
        .is_ok();
        let _ = CloseDesktop(desktop);
        ok && name(&buffer).eq_ignore_ascii_case("Default")
    }
}

fn classify(
    s: &WTSINFOEX_LEVEL1_W,
    console: u32,
    interactive: impl FnOnce() -> bool,
) -> ScreenState {
    if s.SessionState != WTSActive || s.SessionId == 0 || s.UserName[0] == 0 {
        return ScreenState::Unavailable;
    }
    match s.SessionFlags as u32 {
        WTS_SESSIONSTATE_LOCK if s.SessionId == console && console != u32::MAX => {
            ScreenState::Locked
        }
        WTS_SESSIONSTATE_UNLOCK if interactive() => ScreenState::Available,
        _ => ScreenState::Unavailable,
    }
}

/// UAC and access-denied on the input desktop do not establish a session lock.
/// An unlocked active RDP session may stream its own default desktop; it
/// cannot authorize a request for a different physical console.
pub(super) fn screen_state() -> ScreenState {
    let Some(info) = session_info(WTS_CURRENT_SESSION) else {
        return ScreenState::Unavailable;
    };
    classify(
        &info,
        unsafe { WTSGetActiveConsoleSessionId() },
        default_desktop,
    )
}

pub(crate) fn locked_console_for(id: u32, username: &str) -> bool {
    let console = unsafe { WTSGetActiveConsoleSessionId() };
    if id != console || id == 0 || id == u32::MAX || username.is_empty() {
        return false;
    }
    session_info(id).is_some_and(|s| {
        s.SessionId == id
            && classify(&s, console, || false) == ScreenState::Locked
            && username.eq_ignore_ascii_case(&name(&s.UserName))
    })
}

pub(crate) fn current_console_locked() -> bool {
    session_info(WTS_CURRENT_SESSION).is_some_and(|s| {
        classify(&s, unsafe { WTSGetActiveConsoleSessionId() }, || false) == ScreenState::Locked
    })
}

// WTS_CURRENT_SESSION also works for a process launched as a different user
// in the same session. Check the effective token against WinSta0's user SID
// before touching the console. No account name or domain lookup is needed.
fn owns_window_station() -> bool {
    // SAFETY: the station handle is borrowed. The DWORD-aligned buffer holds
    // the largest possible SID and remains live until CheckTokenMembership.
    unsafe {
        let Ok(station) = GetProcessWindowStation() else {
            return false;
        };
        let mut sid = [0u32; (SECURITY_MAX_SID_SIZE / 4) as usize];
        let mut len = 0;
        if GetUserObjectInformationW(
            HANDLE(station.0),
            UOI_USER_SID,
            Some(sid.as_mut_ptr().cast()),
            SECURITY_MAX_SID_SIZE,
            Some(&mut len),
        )
        .is_err()
            || len == 0
        {
            return false;
        }
        let sid = PSID(sid.as_mut_ptr().cast());
        let mut member = BOOL::default();
        IsValidSid(sid).as_bool()
            && CheckTokenMembership(None, sid, &mut member).is_ok()
            && member.as_bool()
    }
}

#[derive(Debug, PartialEq, Eq)]
struct ConsoleLogin {
    session_id: u32,
    logon_time: i64,
}

fn lock_target(
    s: &WTSINFOEX_LEVEL1_W,
    console: u32,
    owns_station: impl FnOnce() -> bool,
    interactive: impl FnOnce() -> bool,
) -> Option<(ConsoleLogin, ScreenState)> {
    // In particular an RDP client may be allowed to capture its own session
    // while having no authority over the physical console.
    if s.SessionId != console || console == u32::MAX || s.LogonTime <= 0 || !owns_station() {
        return None;
    }
    let state = classify(s, console, interactive);
    (state != ScreenState::Unavailable).then_some((
        ConsoleLogin {
            session_id: console,
            logon_time: s.LogonTime,
        },
        state,
    ))
}

fn current_target() -> Option<(ConsoleLogin, ScreenState)> {
    let session = session_info(WTS_CURRENT_SESSION)?;
    lock_target(
        &session,
        unsafe { WTSGetActiveConsoleSessionId() },
        owns_window_station,
        default_desktop,
    )
}

pub(super) fn supports_lock() -> bool {
    current_target().is_some()
}

pub(super) async fn lock_current(allowed: &(dyn Fn() -> bool + Send + Sync)) -> Result<(), String> {
    let target = current_target();
    super::require_lock_session(allowed)?;
    let (login, state) = target.ok_or("lock_unsupported")?;
    if state == ScreenState::Locked {
        return Ok(());
    }
    // A successful return only means Windows accepted the asynchronous
    // request. UAC and temporary loss of desktop access are not evidence.
    let accepted = unsafe { LockWorkStation() }.is_ok();
    for _ in 0..24 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        if let Some((current, state)) = current_target() {
            if current != login {
                break;
            }
            if state == ScreenState::Locked {
                return Ok(());
            }
        }
        if !accepted {
            return Err("lock_failed".into());
        }
    }
    Err("lock_not_confirmed".into())
}

/// Accepts non-empty Windows passwords and Windows Hello PINs (since LogonUserW cannot
/// verify a Windows Hello PIN offline without false negatives).
pub(super) fn verify_local_password(username: &str, password: &str) -> Result<(), String> {
    super::check_account(username, &current_username())?;
    if password.is_empty() || password.encode_utf16().count() > 256 {
        return Err("unlock_password_required: enter your Windows password or PIN".to_string());
    }
    Ok(())
}

pub(super) async fn setup_reason() -> Option<String> {
    if system_service::windows::ping_service()
        .await
        .is_ok_and(|s| s.supports_unlock())
    {
        None
    } else {
        Some("unlock_windows_setup_required".into())
    }
}

/// Installs and starts `OpenBitFunRemoteDesktopService` (`LocalSystem`) via one-time native Win32
/// `ShellExecuteExW("runas")` anchored to OpenBitFun's active window.
pub(super) async fn ensure_helper_ready(username: &str) -> Result<(), String> {
    system_service::ensure_service_installed(username).await
}

/// Requests `OpenBitFunRemoteDesktopService` (`NT AUTHORITY\SYSTEM`) to unlock `WinSta0\Winlogon`
/// and waits until Windows leaves the lock screen.
pub(super) async fn unlock_screen(
    username: &str,
    password: &str,
    allowed: &(dyn Fn() -> bool + Sync),
) -> Result<(), String> {
    if !screen_state().needs_unlock()? {
        return Ok(());
    }

    if !allowed() || !current_console_locked() {
        return Err("unlock_disabled".into());
    }
    system_service::unlock_via_service(username, password, allowed).await?;

    for _ in 0..24 {
        if !allowed() {
            return Err("unlock_disabled".into());
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
        if screen_state() == ScreenState::Available {
            log::info!("Windows remote unlock succeeded via OpenBitFunRemoteDesktopService");
            return Ok(());
        }
    }

    Err(
        "unlock_still_locked: Windows did not unlock after submitting the saved password/PIN; verify it in Settings"
            .to_string(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lock_only_targets_the_active_console_login_of_the_process_user() {
        let mut s = WTSINFOEX_LEVEL1_W {
            SessionId: 3,
            SessionState: WTSActive,
            SessionFlags: WTS_SESSIONSTATE_UNLOCK as i32,
            LogonTime: 100,
            ..Default::default()
        };
        s.UserName[0] = 65;
        assert!(lock_target(&s, 1, || true, || true).is_none());
        assert!(lock_target(&s, 3, || false, || true).is_none());
        assert!(lock_target(&s, 3, || true, || false).is_none());
        let (login, state) = lock_target(&s, 3, || true, || true).unwrap();
        assert_eq!(state, ScreenState::Available);
        s.SessionFlags = WTS_SESSIONSTATE_LOCK as i32;
        assert_eq!(
            lock_target(&s, 3, || true, || false).unwrap().1,
            ScreenState::Locked
        );
        s.LogonTime += 1;
        assert_ne!(login, lock_target(&s, 3, || true, || false).unwrap().0);
        s.LogonTime = 0;
        assert!(lock_target(&s, 3, || true, || true).is_none());
    }

    #[tokio::test]
    #[ignore = "read-only; requires an isolated guest with no interactive WTS session"]
    async fn missing_interactive_session_refuses_both_open_modes() {
        assert!(current_username().is_empty());
        assert_eq!(screen_state(), ScreenState::Unavailable);
        assert!(!current_console_locked());
        let dir = tempfile::tempdir().unwrap();
        let mgr = super::super::RemoteUnlockManager::with_dir(dir.path().into());
        for view_only in [false, true] {
            assert!(mgr
                .preflight(view_only)
                .await
                .unwrap_err()
                .starts_with("unlock_not_confirmed:"));
        }
        assert!(std::fs::read_dir(dir.path()).unwrap().next().is_none());
    }

    #[test]
    fn uac_disconnect_and_other_consoles_cannot_receive_credentials() {
        let mut s = WTSINFOEX_LEVEL1_W {
            SessionId: 2,
            SessionState: WTSActive,
            SessionFlags: WTS_SESSIONSTATE_UNLOCK as i32,
            ..Default::default()
        };
        s.UserName[0] = 65;
        assert_eq!(classify(&s, 1, || true), ScreenState::Available);
        assert_eq!(classify(&s, 2, || false), ScreenState::Unavailable);
        s.SessionFlags = WTS_SESSIONSTATE_LOCK as i32;
        assert_eq!(classify(&s, 1, || false), ScreenState::Unavailable);
        assert_eq!(classify(&s, 2, || false), ScreenState::Locked);
        s.SessionFlags = WTS_SESSIONSTATE_UNLOCK as i32;
        assert_eq!(classify(&s, 2, || true), ScreenState::Available);
        s.SessionFlags = WTS_SESSIONSTATE_LOCK as i32;
        assert_eq!(classify(&s, 2, || true), ScreenState::Locked);
        s.UserName[0] = 0;
        assert_eq!(classify(&s, 2, || true), ScreenState::Unavailable);
        s.UserName[0] = 65;
        s.SessionState = windows::Win32::System::RemoteDesktop::WTSDisconnected;
        assert_eq!(classify(&s, 2, || true), ScreenState::Unavailable);
    }
}

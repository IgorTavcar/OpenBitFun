//! OS consent adapters. All probes are read-only; only request() may prompt.
use openbitfun_agent_tools::computer_use_permissions::{
    ComputerPermission, ComputerPermissionKind as Kind, ComputerPermissionReceipt,
    ComputerPermissionState as State, ComputerPermissions,
};

/// Kinds this platform's provider actually depends on. The contract keeps the
/// other kinds so older peers can still send them, but they are neither
/// reported nor requested here.
///
/// macOS: posting events to another process is covered by the Accessibility
/// grant (System Settings lists both under Accessibility), and the provider only
/// installs per-process listen-only taps for focus events, which do not need
/// Input Monitoring. Windows: no consent prompts exist for input. Linux: portal
/// seat input is a separate, per-session consent.
#[cfg(target_os = "linux")]
const KINDS: &[Kind] = &[
    Kind::Accessibility,
    Kind::ScreenRecording,
    Kind::InputPosting,
];
#[cfg(not(target_os = "linux"))]
const KINDS: &[Kind] = &[Kind::Accessibility, Kind::ScreenRecording];

fn platform_uses(kind: Kind) -> bool {
    KINDS.contains(&kind)
}

pub async fn status() -> ComputerPermissions {
    let permissions = platform_status().await;
    ComputerPermissions {
        platform: std::env::consts::OS.into(),
        process_id: std::process::id(),
        executable: std::env::current_exe()
            .ok()
            .map(|path| path.display().to_string()),
        permissions,
        prompts_requested: false,
    }
}

pub async fn request(kind: Kind) -> Result<ComputerPermissionReceipt, String> {
    if !platform_uses(kind) {
        return Err(format!(
            "[PERMISSION_NOT_APPLICABLE] Computer Use does not use the {kind:?} permission on {}",
            std::env::consts::OS
        ));
    }
    let before = status().await;
    let already_granted = before.usable(kind);
    #[cfg(target_os = "macos")]
    let api_returned_granted = if already_granted {
        None
    } else {
        Some(
            tokio::task::spawn_blocking(move || macos::request(kind))
                .await
                .map_err(|e| e.to_string())?,
        )
    };
    #[cfg(not(target_os = "macos"))]
    let api_returned_granted: Option<bool> = None;
    let after = status().await;
    let current_granted = after.usable(kind);
    let permission = after
        .permissions
        .into_iter()
        .find(|permission| permission.kind == kind)
        .ok_or("[PERMISSION_UNAVAILABLE] No permission provider")?;
    Ok(ComputerPermissionReceipt {
        kind, already_granted, current_granted,
        request_api_invoked: api_returned_granted.is_some(),
        prompt_requested: api_returned_granted.is_some(),
        prompt_visibility_observed: false,
        requires_user_action: !current_granted,
        restart_may_be_required: cfg!(target_os = "macos") && !already_granted,
        api_returned_granted, permission,
        permission_owner: if cfg!(target_os = "macos") {
            "macOS chooses the responsible executable. Requesting does not grant access or prove a visible prompt."
        } else if cfg!(target_os = "linux") {
            "The desktop portal grants a selected session when sharing starts. AT-SPI access belongs to the desktop user."
        } else {
            "Windows desktop, capture policy and target integrity level govern access. There is no application-wide consent prompt."
        }.into(),
    })
}

#[cfg(target_os = "macos")]
async fn platform_status() -> Vec<ComputerPermission> {
    let locked = macos::screen_locked();
    KINDS.iter().map(|&kind| {
        let granted = macos::granted(kind);
        let state = match (kind, granted, locked) {
            (Kind::ScreenRecording, true, true) => State::Unavailable,
            (_, true, _) => State::Granted,
            _ => State::Required,
        };
        let detail = match kind {
            Kind::Accessibility => "Required for application accessibility, semantic controls and directed keyboard and mouse input.",
            Kind::ScreenRecording if granted && locked => "Screen Recording permission is granted, but the macOS display session is currently locked; unlock the Mac to capture or observe windows.",
            Kind::ScreenRecording => "Required for the selected application's window capture.",
            Kind::InputPosting | Kind::InputMonitoring => "",
        };
        ComputerPermission {
            kind,
            state,
            requestable: !granted,
            settings_url: Some(macos::settings_url(kind).into()),
            detail: detail.into(),
        }
    }).collect()
}

#[cfg(target_os = "windows")]
async fn platform_status() -> Vec<ComputerPermission> {
    let capture =
        windows::Graphics::Capture::GraphicsCaptureSession::IsSupported().unwrap_or(false);
    let interactive_desktop = windows_desktop::interactive_desktop_reason();
    KINDS.iter().map(|&kind| ComputerPermission {
        kind, requestable: false, settings_url: None,
        state: if kind == Kind::ScreenRecording && (!capture || interactive_desktop.is_some()) {
            State::Unavailable
        } else {
            State::NotRequired
        },
        detail: if kind == Kind::ScreenRecording {
            if let Some(reason) = interactive_desktop.as_deref() {
                reason.to_string()
            } else {
                "Windows Graphics Capture availability is a capability probe. A protected window or desktop can still refuse capture.".into()
            }
        } else {
            "Windows has no consent prompt for this route. UIPI, the target's integrity level and session isolation are checked per operation.".into()
        },
    }).collect()
}

#[cfg(target_os = "windows")]
mod windows_desktop {
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::StationsAndDesktops::{
        CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, DESKTOP_CONTROL_FLAGS,
        DESKTOP_READOBJECTS, UOI_NAME,
    };

    /// Returns `Some(reason)` when the interactive desktop is locked, disconnected,
    /// or inaccessible (e.g. lock screen / Winlogon desktop / service session 0).
    pub(super) fn interactive_desktop_reason() -> Option<String> {
        if let Err(reason) = crate::host_runtime::availability() {
            return Some(reason);
        }
        let desk = match unsafe {
            OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS)
        } {
            Ok(desk) => desk,
            Err(_) => {
                return Some(
                    "Windows interactive desktop is locked or unavailable (lock screen, disconnected RDP, or session 0); unlock the workstation and keep an interactive session active.".into(),
                );
            }
        };
        let mut buf = [0u16; 128];
        let mut needed = 0u32;
        let query_ok = unsafe {
            GetUserObjectInformationW(
                HANDLE(desk.0),
                UOI_NAME,
                Some(buf.as_mut_ptr().cast()),
                (buf.len() * std::mem::size_of::<u16>()) as u32,
                Some(&mut needed),
            )
            .is_ok()
        };
        let _ = unsafe { CloseDesktop(desk) };
        if !query_ok {
            return Some(
                "Windows interactive desktop state could not be verified; unlock the workstation if it is locked.".into(),
            );
        }
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        let name = String::from_utf16_lossy(&buf[..len]);
        if name.eq_ignore_ascii_case("Default") {
            None
        } else {
            Some(format!(
                "Windows interactive desktop is currently '{name}' (lock screen or secure desktop); unlock the workstation and keep an interactive session active."
            ))
        }
    }
}

#[cfg(target_os = "linux")]
async fn platform_status() -> Vec<ComputerPermission> {
    // Opening the accessibility bus and reading the registry does not request
    // portal selection or seat input. Do not infer consent from DISPLAY.
    let accessible = match atspi::AccessibilityConnection::new().await {
        Ok(connection) => connection.root_accessible_on_registry().await.is_ok(),
        Err(_) => false,
    };
    let portal_active = super::linux_control::session_is_active();
    let portal_input = super::linux_control::session_has_input_consent();
    KINDS.iter().map(|&kind| ComputerPermission {
        kind, requestable: false, settings_url: None,
        state: match kind {
            Kind::Accessibility if accessible => State::Granted,
            Kind::Accessibility => State::Unavailable,
            Kind::ScreenRecording if portal_active => State::Granted,
            Kind::ScreenRecording => State::SessionRequired,
            Kind::InputPosting if portal_input => State::Granted,
            Kind::InputPosting => State::SessionRequired,
            Kind::InputMonitoring => State::NotRequired,
        },
        detail: match kind {
            Kind::Accessibility => "AT-SPI provides background semantic actions for accessible applications; it does not provide arbitrary background coordinates.",
            Kind::ScreenRecording => "Start sharing to open the desktop portal's window selector. Consent is limited to that native session.",
            Kind::InputPosting => "Portal seat input requires an explicitly authorized foreground session. Background input is limited to AT-SPI semantic actions.",
            Kind::InputMonitoring => "Global input monitoring is not required.",
        }.into(),
    }).collect()
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
async fn platform_status() -> Vec<ComputerPermission> {
    KINDS
        .iter()
        .map(|&kind| ComputerPermission {
            kind,
            state: State::Unavailable,
            requestable: false,
            settings_url: None,
            detail: "No native Computer Use provider for this platform.".into(),
        })
        .collect()
}

#[cfg(target_os = "macos")]
pub(crate) mod macos {
    use super::Kind;
    use core_foundation::{
        base::{CFGetTypeID, CFRelease, TCFType},
        boolean::{CFBoolean, CFBooleanGetTypeID, CFBooleanRef},
        dictionary::{CFDictionary, CFDictionaryGetValue, CFDictionaryRef},
        number::CFBooleanGetValue,
        string::CFString,
    };
    #[link(name = "ApplicationServices", kind = "framework")]
    unsafe extern "C" {
        fn AXIsProcessTrusted() -> bool;
        fn AXIsProcessTrustedWithOptions(options: *const std::ffi::c_void) -> bool;
        fn CGPreflightScreenCaptureAccess() -> bool;
        fn CGRequestScreenCaptureAccess() -> bool;
    }
    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGSessionCopyCurrentDictionary() -> *const std::ffi::c_void;
    }
    pub(crate) fn screen_locked() -> bool {
        unsafe {
            let session = CGSessionCopyCurrentDictionary();
            if session.is_null() {
                return false;
            }
            let key = CFString::new("CGSSessionScreenIsLocked");
            let val =
                CFDictionaryGetValue(session as CFDictionaryRef, key.as_concrete_TypeRef().cast());
            let locked = !val.is_null()
                && CFGetTypeID(val) == CFBooleanGetTypeID()
                && CFBooleanGetValue(val as CFBooleanRef);
            CFRelease(session);
            locked
        }
    }
    pub(crate) fn granted(kind: Kind) -> bool {
        unsafe {
            match kind {
                Kind::Accessibility => AXIsProcessTrusted(),
                Kind::ScreenRecording => CGPreflightScreenCaptureAccess(),
                // Not reported on macOS; see KINDS.
                Kind::InputPosting | Kind::InputMonitoring => false,
            }
        }
    }
    pub(crate) fn request(kind: Kind) -> bool {
        if granted(kind) {
            return true;
        }
        unsafe {
            match kind {
                Kind::Accessibility => {
                    let key = CFString::new("AXTrustedCheckOptionPrompt");
                    let value = CFBoolean::true_value();
                    let options =
                        CFDictionary::from_CFType_pairs(&[(key.as_CFType(), value.as_CFType())]);
                    AXIsProcessTrustedWithOptions(options.as_concrete_TypeRef() as *const _)
                }
                Kind::ScreenRecording => CGRequestScreenCaptureAccess(),
                Kind::InputPosting | Kind::InputMonitoring => false,
            }
        }
    }
    pub(crate) const fn settings_url(kind: Kind) -> &'static str {
        match kind {
            Kind::ScreenRecording => {
                "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
            }
            Kind::Accessibility | Kind::InputPosting | Kind::InputMonitoring => {
                "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn unused_kinds_are_neither_reported_nor_requested() {
        let status = status().await;
        assert!(status.permissions.iter().all(|p| platform_uses(p.kind)));
        assert!(!platform_uses(Kind::InputMonitoring));
        // Must refuse before any OS request API can prompt.
        let error = request(Kind::InputMonitoring).await.unwrap_err();
        assert!(error.starts_with("[PERMISSION_NOT_APPLICABLE]"));
    }
}

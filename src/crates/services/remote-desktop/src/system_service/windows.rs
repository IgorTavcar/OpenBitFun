//! Native Windows System Service (`OpenBitFunRemoteDesktopService`, `NT AUTHORITY\SYSTEM`).
//!
//! Installed via an explicit local UAC prompt. A request is accepted only
//! from the logged-in console account for its own confirmed lock screen.
//! The host verifies that the pipe owner is the service registered with SCM.
//! No policy edits, caller-specified executable launches or UAC interaction.

use std::ffi::c_void;
use std::io::BufRead;
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicIsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use openbitfun_services_core::process_manager::{create_command, create_tokio_command};
use tokio::io::{AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::windows::named_pipe::{ClientOptions, ServerOptions};
use tokio::sync::Notify;
use windows::core::{HSTRING, PCSTR, PCWSTR, PWSTR};
use windows::Win32::Foundation::{
    CloseHandle, FreeLibrary, LocalFree, SetHandleInformation, ERROR_CALL_NOT_IMPLEMENTED,
    ERROR_CANCELLED, ERROR_PIPE_BUSY, ERROR_SERVICE_ALREADY_RUNNING, HANDLE, HANDLE_FLAGS,
    HANDLE_FLAG_INHERIT, HLOCAL, HWND, NO_ERROR, WAIT_OBJECT_0,
};
use windows::Win32::Security::Authorization::{
    ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows::Win32::Security::{
    DuplicateTokenEx, GetTokenInformation, SecurityImpersonation, SetTokenInformation,
    TokenElevation, TokenPrimary, TokenSessionId, TokenStatistics, PSECURITY_DESCRIPTOR,
    SECURITY_ATTRIBUTES, TOKEN_ALL_ACCESS, TOKEN_ELEVATION, TOKEN_QUERY, TOKEN_STATISTICS,
};
use windows::Win32::Storage::FileSystem::WriteFile;
use windows::Win32::System::Com::{
    CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
};
use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
use windows::Win32::System::Pipes::{
    CreatePipe, GetNamedPipeClientProcessId, GetNamedPipeClientSessionId,
    GetNamedPipeServerProcessId,
};
use windows::Win32::System::RemoteDesktop::{WTSGetActiveConsoleSessionId, WTSQueryUserToken};
use windows::Win32::System::Services::{
    ChangeServiceConfig2W, ChangeServiceConfigW, CloseServiceHandle, ControlService,
    CreateServiceW, OpenSCManagerW, OpenServiceW, QueryServiceStatus, QueryServiceStatusEx,
    RegisterServiceCtrlHandlerExW, SetServiceStatus, StartServiceCtrlDispatcherW, StartServiceW,
    SC_ACTION, SC_ACTION_RESTART, SC_MANAGER_ALL_ACCESS, SC_MANAGER_CONNECT,
    SC_STATUS_PROCESS_INFO, SERVICE_ACCEPT_PRESHUTDOWN, SERVICE_ACCEPT_STOP, SERVICE_ALL_ACCESS,
    SERVICE_AUTO_START, SERVICE_CONFIG_FAILURE_ACTIONS, SERVICE_CONTROL_INTERROGATE,
    SERVICE_CONTROL_PRESHUTDOWN, SERVICE_CONTROL_STOP, SERVICE_ERROR_NORMAL,
    SERVICE_FAILURE_ACTIONSW, SERVICE_QUERY_STATUS, SERVICE_RUNNING, SERVICE_START_PENDING,
    SERVICE_STATUS, SERVICE_STATUS_CURRENT_STATE, SERVICE_STATUS_HANDLE, SERVICE_STATUS_PROCESS,
    SERVICE_STOPPED, SERVICE_STOP_PENDING, SERVICE_TABLE_ENTRYW, SERVICE_WIN32_OWN_PROCESS,
};
use windows::Win32::System::Threading::{
    CreateProcessAsUserW, GetCurrentProcess, GetExitCodeProcess, OpenProcess, OpenProcessToken,
    WaitForSingleObject, CREATE_NO_WINDOW, PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION,
    STARTF_USESHOWWINDOW, STARTF_USESTDHANDLES, STARTUPINFOW,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE,
    VIRTUAL_KEY, VK_A, VK_BACK, VK_CONTROL, VK_RETURN, VK_SPACE,
};
use windows::Win32::UI::Shell::{
    ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
};
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, SW_SHOWNORMAL};
use zeroize::Zeroizing;

use super::{find_service_binary, ServiceRequest, ServiceResponse, SERVICE_BINARY_BASENAME};

const SERVICE_NAME: &str = "OpenBitFunRemoteDesktopService";
const SERVICE_DISPLAY_NAME: &str = "OpenBitFun Remote Desktop Service";
const SERVICE_PIPE_NAME: &str = r"\\.\pipe\OpenBitFunRemoteDesktopService";
/// Grants local pipe access to LocalSystem (`SY`), Administrators (`BA`), and local
/// interactive users. Remote clients are rejected by the kernel.
const SERVICE_PIPE_SDDL: &str = "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;IU)";

static SERVICE_STATUS_HANDLE_RAW: AtomicIsize = AtomicIsize::new(0);
static SERVICE_STOP_NOTIFY: OnceLock<Arc<Notify>> = OnceLock::new();

fn installed_service_dir() -> PathBuf {
    let base = std::env::var("ProgramData").unwrap_or_else(|_| r"C:\ProgramData".to_string());
    PathBuf::from(base).join("OpenBitFun").join("service")
}

fn installed_service_exe() -> PathBuf {
    installed_service_dir().join(SERVICE_BINARY_BASENAME)
}

fn is_process_elevated() -> bool {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return false;
        }
        let mut elev = TOKEN_ELEVATION::default();
        let mut ret_len = 0u32;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            Some(&mut elev as *mut TOKEN_ELEVATION as *mut c_void),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut ret_len,
        )
        .is_ok();
        let _ = CloseHandle(token);
        ok && elev.TokenIsElevated != 0
    }
}

// ---------------------------------------------------------------------------
// Client side (called by OpenBitFun Desktop / CLI host process)
// ---------------------------------------------------------------------------

async fn send_request(
    req: &ServiceRequest,
    timeout: Duration,
    expected_pid: Option<u32>,
    allowed: &(dyn Fn() -> bool + Sync),
) -> Result<ServiceResponse, String> {
    let mut payload =
        Zeroizing::new(serde_json::to_vec(req).map_err(|_| "service_ipc_encode_failed")?);
    payload.push(b'\n');
    tokio::time::timeout(timeout, async move {
        let mut client = None;
        let mut last_err = None;
        for attempt in 0..20 {
            match ClientOptions::new().open(SERVICE_PIPE_NAME) {
                Ok(pipe) => {
                    client = Some(pipe);
                    break;
                }
                Err(err)
                    if err.raw_os_error() == Some(ERROR_PIPE_BUSY.0 as i32) && attempt < 19 =>
                {
                    last_err = Some(err);
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                Err(err) => {
                    return Err(format!("failed to connect to {SERVICE_NAME}: {err}"));
                }
            }
        }
        let mut client = client.ok_or_else(|| {
            format!(
                "failed to connect to {SERVICE_NAME}: {}",
                last_err
                    .map(|e| e.to_string())
                    .unwrap_or_else(|| "pipe busy".to_string())
            )
        })?;
        let mut pid = 0;
        unsafe { GetNamedPipeServerProcessId(HANDLE(client.as_raw_handle()), &mut pid) }
            .map_err(|_| "cannot verify the remote desktop service")?;
        if pid == 0 || verified_service_pid() != Some(pid) || expected_pid.is_some_and(|p| p != pid)
        {
            return Err("unverified remote desktop service".into());
        }
        if !allowed() {
            return Err("unlock_disabled".into());
        }
        client
            .write_all(&payload)
            .await
            .map_err(|e| format!("failed to send request to {SERVICE_NAME}: {e}"))?;
        let _ = client.flush().await;
        let mut reader = BufReader::new(client);
        let line = super::read_frame(&mut reader).await?;
        let response: ServiceResponse =
            serde_json::from_str(line.trim()).map_err(|_| "invalid service response")?;
        if matches!(req, ServiceRequest::Ping) && response.pid != Some(pid) {
            return Err("unexpected service identity".into());
        }
        Ok(response)
    })
    .await
    .map_err(|_| format!("timed out communicating with {SERVICE_NAME}"))?
}

fn verified_service_pid() -> Option<u32> {
    let name = HSTRING::from(SERVICE_NAME);
    // SAFETY: the output slice covers exactly one properly aligned SCM status
    // structure. SCM handles are closed before either result is returned.
    unsafe {
        let scm = OpenSCManagerW(PCWSTR::null(), PCWSTR::null(), SC_MANAGER_CONNECT).ok()?;
        let svc = OpenServiceW(scm, PCWSTR(name.as_ptr()), SERVICE_QUERY_STATUS);
        let _ = CloseServiceHandle(scm);
        let svc = svc.ok()?;
        let mut status = SERVICE_STATUS_PROCESS::default();
        let output = std::slice::from_raw_parts_mut(
            std::ptr::from_mut(&mut status).cast::<u8>(),
            std::mem::size_of::<SERVICE_STATUS_PROCESS>(),
        );
        let mut needed = 0;
        let ok =
            QueryServiceStatusEx(svc, SC_STATUS_PROCESS_INFO, Some(output), &mut needed).is_ok();
        let _ = CloseServiceHandle(svc);
        (ok && status.dwCurrentState == SERVICE_RUNNING && status.dwProcessId != 0)
            .then_some(status.dwProcessId)
    }
}

pub fn is_running() -> bool {
    verified_service_pid().is_some()
}

pub async fn ping_service() -> Result<ServiceResponse, String> {
    send_request(&ServiceRequest::Ping, Duration::from_secs(2), None, &|| {
        true
    })
    .await
}

pub async fn ensure_installed(_username: &str) -> Result<(), String> {
    if ping_service().await.is_ok_and(|r| r.supports_unlock()) {
        return Ok(());
    }

    let source_exe = find_service_binary().ok_or_else(|| {
        "unlock_windows_install_failed: openbitfun-rd-service.exe was not found next to OpenBitFun; rebuild or reinstall OpenBitFun"
            .to_string()
    })?;

    // Pre-create the install log as the current user so this process can always read and remove it
    // even when UAC elevates under a separate Administrator account.
    let log_path = std::env::temp_dir().join(format!(
        "obf-rd-svc-install-{}.log",
        uuid::Uuid::new_v4().simple()
    ));
    let _ = std::fs::write(&log_path, b"");

    let run_result = if is_process_elevated() {
        log::info!(
            "Installing {SERVICE_NAME} directly from elevated OpenBitFun process ({})",
            source_exe.display()
        );
        let mut cmd = create_tokio_command(&source_exe);
        cmd.arg("--install").arg("--log").arg(&log_path);
        match tokio::time::timeout(Duration::from_secs(30), cmd.output()).await {
            Ok(Ok(out)) if out.status.success() => Ok(()),
            Ok(Ok(out)) => {
                let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
                Err(format!(
                    "unlock_windows_install_failed: installer exited with {} ({})",
                    out.status, stderr
                ))
            }
            Ok(Err(e)) => Err(format!(
                "unlock_windows_install_failed: failed to run installer ({e})"
            )),
            Err(_) => {
                Err("unlock_windows_install_failed: timed out installing service".to_string())
            }
        }
    } else {
        log::info!(
            "Requesting Windows UAC elevation to install {SERVICE_NAME} via {}",
            source_exe.display()
        );
        let exe_for_uac = source_exe.clone();
        let log_for_uac = log_path.clone();
        tokio::task::spawn_blocking(move || run_elevated_install(&exe_for_uac, &log_for_uac))
            .await
            .map_err(|e| format!("unlock_windows_install_failed: UAC worker failed ({e})"))?
    };

    let detail = std::fs::read_to_string(&log_path)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let _ = std::fs::remove_file(&log_path);

    if let Err(err) = run_result {
        if let Some(d) = detail {
            if !err.contains(&d) {
                return Err(format!("{err}: {d}"));
            }
        }
        return Err(err);
    }

    for _ in 0..24 {
        if ping_service().await.is_ok_and(|r| r.supports_unlock()) {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }

    Err(format!(
        "unlock_windows_install_failed: {SERVICE_NAME} installed but did not respond on local pipe{}",
        detail.map(|d| format!(" ({d})")).unwrap_or_default()
    ))
}

// windows-rs has already captured GetLastError() into this HRESULT.
// Reading the thread's last error again can lose a user's UAC cancellation.
fn installation_error(error: &windows::core::Error) -> String {
    if error.code() == ERROR_CANCELLED.to_hresult() {
        "unlock_windows_setup_required: administrator authorization (UAC) was cancelled".into()
    } else {
        format!("unlock_windows_install_failed: Windows ShellExecuteExW(runas) failed (HRESULT {:#010x})", error.code().0)
    }
}

/// Calls Win32 `ShellExecuteExW` directly from our active GUI process (with COM STA initialized
/// and `hwnd = GetForegroundWindow()`) so Windows always presents the UAC consent prompt cleanly
/// in the foreground.
fn run_elevated_install(service_exe: &Path, log_path: &Path) -> Result<(), String> {
    let verb = HSTRING::from("runas");
    let file = HSTRING::from(service_exe.as_os_str());
    let dir = service_exe.parent().map(|p| HSTRING::from(p.as_os_str()));
    let params = HSTRING::from(format!(
        "--install --log \"{}\"",
        log_path.to_string_lossy().replace('"', "\\\"")
    ));

    unsafe {
        let com_init = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
        let hwnd: HWND = GetForegroundWindow();

        let mut sei = SHELLEXECUTEINFOW {
            cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC,
            hwnd,
            lpVerb: PCWSTR(verb.as_ptr()),
            lpFile: PCWSTR(file.as_ptr()),
            lpParameters: PCWSTR(params.as_ptr()),
            lpDirectory: dir
                .as_ref()
                .map_or_else(PCWSTR::null, |d| PCWSTR(d.as_ptr())),
            nShow: SW_SHOWNORMAL.0,
            ..Default::default()
        };

        if let Err(error) = ShellExecuteExW(&mut sei) {
            if com_init.is_ok() {
                CoUninitialize();
            }
            return Err(installation_error(&error));
        }

        let proc_handle = sei.hProcess;
        let result = if !proc_handle.is_invalid() {
            let wait_res = WaitForSingleObject(proc_handle, 90_000);
            let mut exit_code = 1u32;
            let got_exit = GetExitCodeProcess(proc_handle, &mut exit_code).is_ok();
            let _ = CloseHandle(proc_handle);
            if wait_res != WAIT_OBJECT_0 {
                Err("unlock_windows_install_failed: timed out waiting for elevated service installer".to_string())
            } else if !got_exit || exit_code != 0 {
                Err(format!(
                    "unlock_windows_install_failed: elevated service installer exited with code {exit_code}"
                ))
            } else {
                Ok(())
            }
        } else {
            Ok(())
        };

        if com_init.is_ok() {
            CoUninitialize();
        }
        result
    }
}

pub(super) async fn unlock(
    username: &str,
    password: &str,
    allowed: &(dyn Fn() -> bool + Sync),
) -> Result<(), String> {
    let helper = ping_service()
        .await
        .map_err(|_| "unlock_windows_setup_required")?;
    if !helper.supports_unlock() {
        return Err("unlock_windows_setup_required".into());
    }
    if !crate::unlock::windows::current_console_locked() {
        return Err("unlock_not_confirmed".into());
    }
    let resp = send_request(
        &Zeroizing::new(ServiceRequest::Unlock {
            username: username.to_string(),
            password: password.to_string(),
        }),
        Duration::from_secs(12),
        helper.pid,
        allowed,
    )
    .await
    .map_err(|e| super::service_error("unlock_windows_setup_required", e))?;
    if resp.ok {
        Ok(())
    } else {
        Err(resp.error.unwrap_or_else(|| {
            "unlock_still_locked: Windows system service unlock failed".to_string()
        }))
    }
}

pub async fn spawn_sunshine(
    _executable: &Path,
    _work_dir: &Path,
    _conf_path: &Path,
    _creds_user: &str,
    _creds_pass: &str,
) -> Result<u32, String> {
    Err("windows_uses_user_session_sunshine".into())
}

pub async fn stop_sunshine() -> Result<(), String> {
    Err("windows_uses_user_session_sunshine".into())
}

// ---------------------------------------------------------------------------
// Service executable CLI (`--install`, `--service`, `--winlogon-worker`)
// ---------------------------------------------------------------------------

pub fn run_cli(args: &[String]) -> Result<(), String> {
    let mut log_path: Option<PathBuf> = None;
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--log" {
            if let Some(p) = args.get(i + 1) {
                log_path = Some(PathBuf::from(p));
                i += 2;
                continue;
            }
        }
        i += 1;
    }

    let mode = args.first().map(String::as_str).unwrap_or("--service");
    let res = match mode {
        "--install" => install_windows_service(),
        "--service" => run_windows_service_dispatcher(),
        "--winlogon-worker" => run_winlogon_worker(),
        other => Err(format!("unknown argument: {other}")),
    };

    if let Err(ref err) = res {
        if let Some(ref lp) = log_path {
            let _ = std::fs::write(lp, err.as_bytes());
        }
    }
    res
}

fn install_windows_service() -> Result<(), String> {
    let current_exe = std::env::current_exe()
        .map_err(|e| format!("failed to locate current service executable: {e}"))?;
    let target_dir = installed_service_dir();
    let target_exe = installed_service_exe();

    std::fs::create_dir_all(&target_dir).map_err(|e| {
        format!(
            "failed to create service directory {}: {e}",
            target_dir.display()
        )
    })?;

    // Apply language-independent well-known SID ACLs (`SYSTEM:F`, `Administrators:F`, `Users:RX`)
    // so non-admin users can verify installation but can never tamper with the SYSTEM binary.
    let mut icacls_dir = create_command("icacls.exe");
    icacls_dir.args([
        target_dir.to_string_lossy().as_ref(),
        "/inheritance:r",
        "/grant:r",
        "*S-1-5-18:(OI)(CI)F",
        "*S-1-5-32-544:(OI)(CI)F",
        "*S-1-5-32-545:(OI)(CI)RX",
    ]);
    let dir_acl = icacls_dir
        .output()
        .map_err(|e| format!("icacls failed on service directory: {e}"))?;
    if !dir_acl.status.success() {
        return Err(format!(
            "icacls failed on service directory (status {})",
            dir_acl.status
        ));
    }

    // Stop any running instance of the service so Windows releases the file lock before copy.
    stop_existing_service_if_running();

    if current_exe != target_exe {
        std::fs::copy(&current_exe, &target_exe).map_err(|e| {
            format!(
                "failed to copy service binary to {}: {e}",
                target_exe.display()
            )
        })?;
    }

    let mut icacls_exe = create_command("icacls.exe");
    icacls_exe.args([
        target_exe.to_string_lossy().as_ref(),
        "/inheritance:r",
        "/grant:r",
        "*S-1-5-18:F",
        "*S-1-5-32-544:F",
        "*S-1-5-32-545:RX",
    ]);
    let exe_acl = icacls_exe
        .output()
        .map_err(|e| format!("icacls failed on service executable: {e}"))?;
    if !exe_acl.status.success() {
        return Err(format!(
            "icacls failed on service executable (status {})",
            exe_acl.status
        ));
    }

    // Register or update the LocalSystem Windows Service and start it immediately.
    let bin_path = HSTRING::from(format!("\"{}\" --service", target_exe.to_string_lossy()));
    let svc_name = HSTRING::from(SERVICE_NAME);
    let display_name = HSTRING::from(SERVICE_DISPLAY_NAME);

    unsafe {
        let scm = OpenSCManagerW(PCWSTR::null(), PCWSTR::null(), SC_MANAGER_ALL_ACCESS)
            .map_err(|e| format!("OpenSCManagerW failed: {e}"))?;

        let svc = match OpenServiceW(scm, PCWSTR(svc_name.as_ptr()), SERVICE_ALL_ACCESS) {
            Ok(existing) => {
                ChangeServiceConfigW(
                    existing,
                    SERVICE_WIN32_OWN_PROCESS,
                    SERVICE_AUTO_START,
                    SERVICE_ERROR_NORMAL,
                    PCWSTR(bin_path.as_ptr()),
                    PCWSTR::null(),
                    None,
                    PCWSTR::null(),
                    PCWSTR::null(),
                    PCWSTR::null(),
                    PCWSTR(display_name.as_ptr()),
                )
                .map_err(|e| {
                    let _ = CloseServiceHandle(existing);
                    let _ = CloseServiceHandle(scm);
                    format!("ChangeServiceConfigW failed: {e}")
                })?;
                existing
            }
            Err(_) => CreateServiceW(
                scm,
                PCWSTR(svc_name.as_ptr()),
                PCWSTR(display_name.as_ptr()),
                SERVICE_ALL_ACCESS,
                SERVICE_WIN32_OWN_PROCESS,
                SERVICE_AUTO_START,
                SERVICE_ERROR_NORMAL,
                PCWSTR(bin_path.as_ptr()),
                PCWSTR::null(),
                None,
                PCWSTR::null(),
                PCWSTR::null(), // LocalSystem (`NT AUTHORITY\SYSTEM`)
                PCWSTR::null(),
            )
            .map_err(|e| {
                let _ = CloseServiceHandle(scm);
                format!("CreateServiceW failed: {e}")
            })?,
        };

        // Configure SCM automatic restart recovery so the service self-heals on any failure.
        let mut actions = [
            SC_ACTION {
                Type: SC_ACTION_RESTART,
                Delay: 2_000,
            },
            SC_ACTION {
                Type: SC_ACTION_RESTART,
                Delay: 5_000,
            },
            SC_ACTION {
                Type: SC_ACTION_RESTART,
                Delay: 10_000,
            },
        ];
        let failure_actions = SERVICE_FAILURE_ACTIONSW {
            dwResetPeriod: 86_400,
            lpRebootMsg: PWSTR::null(),
            lpCommand: PWSTR::null(),
            cActions: actions.len() as u32,
            lpsaActions: actions.as_mut_ptr(),
        };
        let _ = ChangeServiceConfig2W(
            svc,
            SERVICE_CONFIG_FAILURE_ACTIONS,
            Some(&failure_actions as *const SERVICE_FAILURE_ACTIONSW as *const c_void),
        );

        if let Err(e) = StartServiceW(svc, None) {
            if e.code() != ERROR_SERVICE_ALREADY_RUNNING.to_hresult() {
                let _ = CloseServiceHandle(svc);
                let _ = CloseServiceHandle(scm);
                return Err(format!("StartServiceW failed: {e}"));
            }
        }

        // Wait up to 8 seconds for SCM to report SERVICE_RUNNING.
        let mut status = SERVICE_STATUS::default();
        for _ in 0..32 {
            if QueryServiceStatus(svc, &mut status).is_ok()
                && status.dwCurrentState == SERVICE_RUNNING
            {
                break;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        let running = status.dwCurrentState == SERVICE_RUNNING;
        let _ = CloseServiceHandle(svc);
        let _ = CloseServiceHandle(scm);

        if !running {
            return Err(format!(
                "{SERVICE_NAME} did not enter SERVICE_RUNNING state (state={})",
                status.dwCurrentState.0
            ));
        }
    }

    Ok(())
}

fn stop_existing_service_if_running() {
    let svc_name = HSTRING::from(SERVICE_NAME);
    unsafe {
        let Ok(scm) = OpenSCManagerW(PCWSTR::null(), PCWSTR::null(), SC_MANAGER_ALL_ACCESS) else {
            return;
        };
        if let Ok(svc) = OpenServiceW(scm, PCWSTR(svc_name.as_ptr()), SERVICE_ALL_ACCESS) {
            let mut status = SERVICE_STATUS::default();
            if QueryServiceStatus(svc, &mut status).is_ok()
                && status.dwCurrentState != SERVICE_STOPPED
            {
                let _ = ControlService(svc, SERVICE_CONTROL_STOP, &mut status);
                for _ in 0..24 {
                    if QueryServiceStatus(svc, &mut status).is_ok()
                        && status.dwCurrentState == SERVICE_STOPPED
                    {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(250));
                }
            }
            let _ = CloseServiceHandle(svc);
        }
        let _ = CloseServiceHandle(scm);
    }
}

fn run_windows_service_dispatcher() -> Result<(), String> {
    let mut name_wide: Vec<u16> = SERVICE_NAME
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let table = [
        SERVICE_TABLE_ENTRYW {
            lpServiceName: PWSTR(name_wide.as_mut_ptr()),
            lpServiceProc: Some(service_main),
        },
        SERVICE_TABLE_ENTRYW {
            lpServiceName: PWSTR::null(),
            lpServiceProc: None,
        },
    ];
    unsafe {
        StartServiceCtrlDispatcherW(table.as_ptr())
            .map_err(|e| format!("StartServiceCtrlDispatcherW failed: {e}"))
    }
}

fn set_scm_status(state: SERVICE_STATUS_CURRENT_STATE, controls_accepted: u32, exit_code: u32) {
    let raw = SERVICE_STATUS_HANDLE_RAW.load(Ordering::SeqCst);
    if raw == 0 {
        return;
    }
    let handle = SERVICE_STATUS_HANDLE(raw as *mut c_void);
    let status = SERVICE_STATUS {
        dwServiceType: SERVICE_WIN32_OWN_PROCESS,
        dwCurrentState: state,
        dwControlsAccepted: controls_accepted,
        dwWin32ExitCode: exit_code,
        dwServiceSpecificExitCode: 0,
        dwCheckPoint: 0,
        dwWaitHint: if state == SERVICE_START_PENDING || state == SERVICE_STOP_PENDING {
            10_000
        } else {
            0
        },
    };
    unsafe {
        let _ = SetServiceStatus(handle, &status);
    }
}

unsafe extern "system" fn service_control_handler(
    control: u32,
    _event_type: u32,
    _event_data: *mut c_void,
    _context: *mut c_void,
) -> u32 {
    match control {
        SERVICE_CONTROL_INTERROGATE => NO_ERROR.0,
        SERVICE_CONTROL_STOP | SERVICE_CONTROL_PRESHUTDOWN => {
            set_scm_status(SERVICE_STOP_PENDING, 0, NO_ERROR.0);
            if let Some(notify) = SERVICE_STOP_NOTIFY.get() {
                notify.notify_waiters();
            }
            NO_ERROR.0
        }
        _ => ERROR_CALL_NOT_IMPLEMENTED.0,
    }
}

unsafe extern "system" fn service_main(_argc: u32, _argv: *mut PWSTR) {
    let svc_name = HSTRING::from(SERVICE_NAME);
    let Ok(handle) = (unsafe {
        RegisterServiceCtrlHandlerExW(
            PCWSTR(svc_name.as_ptr()),
            Some(service_control_handler),
            None,
        )
    }) else {
        return;
    };
    SERVICE_STATUS_HANDLE_RAW.store(handle.0 as isize, Ordering::SeqCst);
    set_scm_status(SERVICE_START_PENDING, 0, NO_ERROR.0);

    let stop_notify = SERVICE_STOP_NOTIFY
        .get_or_init(|| Arc::new(Notify::new()))
        .clone();

    let rt = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(_) => {
            set_scm_status(SERVICE_STOPPED, 0, 1);
            return;
        }
    };

    set_scm_status(
        SERVICE_RUNNING,
        SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_PRESHUTDOWN,
        NO_ERROR.0,
    );

    rt.block_on(run_pipe_server(stop_notify));

    set_scm_status(SERVICE_STOPPED, 0, NO_ERROR.0);
}

fn create_service_pipe_instance(
    first: bool,
) -> Result<tokio::net::windows::named_pipe::NamedPipeServer, String> {
    let mut sd = PSECURITY_DESCRIPTOR::default();
    let sddl_wide = HSTRING::from(SERVICE_PIPE_SDDL);
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl_wide.as_ptr()),
            SDDL_REVISION_1,
            &mut sd,
            None,
        )
        .map_err(|e| format!("ConvertStringSecurityDescriptorToSecurityDescriptorW failed: {e}"))?;
    }
    let mut sa = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0,
        bInheritHandle: false.into(),
    };
    let pipe_res = unsafe {
        ServerOptions::new()
            .first_pipe_instance(first)
            .max_instances(254)
            .reject_remote_clients(true)
            .access_inbound(true)
            .access_outbound(true)
            .create_with_security_attributes_raw(
                SERVICE_PIPE_NAME,
                &mut sa as *mut SECURITY_ATTRIBUTES as *mut c_void,
            )
    };
    unsafe {
        if !sd.0.is_null() {
            let _ = LocalFree(Some(HLOCAL(sd.0)));
        }
    }
    pipe_res.map_err(|e| format!("failed to create service named pipe: {e}"))
}

async fn run_pipe_server(stop_notify: Arc<Notify>) {
    let mut server = None;
    for _ in 0..20 {
        match create_service_pipe_instance(true) {
            Ok(s) => {
                server = Some(s);
                break;
            }
            Err(_) => {
                tokio::select! {
                    _ = stop_notify.notified() => return,
                    _ = tokio::time::sleep(Duration::from_millis(150)) => {}
                }
            }
        }
    }
    let mut server = match server {
        Some(s) => s,
        None => return,
    };

    loop {
        tokio::select! {
            _ = stop_notify.notified() => break,
            accept_res = server.connect() => {
                let connected = server;
                if accept_res.is_ok() {
                    tokio::spawn(async move {
                        handle_pipe_client(connected).await;
                    });
                } else {
                    drop(connected);
                }
                // Never exit the Windows Service on transient pipe creation errors:
                // retry until a new listening instance is ready or SCM asks us to stop.
                loop {
                    match create_service_pipe_instance(false) {
                        Ok(next) => {
                            server = next;
                            break;
                        }
                        Err(_) => {
                            tokio::select! {
                                _ = stop_notify.notified() => return,
                                _ = tokio::time::sleep(Duration::from_millis(100)) => {}
                            }
                        }
                    }
                }
            }
        }
    }
}

fn login_id(token: HANDLE) -> Option<windows::Win32::Foundation::LUID> {
    let mut stats = TOKEN_STATISTICS::default();
    let mut bytes = 0;
    unsafe {
        GetTokenInformation(
            token,
            TokenStatistics,
            Some(std::ptr::from_mut(&mut stats).cast()),
            std::mem::size_of::<TOKEN_STATISTICS>() as u32,
            &mut bytes,
        )
        .ok()?;
    }
    Some(stats.AuthenticationId)
}

/// A session ID alone is insufficient: run-as processes may share a desktop
/// with another login. Compare the OS-assigned logon IDs, not supplied names.
fn authenticated_console_client(pipe: HANDLE, username: &str) -> Option<u32> {
    let (mut session, mut pid) = (0, 0);
    unsafe {
        GetNamedPipeClientSessionId(pipe, &mut session).ok()?;
        GetNamedPipeClientProcessId(pipe, &mut pid).ok()?;
        if !crate::unlock::windows::locked_console_for(session, username) {
            return None;
        }
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut client = HANDLE::default();
        let opened = OpenProcessToken(process, TOKEN_QUERY, &mut client);
        let _ = CloseHandle(process);
        opened.ok()?;
        let identity = login_id(client);
        let _ = CloseHandle(client);
        let identity = identity?;
        let mut console = HANDLE::default();
        WTSQueryUserToken(session, &mut console).ok()?;
        let expected = login_id(console);
        let _ = CloseHandle(console);
        (expected == Some(identity)).then_some(session)
    }
}

async fn handle_pipe_client(pipe: tokio::net::windows::named_pipe::NamedPipeServer) {
    let mut reader = BufReader::new(pipe);
    let Ok(Ok(line)) =
        tokio::time::timeout(Duration::from_secs(5), super::read_frame(&mut reader)).await
    else {
        return;
    };

    let response = match serde_json::from_str::<ServiceRequest>(line.trim()) {
        Ok(ServiceRequest::Ping) => ServiceResponse {
            ok: true,
            as_system: true,
            pid: Some(std::process::id()),
            session_bound_unlock: true,
            ..Default::default()
        },
        Ok(ServiceRequest::Unlock { username, password }) => {
            let password = Zeroizing::new(password);
            let id =
                authenticated_console_client(HANDLE(reader.get_ref().as_raw_handle()), &username);
            let res = tokio::task::spawn_blocking(move || {
                let id = id.ok_or("unlock_auth_failed")?;
                crate::unlock::check_password(&password)?;
                if !crate::unlock::windows::locked_console_for(id, &username) {
                    return Err("unlock_not_confirmed".into());
                }
                perform_system_unlock(&password)
            })
            .await
            .unwrap_or_else(|e| Err(format!("unlock worker panicked: {e}")));
            match res {
                Ok(()) => ServiceResponse {
                    ok: true,
                    as_system: true,
                    ..Default::default()
                },
                Err(err) => ServiceResponse {
                    ok: false,
                    error: Some(err),
                    as_system: true,
                    ..Default::default()
                },
            }
        }
        _ => ServiceResponse {
            ok: false,
            error: Some("unsupported_service_operation".into()),
            as_system: true,
            ..Default::default()
        },
    };

    let mut pipe = reader.into_inner();
    if let Ok(mut out) = serde_json::to_string(&response) {
        out.push('\n');
        if pipe.write_all(out.as_bytes()).await.is_ok() {
            // Tokio's NamedPipeServer::flush is a no-op. Dropping the pipe
            // here can discard a queued reply before a slow client reads it.
            // A request uses one connection. Current and legacy clients close
            // after reading a line. Bound the wait for abandoned connections
            // instead of blocking a worker in FlushFileBuffers.
            let _ = tokio::time::timeout(Duration::from_secs(2), pipe.read(&mut [0])).await;
        }
    }
}

fn duplicate_system_token_for_console_session() -> Result<HANDLE, String> {
    let session_id = unsafe { WTSGetActiveConsoleSessionId() };
    if session_id == u32::MAX {
        return Err("no active Windows console session".to_string());
    }
    unsafe {
        let mut cur_token = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_ALL_ACCESS, &mut cur_token)
            .map_err(|e| format!("OpenProcessToken failed: {e}"))?;
        let mut dup_token = HANDLE::default();
        let dup_res = DuplicateTokenEx(
            cur_token,
            TOKEN_ALL_ACCESS,
            None,
            SecurityImpersonation,
            TokenPrimary,
            &mut dup_token,
        );
        let _ = CloseHandle(cur_token);
        dup_res.map_err(|e| format!("DuplicateTokenEx failed: {e}"))?;

        if let Err(e) = SetTokenInformation(
            dup_token,
            TokenSessionId,
            &session_id as *const u32 as *const c_void,
            std::mem::size_of::<u32>() as u32,
        ) {
            let _ = CloseHandle(dup_token);
            return Err(format!("SetTokenInformation(TokenSessionId) failed: {e}"));
        }
        Ok(dup_token)
    }
}

fn invoke_send_sas_as_system() {
    unsafe {
        if let Ok(hmod) = LoadLibraryW(&HSTRING::from("sas.dll")) {
            if let Some(proc) = GetProcAddress(hmod, PCSTR(b"SendSAS\0".as_ptr())) {
                let send_sas: unsafe extern "system" fn(i32) = std::mem::transmute(proc);
                send_sas(0);
            }
            let _ = FreeLibrary(hmod);
        }
    }
}

fn perform_system_unlock(password: &str) -> Result<(), String> {
    invoke_send_sas_as_system();
    std::thread::sleep(Duration::from_millis(500));

    let dup_token = duplicate_system_token_for_console_session()?;
    let self_exe = std::env::current_exe().unwrap_or_else(|_| installed_service_exe());

    unsafe {
        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: std::ptr::null_mut(),
            bInheritHandle: true.into(),
        };
        let mut h_read = HANDLE::default();
        let mut h_write = HANDLE::default();
        if let Err(e) = CreatePipe(&mut h_read, &mut h_write, Some(&sa), 0) {
            let _ = CloseHandle(dup_token);
            return Err(format!("CreatePipe failed: {e}"));
        }
        let _ = SetHandleInformation(h_write, HANDLE_FLAG_INHERIT.0, HANDLE_FLAGS(0));

        let mut payload = Vec::with_capacity(password.len() + 1);
        payload.extend_from_slice(password.as_bytes());
        payload.push(b'\n');
        let mut written = 0u32;
        let _ = WriteFile(h_write, Some(&payload), Some(&mut written), None);
        for b in &mut payload {
            *b = 0;
        }
        let _ = CloseHandle(h_write);

        let mut desktop_wide: Vec<u16> = "WinSta0\\Winlogon\0".encode_utf16().collect();
        let exe_wide = HSTRING::from(self_exe.as_os_str());
        let mut cmd_wide: Vec<u16> =
            format!("\"{}\" --winlogon-worker\0", self_exe.to_string_lossy())
                .encode_utf16()
                .collect();

        let si = STARTUPINFOW {
            cb: std::mem::size_of::<STARTUPINFOW>() as u32,
            lpDesktop: PWSTR(desktop_wide.as_mut_ptr()),
            dwFlags: STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW,
            wShowWindow: 0,
            hStdInput: h_read,
            ..Default::default()
        };
        let mut pi = PROCESS_INFORMATION::default();
        let ok = CreateProcessAsUserW(
            Some(dup_token),
            PCWSTR(exe_wide.as_ptr()),
            Some(PWSTR(cmd_wide.as_mut_ptr())),
            None,
            None,
            true,
            CREATE_NO_WINDOW,
            None,
            PCWSTR::null(),
            &si,
            &mut pi,
        );
        let _ = CloseHandle(h_read);
        let _ = CloseHandle(dup_token);

        if let Err(e) = ok {
            return Err(format!("CreateProcessAsUserW(Winlogon) failed: {e}"));
        }
        let wait = WaitForSingleObject(pi.hProcess, 8_000);
        let mut exit = 1;
        let finished = wait == WAIT_OBJECT_0
            && GetExitCodeProcess(pi.hProcess, &mut exit).is_ok()
            && exit == 0;
        let _ = CloseHandle(pi.hThread);
        let _ = CloseHandle(pi.hProcess);
        if !finished {
            return Err("unlock_not_confirmed".into());
        }
    }
    Ok(())
}

fn run_winlogon_worker() -> Result<(), String> {
    let stdin = std::io::stdin();
    let mut line = Zeroizing::new(String::new());
    let _ = stdin.lock().read_line(&mut line);
    let password = line.trim_end_matches(['\r', '\n']);
    crate::unlock::check_password(password)?;
    let check = || {
        if crate::unlock::windows::current_console_locked() {
            Ok(())
        } else {
            Err("unlock_not_confirmed".to_string())
        }
    };
    check()?;

    // Dismiss any lock-screen curtain (`VK_SPACE`), then clear the password/PIN input (`Ctrl+A`
    // + `Backspace`) in case `SendSAS` had already focused the input box and `VK_SPACE` inserted
    // a leading space.
    send_vk(VK_SPACE);
    std::thread::sleep(Duration::from_millis(550));
    check()?;
    send_ctrl_a();
    std::thread::sleep(Duration::from_millis(30));
    send_vk(VK_BACK);
    std::thread::sleep(Duration::from_millis(50));
    for unit in password.encode_utf16() {
        check()?;
        send_unicode_unit(unit);
        std::thread::sleep(Duration::from_millis(20));
    }
    std::thread::sleep(Duration::from_millis(60));
    check()?;
    send_vk(VK_RETURN);
    Ok(())
}

fn send_ctrl_a() {
    let inputs = [
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VK_CONTROL,
                    ..Default::default()
                },
            },
        },
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VK_A,
                    ..Default::default()
                },
            },
        },
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VK_A,
                    dwFlags: KEYEVENTF_KEYUP,
                    ..Default::default()
                },
            },
        },
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VK_CONTROL,
                    dwFlags: KEYEVENTF_KEYUP,
                    ..Default::default()
                },
            },
        },
    ];
    unsafe {
        SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
    }
}

fn send_vk(vk: VIRTUAL_KEY) {
    let inputs = [
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    ..Default::default()
                },
            },
        },
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    dwFlags: KEYEVENTF_KEYUP,
                    ..Default::default()
                },
            },
        },
    ];
    unsafe {
        SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
    }
}

fn send_unicode_unit(unit: u16) {
    let inputs = [
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wScan: unit,
                    dwFlags: KEYEVENTF_UNICODE,
                    ..Default::default()
                },
            },
        },
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wScan: unit,
                    dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                    ..Default::default()
                },
            },
        },
    ];
    unsafe {
        SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn delayed_pipe_reader_gets_the_complete_ping_reply() {
        let name = format!(r"\\.\pipe\OpenBitFun-rd-test-{}", uuid::Uuid::new_v4());
        let server = ServerOptions::new()
            .first_pipe_instance(true)
            .reject_remote_clients(true)
            .create(&name)
            .unwrap();
        let mut client = ClientOptions::new().open(&name).unwrap();
        server.connect().await.unwrap();
        let handler = tokio::spawn(handle_pipe_client(server));
        let mut request = serde_json::to_vec(&ServiceRequest::Ping).unwrap();
        request.push(b'\n');
        client.write_all(&request).await.unwrap();
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(!handler.is_finished());
        let mut reader = BufReader::new(client);
        let reply = tokio::time::timeout(
            Duration::from_secs(2),
            super::super::read_frame(&mut reader),
        )
        .await
        .unwrap()
        .unwrap();
        let status: ServiceResponse = serde_json::from_str(&reply).unwrap();
        assert!(status.supports_unlock());
        assert_eq!(status.pid, Some(std::process::id()));
        drop(reader);
        tokio::time::timeout(Duration::from_secs(1), handler)
            .await
            .unwrap()
            .unwrap();
    }

    #[test]
    fn uac_cancellation_and_install_errors_remain_distinct() {
        use windows::Win32::Foundation::ERROR_ACCESS_DENIED;
        let cancelled = installation_error(&ERROR_CANCELLED.into());
        assert!(cancelled.starts_with("unlock_windows_setup_required:"));
        let denied = installation_error(&ERROR_ACCESS_DENIED.into());
        assert!(denied.starts_with("unlock_windows_install_failed:"));
    }

    #[tokio::test]
    #[ignore = "read-only; requires an isolated Windows VM with the current service installed"]
    async fn installed_service_identity_and_cancellation_on_real_pipe() {
        let helper = ping_service().await.unwrap();
        assert!(helper.supports_unlock());
        assert_eq!(helper.pid, verified_service_pid());
        for (expected, allowed, error) in [
            (Some(0), true, "unverified remote desktop service"),
            (helper.pid, false, "unlock_disabled"),
        ] {
            assert_eq!(
                send_request(
                    &ServiceRequest::Ping,
                    Duration::from_secs(2),
                    expected,
                    &|| allowed
                )
                .await
                .unwrap_err(),
                error
            );
        }
        assert_eq!(ping_service().await.unwrap().pid, helper.pid);
    }

    #[tokio::test]
    #[ignore = "read-only; requires a clean Windows VM with no desktop service installed"]
    async fn fresh_guest_never_reports_a_ready_service() {
        assert!(!is_running());
        assert!(ping_service().await.is_err());
    }
}

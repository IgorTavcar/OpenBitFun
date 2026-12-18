//! Windows lock-screen detection, one-time UAC setup of a strictly `SYSTEM`/`Administrators`-ACL'd
//! on-demand Scheduled Task (`OpenBitFunRemoteUnlock`), and secure named-pipe unlock on
//! `WinSta0\Winlogon` using `SendSAS` + `SendInput` (supports both passwords and Windows Hello PINs).

use std::ffi::c_void;
use std::path::PathBuf;
use std::time::Duration;

use base64::Engine;
use openbitfun_services_core::process_manager::create_tokio_command;
use tokio::io::AsyncWriteExt;
use tokio::net::windows::named_pipe::ServerOptions;
use windows::core::{HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{LocalFree, ERROR_ACCESS_DENIED, HANDLE, HLOCAL};
use windows::Win32::Security::Authorization::{
    ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};
use windows::Win32::System::RemoteDesktop::{
    WTSFreeMemory, WTSQuerySessionInformationW, WTSSessionInfoEx, WTSINFOEXW, WTS_CURRENT_SESSION,
    WTS_SESSIONSTATE_LOCK,
};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, DESKTOP_CONTROL_FLAGS,
    DESKTOP_READOBJECTS, UOI_NAME,
};

const TASK_NAME: &str = "OpenBitFunRemoteUnlock";
const PIPE_NAME: &str = r"\\.\pipe\OpenBitFunRemoteUnlock";
/// Grants GENERIC_ALL strictly to NT AUTHORITY\SYSTEM (`SY`) and the current owner (`OW`).
const PIPE_SDDL: &str = "D:P(A;;GA;;;SY)(A;;GA;;;OW)";

/// On-demand SYSTEM helper script installed strictly under `%ProgramData%\OpenBitFun\`
/// with `SYSTEM` + `Administrators` exclusive ACLs.
///
/// 1. Reads the one-time password from `\\.\pipe\OpenBitFunRemoteUnlock` (never argv!).
/// 2. Calls `SendSAS(false)` to dismiss the lock-screen curtain.
/// 3. Duplicates the SYSTEM token into `WTSGetActiveConsoleSessionId()` and launches itself
///    with `-DesktopWorker` attached directly to `WinSta0\Winlogon`, feeding the password via
///    an anonymous stdin pipe, then calls `SendInput(KEYEVENTF_UNICODE)` + `VK_RETURN`.
const WINDOWS_UNLOCK_HELPER_PS1: &str = r#"param([switch]$DesktopWorker)
$ErrorActionPreference = 'Stop'

$code = @"
using System;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class ObfWinUnlock {
    [DllImport("sas.dll", SetLastError = true)]
    public static extern void SendSAS(bool asUser);

    [DllImport("kernel32.dll")]
    public static extern uint WTSGetActiveConsoleSessionId();

    [DllImport("kernel32.dll")]
    public static extern IntPtr GetCurrentProcess();

    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern bool DuplicateTokenEx(
        IntPtr hExistingToken, uint dwDesiredAccess, IntPtr lpTokenAttributes,
        int ImpersonationLevel, int TokenType, out IntPtr phNewToken);

    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern bool SetTokenInformation(
        IntPtr TokenHandle, int TokenInformationClass, ref uint TokenInformation, uint TokenInformationLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CreatePipe(out IntPtr hReadPipe, out IntPtr hWritePipe, ref SECURITY_ATTRIBUTES lpPipeAttributes, uint nSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool WriteFile(IntPtr hFile, byte[] lpBuffer, uint nNumberOfBytesToWrite, out uint lpNumberOfBytesWritten, IntPtr lpOverlapped);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr hObject);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool CreateProcessAsUserW(
        IntPtr hToken, string lpApplicationName, StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles,
        uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [StructLayout(LayoutKind.Sequential)]
    public struct SECURITY_ATTRIBUTES {
        public int nLength;
        public IntPtr lpSecurityDescriptor;
        public bool bInheritHandle;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFO {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT {
        public uint type;
        public INPUTUNION u;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION {
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public MOUSEINPUT mi;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    private const uint INPUT_KEYBOARD = 1;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint KEYEVENTF_UNICODE = 0x0004;
    private const ushort VK_RETURN = 0x0D;
    private const ushort VK_SPACE = 0x20;

    public static void TypePasswordAndEnter(string password) {
        SendVk(VK_SPACE);
        Thread.Sleep(550);
        foreach (char c in password) {
            INPUT[] pair = new INPUT[2];
            pair[0].type = INPUT_KEYBOARD;
            pair[0].u.ki.wScan = (ushort)c;
            pair[0].u.ki.dwFlags = KEYEVENTF_UNICODE;
            pair[1].type = INPUT_KEYBOARD;
            pair[1].u.ki.wScan = (ushort)c;
            pair[1].u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
            SendInput(2, pair, Marshal.SizeOf(typeof(INPUT)));
            Thread.Sleep(20);
        }
        Thread.Sleep(60);
        SendVk(VK_RETURN);
    }

    private static void SendVk(ushort vk) {
        INPUT[] pair = new INPUT[2];
        pair[0].type = INPUT_KEYBOARD;
        pair[0].u.ki.wVk = vk;
        pair[1].type = INPUT_KEYBOARD;
        pair[1].u.ki.wVk = vk;
        pair[1].u.ki.dwFlags = KEYEVENTF_KEYUP;
        SendInput(2, pair, Marshal.SizeOf(typeof(INPUT)));
    }

    public static void SpawnOnWinlogon(string scriptPath, string password) {
        uint activeSession = WTSGetActiveConsoleSessionId();
        if (activeSession == 0xFFFFFFFF) throw new Exception("No active console session");

        IntPtr curToken, dupToken;
        if (!OpenProcessToken(GetCurrentProcess(), 0x000F01FF, out curToken))
            throw new Exception("OpenProcessToken failed: " + Marshal.GetLastWin32Error());
        try {
            if (!DuplicateTokenEx(curToken, 0x02000000, IntPtr.Zero, 2, 1, out dupToken))
                throw new Exception("DuplicateTokenEx failed: " + Marshal.GetLastWin32Error());
            try {
                // TokenSessionId = 12
                if (!SetTokenInformation(dupToken, 12, ref activeSession, 4))
                    throw new Exception("SetTokenInformation failed: " + Marshal.GetLastWin32Error());

                SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES {
                    nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)),
                    bInheritHandle = true
                };
                IntPtr hRead, hWrite;
                if (!CreatePipe(out hRead, out hWrite, ref sa, 0))
                    throw new Exception("CreatePipe failed");
                SetHandleInformation(hWrite, 1, 0);

                byte[] payload = Encoding.UTF8.GetBytes(password + "\n");
                uint written;
                WriteFile(hWrite, payload, (uint)payload.Length, out written, IntPtr.Zero);
                Array.Clear(payload, 0, payload.Length);
                CloseHandle(hWrite);

                STARTUPINFO si = new STARTUPINFO();
                si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
                si.lpDesktop = "WinSta0\\Winlogon";
                si.dwFlags = 0x00000101; // STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW
                si.wShowWindow = 0;
                si.hStdInput = hRead;

                string psExe = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.System),
                    @"WindowsPowerShell\v1.0\powershell.exe"
                );
                StringBuilder cmdLine = new StringBuilder(
                    "\"" + psExe + "\" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File \"" + scriptPath + "\" -DesktopWorker"
                );

                PROCESS_INFORMATION pi;
                bool ok = CreateProcessAsUserW(
                    dupToken, psExe, cmdLine, IntPtr.Zero, IntPtr.Zero, true,
                    0x08000000, IntPtr.Zero, null, ref si, out pi
                );
                CloseHandle(hRead);
                if (!ok) throw new Exception("CreateProcessAsUserW failed: " + Marshal.GetLastWin32Error());
                try {
                    WaitForSingleObject(pi.hProcess, 8000);
                } finally {
                    CloseHandle(pi.hThread);
                    CloseHandle(pi.hProcess);
                }
            } finally {
                CloseHandle(dupToken);
            }
        } finally {
            CloseHandle(curToken);
        }
    }
}
"@

Add-Type -TypeDefinition $code -Language CSharp

if ($DesktopWorker) {
    $pw = [Console]::In.ReadLine()
    if (-not [string]::IsNullOrEmpty($pw)) {
        [ObfWinUnlock]::TypePasswordAndEnter($pw)
    }
    exit 0
}

$pipe = New-Object System.IO.Pipes.NamedPipeClientStream('.', 'OpenBitFunRemoteUnlock', [System.IO.Pipes.PipeDirection]::In)
$pipe.Connect(4000)
try {
    $reader = New-Object System.IO.StreamReader($pipe, [System.Text.Encoding]::UTF8)
    $pw = $reader.ReadLine()
} finally {
    $pipe.Dispose()
}

if ([string]::IsNullOrEmpty($pw)) { exit 0 }

try { [ObfWinUnlock]::SendSAS($false) } catch {}
Start-Sleep -Milliseconds 350
[ObfWinUnlock]::SpawnOnWinlogon($PSCommandPath, $pw)
"#;

pub(super) fn is_supported() -> bool {
    true
}

pub(super) fn current_username() -> String {
    std::env::var("USERNAME")
        .ok()
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

fn helper_dir() -> PathBuf {
    let base = std::env::var("ProgramData").unwrap_or_else(|_| r"C:\ProgramData".to_string());
    PathBuf::from(base).join("OpenBitFun")
}

fn helper_script_path() -> PathBuf {
    helper_dir().join("remote-unlock-helper.ps1")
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
    if !helper_script_path().is_file() {
        return false;
    }
    let mut cmd = openbitfun_services_core::process_manager::create_command("schtasks");
    cmd.args(["/Query", "/TN", TASK_NAME]);
    cmd.output().map(|o| o.status.success()).unwrap_or(false)
}

pub(super) fn setup_reason() -> Option<String> {
    if is_helper_ready() {
        None
    } else {
        Some("unlock_windows_setup_required".to_string())
    }
}

/// Performs one-time UAC-elevated installation of the strictly `SYSTEM`/`Administrators`-writable
/// (and `Users`-read-only) unlock helper script + on-demand `SYSTEM` Scheduled Task (queryable
/// and runnable by authenticated users via `FRFX` SDDL, never modifiable by non-admins) +
/// `SoftwareSASGeneration = 1`.
pub(super) async fn ensure_helper_ready(_username: &str) -> Result<(), String> {
    if is_helper_ready() {
        return Ok(());
    }

    let tmp_dir = std::env::temp_dir();
    let id = uuid::Uuid::new_v4().simple().to_string();
    let stage_helper = tmp_dir.join(format!("obf-unlock-helper-{id}.ps1"));
    let stage_install = tmp_dir.join(format!("obf-unlock-install-{id}.ps1"));
    let stage_log = tmp_dir.join(format!("obf-unlock-install-{id}.log"));
    let target_dir = helper_dir();
    let target_helper = helper_script_path();

    let utf8_bom = "\u{FEFF}";
    std::fs::write(
        &stage_helper,
        format!("{utf8_bom}{WINDOWS_UNLOCK_HELPER_PS1}"),
    )
    .map_err(|e| format!("failed to stage Windows unlock helper: {e}"))?;

    // Use language-independent well-known SIDs (*S-1-5-18 SYSTEM, *S-1-5-32-544 Administrators,
    // *S-1-5-32-545 Users) and the Schedule.Service COM API so installation works identically on
    // Chinese, English, and all localized Windows editions, and grants non-elevated OpenBitFun
    // read-only script visibility (`RX`) + task query/run (`FRFX`) without write/tamper rights.
    let install_script = format!(
        "{utf8_bom}$ErrorActionPreference = 'Stop'\r\n\
$logPath = '{stage_log}'\r\n\
try {{\r\n\
    $dir = '{target_dir}'\r\n\
    $dst = '{target_helper}'\r\n\
    $src = '{stage_helper}'\r\n\
    New-Item -ItemType Directory -Force -Path $dir | Out-Null\r\n\
    & icacls.exe $dir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' | Out-Null\r\n\
    if ($LASTEXITCODE -ne 0) {{ throw \"icacls dir failed: $LASTEXITCODE\" }}\r\n\
    Copy-Item -Force -Path $src -Destination $dst\r\n\
    & icacls.exe $dst /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F' '*S-1-5-32-545:RX' | Out-Null\r\n\
    if ($LASTEXITCODE -ne 0) {{ throw \"icacls file failed: $LASTEXITCODE\" }}\r\n\
    New-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System' -Name 'SoftwareSASGeneration' -PropertyType DWord -Value 1 -Force | Out-Null\r\n\
    $svc = New-Object -ComObject 'Schedule.Service'\r\n\
    $svc.Connect()\r\n\
    $root = $svc.GetFolder('\\')\r\n\
    $td = $svc.NewTask(0)\r\n\
    $td.RegistrationInfo.Description = 'OpenBitFun on-demand lock-screen unlock helper'\r\n\
    $td.Principal.UserId = 'S-1-5-18'\r\n\
    $td.Principal.LogonType = 5\r\n\
    $td.Principal.RunLevel = 1\r\n\
    $td.Settings.Enabled = $true\r\n\
    $td.Settings.AllowDemandStart = $true\r\n\
    $td.Settings.DisallowStartIfOnBatteries = $false\r\n\
    $td.Settings.StopIfGoingOnBatteries = $false\r\n\
    $td.Settings.MultipleInstances = 2\r\n\
    $td.Settings.ExecutionTimeLimit = 'PT1M'\r\n\
    $act = $td.Actions.Create(0)\r\n\
    $act.Path = (Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe')\r\n\
    $act.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File \"' + $dst + '\"'\r\n\
    $sddl = 'D:(A;;FA;;;SY)(A;;FA;;;BA)(A;;FRFX;;;AU)'\r\n\
    $registered = $root.RegisterTaskDefinition('{task}', $td, 6, 'S-1-5-18', $null, 5, $sddl)\r\n\
    if ($null -eq $registered) {{ throw 'RegisterTaskDefinition returned null' }}\r\n\
}} catch {{\r\n\
    Set-Content -Path $logPath -Value $_.Exception.ToString() -Encoding UTF8\r\n\
    exit 1\r\n\
}}\r\n",
        utf8_bom = utf8_bom,
        stage_log = stage_log.to_string_lossy().replace('\'', "''"),
        target_dir = target_dir.to_string_lossy().replace('\'', "''"),
        target_helper = target_helper.to_string_lossy().replace('\'', "''"),
        stage_helper = stage_helper.to_string_lossy().replace('\'', "''"),
        task = TASK_NAME,
    );
    std::fs::write(&stage_install, install_script)
        .map_err(|e| format!("failed to stage Windows unlock installer: {e}"))?;

    let install_quoted = stage_install.to_string_lossy().replace('\'', "''");
    let launcher = format!(
        "$ErrorActionPreference = 'Stop'\n\
$script = '{install_quoted}'\n\
$psExe = Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'\n\
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)\n\
if ($isAdmin) {{\n\
    & $psExe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File $script\n\
    exit $LASTEXITCODE\n\
}}\n\
$argLine = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"' + $script + '\"'\n\
$p = Start-Process -FilePath $psExe -Verb RunAs -PassThru -Wait -WindowStyle Hidden -ArgumentList $argLine\n\
if ($null -eq $p) {{ exit 1 }}\n\
exit $p.ExitCode\n"
    );
    let encoded_launcher = encode_powershell_utf16le_base64(&launcher);
    let mut cmd = create_tokio_command("powershell.exe");
    cmd.args([
        "-NoProfile",
        "-WindowStyle",
        "Hidden",
        "-EncodedCommand",
        &encoded_launcher,
    ]);
    let output = tokio::time::timeout(Duration::from_secs(90), cmd.output()).await;
    let detail_log = std::fs::read_to_string(&stage_log).ok();
    let _ = std::fs::remove_file(&stage_helper);
    let _ = std::fs::remove_file(&stage_install);
    let _ = std::fs::remove_file(&stage_log);

    let ok = match &output {
        Ok(Ok(out)) => {
            if !out.status.success() {
                let stderr = String::from_utf8_lossy(&out.stderr);
                log::warn!(
                    "Windows unlock helper installer exited with {}: stderr={}, detail={}",
                    out.status,
                    stderr.trim(),
                    detail_log.as_deref().unwrap_or("").trim()
                );
            }
            out.status.success()
        }
        Ok(Err(e)) => {
            log::warn!("Failed to launch Windows unlock helper installer: {e}");
            false
        }
        Err(_) => {
            log::warn!("Timed out waiting for Windows unlock UAC authorization");
            false
        }
    };
    let ready = is_helper_ready();
    if !ok || !ready {
        log::warn!(
            "Windows unlock helper setup incomplete: installer_ok={ok}, script_exists={}, helper_ready={ready}, detail={}",
            helper_script_path().is_file(),
            detail_log.as_deref().unwrap_or("").trim()
        );
        return Err(
            "unlock_windows_setup_required: administrator authorization (UAC) is required once to register the Windows lock-screen unlock helper"
                .to_string(),
        );
    }
    Ok(())
}

fn encode_powershell_utf16le_base64(script: &str) -> String {
    let mut bytes = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn create_unlock_pipe() -> Result<tokio::net::windows::named_pipe::NamedPipeServer, String> {
    let mut sd = PSECURITY_DESCRIPTOR::default();
    let sddl_wide = HSTRING::from(PIPE_SDDL);
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl_wide.as_ptr()),
            SDDL_REVISION_1,
            &mut sd,
            None,
        )
        .map_err(|e| format!("failed to build unlock pipe security descriptor: {e}"))?;
    }

    let mut sa = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0,
        bInheritHandle: false.into(),
    };

    let pipe_res = unsafe {
        ServerOptions::new()
            .first_pipe_instance(true)
            .max_instances(1)
            .access_inbound(false)
            .access_outbound(true)
            .create_with_security_attributes_raw(
                PIPE_NAME,
                &mut sa as *mut SECURITY_ATTRIBUTES as *mut c_void,
            )
    };
    unsafe {
        if !sd.0.is_null() {
            let _ = LocalFree(Some(HLOCAL(sd.0)));
        }
    }
    pipe_res.map_err(|e| format!("failed to create Windows unlock pipe: {e}"))
}

/// Sends the saved password strictly over an owner+SYSTEM-ACL'd local named pipe to the
/// on-demand `SYSTEM` Scheduled Task and waits until Windows leaves the lock screen.
pub(super) async fn unlock_screen(_username: &str, password: &str) -> Result<(), String> {
    if !is_screen_locked() {
        return Ok(());
    }
    if !is_helper_ready() {
        return Err(
            "unlock_windows_setup_required: Windows remote unlock helper is not registered; re-enable Allow unlocking this device in Settings"
                .to_string(),
        );
    }

    let mut server = create_unlock_pipe()?;

    // Trigger the on-demand SYSTEM scheduled task.
    let mut run_cmd = create_tokio_command("schtasks");
    run_cmd.args(["/Run", "/TN", TASK_NAME]);
    let run_out = run_cmd
        .output()
        .await
        .map_err(|e| format!("failed to trigger Windows unlock task: {e}"))?;
    if !run_out.status.success() {
        return Err(
            "unlock_windows_setup_required: failed to trigger OpenBitFunRemoteUnlock task"
                .to_string(),
        );
    }

    tokio::time::timeout(Duration::from_secs(6), server.connect())
        .await
        .map_err(|_| "unlock_helper_timeout: Windows unlock helper did not connect".to_string())?
        .map_err(|e| format!("Windows unlock pipe accept failed: {e}"))?;

    let mut line = Vec::with_capacity(password.len() + 1);
    line.extend_from_slice(password.as_bytes());
    line.push(b'\n');
    let write_res = server.write_all(&line).await;
    for b in &mut line {
        *b = 0;
    }
    write_res.map_err(|e| format!("failed sending unlock credential to helper: {e}"))?;
    let _ = server.flush().await;
    drop(server);

    for _ in 0..32 {
        tokio::time::sleep(Duration::from_millis(250)).await;
        if !is_screen_locked() {
            log::info!("Windows remote unlock succeeded");
            return Ok(());
        }
    }

    Err(
        "unlock_still_locked: Windows did not unlock after submitting the saved password/PIN; verify it in Settings"
            .to_string(),
    )
}

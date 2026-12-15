//! A single local pipe owns both the desktop slot and wakeups. Create it
//! before starting the backend: NSH checks for a second launch only in run_ui.
use std::collections::hash_map::DefaultHasher;
use std::fs::{File, OpenOptions};
use std::hash::{Hash, Hasher};
use std::io::{self, Read, Write};
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::path::PathBuf;
use std::time::Instant;
use windows::core::HSTRING;
use windows::Win32::Foundation::{
    CloseHandle, ERROR_ACCESS_DENIED, ERROR_NO_DATA, ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED, HANDLE,
};
use windows::Win32::Storage::FileSystem::{FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_INBOUND};
use windows::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, GetNamedPipeServerProcessId,
    WaitNamedPipeW, PIPE_REJECT_REMOTE_CLIENTS,
};
use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
use windows::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
use windows::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow;

pub(super) fn wait_for_restart() {
    // Application.restart() spawns us before the old process exits. Move
    // NSH's existing wait ahead of both MiniApp forwarding and election.
    if let Some(pid) = nsh_core::restart::wait_for_pid() {
        // SAFETY: main has not started any threads yet. Close our own handle.
        unsafe {
            std::env::remove_var(nsh_core::restart::WAIT_FOR_ENV);
            if let Ok(process) = OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
                let _ =
                    WaitForSingleObject(process, nsh_core::restart::WAIT_LIMIT.as_millis() as u32);
                let _ = CloseHandle(process);
            }
        }
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Product {
    bundle_id: String,
    data_namespace: Option<String>,
}

fn pipe_name() -> io::Result<String> {
    let receipt = std::env::current_exe()?.with_file_name("openbitfun-package.json");
    // Development builds and older packages may lack the optional receipt.
    let product = File::open(receipt)
        .ok()
        .and_then(|file| serde_json::from_reader(file).ok())
        .unwrap_or_else(|| Product {
            bundle_id: "com.openbitfun.desktop".into(),
            data_namespace: None,
        });
    let root = ["OPENBITFUN_USER_ROOT", "OPENBITFUN_E2E_USER_ROOT"]
        .into_iter()
        .filter_map(std::env::var_os)
        .find(|path| !path.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("APPDATA").map(|base| {
                PathBuf::from(base).join(product.data_namespace.as_deref().unwrap_or("openbitfun"))
            })
        })
        .ok_or_else(|| io::Error::other("Cannot resolve the desktop profile"))?;
    let mut session = 0;
    // SAFETY: the output points to a live u32.
    unsafe {
        ProcessIdToSessionId(std::process::id(), &mut session)
            .map_err(|error| io::Error::other(error.to_string()))?
    };
    let mut key = DefaultHasher::new();
    product.bundle_id.hash(&mut key);
    std::path::absolute(root)?
        .to_string_lossy()
        .to_lowercase()
        .hash(&mut key);
    let development = std::env::var_os("NSH_APP_DIR").is_some()
        || std::env::var("OPENBITFUN_DESKTOP_HOST_CHANNEL").as_deref() == Ok("development");
    development.hash(&mut key);
    Ok(format!(
        r"\\.\pipe\openbitfun-desktop-{session}-{:016x}",
        key.finish()
    ))
}

fn bind(path: &str) -> io::Result<Option<File>> {
    let name = HSTRING::from(path);
    // SAFETY: local synchronous pipe, no inherited handles or borrowed buffers.
    let handle = unsafe {
        CreateNamedPipeW(
            &name,
            PIPE_ACCESS_INBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_REJECT_REMOTE_CLIENTS,
            1,
            0,
            1,
            0,
            None,
        )
    };
    if !handle.is_invalid() {
        // SAFETY: the new handle is uniquely owned by this File.
        return Ok(Some(unsafe { File::from_raw_handle(handle.0) }));
    }
    let error = io::Error::last_os_error();
    if ![ERROR_ACCESS_DENIED.0 as i32, ERROR_PIPE_BUSY.0 as i32]
        .contains(&error.raw_os_error().unwrap_or_default())
    {
        return Err(error);
    }
    Ok(None)
}

fn receive_reopen(pipe: &mut File) -> io::Result<bool> {
    let handle = HANDLE(pipe.as_raw_handle());
    // SAFETY: the listener owns this synchronous server handle throughout.
    let reopen = match unsafe { ConnectNamedPipe(handle, None) } {
        // A fast client may have already connected, granted foreground
        // permission and exited before the first listener thread ran.
        Err(error) if error.code() == ERROR_NO_DATA.to_hresult() => true,
        Err(error) if error.code() != ERROR_PIPE_CONNECTED.to_hresult() => {
            return Err(io::Error::other(error.to_string()));
        }
        _ => {
            let mut byte = [0];
            pipe.read_exact(&mut byte).is_ok() && byte == [1]
        }
    };
    // SAFETY: retain the same server handle between launches.
    unsafe { DisconnectNamedPipe(handle) }.map_err(|error| io::Error::other(error.to_string()))?;
    Ok(reopen)
}

fn wake(path: &str) -> io::Result<()> {
    let deadline = Instant::now() + nsh_core::restart::WAIT_LIMIT;
    loop {
        match OpenOptions::new().write(true).open(path) {
            Ok(mut pipe) => {
                let mut pid = 0;
                // SAFETY: pass foreground permission only to this pipe's owner.
                unsafe {
                    if GetNamedPipeServerProcessId(HANDLE(pipe.as_raw_handle()), &mut pid).is_ok() {
                        let _ = AllowSetForegroundWindow(pid);
                    }
                }
                return pipe.write_all(&[1]);
            }
            Err(error)
                if error.raw_os_error() == Some(ERROR_PIPE_BUSY.0 as i32)
                    && Instant::now() < deadline =>
            {
                let timeout = deadline
                    .saturating_duration_since(Instant::now())
                    .as_millis()
                    .max(1) as u32;
                let name = HSTRING::from(path);
                // SAFETY: name is nul-terminated and valid during the wait.
                unsafe { WaitNamedPipeW(&name, timeout) }
                    .ok()
                    .map_err(|error| io::Error::other(error.to_string()))?;
            }
            Err(error) => return Err(error),
        }
    }
}

/// Returns true only for the process that should load the backend.
pub(super) fn claim(launch: Option<&super::miniapp_launch::LaunchRecord>) -> io::Result<bool> {
    if let Some(record) = launch {
        if record.forward()? {
            return Ok(false);
        }
    }
    let path = pipe_name()?;
    if let Some(mut pipe) = bind(&path)? {
        std::thread::Builder::new()
            .name("desktop-reopen".into())
            .spawn(move || loop {
                match receive_reopen(&mut pipe) {
                    Ok(true) => openbitfun_nsh_native::request_reopen(),
                    Ok(false) => {}
                    Err(error) => {
                        log::error!("Desktop activation listener failed: {error}");
                        break;
                    }
                }
            })?;
        return Ok(true);
    }
    if let Some(record) = launch {
        // The other runner won the cold start. Its MiniApp endpoint and
        // window shell may still be starting; never wake the main window.
        let deadline = Instant::now() + nsh_core::restart::WAIT_LIMIT;
        while !record.forward()? {
            if Instant::now() >= deadline {
                return Err(io::Error::other(
                    "The running desktop did not accept the MiniApp launch",
                ));
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    } else {
        wake(&path)?;
    }
    Ok(false)
}

#[test]
fn early_relaunch_wakes_the_same_owner_until_it_exits() {
    let path = format!(r"\\.\pipe\openbitfun-test-{}", std::process::id());
    let mut owner = bind(&path).unwrap().unwrap();
    for _ in 0..2 {
        assert!(bind(&path).unwrap().is_none());
        wake(&path).unwrap();
        assert!(receive_reopen(&mut owner).unwrap());
    }
    drop(owner);
    assert!(bind(&path).unwrap().is_some());
}

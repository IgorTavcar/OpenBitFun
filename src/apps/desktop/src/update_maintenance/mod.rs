//! Publication of a verified native desktop update package.
//!
//! The native updater (`backend_protocol/native_commands/update.rs`) owns
//! discovery, download and minisign verification; this module publishes the
//! verified native bundle on the local installation.

#[cfg(target_os = "macos")]
mod macos;
#[cfg(any(target_os = "linux", windows, test))]
mod portable;
#[cfg(any(target_os = "macos", test))]
mod publication;
#[cfg(windows)]
mod windows;

/// Replaces the running native (NSH) desktop bundle with the verified
/// `.app.tar.gz` of a newer one from a file on disk (single unpack pass).
/// The archive's bundle must carry the running executable's name and the NSH
/// UI bundle.
#[cfg(target_os = "macos")]
pub(crate) fn install_native_app_bundle_file(path: &std::path::Path) -> Result<(), String> {
    macos::install_file(path).map_err(|error| error.to_string())
}

#[cfg(any(target_os = "linux", windows))]
pub(crate) fn validate_portable_update(path: &std::path::Path) -> Result<(), String> {
    portable::verify_layout(path, portable_format(), None).map_err(|error| error.to_string())
}

#[cfg(any(target_os = "linux", windows))]
fn portable_format() -> portable::Format {
    if cfg!(windows) {
        portable::Format::Zip
    } else {
        portable::Format::TarGz
    }
}

#[cfg(any(target_os = "linux", windows))]
pub(crate) struct PortableHandoff {
    child: std::process::Child,
    stage: std::path::PathBuf,
    #[cfg(target_os = "linux")]
    target: std::path::PathBuf,
    _lock: std::fs::File,
}

#[cfg(any(target_os = "linux", windows))]
impl PortableHandoff {
    pub(crate) fn cancel(mut self) -> Result<(), String> {
        let _ = self.child.kill();
        let _ = self.child.wait();
        #[cfg(target_os = "linux")]
        exchange_bundles(&self.target, &self.stage.join("OpenBitFun")).map_err(|error| {
            format!(
                "Update rollback failed: {error}. The previous bundle is at {}",
                self.stage.join("OpenBitFun").display()
            )
        })?;
        std::fs::remove_dir_all(&self.stage).map_err(|error| error.to_string())
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn handoff_portable_update(
    path: &std::path::Path,
    version: &str,
    receipt: &std::path::Path,
) -> Result<PortableHandoff, String> {
    use openbitfun_services_core::process_manager::create_detached_command;

    let (stage, lock, target, staged) =
        portable::stage(path, portable_format(), version).map_err(|error| error.to_string())?;
    let parent = target.parent().ok_or("Missing installation parent")?;
    let mut child = create_detached_command("/bin/sh")
        .args(["-c", include_str!("linux_update.sh"), "openbitfun-update"])
        .arg(std::process::id().to_string())
        .arg(stage.path())
        .arg(&target)
        .arg(receipt)
        .arg(version)
        .arg(target.join("openbitfun-nsh"))
        .args(std::env::args_os().skip(1))
        .current_dir(parent)
        .spawn()
        .map_err(|error| error.to_string())?;
    if let Err(error) = exchange_bundles(&target, &staged) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error.to_string());
    }
    Ok(PortableHandoff {
        child,
        stage: stage.keep(),
        target,
        _lock: lock,
    })
}

#[cfg(target_os = "linux")]
fn exchange_bundles(target: &std::path::Path, staged: &std::path::Path) -> std::io::Result<()> {
    use std::os::unix::ffi::OsStrExt;
    let target = std::ffi::CString::new(target.as_os_str().as_bytes())?;
    let staged = std::ffi::CString::new(staged.as_os_str().as_bytes())?;
    // The paths are valid C strings, and both directories were created on the
    // same filesystem. If exchange fails, the original install remains usable.
    let result = unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            target.as_ptr(),
            libc::AT_FDCWD,
            staged.as_ptr(),
            libc::RENAME_EXCHANGE,
        )
    };
    if result == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(windows)]
pub(crate) fn handoff_portable_update(
    path: &std::path::Path,
    version: &str,
    receipt: &std::path::Path,
) -> Result<PortableHandoff, String> {
    windows::handoff(path, version, receipt).map_err(|error| error.to_string())
}

#[cfg(windows)]
pub(crate) fn windows_setup_managed() -> Result<bool, String> {
    let runner = std::env::current_exe().map_err(|error| error.to_string())?;
    let target = runner.parent().ok_or("Missing installation directory")?;
    portable::is_setup_managed(target).map_err(|error| error.to_string())
}

#[cfg(windows)]
pub(crate) fn validate_windows_setup(path: &std::path::Path) -> Result<(), String> {
    windows::validate_setup(path).map_err(|error| error.to_string())
}

#[cfg(windows)]
pub(crate) fn handoff_windows_setup_update(
    path: &std::path::Path,
    record: &crate::api::update_api::PendingUpdateRecord,
    pubkey: &str,
    receipt: &std::path::Path,
) -> Result<PortableHandoff, String> {
    windows::handoff_setup(path, record, pubkey, receipt)
}

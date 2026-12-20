//! Verified portable NSH packages update the whole app directory together.
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{self, BufReader};
use std::path::{Component, Path, PathBuf};

const ROOT: &str = "OpenBitFun";
const MAX_UNPACKED_BYTES: u64 = 4 * 1024 * 1024 * 1024;

#[derive(Clone, Copy)]
pub(super) enum Format {
    Zip,
    TarGz,
}

impl Format {
    fn required(self) -> [&'static str; 5] {
        let (runner, backend) = match self {
            Self::Zip => ("openbitfun-desktop.exe", "openbitfun_desktop_lib.dll"),
            Self::TarGz => ("openbitfun-nsh", "libopenbitfun_desktop_lib.so"),
        };
        [
            runner,
            backend,
            "nsh/app.json",
            "nsh/bundle.nshc",
            "openbitfun-package.json",
        ]
    }
}

fn package_path(path: &Path) -> io::Result<PathBuf> {
    let mut parts = path.components();
    if parts.next() != Some(Component::Normal(OsStr::new(ROOT))) {
        return Err(invalid("Expected one OpenBitFun package directory"));
    }
    let mut relative = PathBuf::new();
    for component in parts {
        let Component::Normal(name) = component else {
            return Err(invalid("Invalid path in native update package"));
        };
        if name.to_string_lossy().contains([':', '\\']) {
            return Err(invalid("Invalid path in native update package"));
        }
        relative.push(name);
    }
    Ok(relative)
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

pub(super) fn verify_layout(
    archive: &Path,
    format: Format,
    destination: Option<&Path>,
) -> io::Result<()> {
    let mut size = 0u64;
    let mut files = std::collections::HashSet::new();
    let mut inspect = |path: &Path, is_file: bool, entry_size: u64| -> io::Result<()> {
        let relative = package_path(path)?;
        if is_file && (relative.as_os_str().is_empty() || !files.insert(relative)) {
            return Err(invalid(
                "Duplicate or invalid file in native update package",
            ));
        }
        size = size.saturating_add(entry_size);
        if size > MAX_UNPACKED_BYTES {
            return Err(invalid("Native update exceeds its unpacked size limit"));
        }
        Ok(())
    };

    match format {
        Format::Zip => {
            let mut zip = zip::ZipArchive::new(File::open(archive)?)?;
            for index in 0..zip.len() {
                let mut entry = zip.by_index(index)?;
                let path = entry
                    .enclosed_name()
                    .ok_or_else(|| invalid("Invalid ZIP path in native update"))?
                    .to_owned();
                if entry.is_symlink() {
                    return Err(invalid("Links are not supported in native ZIP updates"));
                }
                inspect(&path, !entry.is_dir(), entry.size())?;
                if let Some(destination) = destination {
                    let target = destination.join(path);
                    if entry.is_dir() {
                        fs::create_dir_all(&target)?;
                    } else {
                        if let Some(parent) = target.parent() {
                            fs::create_dir_all(parent)?;
                        }
                        let mut file = File::create_new(&target)?;
                        io::copy(&mut entry, &mut file)?;
                    }
                }
            }
        }
        Format::TarGz => {
            let reader = BufReader::new(File::open(archive)?);
            let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(reader));
            for entry in tar.entries()? {
                let mut entry = entry?;
                let kind = entry.header().entry_type();
                if !kind.is_file() && !kind.is_dir() {
                    return Err(invalid(
                        "Links and special files are not supported in native tar updates",
                    ));
                }
                inspect(&entry.path()?, kind.is_file(), entry.size())?;
                if let Some(destination) = destination {
                    if !entry.unpack_in(destination)? {
                        return Err(invalid("Native tar update escaped the staging directory"));
                    }
                }
            }
        }
    }
    if format
        .required()
        .iter()
        .any(|name| !files.contains(Path::new(name)))
    {
        return Err(invalid(
            "Native update is missing its runner, backend or UI bundle",
        ));
    }
    Ok(())
}

#[cfg(any(target_os = "linux", windows))]
pub(super) fn stage(
    archive: &Path,
    format: Format,
    version: &str,
) -> io::Result<(tempfile::TempDir, File, PathBuf, PathBuf)> {
    let runner = std::env::current_exe()?;
    let target = runner
        .parent()
        .ok_or_else(|| invalid("Native installation path is unavailable"))?;
    if runner.file_name() != Some(OsStr::new(format.required()[0]))
        || format
            .required()
            .iter()
            .any(|name| !target.join(name).is_file())
    {
        return Err(invalid(
            "This installation is not an OpenBitFun portable bundle",
        ));
    }
    #[cfg(windows)]
    if is_setup_managed(target)? {
        return Err(invalid("This application is managed by its setup program"));
    }
    let data_dir = openbitfun_core::infrastructure::get_path_manager_arc().user_data_dir();
    if data_dir.starts_with(target)
        || data_dir
            .canonicalize()
            .is_ok_and(|path| path.starts_with(target))
    {
        return Err(invalid("Move the application data outside the portable application directory before installing an update"));
    }
    let parent = target
        .parent()
        .ok_or_else(|| invalid("Native installation parent is unavailable"))?;
    let name = target
        .file_name()
        .ok_or_else(|| invalid("Native installation directory name is unavailable"))?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(parent.join(format!(".{}.update.lock", name.to_string_lossy())))?;
    lock.try_lock()
        .map_err(|_| io::Error::other("Another application update is running"))?;
    let stage = tempfile::Builder::new()
        .prefix(".openbitfun-update-")
        .tempdir_in(parent)?;
    verify_layout(archive, format, Some(stage.path()))?;
    let staged = stage.path().join(ROOT);
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct PackageInfo {
        bundle_id: String,
        version: String,
    }
    let read_info = |root: &Path| -> io::Result<PackageInfo> {
        Ok(serde_json::from_slice(&fs::read(
            root.join("openbitfun-package.json"),
        )?)?)
    };
    let installed = read_info(target)?;
    let update = read_info(&staged)?;
    if installed.bundle_id.is_empty() || installed.bundle_id != update.bundle_id {
        return Err(invalid("Update package belongs to a different application"));
    }
    if installed.version != crate::VERSION || update.version != version {
        return Err(invalid(
            "Native package version does not match the update request",
        ));
    }
    Ok((stage, lock, target.into(), staged))
}

#[cfg(any(windows, test))]
pub(super) fn is_setup_managed(target: &Path) -> io::Result<bool> {
    for entry in fs::read_dir(target)? {
        let entry = entry?;
        let filename = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if filename.starts_with("unins")
            && filename.ends_with(".dat")
            && entry.file_type()?.is_file()
        {
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_installer_payloads_with_an_uninstall_record_are_setup_managed() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("openbitfun-desktop.exe"), b"").unwrap();
        assert!(!is_setup_managed(dir.path()).unwrap());
        fs::write(dir.path().join("UNINS000.DAT"), b"").unwrap();
        assert!(is_setup_managed(dir.path()).unwrap());
    }

    #[test]
    fn portable_paths_are_confined_to_one_product_tree() {
        assert_eq!(
            package_path(Path::new("OpenBitFun/nsh/bundle.nshc")).unwrap(),
            Path::new("nsh/bundle.nshc")
        );
        for path in ["elsewhere/x", "OpenBitFun/../x", "OpenBitFun/file:stream"] {
            assert!(package_path(Path::new(path)).is_err(), "{path}");
        }
    }

    #[test]
    fn windows_zip_requires_the_native_backend_and_ui() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("update.zip");
        let mut zip = zip::ZipWriter::new(File::create(&file).unwrap());
        for entry in Format::Zip.required() {
            zip.start_file(
                format!("{ROOT}/{entry}"),
                zip::write::SimpleFileOptions::default(),
            )
            .unwrap();
            zip.write_all(b"package payload").unwrap();
        }
        zip.finish().unwrap();
        let unpack = dir.path().join("unpack");
        verify_layout(&file, Format::Zip, Some(&unpack)).unwrap();
        assert!(unpack.join(ROOT).join("nsh/bundle.nshc").is_file());
        assert!(verify_layout(&file, Format::TarGz, None).is_err());
    }

    #[test]
    fn linux_tar_preserves_runner_permissions() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("update.tar.gz");
        let encoder = flate2::write::GzEncoder::new(
            File::create(&file).unwrap(),
            flate2::Compression::fast(),
        );
        let mut tar = tar::Builder::new(encoder);
        for entry in Format::TarGz.required() {
            let mut header = tar::Header::new_gnu();
            header.set_size(1);
            header.set_mode(0o755);
            header.set_cksum();
            tar.append_data(&mut header, format!("{ROOT}/{entry}"), &b"x"[..])
                .unwrap();
        }
        tar.into_inner().unwrap().finish().unwrap();
        let unpack = dir.path().join("unpack");
        fs::create_dir(&unpack).unwrap();
        verify_layout(&file, Format::TarGz, Some(&unpack)).unwrap();
        let runner = unpack.join(ROOT).join("openbitfun-nsh");
        assert!(runner.is_file());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_ne!(
                fs::metadata(&runner).unwrap().permissions().mode() & 0o100,
                0
            );
        }
    }
}

//! The media unit was introduced after the first CLI self-updater. An old
//! updater can install a signed new executable while leaving its viewer behind.
use super::{platform_asset, CliBinariesManifest, PlatformSpec, RELEASE_PUBKEY};
use anyhow::{ensure, Context, Result};
use openbitfun_remote_desktop::binaries::{stream_package_entry, stream_package_files};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs, path::Path};

const UNIT: &str = "resources/openbitfun-rd-stream";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Release {
    entrypoint_sha256: String,
    files: BTreeMap<String, String>,
}

pub(super) fn release<'a>(
    manifests: &'a [(&'static str, CliBinariesManifest)],
    platform: PlatformSpec,
    version: &str,
) -> Option<&'a Release> {
    manifests
        .iter()
        .filter(|(_, manifest)| manifest.version == version)
        .filter_map(|(_, manifest)| platform_asset(manifest, platform).ok())
        .filter(|asset| asset.sig_url.as_ref().is_some_and(|url| !url.is_empty()))
        .find_map(|asset| asset.remote_desktop.as_ref())
}

fn digest(path: &Path) -> Result<String> {
    let meta = stream_package_entry(path)?;
    ensure!(
        meta.is_file() && meta.len() != 0,
        "invalid file {}",
        path.display()
    );
    let mut digest = Sha256::new();
    std::io::copy(&mut fs::File::open(path)?, &mut digest)?;
    Ok(format!("{:x}", digest.finalize()))
}

/// A link to a whole versioned installation is supported. Do not update the
/// media or plugin directory through a link inside that installation.
pub(super) fn check_destination(install: &Path) -> Result<()> {
    match stream_package_entry(&install.join("resources")) {
        Ok(entry) if entry.is_dir() => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        _ => anyhow::bail!("Invalid resources directory. Reinstall the complete CLI in a directory with local resources"),
    }
}

// Only a signed release that advertises the Linux encoder library requires it.
// Older releases continue to use their bundled software H.264 encoder.
fn files(release: Option<&Release>) -> Vec<std::path::PathBuf> {
    let mut files = stream_package_files();
    if cfg!(target_os = "linux") && release.is_some_and(|r| r.files.contains_key("libglass_gst.so"))
    {
        files.push("libglass_gst.so".into());
    }
    files
}

fn check_unit(root: &Path, release: &Release) -> Result<()> {
    ensure!(stream_package_entry(root)?.is_dir(), "invalid media root");
    for path in ["viewer", "third-party", "third-party/glass"] {
        ensure!(
            stream_package_entry(&root.join(path))?.is_dir(),
            "invalid media directory {path}"
        );
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        ensure!(
            stream_package_entry(&root.join("openbitfun-rd-stream"))?
                .permissions()
                .mode()
                & 0o111
                != 0,
            "media helper is not executable"
        );
    }
    for entry in files(Some(release)) {
        let key = entry.to_string_lossy().replace('\\', "/");
        let actual = digest(&root.join(&entry)).with_context(|| format!("read {key}"))?;
        ensure!(
            release.files.get(&key) == Some(&actual),
            "incorrect media file {key}"
        );
    }
    Ok(())
}

// A manifest is a download hint, never an authentication mechanism. Skip custom
// builds, unsigned/legacy manifests, different versions and healthy installs.
pub(super) fn needs_repair(release: Option<&Release>, version: &str, exe: &Path) -> bool {
    if !RELEASE_PUBKEY.is_some_and(|key| !key.trim().is_empty())
        || version != env!("CARGO_PKG_VERSION")
    {
        return false;
    }
    release.is_some_and(|release| release.missing_from(exe))
}

impl Release {
    fn missing_from(&self, exe: &Path) -> bool {
        let Some(install) = exe.parent() else {
            return false;
        };
        // A truncated manifest is not evidence of a damaged installation.
        if !files(Some(self)).iter().all(|entry| {
            self.files
                .get(&entry.to_string_lossy().replace('\\', "/"))
                .is_some_and(|hash| hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()))
        }) {
            return false;
        }
        let name = format!("openbitfun{}", std::env::consts::EXE_SUFFIX);
        exe.file_name()
            .and_then(|file| file.to_str())
            .is_some_and(|file| file == name || cfg!(windows) && file.eq_ignore_ascii_case(&name))
            && check_destination(install).is_ok()
            && check_unit(&install.join(UNIT), self).is_err()
            && digest(exe).is_ok_and(|value| value == self.entrypoint_sha256)
    }
}

// Only fixed package-relative paths from the local build are copied. All input
// files come from the archive whose minisign signature was verified by the caller.
pub(super) fn stage(
    package: &Path,
    stage: &Path,
    release: Option<&Release>,
    repair: Option<&Path>,
) -> Result<()> {
    let source = package.join(UNIT);
    if let Some(release) = release {
        let primary = package.join(format!("openbitfun{}", std::env::consts::EXE_SUFFIX));
        ensure!(
            digest(&primary)? == release.entrypoint_sha256,
            "release entrypoint mismatch"
        );
        if let Some(current) = repair {
            ensure!(
                digest(current)? == release.entrypoint_sha256,
                "installed CLI differs from the signed release"
            );
        }
        check_unit(&source, release)?;
    } else {
        ensure!(repair.is_none(), "cannot repair a legacy release");
        if !source.try_exists()? {
            return Ok(());
        }
    }
    let incoming = stage.join("stream");
    for entry in files(release) {
        let src = source.join(&entry);
        let dst = incoming.join(&entry);
        let metadata = stream_package_entry(&src)
            .with_context(|| format!("missing remote desktop resource {}", entry.display()))?;
        ensure!(
            metadata.is_file() && metadata.len() != 0,
            "invalid remote desktop resource {}",
            entry.display()
        );
        fs::create_dir_all(dst.parent().context("invalid media resource path")?)?;
        ensure!(
            fs::copy(&src, dst)? == metadata.len(),
            "incomplete media copy {}",
            entry.display()
        );
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(
            incoming.join("openbitfun-rd-stream"),
            fs::Permissions::from_mode(0o755),
        )?;
    }
    Ok(())
}

pub(super) fn publish(install: &Path, stage: &Path) -> Result<()> {
    let incoming = stage.join("stream");
    if !incoming.try_exists()? {
        return Ok(());
    }
    let previous = stage.join("previous-stream");
    let target = install.join(UNIT);
    fs::create_dir_all(install.join("resources"))?;
    let existed = target.try_exists()?;
    if existed {
        fs::rename(&target, &previous).context("back up remote desktop host")?;
    }
    if let Err(error) = fs::rename(&incoming, &target) {
        if existed {
            fs::rename(&previous, &target).with_context(|| {
                format!(
                    "could not restore remote desktop host, recovery files at {}",
                    previous.display()
                )
            })?;
        }
        return Err(error).context("install remote desktop host");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::self_update::ReleaseAsset;

    #[test]
    fn installer_and_release_share_the_complete_viewer_inventory() {
        use std::collections::BTreeSet;
        let web = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../third_party/glass/web");
        let packaged: BTreeSet<_> = fs::read_dir(web)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        let installed: BTreeSet<_> = stream_package_files()
            .into_iter()
            .filter_map(|entry| {
                entry
                    .strip_prefix("viewer")
                    .ok()
                    .map(|path| path.as_os_str().to_owned())
            })
            .collect();
        assert_eq!(installed, packaged);
    }

    #[test]
    fn media_descriptors_are_optional_and_platform_scoped() {
        let legacy = r#"{"filename":"a.tar.gz","url":"a","sha256Url":"checksum","sigUrl":"sig"}"#;
        assert!(serde_json::from_str::<ReleaseAsset>(legacy)
            .unwrap()
            .remote_desktop
            .is_none());
        let manifest: super::super::CliBinariesManifest =
            serde_json::from_value(serde_json::json!({
                "schemaVersion": 1, "version": "2.0.2",
                "platforms": {"darwin-aarch64": {"target": "aarch64-apple-darwin", "cli":{
                    "filename":"a.tar.gz","url":"a","sha256Url":"checksum","sigUrl":"sig",
                    "remoteDesktop":{"entrypointSha256":"sha","files":{}}
                }}}
            }))
            .unwrap();
        let mut manifests = [("test", manifest)];
        let platform = super::super::DARWIN_AARCH64;
        assert!(release(&manifests, platform, "2.0.2").is_some());
        assert!(release(&manifests, platform, "2.0.1").is_none());
        assert!(release(&manifests, super::super::WINDOWS_X86_64, "2.0.2").is_none());
        manifests[0]
            .1
            .platforms
            .get_mut(platform.key)
            .unwrap()
            .cli
            .sig_url = None;
        assert!(release(&manifests, platform, "2.0.2").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn verify_update_and_repair_the_signed_release_as_a_unit() {
        use flate2::{write::GzEncoder, Compression};
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        use tar::Builder;
        let tmp = tempfile::tempdir().unwrap();
        let package = tmp.path().join("openbitfun-test");
        let install = tmp.path().join("install");
        let primary = package.join("openbitfun");
        let installed = install.join("openbitfun");
        let viewer = install.join(UNIT).join("viewer/index.html");
        let plugin = install.join("resources/ext-host/extension-host.js");
        for base in [&package, &install] {
            fs::create_dir_all(base.join("resources/ext-host")).unwrap();
            fs::write(base.join("resources/ext-host/extension-host.js"), "plugin").unwrap();
        }
        fs::write(&primary, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&primary, fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(&installed, "previous").unwrap();
        fs::write(&plugin, "old plugin").unwrap();
        let mut release = Release {
            entrypoint_sha256: digest(&primary).unwrap(),
            files: BTreeMap::new(),
        };
        let update = |release: &Release, repair: bool| {
            let archive = GzEncoder::new(Vec::new(), Compression::fast());
            let mut builder = Builder::new(archive);
            builder.append_dir_all("openbitfun-test", &package).unwrap();
            let bytes = builder.into_inner().unwrap().finish().unwrap();
            super::super::install_archive(&bytes, &installed, Some(release), repair)
        };
        // A release that declares media cannot fall back to the legacy layout.
        assert!(update(&release, false).is_err());
        for file in stream_package_files() {
            let path = package.join(UNIT).join(&file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, "current").unwrap();
            release
                .files
                .insert(file.to_string_lossy().into_owned(), digest(&path).unwrap());
        }
        fs::set_permissions(
            package.join(UNIT).join("openbitfun-rd-stream"),
            fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        assert!(!release.missing_from(&installed), "unrelated binary");
        assert!(update(&release, true).is_err());
        if cfg!(target_os = "linux") {
            let gst = package.join(UNIT).join("libglass_gst.so");
            fs::write(&gst, "matching").unwrap();
            release
                .files
                .insert("libglass_gst.so".into(), digest(&gst).unwrap());
            fs::remove_file(&gst).unwrap();
            assert!(update(&release, false).is_err());
            fs::write(&gst, "matching").unwrap();
        }
        let notice = package.join(UNIT).join("third-party/glass/LICENSE");
        fs::write(&notice, "wrong version").unwrap();
        assert!(update(&release, false).is_err());
        assert_eq!(fs::read(&installed).unwrap(), b"previous");
        assert_eq!(fs::read(&plugin).unwrap(), b"old plugin");
        fs::write(&notice, "current").unwrap();
        update(&release, false).unwrap();
        assert_eq!(fs::read(&viewer).unwrap(), b"current");
        assert_eq!(fs::read(&plugin).unwrap(), b"plugin");
        if cfg!(target_os = "linux") {
            assert_eq!(
                fs::read(install.join(UNIT).join("libglass_gst.so")).unwrap(),
                b"matching"
            );
        }
        assert!(
            !release.missing_from(&installed),
            "valid bundle requested a download"
        );

        let inode = fs::metadata(&installed).unwrap().ino();
        fs::write(&plugin, "unchanged").unwrap();
        fs::write(&viewer, "older").unwrap();
        assert!(release.missing_from(&installed));
        let resources = install.join("resources");
        let external = tmp.path().join("external");
        fs::rename(&resources, &external).unwrap();
        std::os::unix::fs::symlink(&external, &resources).unwrap();
        assert!(
            !release.missing_from(&installed),
            "cannot repair redirected resources"
        );
        assert!(update(&release, false).is_err());
        assert!(update(&release, true).is_err());
        assert_eq!(fs::metadata(&installed).unwrap().ino(), inode);
        assert_eq!(fs::read(&plugin).unwrap(), b"unchanged");
        assert_eq!(fs::read(&viewer).unwrap(), b"older");
        fs::remove_file(&resources).unwrap();
        fs::rename(external, resources).unwrap();
        fs::remove_dir_all(install.join(UNIT)).unwrap();
        assert!(
            release.missing_from(&installed),
            "upgraded by a pre-media CLI"
        );
        update(&release, true).unwrap();
        assert_eq!(fs::metadata(&installed).unwrap().ino(), inode);
        assert_eq!(fs::read(&plugin).unwrap(), b"unchanged");
        assert_eq!(fs::read(&viewer).unwrap(), b"current");
        assert!(!release.missing_from(&installed));
        release.files.clear();
        assert!(
            !release.missing_from(&installed),
            "bad manifest must not trigger recurring repairs"
        );
    }
}

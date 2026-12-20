//! Discovery of the version-matched media helper and optional legacy sidecars.
//!
//! The two legacy sidecars are GPL-3.0 binaries published from the user's fork CI releases and
//! provisioned on demand by `scripts/ci/install-remote-desktop.mjs` (`pnpm install` /
//! `pnpm run remote-desktop:install`), keeping OpenBitFun itself MIT-clean with zero
//! static GPL linkage.

use std::path::{Path, PathBuf};

#[cfg(feature = "host")]
pub(crate) struct StreamBundle {
    pub executable: PathBuf,
    pub viewer: PathBuf,
}

/// Files retained as one unit by the CLI archive installer and self-updater.
#[cfg(feature = "host")]
pub fn stream_package_files() -> Vec<PathBuf> {
    let mut files = vec![
        PathBuf::from(format!(
            "openbitfun-rd-stream{}",
            std::env::consts::EXE_SUFFIX
        )),
        PathBuf::from("third-party/glass/LICENSE"),
        PathBuf::from("third-party/glass/NOTICES.txt"),
    ];
    files.extend(
        openbitfun_rd_stream::VIEWER_FILES
            .iter()
            .map(|name| Path::new(openbitfun_rd_stream::VIEWER_DIR).join(name)),
    );
    files
}

/// Inspect entries below a trusted installation root. A CLI `current` link
/// above that root and a mounted AppImage are both valid. A packaged helper,
/// directory or viewer asset cannot redirect to a file outside the package.
#[cfg(feature = "host")]
pub fn stream_package_entry(path: &Path) -> std::io::Result<std::fs::Metadata> {
    let entry = std::fs::symlink_metadata(path)?;
    #[cfg(windows)]
    let redirected = {
        use std::os::windows::fs::MetadataExt;
        use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        entry.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0
    };
    #[cfg(not(windows))]
    let redirected = entry.is_symlink();
    if redirected {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "redirected remote desktop package entry",
        ));
    }
    Ok(entry)
}

#[cfg(feature = "host")]
fn media_entry(path: &Path, development: bool) -> Option<std::fs::Metadata> {
    if development {
        std::fs::metadata(path).ok()
    } else {
        stream_package_entry(path).ok()
    }
}

#[cfg(feature = "host")]
pub(crate) fn packaged_executable(path: &Path, development: bool) -> bool {
    media_entry(path, development).is_some_and(|entry| {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if entry.permissions().mode() & 0o111 == 0 {
                return false;
            }
        }
        entry.is_file() && entry.len() != 0
    })
}

/// AppRun and older macOS launchers can be links to the real runner.
/// Resolve the launcher before selecting the trusted package directory.
#[cfg(feature = "host")]
pub(crate) fn package_entrypoint() -> Option<PathBuf> {
    let path = std::env::current_exe().ok()?;
    if path.is_symlink() {
        path.canonicalize().ok()
    } else {
        Some(path)
    }
}

/// Run only a packaged sibling. Never consult PATH, the working directory,
/// legacy downloader, a peer-supplied path or a per-user sidecar override.
#[cfg(feature = "host")]
pub(crate) fn find_stream_bundle() -> Option<StreamBundle> {
    let exe = package_entrypoint()?;
    stream_bundle_in(
        exe.parent()?,
        cfg!(target_os = "macos"),
        cfg!(debug_assertions),
    )
}

#[cfg(feature = "host")]
fn stream_bundle_in(dir: &Path, macos: bool, development: bool) -> Option<StreamBundle> {
    use openbitfun_rd_stream::{VIEWER_DIR, VIEWER_FILES};
    let directory = |path: &Path| media_entry(path, development).is_some_and(|m| m.is_dir());
    let file =
        |path: &Path| media_entry(path, development).is_some_and(|m| m.is_file() && m.len() > 0);
    let complete =
        |path: &Path| directory(path) && VIEWER_FILES.iter().all(|name| file(&path.join(name)));
    let name = format!("openbitfun-rd-stream{}", std::env::consts::EXE_SUFFIX);
    let resources = dir.join("resources");
    let cli = resources.join("openbitfun-rd-stream");
    if directory(&resources)
        && directory(&cli)
        && directory(&cli.join(VIEWER_DIR))
        && directory(&cli.join("third-party"))
        && directory(&cli.join("third-party/glass"))
        && packaged_executable(&cli.join(&name), development)
        && stream_package_files()
            .iter()
            .all(|entry| file(&cli.join(entry)))
    {
        return Some(StreamBundle {
            executable: cli.join(&name),
            viewer: cli.join(VIEWER_DIR),
        });
    }

    let sibling = dir.join(&name);
    let executable = if packaged_executable(&sibling, development) {
        sibling
    } else if development && (dir.ends_with("deps") || dir.ends_with("examples")) {
        let helper = dir.parent()?.join(&name);
        packaged_executable(&helper, true).then_some(helper)?
    } else {
        return None;
    };
    let check_viewer = |base: &Path| {
        let root = base.join("remote-desktop");
        let viewer = root.join(VIEWER_DIR);
        (directory(&root) && complete(&viewer)).then_some(viewer)
    };
    let viewer = check_viewer(dir).or_else(|| {
        if !macos {
            return None;
        }
        let resources = dir.parent()?.join("Resources");
        if !directory(&resources) {
            return None;
        }
        check_viewer(&resources)
    });
    #[cfg(debug_assertions)]
    let viewer = viewer.or_else(|| {
        let web = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../third_party/glass/web");
        (development && complete(&web)).then_some(web)
    });
    Some(StreamBundle {
        executable,
        viewer: viewer?,
    })
}

/// Resolved executable and working directory for a managed sidecar binary.
#[derive(Debug, Clone)]
pub struct ResolvedBinary {
    pub executable: PathBuf,
    pub work_dir: PathBuf,
}

fn remote_desktop_cache_roots() -> Vec<PathBuf> {
    remote_desktop_cache_roots_for(
        std::env::var("OPENBITFUN_REMOTE_DESKTOP_DIR").ok(),
        std::env::current_exe().ok(),
        dirs::home_dir(),
        dirs::data_local_dir(),
    )
}

fn remote_desktop_cache_roots_for(
    env_override: Option<String>,
    current_exe: Option<PathBuf>,
    home_dir: Option<PathBuf>,
    data_local_dir: Option<PathBuf>,
) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    // 1. Explicit developer / operator override.
    if let Some(env_dir) = env_override {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            roots.push(PathBuf::from(trimmed));
        }
    }
    // 2. Packaged app resources (macOS `Contents/Resources/remote-desktop`,
    //    Windows & Linux `<app-dir>/remote-desktop`) take precedence over user dev caches
    //    so installed releases always run their signed, version-matched sidecars.
    if let Some(exe) = current_exe {
        if let Some(dir) = exe.parent() {
            roots.push(dir.join("remote-desktop"));
            if let Some(parent) = dir.parent() {
                roots.push(parent.join("Resources").join("remote-desktop"));
            }
        }
    }
    // 3. Developer / user-provisioned cache (`pnpm install` / `pnpm run remote-desktop:install`).
    if let Some(home) = home_dir {
        roots.push(home.join(".openbitfun").join("remote-desktop"));
    }
    if let Some(data_dir) = data_local_dir {
        roots.push(data_dir.join("OpenBitFun").join("remote-desktop"));
    }
    roots
}

fn existing_file(path: PathBuf) -> Option<ResolvedBinary> {
    if path.is_file() {
        let work_dir = path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        Some(ResolvedBinary {
            executable: path,
            work_dir,
        })
    } else {
        None
    }
}

/// Locates the Sunshine host binary.
pub fn find_sunshine_binary() -> Option<ResolvedBinary> {
    if let Ok(override_path) = std::env::var("OPENBITFUN_SUNSHINE_BIN") {
        let trimmed = override_path.trim();
        if !trimmed.is_empty() {
            if let Some(found) = existing_file(PathBuf::from(trimmed)) {
                return Some(found);
            }
        }
    }

    for root in remote_desktop_cache_roots() {
        let candidates = sunshine_candidates_in(&root.join("sunshine"));
        for path in candidates {
            if let Some(found) = existing_file(path) {
                return Some(found);
            }
        }
    }

    // Fallback: existing user installation of Sunshine.
    #[cfg(target_os = "macos")]
    {
        for p in [
            "/Applications/Sunshine.app/Contents/MacOS/Sunshine",
            "/Applications/Sunshine.app/Contents/MacOS/sunshine",
            "/opt/homebrew/bin/sunshine",
            "/usr/local/bin/sunshine",
        ] {
            if let Some(found) = existing_file(PathBuf::from(p)) {
                return Some(found);
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        for p in [
            r"C:\Program Files\Sunshine\sunshine.exe",
            r"C:\Program Files (x86)\Sunshine\sunshine.exe",
        ] {
            if let Some(found) = existing_file(PathBuf::from(p)) {
                return Some(found);
            }
        }
    }
    #[cfg(target_os = "linux")]
    {
        for p in ["/usr/bin/sunshine", "/usr/local/bin/sunshine"] {
            if let Some(found) = existing_file(PathBuf::from(p)) {
                return Some(found);
            }
        }
    }

    find_on_path(if cfg!(target_os = "windows") {
        "sunshine.exe"
    } else {
        "sunshine"
    })
}

fn sunshine_candidates_in(dir: &Path) -> Vec<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        vec![
            dir.join("Sunshine.app")
                .join("Contents")
                .join("MacOS")
                .join("Sunshine"),
            dir.join("Sunshine.app")
                .join("Contents")
                .join("MacOS")
                .join("sunshine"),
            dir.join("sunshine"),
        ]
    }
    #[cfg(target_os = "windows")]
    {
        vec![
            dir.join("sunshine.exe"),
            dir.join("Sunshine").join("sunshine.exe"),
        ]
    }
    #[cfg(target_os = "linux")]
    {
        vec![dir.join("sunshine.AppImage"), dir.join("sunshine")]
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        vec![dir.join("sunshine")]
    }
}

/// Locates the Moonlight-Web (`web-server` + `static/`) sidecar binary.
pub fn find_moonlight_web_binary() -> Option<ResolvedBinary> {
    if let Ok(override_path) = std::env::var("OPENBITFUN_MOONLIGHT_WEB_BIN") {
        let trimmed = override_path.trim();
        if !trimmed.is_empty() {
            if let Some(found) = existing_file(PathBuf::from(trimmed)) {
                return Some(found);
            }
        }
    }

    let bin_name = if cfg!(target_os = "windows") {
        "web-server.exe"
    } else {
        "web-server"
    };

    for root in remote_desktop_cache_roots() {
        let base = root.join("moonlight-web");
        for cand in [base.join(bin_name), base.join("package").join(bin_name)] {
            if let Some(found) = existing_file(cand) {
                return Some(found);
            }
        }
    }

    find_on_path(bin_name)
}

fn find_on_path(bin_name: &str) -> Option<ResolvedBinary> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        if let Some(found) = existing_file(dir.join(bin_name)) {
            return Some(found);
        }
    }
    None
}

/// Returns the isolated per-user runtime directory for Sunshine/Moonlight-Web configs & state.
pub fn runtime_state_dir(subdir: &str) -> PathBuf {
    let base = dirs::data_local_dir()
        .or_else(dirs::home_dir)
        .unwrap_or_else(std::env::temp_dir);
    base.join("OpenBitFun").join("remote-desktop").join(subdir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(feature = "host")]
    mod media {
        use super::*;
        use openbitfun_rd_stream::{VIEWER_DIR, VIEWER_FILES};
        use std::fs;

        fn staged(dir: &Path, resources: &Path, cli: bool) -> (PathBuf, PathBuf) {
            let executable = dir.join(format!(
                "openbitfun-rd-stream{}",
                std::env::consts::EXE_SUFFIX
            ));
            let viewer = if cli {
                resources.join(VIEWER_DIR)
            } else {
                resources.join("remote-desktop").join(VIEWER_DIR)
            };
            fs::create_dir_all(dir).unwrap();
            fs::create_dir_all(&viewer).unwrap();
            fs::write(&executable, b"media").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&executable, fs::Permissions::from_mode(0o755)).unwrap();
            }
            for name in VIEWER_FILES {
                fs::write(viewer.join(name), name).unwrap();
            }
            if cli {
                let notices = resources.join("third-party/glass");
                fs::create_dir_all(&notices).unwrap();
                for name in ["LICENSE", "NOTICES.txt"] {
                    fs::write(notices.join(name), name).unwrap();
                }
            }
            (executable, viewer)
        }

        #[test]
        fn packaged_desktops_require_every_viewer_asset() {
            let tmp = tempfile::tempdir().unwrap();
            for (bin, resources, macos) in [
                (
                    "Example.app/Contents/MacOS",
                    "Example.app/Contents/Resources",
                    true,
                ),
                ("AppDir/usr/bin", "AppDir/usr/bin", false),
                ("OpenBitFun", "OpenBitFun", false),
            ] {
                let root = tmp.path().join(bin);
                let (helper, viewer) = staged(&root, &tmp.path().join(resources), false);
                let package = stream_bundle_in(&root, macos, false).unwrap();
                assert_eq!(package.executable, helper);
                assert_eq!(package.viewer, viewer);
                for name in VIEWER_FILES {
                    let path = viewer.join(name);
                    fs::write(&path, []).unwrap();
                    assert!(stream_bundle_in(&root, macos, false).is_none());
                    fs::write(path, name).unwrap();
                }
                fs::remove_file(helper).unwrap();
                assert!(stream_bundle_in(&root, macos, false).is_none());
            }
        }

        #[test]
        fn versioned_cli_requires_the_complete_local_package() {
            let tmp = tempfile::tempdir().unwrap();
            let dir = tmp.path().join("versions/2.0");
            let media = dir.join("resources/openbitfun-rd-stream");
            staged(&media, &media, true);
            #[cfg(unix)]
            let dir = {
                let current = tmp.path().join("current");
                std::os::unix::fs::symlink(&dir, &current).unwrap();
                current
            };
            assert!(stream_bundle_in(&dir, false, false).is_some());
            fs::remove_file(media.join("third-party/glass/LICENSE")).unwrap();
            assert!(stream_bundle_in(&dir, false, false).is_none());
        }

        #[cfg(unix)]
        #[test]
        fn only_development_media_allows_links_inside_the_bundle() {
            use std::os::unix::fs::{symlink, PermissionsExt};
            let tmp = tempfile::tempdir().unwrap();
            let dir = tmp.path().join("desktop");
            let (helper, viewer) = staged(&dir, &dir, false);
            fs::set_permissions(&helper, fs::Permissions::from_mode(0o644)).unwrap();
            assert!(stream_bundle_in(&dir, false, false).is_none());
            fs::set_permissions(&helper, fs::Permissions::from_mode(0o755)).unwrap();
            for entry in [
                helper,
                viewer.join("index.html"),
                viewer,
                dir.join("remote-desktop"),
            ] {
                let original = tmp.path().join("linked");
                fs::rename(&entry, &original).unwrap();
                symlink(&original, &entry).unwrap();
                assert!(stream_bundle_in(&dir, false, false).is_none());
                assert!(stream_bundle_in(&dir, false, true).is_some());
                fs::remove_file(&entry).unwrap();
                fs::rename(&original, &entry).unwrap();
            }
        }
    }

    #[test]
    fn bundled_app_resources_precede_user_dev_cache_but_respect_env_override() {
        let roots = remote_desktop_cache_roots_for(
            Some("/custom/rd".into()),
            Some(PathBuf::from(
                "/Applications/OpenBitFun.app/Contents/MacOS/OpenBitFun",
            )),
            Some(PathBuf::from("/Users/alice")),
            Some(PathBuf::from("/Users/alice/Library/Application Support")),
        );
        assert_eq!(
            roots,
            vec![
                PathBuf::from("/custom/rd"),
                PathBuf::from("/Applications/OpenBitFun.app/Contents/MacOS/remote-desktop"),
                PathBuf::from("/Applications/OpenBitFun.app/Contents/Resources/remote-desktop"),
                PathBuf::from("/Users/alice/.openbitfun/remote-desktop"),
                PathBuf::from("/Users/alice/Library/Application Support/OpenBitFun/remote-desktop"),
            ]
        );
    }
}

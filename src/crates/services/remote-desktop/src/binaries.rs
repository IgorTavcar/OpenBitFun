//! Discovery of managed Sunshine (host) and Moonlight-Web (viewer) sidecar binaries.
//!
//! Both sidecars are GPL-3.0 binaries published from the user's fork CI releases and
//! provisioned on demand by `scripts/ci/install-remote-desktop.mjs` (`pnpm install` /
//! `pnpm run remote-desktop:install`), keeping OpenBitFun itself MIT-clean with zero
//! static GPL linkage.

use std::path::{Path, PathBuf};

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

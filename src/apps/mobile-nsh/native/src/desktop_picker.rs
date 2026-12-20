//! NSH gives Rust app-owned copies on phones, but user-owned paths on
//! desktops. Never consume a path unless it came from the phone picker and
//! is inside that app's private picker cache.
use std::path::{Path, PathBuf};

use nsh_core::file_dialog::OpenDialog;
use nsh_core::prelude::{pick_paths, Later, System};
use openbitfun_remote_desktop::sandbox_transfer::{validate_selection, PickerStaging};

pub(crate) fn pick(selection_id: String, sys: System) -> Result<Later<Option<String>>, String> {
    if !sys.access.allows_picker() {
        return Err("permission_denied".into());
    }
    validate_selection(&selection_id)?;
    if !cfg!(any(target_os = "ios", target_os = "android")) {
        return Err("transfer_picker_unavailable".into());
    }
    let data = sys.data_dir.ok_or("transfer_picker_unavailable")?;
    // As with NSH's Picker.pickFiles, the dialog must run on the engine.
    // OpenDialog streams to a private file without first creating a JS Blob.
    Ok(Later::new(async move {
        let Some(paths) = pick_paths(OpenDialog::files().multiple(false))
            .await
            .map_err(|_| "transfer_picker_failed".to_string())?
        else {
            return Ok(None);
        };
        let [copy]: [PathBuf; 1] = paths.try_into().map_err(|_| "transfer_invalid_name")?;
        super::runtime()
            .spawn_blocking(move || {
                import(&data, &selection_id, &copy, cfg!(target_os = "android"))
            })
            .await
            .map_err(|_| "transfer_picker_failed")?
            .map(Some)
    }))
}

fn import(data: &Path, id: &str, copy: &Path, android: bool) -> Result<String, String> {
    let parent = copy.parent().ok_or("transfer_invalid_name")?;
    let owner = parent.parent().ok_or("transfer_invalid_name")?;
    let container = data
        .ancestors()
        .find(|p| p.ends_with(if android { "files" } else { "Library" }))
        .and_then(Path::parent)
        .ok_or("transfer_picker_unavailable")?;
    let private = if android {
        // Picker.java streams each document to cache/nsh-picked-<UUID>/0/.
        let marker = owner.file_name().and_then(|s| s.to_str()).unwrap_or("");
        if !parent.ends_with("0")
            || !marker
                .strip_prefix("nsh-picked-")
                .is_some_and(|uuid| validate_selection(uuid).is_ok())
        {
            return Err("transfer_invalid_name".into());
        }
        container.join("cache")
    } else {
        // UIDocumentPickerViewController(asCopy: true) uses the app's
        // temporary Inbox. Its /var and /private/var spellings can differ.
        if !parent
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|s| s.ends_with("-Inbox"))
        {
            return Err("transfer_invalid_name".into());
        }
        container.join("tmp")
    };
    let base = if android { owner.parent() } else { Some(owner) };
    let private = private
        .canonicalize()
        .map_err(|_| "transfer_picker_unavailable")?;
    if base.and_then(|p| p.canonicalize().ok()).as_ref() != Some(&private) {
        return Err("permission_denied".into());
    }
    // Check both components before doing any platform cache cleanup. Opening
    // the file below separately verifies the handles and refuses symlinks.
    let plain_directory = |p: &Path| p.symlink_metadata().is_ok_and(|m| m.is_dir());
    if !plain_directory(parent) || (android && !plain_directory(owner)) {
        return Err("permission_denied".into());
    }
    // A fresh runner may not have persisted any controller state yet. Only
    // create the engine-provided data root. The staging service checks and
    // creates the exports subdirectory relative to it.
    std::fs::create_dir_all(data).map_err(|_| "transfer_picker_failed")?;
    let result = PickerStaging::adopt_copy(&data.join("file-exports"), id, copy);
    if android && result.is_ok() {
        // Only remove empty folders created for this one picker result.
        let _ = std::fs::remove_dir(parent);
        let _ = std::fs::remove_dir(owner);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn native_picker_needs_the_os_grant_before_dispatch() {
        let mut system = System::default();
        std::sync::Arc::make_mut(&mut system.access).declared.picker = false;
        let result = pick("selection".into(), system);
        assert_eq!(result.unwrap_err(), "permission_denied");
    }

    #[cfg(unix)]
    #[test]
    fn a_redirected_cache_cannot_remove_an_empty_external_directory() {
        let base =
            std::env::temp_dir().join(format!("obf-picker-{}", crate::crypto::new_device_id()));
        let marker = base.join("cache/nsh-picked-b2d0070e-9a45-4c79-b695-ae5d43018b7d");
        let outside = base.join("elsewhere");
        fs::create_dir_all(marker.parent().unwrap()).unwrap();
        fs::create_dir_all(outside.join("0")).unwrap();
        std::os::unix::fs::symlink(&outside, &marker).unwrap();
        let result = import(
            &base.join("files/nsh/app"),
            "2f66bf69-1e1b-493d-a510-1249667f27ab",
            &marker.join("0/missing.bin"),
            true,
        );
        assert_eq!(result.unwrap_err(), "permission_denied");
        assert!(outside.join("0").exists());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn only_our_own_picker_results_can_be_consumed() {
        let base =
            std::env::temp_dir().join(format!("obf-picker-{}", crate::crypto::new_device_id()));
        let id = "2f66bf69-1e1b-493d-a510-1249667f27ab";
        for (android, app, cache, picker) in [
            (
                true,
                "files/nsh/app",
                "cache",
                "nsh-picked-b2d0070e-9a45-4c79-b695-ae5d43018b7d/0",
            ),
            (
                false,
                "Library/Application Support/nsh/app",
                "tmp",
                "app-Inbox",
            ),
        ] {
            let data = base.join("self").join(app);
            assert!(!data.exists());
            for owner in ["self", "elsewhere"] {
                let directory = base.join(owner).join(cache).join(picker);
                fs::create_dir_all(&directory).unwrap();
                let copy = directory.join("测试.txt");
                fs::write(&copy, b"original").unwrap();
                let staged = import(&data, id, &copy, android);
                if owner == "elsewhere" {
                    assert_eq!(staged.unwrap_err(), "permission_denied");
                    assert_eq!(fs::read(copy).unwrap(), b"original");
                } else {
                    assert_eq!(staged.unwrap(), "测试.txt");
                    assert!(!copy.exists());
                    assert_eq!(directory.exists(), !android);
                    assert_eq!(
                        fs::read(data.join("file-exports").join(id).join("测试.txt")).unwrap(),
                        b"original"
                    );
                }
            }
        }
        fs::remove_dir_all(base).unwrap();
    }
}

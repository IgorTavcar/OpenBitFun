//! Product path routing shared by headless and graphical hosts.
//! Concrete IO stays in the existing local and SSH filesystem services.

use super::FileSystemService;
use crate::service::remote_ssh::{get_remote_workspace_manager, RemoteFileService};

/// Resolve an explicit file-operation connection without registering a workspace.
/// Existing workspace providers remain supported; saved SSH profiles also own
/// device-level paths outside opened workspaces.
pub async fn resolve_explicit_path_connection(path: &str, id: &str) -> Result<String, String> {
    if !path.starts_with('/') || path.contains('\0') {
        return Err("Remote file operation requires an absolute POSIX path".into());
    }
    if let Some(entry) =
        crate::service::remote_ssh::workspace_state::lookup_remote_connection_scoped(path, id).await
    {
        return Ok(entry.connection_id);
    }
    #[cfg(feature = "ssh-remote")]
    {
        let state =
            crate::service::remote_ssh::workspace_state::ensure_saved_connection_services().await?;
        let ssh = state
            .get_ssh_manager()
            .await
            .ok_or("SSH manager is unavailable")?;
        if ssh
            .get_saved_connections()
            .await
            .iter()
            .any(|profile| profile.id == id)
        {
            return Ok(id.to_string());
        }
    }
    Err("Remote connection is unavailable or not saved on this runtime; local fallback was not attempted".into())
}

async fn remote(
    path: &str,
    hint: Option<&str>,
) -> Result<Option<(RemoteFileService, String)>, String> {
    if hint == Some("") {
        return Ok(None);
    }
    let hint = hint.map(str::trim).filter(|value| !value.is_empty());
    let connection_id = if let Some(id) = hint {
        resolve_explicit_path_connection(path, id).await?
    } else {
        return Ok(None);
    };
    let manager =
        get_remote_workspace_manager().ok_or("Remote workspace manager is unavailable")?;
    let service = manager
        .get_file_service()
        .await
        .ok_or("Remote file service is unavailable")?;
    Ok(Some((service, connection_id)))
}

pub async fn read_text(
    service: &FileSystemService,
    path: &str,
    hint: Option<&str>,
) -> Result<String, String> {
    if let Some((fs, id)) = remote(path, hint).await? {
        return String::from_utf8(fs.read_file(&id, path).await.map_err(|e| e.to_string())?)
            .map_err(|_| "File is not UTF-8 text".into());
    }
    let file = service.read_file(path).await.map_err(|e| e.to_string())?;
    if file.is_binary || file.encoding != "UTF-8" {
        return Err("File is not UTF-8 text".into());
    }
    Ok(file.content)
}

pub async fn read_bytes(
    service: &FileSystemService,
    path: &str,
    hint: Option<&str>,
) -> Result<Vec<u8>, String> {
    if let Some((fs, id)) = remote(path, hint).await? {
        return fs.read_file(&id, path).await.map_err(|e| e.to_string());
    }
    service
        .read_file_bytes(path)
        .await
        .map_err(|e| e.to_string())
}

/// Hard cap per `read_file_chunk` call (2 MiB raw -> ~2.67 MiB base64), safely
/// bounded under OBP's wire frame limit on both current and legacy peers.
pub const MAX_READ_FILE_CHUNK_BYTES: u64 = 2 * 1024 * 1024;

/// One bounded base64-encoded chunk of a local or remote file.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadFileChunkResult {
    pub path: String,
    pub offset: u64,
    pub chunk_size: u64,
    pub total_size: u64,
    pub revision: String,
    pub content_base64: String,
    pub eof: bool,
}

fn local_file_revision(metadata: &std::fs::Metadata) -> String {
    let modified_nanos = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    format!("{}:{modified_nanos}", metadata.len())
}

/// Reads a bounded byte range from a host-local file path (already resolved),
/// checking file revision before and after the read to detect concurrent edits.
pub async fn read_local_chunk(
    requested_path: &str,
    resolved_path: &std::path::Path,
    offset: u64,
    limit: u64,
    expected_revision: Option<&str>,
) -> Result<ReadFileChunkResult, String> {
    use base64::Engine as _;
    use tokio::io::{AsyncReadExt, AsyncSeekExt};

    if limit == 0 {
        return Err("Chunk limit must be greater than zero".into());
    }
    let before = tokio::fs::metadata(resolved_path)
        .await
        .map_err(|e| format!("Failed to stat file '{requested_path}': {e}"))?;
    if before.is_dir() {
        return Err(format!(
            "Cannot read directory '{requested_path}' as a file"
        ));
    }
    let total_size = before.len();
    let revision = local_file_revision(&before);
    if let Some(expected) = expected_revision.filter(|value| !value.trim().is_empty()) {
        if expected != revision {
            return Err(format!(
                "FILE_CHANGED: File '{requested_path}' changed during transfer (expected revision {expected}, got {revision}); retry"
            ));
        }
    }
    if offset > total_size {
        return Err(format!(
            "Chunk offset ({offset}) exceeds file size ({total_size})"
        ));
    }
    let count = limit
        .min(MAX_READ_FILE_CHUNK_BYTES)
        .min(total_size - offset);
    let mut bytes = Vec::with_capacity(count as usize);
    if count > 0 {
        let mut file = tokio::fs::File::open(resolved_path)
            .await
            .map_err(|e| format!("Failed to open file '{requested_path}': {e}"))?;
        if offset > 0 {
            file.seek(std::io::SeekFrom::Start(offset))
                .await
                .map_err(|e| format!("Failed to seek file '{requested_path}': {e}"))?;
        }
        file.take(count)
            .read_to_end(&mut bytes)
            .await
            .map_err(|e| format!("Failed to read file chunk '{requested_path}': {e}"))?;
    }
    let after = tokio::fs::metadata(resolved_path)
        .await
        .map_err(|e| format!("Failed to verify file '{requested_path}' after read: {e}"))?;
    let after_revision = local_file_revision(&after);
    if after_revision != revision {
        return Err(format!(
            "FILE_CHANGED: File '{requested_path}' changed during transfer; retry"
        ));
    }
    if bytes.len() as u64 != count {
        return Err(format!(
            "File chunk was truncated for '{requested_path}' (expected {count} bytes, read {})",
            bytes.len()
        ));
    }
    let chunk_size = bytes.len() as u64;
    Ok(ReadFileChunkResult {
        path: requested_path.to_string(),
        offset,
        chunk_size,
        total_size,
        revision,
        content_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
        eof: offset.saturating_add(chunk_size) >= total_size,
    })
}

/// Reads a bounded byte range from an explicit remote SSH connection.
pub async fn read_remote_chunk(
    fs: &RemoteFileService,
    connection_id: &str,
    path: &str,
    offset: u64,
    limit: u64,
    expected_revision: Option<&str>,
) -> Result<ReadFileChunkResult, String> {
    use base64::Engine as _;

    if limit == 0 {
        return Err("Chunk limit must be greater than zero".into());
    }
    let entry = fs
        .stat(connection_id, path)
        .await
        .map_err(|e| format!("Failed to stat remote file '{path}': {e}"))?
        .ok_or_else(|| format!("Remote file does not exist: {path}"))?;
    if entry.is_dir {
        return Err(format!("Cannot read remote directory '{path}' as a file"));
    }
    let total_size = entry.size.unwrap_or(0);
    let revision = format!("{total_size}:{}", entry.modified.unwrap_or(0));
    if let Some(expected) = expected_revision.filter(|value| !value.trim().is_empty()) {
        if expected != revision {
            return Err(format!(
                "FILE_CHANGED: Remote file '{path}' changed during transfer (expected revision {expected}, got {revision}); retry"
            ));
        }
    }
    if offset > total_size {
        return Err(format!(
            "Chunk offset ({offset}) exceeds remote file size ({total_size})"
        ));
    }
    let count = limit
        .min(MAX_READ_FILE_CHUNK_BYTES)
        .min(total_size - offset);
    let bytes = if count > 0 {
        fs.read_file_range(connection_id, path, offset, count)
            .await
            .map_err(|e| format!("Failed to read remote file chunk '{path}': {e}"))?
    } else {
        Vec::new()
    };
    let after = fs
        .stat(connection_id, path)
        .await
        .map_err(|e| format!("Failed to verify remote file '{path}' after read: {e}"))?
        .ok_or_else(|| format!("Remote file disappeared during transfer: {path}"))?;
    let after_revision = format!(
        "{}:{}",
        after.size.unwrap_or(0),
        after.modified.unwrap_or(0)
    );
    if after_revision != revision {
        return Err(format!(
            "FILE_CHANGED: Remote file '{path}' changed during transfer; retry"
        ));
    }
    if bytes.len() as u64 != count {
        return Err(format!(
            "Remote file chunk was truncated for '{path}' (expected {count} bytes, read {})",
            bytes.len()
        ));
    }
    let chunk_size = bytes.len() as u64;
    Ok(ReadFileChunkResult {
        path: path.to_string(),
        offset,
        chunk_size,
        total_size,
        revision,
        content_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
        eof: offset.saturating_add(chunk_size) >= total_size,
    })
}

/// Reads a bounded byte range from either a local path or a remote SSH path.
pub async fn read_chunk(
    _service: &FileSystemService,
    path: &str,
    offset: u64,
    limit: u64,
    expected_revision: Option<&str>,
    hint: Option<&str>,
) -> Result<ReadFileChunkResult, String> {
    if let Some((fs, id)) = remote(path, hint).await? {
        return read_remote_chunk(&fs, &id, path, offset, limit, expected_revision).await;
    }
    read_local_chunk(
        path,
        std::path::Path::new(path),
        offset,
        limit,
        expected_revision,
    )
    .await
}

/// Serialize optimistic writes by target/path. As in Happy's writeFile handler,
/// expected_hash is checked on the runtime, never by a controller-side read.
/// Empty hash means create-only; absent hash preserves ordinary runtime writes.
/// External editors are not participants in this in-process critical section.
async fn write_guard(key: String) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    openbitfun_services_core::file_write_lock::write_guard(key)
}

pub async fn write_text(
    service: &FileSystemService,
    path: &str,
    content: &str,
    hint: Option<&str>,
) -> Result<(), String> {
    write_text_checked(service, path, content, hint, None).await
}

pub async fn write_text_checked(
    service: &FileSystemService,
    path: &str,
    content: &str,
    hint: Option<&str>,
    expected_hash: Option<&str>,
) -> Result<(), String> {
    write_target_checked(
        service,
        path,
        content,
        remote(path, hint).await?,
        expected_hash,
    )
    .await
}

/// A desktop path resolver has already established that this is host-local.
pub async fn write_local_text_checked(
    service: &FileSystemService,
    path: &str,
    content: &str,
    expected_hash: Option<&str>,
) -> Result<(), String> {
    write_target_checked(service, path, content, None, expected_hash).await
}

async fn write_target_checked(
    service: &FileSystemService,
    path: &str,
    content: &str,
    target: Option<(RemoteFileService, String)>,
    expected_hash: Option<&str>,
) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    let lock_path = if target.is_none() {
        match tokio::fs::canonicalize(path).await {
            Ok(path) => path.to_string_lossy().into_owned(),
            Err(_) => {
                let value = std::path::Path::new(path);
                match (value.parent(), value.file_name()) {
                    (Some(parent), Some(name)) => tokio::fs::canonicalize(parent)
                        .await
                        .map(|parent| parent.join(name).to_string_lossy().into_owned())
                        .unwrap_or_else(|_| path.to_string()),
                    _ => path.to_string(),
                }
            }
        }
    } else {
        path.to_string()
    };
    let key = format!(
        "{}\0{}",
        target
            .as_ref()
            .map(|(_, id)| id.as_str())
            .unwrap_or("local"),
        lock_path
    );
    let lock = write_guard(key).await;
    let _guard = lock.lock().await;
    if let Some(expected) = expected_hash {
        let exists = if let Some((fs, id)) = &target {
            fs.exists(id, path).await.map_err(|e| e.to_string())?
        } else {
            service.exists(path).await
        };
        if expected.is_empty() {
            if exists {
                return Err(
                    "FILE_CONFLICT: File already exists; refresh before replacing it".into(),
                );
            }
        } else {
            if !exists {
                return Err("FILE_CONFLICT: File was removed after it was read".into());
            }
            let bytes = if let Some((fs, id)) = &target {
                fs.read_file(id, path).await.map_err(|e| e.to_string())?
            } else {
                service
                    .read_file_bytes(path)
                    .await
                    .map_err(|e| e.to_string())?
            };
            if format!("{:x}", Sha256::digest(&bytes)) != expected {
                return Err(
                    "FILE_CONFLICT: File changed after it was read; refresh before saving".into(),
                );
            }
        }
    }
    if let Some((fs, id)) = target {
        fs.write_workspace_file(&id, path, content.as_bytes())
            .await
            .map_err(|e| e.to_string())
    } else {
        service
            .write_file_with_options(
                path,
                content,
                openbitfun_services_core::filesystem::FileOperationOptions {
                    // Interactive saves do not request retained sibling backups.
                    // Explicit backup operations retain their own policy.
                    backup_on_overwrite: false,
                    ..Default::default()
                },
            )
            .await
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}

pub async fn rename(
    service: &FileSystemService,
    from: &str,
    to: &str,
    hint: Option<&str>,
) -> Result<(), String> {
    let source = remote(from, hint).await?;
    let destination = remote(to, hint).await?;
    match (source, destination) {
        (Some((fs, id)), Some((_, target))) if id == target => {
            fs.rename(&id, from, to).await.map_err(|e| e.to_string())
        }
        (None, None) => service.move_file(from, to).await.map_err(|e| e.to_string()),
        _ => Err("Rename cannot cross filesystem connections".into()),
    }
}

pub async fn remove(
    service: &FileSystemService,
    path: &str,
    directory: bool,
    recursive: bool,
    hint: Option<&str>,
) -> Result<(), String> {
    if let Some((fs, id)) = remote(path, hint).await? {
        return if !directory {
            fs.remove_file(&id, path).await
        } else if recursive {
            fs.remove_dir_all(&id, path).await
        } else {
            fs.remove_dir(&id, path).await
        }
        .map_err(|e| e.to_string());
    }
    if directory {
        service.delete_directory(path, recursive).await
    } else {
        service.delete_file(path).await
    }
    .map_err(|e| e.to_string())
}

pub async fn create_directory(
    service: &FileSystemService,
    path: &str,
    hint: Option<&str>,
) -> Result<(), String> {
    if let Some((fs, id)) = remote(path, hint).await? {
        return fs
            .create_dir_all(&id, path)
            .await
            .map_err(|e| e.to_string());
    }
    service
        .create_directory(path)
        .await
        .map_err(|e| e.to_string())
}

pub async fn exists(
    service: &FileSystemService,
    path: &str,
    hint: Option<&str>,
) -> Result<bool, String> {
    if let Some((fs, id)) = remote(path, hint).await? {
        return fs.exists(&id, path).await.map_err(|e| e.to_string());
    }
    Ok(service.exists(path).await)
}

/// Create an empty file, mirroring the desktop `create_file` semantics
/// (truncating an existing path) on either side of a filesystem connection.
pub async fn create_empty_file(
    service: &FileSystemService,
    path: &str,
    hint: Option<&str>,
) -> Result<(), String> {
    if let Some((fs, id)) = remote(path, hint).await? {
        return fs
            .write_file(&id, path, b"")
            .await
            .map_err(|e| format!("Failed to create remote file: {e}"));
    }
    service
        .write_file_with_options(
            path,
            "",
            crate::infrastructure::FileOperationOptions::default(),
        )
        .await
        .map(|_| ())
        .map_err(|e| format!("Failed to create file: {e}"))
}

/// File metadata as a file explorer or editor reads it.
///
/// One shape for both sides of a filesystem connection, so a host without a
/// graphical filesystem resolver still answers the same fields.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathMetadata {
    pub path: String,
    pub modified: u64,
    pub size: u64,
    pub is_file: bool,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub is_remote: bool,
}

pub async fn metadata(
    _service: &FileSystemService,
    path: &str,
    hint: Option<&str>,
) -> Result<PathMetadata, String> {
    if let Some((fs, id)) = remote(path, hint).await? {
        let entry = fs
            .stat(&id, path)
            .await
            .map_err(|e| format!("Failed to stat remote file: {e}"))?;
        let (is_file, is_dir, is_symlink, size, modified) = match entry {
            Some(entry) => (
                entry.is_file,
                entry.is_dir,
                entry.is_symlink,
                entry.size.unwrap_or(0),
                entry.modified.unwrap_or(0),
            ),
            None => (false, false, false, 0, 0),
        };
        return Ok(PathMetadata {
            path: path.to_string(),
            modified,
            size,
            is_file,
            is_dir,
            is_symlink,
            is_remote: true,
        });
    }

    let path_ref = std::path::Path::new(path);
    let link_metadata = std::fs::symlink_metadata(path_ref)
        .map_err(|e| format!("Failed to inspect local file type '{path}': {e}"))?;
    let metadata = std::fs::metadata(path_ref)
        .map_err(|e| format!("Failed to stat local file '{path}': {e}"))?;

    // Not collapsible: on Windows a junction/reparse point is not reported as a
    // symlink by `file_type()`, so the extra attribute check is load-bearing.
    #[allow(clippy::needless_bool)]
    let is_symlink = if link_metadata.file_type().is_symlink() {
        true
    } else {
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
            link_metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        }
        #[cfg(not(windows))]
        {
            false
        }
    };

    let modified = metadata
        .modified()
        .unwrap_or(std::time::SystemTime::UNIX_EPOCH)
        .duration_since(std::time::SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;

    Ok(PathMetadata {
        path: path.to_string(),
        modified,
        size: metadata.len(),
        is_file: metadata.is_file(),
        is_dir: metadata.is_dir(),
        is_symlink,
        is_remote: false,
    })
}

/// Editor external-sync hash plus whether the bytes came from a remote
/// connection, matching the desktop `get_file_editor_sync_hash` contract.
pub async fn editor_sync_hash(
    service: &FileSystemService,
    path: &str,
    hint: Option<&str>,
) -> Result<(String, bool), String> {
    if let Some((fs, id)) = remote(path, hint).await? {
        let bytes = fs
            .read_file(&id, path)
            .await
            .map_err(|e| format!("Failed to read remote file: {e}"))?;
        return Ok((service.editor_sync_sha256_hex_from_raw_bytes(&bytes), true));
    }
    let hash = service
        .editor_sync_content_sha256_hex(path)
        .await
        .map_err(|e| e.to_string())?;
    Ok((hash, false))
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn explicit_file_scope_retains_registered_provider_and_rejects_invalid_paths() {
        let manager = crate::service::remote_ssh::workspace_state::init_remote_workspace_manager();
        let root = format!("/routing-test-{}", uuid::Uuid::new_v4());
        manager
            .register_remote_workspace(
                root.clone(),
                "file-scope-test".into(),
                "Fixture".into(),
                "host".into(),
            )
            .await;
        assert_eq!(
            super::resolve_explicit_path_connection(&format!("{root}/file"), "file-scope-test")
                .await
                .unwrap(),
            "file-scope-test"
        );
        for path in ["relative/file", "C:\\file", "/invalid\0file"] {
            assert!(
                super::resolve_explicit_path_connection(path, "file-scope-test")
                    .await
                    .is_err()
            );
        }
        manager
            .unregister_remote_workspace("file-scope-test", &root)
            .await;
    }

    #[tokio::test]
    async fn local_create_metadata_and_sync_hash_answer_the_desktop_shape() {
        let temp = tempfile::tempdir().unwrap();
        let service = super::FileSystemService::default();
        let path = temp
            .path()
            .join("created.txt")
            .to_string_lossy()
            .to_string();
        std::fs::write(&path, "stale bytes").unwrap();
        // Desktop `create_file` truncates an existing path.
        super::create_empty_file(&service, &path, Some(""))
            .await
            .unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "");

        let file = super::metadata(&service, &path, Some("")).await.unwrap();
        assert!(file.is_file && !file.is_dir && !file.is_remote);
        assert_eq!(file.size, 0);
        let value = serde_json::to_value(&file).unwrap();
        for field in [
            "path",
            "modified",
            "size",
            "isFile",
            "isDir",
            "isSymlink",
            "isRemote",
        ] {
            assert!(value.get(field).is_some(), "missing {field}");
        }
        let directory = temp.path().to_string_lossy().to_string();
        let directory = super::metadata(&service, &directory, Some(""))
            .await
            .unwrap();
        assert!(directory.is_dir && !directory.is_file);
        assert!(
            super::metadata(&service, &format!("{path}.missing"), Some(""))
                .await
                .is_err()
        );

        std::fs::write(&path, "synced").unwrap();
        let (hash, is_remote) = super::editor_sync_hash(&service, &path, Some(""))
            .await
            .unwrap();
        assert!(!is_remote);
        assert_eq!(
            hash,
            service.editor_sync_content_sha256_hex(&path).await.unwrap()
        );
    }

    #[tokio::test]
    async fn explicit_local_scope_bypasses_same_path_remote_routing() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().to_string_lossy().to_string();
        std::fs::write(temp.path().join("local.txt"), "local bytes").unwrap();
        let manager = crate::service::remote_ssh::workspace_state::init_remote_workspace_manager();
        manager
            .register_remote_workspace(
                root.clone(),
                "path-ops-shadow".into(),
                "Other provider".into(),
                "test-host".into(),
            )
            .await;
        let service = super::FileSystemService::default();
        let path = format!("{root}/local.txt");
        assert_eq!(
            super::read_text(&service, &path, Some("")).await.unwrap(),
            "local bytes"
        );
        super::write_text_checked(&service, &path, "updated local", Some(""), None)
            .await
            .unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "updated local");
        manager
            .unregister_remote_workspace("path-ops-shadow", &root)
            .await;
    }

    use super::*;

    #[tokio::test]
    async fn interactive_saves_and_conflicts_do_not_leave_sibling_backups() {
        use sha2::{Digest, Sha256};
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("edited.txt");
        let path = path.to_str().unwrap();
        let service = FileSystemService::default();
        write_text_checked(&service, path, "first", None, Some(""))
            .await
            .unwrap();
        let first_hash = format!("{:x}", Sha256::digest(b"first"));
        write_text_checked(&service, path, "second", None, Some(&first_hash))
            .await
            .unwrap();
        let error = write_text_checked(&service, path, "stale", None, Some(&first_hash))
            .await
            .unwrap_err();
        assert!(error.contains("FILE_CONFLICT"));
        assert_eq!(tokio::fs::read_to_string(path).await.unwrap(), "second");
        write_local_text_checked(&service, path, "third", None)
            .await
            .unwrap();
        write_text_checked(&service, path, "fourth", None, None)
            .await
            .unwrap();
        let entries: Vec<_> = std::fs::read_dir(root.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(entries, vec![std::ffi::OsString::from("edited.txt")]);
    }

    #[tokio::test]
    async fn optimistic_writes_reject_stale_and_create_collisions() {
        use sha2::{Digest, Sha256};
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("revision.txt");
        let path = path.to_str().unwrap();
        let service = FileSystemService::default();
        write_local_text_checked(&service, path, "initial", Some(""))
            .await
            .unwrap();
        assert!(
            write_local_text_checked(&service, path, "overwrite", Some(""))
                .await
                .is_err()
        );
        let hash = format!("{:x}", Sha256::digest(b"initial"));
        let (first, second) = tokio::join!(
            write_local_text_checked(&service, path, "first", Some(&hash)),
            write_local_text_checked(&service, path, "second", Some(&hash))
        );
        assert_ne!(first.is_ok(), second.is_ok());
        assert!(
            write_local_text_checked(&service, path, "stale", Some(&hash))
                .await
                .is_err()
        );
        assert_ne!(read_text(&service, path, None).await.unwrap(), "stale");
    }

    #[tokio::test]
    async fn explicit_missing_remote_never_reads_or_mutates_local_twin() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("twin.txt");
        tokio::fs::write(&path, "local-secret").await.unwrap();
        let path = path.to_str().unwrap();
        let service = FileSystemService::default();
        let hint = Some("unavailable-filesystem-test-connection");
        assert!(read_text(&service, path, hint).await.is_err());
        assert!(write_text(&service, path, "changed", hint).await.is_err());
        assert!(remove(&service, path, false, false, hint).await.is_err());
        assert!(exists(&service, path, hint).await.is_err());
        assert_eq!(
            tokio::fs::read_to_string(path).await.unwrap(),
            "local-secret"
        );
    }

    #[tokio::test]
    async fn local_file_management_round_trip_and_nonrecursive_delete() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("managed");
        let first = directory.join("first.txt");
        let second = directory.join("second.txt");
        let service = FileSystemService::default();
        create_directory(&service, directory.to_str().unwrap(), None)
            .await
            .unwrap();
        write_text(&service, first.to_str().unwrap(), "hello 世界", None)
            .await
            .unwrap();
        rename(
            &service,
            first.to_str().unwrap(),
            second.to_str().unwrap(),
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            read_text(&service, second.to_str().unwrap(), None)
                .await
                .unwrap(),
            "hello 世界"
        );
        assert!(
            remove(&service, directory.to_str().unwrap(), true, false, None)
                .await
                .is_err()
        );
        remove(&service, second.to_str().unwrap(), false, false, None)
            .await
            .unwrap();
        remove(&service, directory.to_str().unwrap(), true, false, None)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn read_local_chunk_streams_ranges_enforces_revision_and_rejects_directories() {
        use base64::Engine as _;

        let root = tempfile::tempdir().unwrap();
        let file_path = root.path().join("payload.bin");
        let payload: Vec<u8> = (0..10_000u32).map(|i| (i % 251) as u8).collect();
        tokio::fs::write(&file_path, &payload).await.unwrap();
        let path_str = file_path.to_str().unwrap();

        let mut assembled = Vec::new();
        let mut offset = 0u64;
        let mut revision: Option<String> = None;
        let mut chunks = 0usize;
        loop {
            let chunk =
                super::read_local_chunk(path_str, &file_path, offset, 3000, revision.as_deref())
                    .await
                    .unwrap();
            assert_eq!(chunk.total_size, payload.len() as u64);
            assert_eq!(chunk.offset, offset);
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(&chunk.content_base64)
                .unwrap();
            assert_eq!(bytes.len() as u64, chunk.chunk_size);
            assembled.extend_from_slice(&bytes);
            offset += chunk.chunk_size;
            revision.get_or_insert(chunk.revision);
            chunks += 1;
            if chunk.eof {
                break;
            }
        }
        assert_eq!(chunks, 4);
        assert_eq!(assembled, payload);

        // Stale revision is rejected cleanly.
        let mismatch = super::read_local_chunk(path_str, &file_path, 0, 1024, Some("0:0"))
            .await
            .unwrap_err();
        assert!(mismatch.contains("FILE_CHANGED"), "{mismatch}");

        // Out-of-bounds offset and zero limit are rejected.
        assert!(
            super::read_local_chunk(path_str, &file_path, payload.len() as u64 + 1, 64, None)
                .await
                .is_err()
        );
        assert!(super::read_local_chunk(path_str, &file_path, 0, 0, None)
            .await
            .is_err());

        // Directories are rejected.
        assert!(
            super::read_local_chunk(root.path().to_str().unwrap(), root.path(), 0, 64, None)
                .await
                .is_err()
        );

        // Empty files return a single EOF chunk cleanly.
        let empty = root.path().join("empty.bin");
        tokio::fs::write(&empty, b"").await.unwrap();
        let chunk = super::read_local_chunk(empty.to_str().unwrap(), &empty, 0, 1024, None)
            .await
            .unwrap();
        assert_eq!(chunk.total_size, 0);
        assert_eq!(chunk.chunk_size, 0);
        assert!(chunk.eof);
        assert!(chunk.content_base64.is_empty());
    }
}

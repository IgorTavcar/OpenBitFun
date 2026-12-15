//! Streaming file and directory transfers on the executing host.
use super::RemoteFileService;
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

pub type ProgressSink<'a> = dyn Fn(&str, &serde_json::Value) + Send + Sync + 'a;

/// Bytes read or written per transfer step. Matches the chunk the remote file
/// service uses, so one progress step is one protocol round trip.
pub const TRANSFER_CHUNK_BYTES: usize = 256 * 1024;

/// Progress events are throttled to one per interval, plus the terminal event.
const TRANSFER_PROGRESS_INTERVAL_MS: u128 = 100;

/// Cancellation and cooperative abort share one message so a user-initiated
/// stop is recognizable on every transfer path.
pub const TRANSFER_CANCELLED: &str = "Transfer cancelled";

/// Cancellation registry shared with the `cancel_transfer` command.
pub type TransferRegistry = Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>;

/// One in-flight transfer's cancellation slot.
///
/// The entry is removed on every exit path — including `?` early returns and
/// panics — so a failed or rejected transfer cannot leave a stale flag behind
/// that would abort a later transfer reusing the same id.
pub struct ActiveTransfer {
    registry: TransferRegistry,
    transfer_id: String,
    cancel_flag: Arc<AtomicBool>,
}

impl ActiveTransfer {
    pub fn register(registry: &TransferRegistry, transfer_id: &str) -> Result<Self, String> {
        let cancel_flag = Arc::new(AtomicBool::new(false));
        registry
            .lock()
            .map_err(|error| error.to_string())?
            .insert(transfer_id.to_string(), cancel_flag.clone());
        Ok(Self {
            registry: registry.clone(),
            transfer_id: transfer_id.to_string(),
            cancel_flag,
        })
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancel_flag.load(Ordering::Relaxed)
    }
}

impl Drop for ActiveTransfer {
    fn drop(&mut self) {
        let Ok(mut registry) = self.registry.lock() else {
            return;
        };
        // A reused id may already belong to a newer transfer; only this
        // transfer's own flag may be removed.
        if registry
            .get(&self.transfer_id)
            .is_some_and(|flag| Arc::ptr_eq(flag, &self.cancel_flag))
        {
            registry.remove(&self.transfer_id);
        }
    }
}

/// Emit a throttled progress event; `terminal` always emits.
pub fn emit_transfer_progress(
    progress: &ProgressSink<'_>,
    event: &str,
    payload: impl Serialize + Clone,
    last_emit: &mut Instant,
    terminal: bool,
) {
    let now = Instant::now();
    if !terminal && now.duration_since(*last_emit).as_millis() < TRANSFER_PROGRESS_INTERVAL_MS {
        return;
    }
    *last_emit = now;
    if let Ok(value) = serde_json::to_value(payload) {
        progress(event, &value);
    }
}

pub fn emit_download_progress(
    progress: &ProgressSink<'_>,
    transfer_id: &str,
    downloaded: u64,
    total: u64,
    last_emit: &mut Instant,
    terminal: bool,
) {
    emit_transfer_progress(
        progress,
        "download_progress",
        DownloadProgressPayload {
            transfer_id: transfer_id.to_string(),
            downloaded,
            total,
        },
        last_emit,
        terminal,
    );
}

/// Local staging for a streamed remote download.
///
/// Bytes land in a private temporary file beside the destination and replace it
/// only after the transfer completed, so a cancelled or failed download never
/// truncates an existing local file.
struct LocalDownloadStaging {
    file: tokio::fs::File,
    temp_path: tempfile::TempPath,
    destination: PathBuf,
}

impl LocalDownloadStaging {
    async fn begin(destination: &Path) -> Result<Self, String> {
        let parent = destination
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        tokio::fs::create_dir_all(parent).await.map_err(|error| {
            format!(
                "Failed to prepare local download directory '{}': {}",
                parent.display(),
                error
            )
        })?;
        let (file, temp_path) = tempfile::Builder::new()
            .prefix(".openbitfun-download-")
            .tempfile_in(parent)
            .map_err(|error| {
                format!(
                    "Failed to stage local download beside '{}': {}",
                    destination.display(),
                    error
                )
            })?
            .into_parts();
        Ok(Self {
            file: tokio::fs::File::from_std(file),
            temp_path,
            destination: destination.to_path_buf(),
        })
    }

    async fn write(&mut self, chunk: &[u8]) -> Result<(), String> {
        use tokio::io::AsyncWriteExt;
        self.file.write_all(chunk).await.map_err(|error| {
            format!(
                "Failed to write local download '{}': {}",
                self.destination.display(),
                error
            )
        })
    }

    async fn publish(self) -> Result<(), String> {
        let Self {
            file,
            temp_path,
            destination,
        } = self;
        file.sync_all().await.map_err(|error| {
            format!(
                "Failed to flush local download '{}': {}",
                destination.display(),
                error
            )
        })?;
        drop(file);
        let failure_path = destination.clone();
        tokio::task::spawn_blocking(move || temp_path.persist(&destination))
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| {
                format!(
                    "Failed to publish local download '{}': {}",
                    failure_path.display(),
                    error
                )
            })
    }
}

/// Stream one remote file into a staged local file and publish it.
///
/// `on_progress` receives the bytes read for this file after every chunk; the
/// caller owns throttling and the cumulative total it reports to the frontend.
/// The remote reader bounds every protocol request, so a cancelled transfer
/// stops at the next chunk boundary instead of waiting for the whole file.
async fn download_remote_file_to_local(
    remote_fs: &RemoteFileService,
    connection_id: &str,
    remote_path: &str,
    destination: &Path,
    transfer: &ActiveTransfer,
    on_progress: &mut impl FnMut(u64),
) -> Result<u64, String> {
    let mut reader = remote_fs
        .open_read(connection_id, remote_path)
        .await
        .map_err(|error| format!("Failed to open remote file '{remote_path}': {error}"))?;
    let mut staging = LocalDownloadStaging::begin(destination).await?;
    let mut buffer = vec![0_u8; TRANSFER_CHUNK_BYTES];
    let mut downloaded = 0_u64;
    loop {
        if transfer.is_cancelled() {
            return Err(TRANSFER_CANCELLED.to_string());
        }
        use tokio::io::AsyncReadExt;
        let read = reader
            .read(&mut buffer)
            .await
            .map_err(|error| format!("Failed to read remote file '{remote_path}': {error}"))?;
        if read == 0 {
            break;
        }
        staging.write(&buffer[..read]).await?;
        downloaded = downloaded.saturating_add(read as u64);
        on_progress(downloaded);
    }
    // Stop can arrive during the final read (including an empty file). Do not
    // replace a destination after that stop just because the stream reached EOF.
    if transfer.is_cancelled() {
        return Err(TRANSFER_CANCELLED.to_string());
    }
    staging.publish().await?;
    Ok(downloaded)
}

/// Remote file size used only to keep the reported percentage sane; the actual
/// byte count always comes from the stream.
pub async fn remote_declared_size(
    remote_fs: &RemoteFileService,
    connection_id: &str,
    remote_path: &str,
) -> u64 {
    remote_fs
        .workspace_metadata(connection_id, remote_path, true)
        .await
        .ok()
        .flatten()
        .and_then(|metadata| metadata.size)
        .unwrap_or(0)
}

/// Payload emitted via `download_progress` events during a remote download.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgressPayload {
    pub transfer_id: String,
    pub downloaded: u64,
    pub total: u64,
}

/// Read a remote file or directory and stream it to a local path.
///
/// If `remote_path` is a file, its bytes are streamed to `local_path`
/// (binary-safe) through a staged temporary file that replaces the destination
/// only after the transfer completed. If it is a directory, the directory tree
/// is recreated locally: subdirectories are created with `create_dir_all`, and
/// each file is streamed the same way.
///
/// Emits `download_progress` events with `{ transferId, downloaded, total }`
/// (bytes) during the read so the frontend can render a determinate progress
/// bar with speed display. The `transfer_id` lets the frontend distinguish
/// concurrent downloads and cancel individual transfers. Events are throttled
/// to at most one per 100 ms (plus a guaranteed final event) to avoid flooding
/// the event stream.
pub async fn remote_download_to_local_path(
    progress: &ProgressSink<'_>,
    registry: &TransferRegistry,
    remote_fs: &RemoteFileService,
    connection_id: String,
    remote_path: String,
    local_path: String,
    transfer_id: String,
) -> Result<(), String> {
    let transfer = ActiveTransfer::register(registry, &transfer_id)?;
    let mut last_emit = Instant::now();

    // Check if the remote path is a directory.
    let is_dir = remote_fs
        .is_dir(&connection_id, &remote_path)
        .await
        .map_err(|e| e.to_string())?;

    if is_dir {
        return download_directory_from_remote(
            progress,
            remote_fs,
            &connection_id,
            &remote_path,
            &local_path,
            &transfer_id,
            &transfer,
            &mut last_emit,
        )
        .await;
    }

    let declared_total = remote_declared_size(remote_fs, &connection_id, &remote_path).await;
    let downloaded = download_remote_file_to_local(
        remote_fs,
        &connection_id,
        &remote_path,
        Path::new(&local_path),
        &transfer,
        &mut |downloaded| {
            // A file that grew while it was being read must not report over 100%.
            emit_download_progress(
                progress,
                &transfer_id,
                downloaded,
                declared_total.max(downloaded),
                &mut last_emit,
                false,
            );
        },
    )
    .await?;
    emit_download_progress(
        progress,
        &transfer_id,
        downloaded,
        declared_total.max(downloaded),
        &mut last_emit,
        true,
    );
    Ok(())
}

fn validate_remote_name_for_local_download(name: &str) -> Result<(), String> {
    if name.is_empty() || matches!(name, "." | "..") || name.contains('/') || name.contains('\0') {
        return Err(format!(
            "Remote entry name cannot be represented as a local path component: {:?}",
            name
        ));
    }
    #[cfg(windows)]
    {
        if name.chars().any(|character| {
            matches!(character, '<' | '>' | '"' | ':' | '\\' | '|' | '?' | '*')
                || character.is_control()
        }) || name.ends_with('.')
            || name.ends_with(' ')
        {
            return Err(format!(
                "Remote entry name is not supported by Windows filesystems: {:?}",
                name
            ));
        }
        let stem = name
            .split('.')
            .next()
            .unwrap_or_default()
            .to_ascii_uppercase();
        if matches!(
            stem.as_str(),
            "CON"
                | "PRN"
                | "AUX"
                | "NUL"
                | "COM1"
                | "COM2"
                | "COM3"
                | "COM4"
                | "COM5"
                | "COM6"
                | "COM7"
                | "COM8"
                | "COM9"
                | "LPT1"
                | "LPT2"
                | "LPT3"
                | "LPT4"
                | "LPT5"
                | "LPT6"
                | "LPT7"
                | "LPT8"
                | "LPT9"
        ) {
            return Err(format!(
                "Remote entry name is reserved by Windows: {:?}",
                name
            ));
        }
    }
    Ok(())
}

fn local_download_name_key(name: &str) -> String {
    #[cfg(any(windows, target_os = "macos"))]
    {
        name.trim_end_matches(['.', ' ']).to_lowercase()
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        name.to_string()
    }
}

/// Recursively download a remote directory to a local path.
///
/// Pre-scans the remote tree to determine total file size, then walks the tree
/// and streams each file through a staged local file. Emits cumulative
/// `download_progress` events so the frontend can show overall directory
/// download progress.
#[allow(clippy::too_many_arguments)]
async fn download_directory_from_remote(
    progress: &ProgressSink<'_>,
    remote_fs: &RemoteFileService,
    connection_id: &str,
    remote_dir: &str,
    local_dir: &str,
    transfer_id: &str,
    transfer: &ActiveTransfer,
    last_emit: &mut Instant,
) -> Result<(), String> {
    // Create the top-level local directory.
    let local_dir_path = PathBuf::from(local_dir);
    tokio::task::spawn_blocking(move || {
        std::fs::create_dir_all(&local_dir_path).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;

    // Pre-scan the remote directory to determine total bytes for progress reporting.
    let mut total_bytes: u64 = 0;
    let mut scan_stack = vec![remote_dir.to_string()];
    while let Some(current) = scan_stack.pop() {
        if transfer.is_cancelled() {
            return Err(TRANSFER_CANCELLED.to_string());
        }
        let entries = remote_fs
            .read_dir(connection_id, &current)
            .await
            .map_err(|e| e.to_string())?;
        for entry in entries {
            if transfer.is_cancelled() {
                return Err(TRANSFER_CANCELLED.to_string());
            }
            validate_remote_name_for_local_download(&entry.name)?;
            if entry.is_symlink {
                return Err(format!(
                    "Symbolic links are not supported in directory downloads: '{}'",
                    entry.path
                ));
            }
            if entry.is_dir {
                scan_stack.push(entry.path);
            } else if let Some(size) = entry.size {
                total_bytes += size;
            }
        }
    }

    let mut downloaded: u64 = 0;

    // Walk the remote directory tree.
    let mut stack: Vec<(String, PathBuf)> =
        vec![(remote_dir.to_string(), PathBuf::from(local_dir))];

    while let Some((remote_current, local_current)) = stack.pop() {
        if transfer.is_cancelled() {
            return Err(TRANSFER_CANCELLED.to_string());
        }

        let entries = remote_fs
            .read_dir(connection_id, &remote_current)
            .await
            .map_err(|e| e.to_string())?;
        let mut local_name_keys = std::collections::HashSet::new();

        for entry in entries {
            validate_remote_name_for_local_download(&entry.name)?;
            if entry.is_symlink {
                return Err(format!(
                    "Symbolic links are not supported in directory downloads: '{}'",
                    entry.path
                ));
            }
            if !local_name_keys.insert(local_download_name_key(&entry.name)) {
                return Err(format!(
                    "Remote directory contains names that collide on the local filesystem: {:?}",
                    entry.name
                ));
            }
            let remote_child = entry.path;
            let local_child = local_current.join(&entry.name);

            if entry.is_dir {
                tokio::task::spawn_blocking({
                    let local_child = local_child.clone();
                    move || std::fs::create_dir_all(&local_child).map_err(|e| e.to_string())
                })
                .await
                .map_err(|e| e.to_string())??;
                stack.push((remote_child, local_child));
            } else {
                let base_downloaded = downloaded;
                let file_size = download_remote_file_to_local(
                    remote_fs,
                    connection_id,
                    &remote_child,
                    &local_child,
                    transfer,
                    &mut |file_bytes| {
                        let cumulative = base_downloaded.saturating_add(file_bytes);
                        emit_download_progress(
                            progress,
                            transfer_id,
                            cumulative,
                            total_bytes.max(cumulative),
                            last_emit,
                            false,
                        );
                    },
                )
                .await?;

                downloaded = base_downloaded.saturating_add(file_size);
                emit_download_progress(
                    progress,
                    transfer_id,
                    downloaded,
                    total_bytes.max(downloaded),
                    last_emit,
                    true,
                );
            }
        }
    }

    Ok(())
}

/// Result of uploading a local path to a remote server.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteUploadResult {
    pub was_directory: bool,
}

/// Payload emitted via `upload_progress` events during a remote upload.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadProgressPayload {
    pub transfer_id: String,
    pub uploaded: u64,
    pub total: u64,
}

fn emit_upload_progress(
    progress: &ProgressSink<'_>,
    transfer_id: &str,
    uploaded: u64,
    total: u64,
    last_emit: &mut Instant,
    terminal: bool,
) {
    emit_transfer_progress(
        progress,
        "upload_progress",
        UploadProgressPayload {
            transfer_id: transfer_id.to_string(),
            uploaded,
            total,
        },
        last_emit,
        terminal,
    );
}

/// Recursively scan a local directory and return the total size of all
/// regular files in bytes. Used for pre-scanning before directory upload
/// so that overall progress can be reported.
fn scan_directory_total_size(dir: &std::path::Path) -> Result<u64, String> {
    let mut total: u64 = 0;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(current) = stack.pop() {
        let entries = std::fs::read_dir(&current).map_err(|error| {
            format!(
                "Failed to scan local upload directory '{}': {}",
                current.display(),
                error
            )
        })?;
        for entry in entries {
            let entry = entry.map_err(|error| error.to_string())?;
            let path = entry.path();
            let file_type = entry.file_type().map_err(|error| error.to_string())?;
            if file_type.is_symlink() {
                return Err(format!(
                    "Symbolic links are not supported in directory uploads: '{}'",
                    path.display()
                ));
            }
            if file_type.is_dir() {
                stack.push(path);
            } else if file_type.is_file() {
                total = total
                    .saturating_add(entry.metadata().map_err(|error| error.to_string())?.len());
            } else {
                return Err(format!(
                    "Unsupported local entry type in directory upload: '{}'",
                    path.display()
                ));
            }
        }
    }
    Ok(total)
}

/// Upload a local file or directory tree to a remote path.
///
/// If `local_path` is a file, its bytes are streamed to `remote_path` without
/// buffering the file in memory. If it is a directory, the directory tree is
/// recreated on the remote side: subdirectories are created with
/// `create_dir_all`, and each file is streamed the same way.
///
/// An upload stages its bytes on the remote side and publishes them only after
/// the transfer completed, so a cancelled or failed upload never truncates a
/// valid destination with partial content.
///
/// Emits `upload_progress` events with `{ transferId, uploaded, total }`
/// (bytes) during the write so the frontend can render a determinate progress
/// bar with speed display. The `transfer_id` lets the frontend distinguish
/// concurrent uploads and cancel individual transfers. Events are throttled to
/// at most one per 100 ms (plus a guaranteed final event).
pub async fn remote_upload_from_local_path(
    progress: &ProgressSink<'_>,
    registry: &TransferRegistry,
    remote_fs: &RemoteFileService,
    connection_id: String,
    local_path: String,
    remote_path: String,
    transfer_id: String,
) -> Result<RemoteUploadResult, String> {
    let transfer = ActiveTransfer::register(registry, &transfer_id)?;
    let local_path = std::path::Path::new(&local_path);
    let local_metadata = std::fs::symlink_metadata(local_path).map_err(|error| {
        format!(
            "Failed to inspect local upload path '{}': {}",
            local_path.display(),
            error
        )
    })?;
    if local_metadata.file_type().is_symlink() {
        return Err(format!(
            "Symbolic links are not supported for upload: '{}'",
            local_path.display()
        ));
    }
    if !local_metadata.is_dir() && !local_metadata.is_file() {
        return Err(format!(
            "Unsupported local upload path type: '{}'",
            local_path.display()
        ));
    }

    // A directory needs to be walked locally and recreated on the remote side.
    if local_path.is_dir() {
        upload_directory_to_remote(
            progress,
            remote_fs,
            &connection_id,
            local_path,
            &remote_path,
            &transfer_id,
            &transfer,
        )
        .await?;
        return Ok(RemoteUploadResult {
            was_directory: true,
        });
    }

    // Regular file: stream it to the remote without buffering it in memory.
    let mut last_emit = Instant::now();
    remote_fs
        .write_file_from_local_path_with_progress(
            &connection_id,
            &remote_path,
            local_path,
            &mut |written, total| {
                emit_upload_progress(
                    progress,
                    &transfer_id,
                    written,
                    total,
                    &mut last_emit,
                    written >= total,
                );
                !transfer.is_cancelled()
            },
        )
        .await
        .map_err(|e| e.to_string())?;

    Ok(RemoteUploadResult {
        was_directory: false,
    })
}

/// Recursively upload a local directory to a remote path.
///
/// Pre-scans the directory to determine total file size, then walks the tree
/// and uploads each file with chunked progress reporting. Emits cumulative
/// `upload_progress` events so the frontend can show overall directory upload
/// progress.
async fn upload_directory_to_remote(
    progress: &ProgressSink<'_>,
    remote_fs: &RemoteFileService,
    connection_id: &str,
    local_dir: &std::path::Path,
    remote_dir: &str,
    transfer_id: &str,
    transfer: &ActiveTransfer,
) -> Result<(), String> {
    // Create the top-level remote directory.
    remote_fs
        .create_dir_all(connection_id, remote_dir)
        .await
        .map_err(|e| e.to_string())?;

    // Pre-scan the directory to determine total bytes for progress reporting.
    let local_dir_owned = local_dir.to_path_buf();
    let total_bytes =
        tokio::task::spawn_blocking(move || scan_directory_total_size(&local_dir_owned))
            .await
            .map_err(|e| e.to_string())??;

    let mut uploaded: u64 = 0;
    let mut last_emit = Instant::now();

    // Walk the local directory tree.
    let mut stack: Vec<(std::path::PathBuf, String)> =
        vec![(local_dir.to_path_buf(), remote_dir.to_string())];

    while let Some((local_current, remote_current)) = stack.pop() {
        let entries = tokio::task::spawn_blocking(move || {
            std::fs::read_dir(&local_current)
                .map_err(|e| e.to_string())
                .and_then(|dir| {
                    dir.collect::<Result<Vec<_>, _>>()
                        .map_err(|e| e.to_string())
                })
        })
        .await
        .map_err(|e| e.to_string())??;

        for entry in entries {
            if transfer.is_cancelled() {
                return Err(TRANSFER_CANCELLED.to_string());
            }
            let entry_path = entry.path();
            let file_name = entry.file_name().into_string().map_err(|name| {
                format!(
                    "Local entry name is not valid UTF-8 and cannot be represented in a remote workspace: {:?}",
                    name
                )
            })?;
            let file_type = entry.file_type().map_err(|error| error.to_string())?;
            if file_type.is_symlink() {
                return Err(format!(
                    "Symbolic links are not supported in directory uploads: '{}'",
                    entry_path.display()
                ));
            }
            let remote_child = if remote_current.ends_with('/') {
                format!("{}{}", remote_current, file_name)
            } else {
                format!("{}/{}", remote_current, file_name)
            };

            if file_type.is_dir() {
                remote_fs
                    .create_dir_all(connection_id, &remote_child)
                    .await
                    .map_err(|e| e.to_string())?;
                stack.push((entry_path, remote_child));
            } else if file_type.is_file() {
                let base_uploaded = uploaded;
                let file_size = remote_fs
                    .write_file_from_local_path_with_progress(
                        connection_id,
                        &remote_child,
                        &entry_path,
                        &mut |written, _| {
                            let cumulative = base_uploaded.saturating_add(written);
                            emit_upload_progress(
                                progress,
                                transfer_id,
                                cumulative,
                                total_bytes.max(cumulative),
                                &mut last_emit,
                                false,
                            );
                            !transfer.is_cancelled()
                        },
                    )
                    .await
                    .map_err(|e| e.to_string())?;

                uploaded = base_uploaded.saturating_add(file_size);
                emit_upload_progress(
                    progress,
                    transfer_id,
                    uploaded,
                    total_bytes.max(uploaded),
                    &mut last_emit,
                    true,
                );
            } else {
                return Err(format!(
                    "Unsupported local entry type in directory upload: '{}'",
                    entry_path.display()
                ));
            }
        }
    }

    Ok(())
}

/// Cancel an in-progress file transfer by setting its cancellation flag.
///
/// The transfer will abort at the next chunk boundary and the original
/// download/upload command will return an error.
pub fn cancel_transfer(registry: &TransferRegistry, transfer_id: String) -> Result<(), String> {
    let map = registry.lock().map_err(|e| e.to_string())?;
    if let Some(flag) = map.get(&transfer_id) {
        flag.store(true, Ordering::Relaxed);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        local_download_name_key, validate_remote_name_for_local_download, ActiveTransfer,
        LocalDownloadStaging,
    };
    use std::sync::atomic::Ordering;
    use std::sync::{Arc, Mutex};

    #[tokio::test]
    async fn staged_local_download_publishes_only_after_it_completed() {
        let directory = tempfile::tempdir().unwrap();
        let destination = directory.path().join("existing.txt");
        tokio::fs::write(&destination, b"original").await.unwrap();

        // A staging that never publishes keeps the destination and leaves no
        // temporary behind, so a cancelled download cannot corrupt local data.
        {
            let mut staging = LocalDownloadStaging::begin(&destination).await.unwrap();
            staging.write(b"partial").await.unwrap();
        }
        assert_eq!(
            tokio::fs::read(&destination).await.unwrap(),
            b"original".to_vec()
        );
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);

        let mut staging = LocalDownloadStaging::begin(&destination).await.unwrap();
        staging.write(b"complete").await.unwrap();
        staging.publish().await.unwrap();
        assert_eq!(
            tokio::fs::read(&destination).await.unwrap(),
            b"complete".to_vec()
        );
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    #[test]
    fn active_transfer_registration_is_removed_on_every_exit_path() {
        let registry: super::TransferRegistry = Arc::new(Mutex::new(Default::default()));

        {
            let transfer = ActiveTransfer::register(&registry, "transfer-1").unwrap();
            let map = registry.lock().unwrap();
            assert!(map.contains_key("transfer-1"));
            drop(map);
            drop(transfer);
        }
        // `?` early returns and panics drop the guard the same way.
        assert!(registry.lock().unwrap().is_empty());

        let transfer = ActiveTransfer::register(&registry, "transfer-2").unwrap();
        assert!(!transfer.is_cancelled());
        let flag = {
            let map = registry.lock().unwrap();
            map.get("transfer-2").cloned().unwrap()
        };
        flag.store(true, Ordering::Relaxed);
        assert!(transfer.is_cancelled());

        // A newer transfer reusing the id keeps its own flag when an older
        // guard is dropped afterwards.
        let newer = ActiveTransfer::register(&registry, "transfer-2").unwrap();
        drop(transfer);
        assert!(!newer.is_cancelled());
        assert!(registry.lock().unwrap().contains_key("transfer-2"));
    }

    #[test]
    fn download_names_cannot_escape_the_selected_local_directory() {
        for name in ["", ".", "..", "nested/name", "nul\0name"] {
            assert!(validate_remote_name_for_local_download(name).is_err());
        }
        assert!(validate_remote_name_for_local_download("目录.txt").is_ok());
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn download_collision_keys_are_case_insensitive_on_common_local_filesystems() {
        assert_eq!(
            local_download_name_key("Readme.md"),
            local_download_name_key("README.md")
        );
    }

    #[cfg(windows)]
    #[test]
    fn download_names_reject_windows_reserved_components() {
        for name in ["CON", "nul.txt", "bad:name", "trailing."] {
            assert!(validate_remote_name_for_local_download(name).is_err());
        }
    }
}

//! Explicit file exchange uses the existing authenticated OBP session. Files
//! never enter a WebView. Both parties stream native files and agree on the
//! digest and byte count before a no-clobber publish into Downloads.
use std::collections::HashSet;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine};
use openbitfun_product_domains::remote_desktop::RemoteDesktopFileReceipt as Receipt;
use sha2::{Digest, Sha256};
use tempfile::TempPath;
use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use zip::write::SimpleFileOptions;

use crate::transfer_files::{
    check_space, collect_file_manifest, numbered_name, unique_name, validate_component,
    FileManifest, Source,
};

/// Raw bytes, divisible by three so intermediate base64 chunks have no padding.
pub(crate) const CHUNK: usize = 384 * 1024;
/// A window contains at most three individually paced 28 KiB base64 payloads.
/// Legacy single reads can still request CHUNK, but never enter this window.
pub(crate) const MAX_DATA: usize = 21 * 1024;
pub(crate) const WINDOW: usize = 3;
pub(crate) const IDLE_TIMEOUT: Duration = Duration::from_secs(15 * 60);

pub(crate) fn downloads() -> Result<PathBuf, String> {
    dirs::download_dir()
        .or_else(|| dirs::home_dir().map(|p| p.join("Downloads")))
        .ok_or_else(|| "transfer_downloads_unavailable".into())
}

fn io_error(e: std::io::Error) -> String {
    if crate::transfer_files::storage_full(&e) {
        return "clipboard_storage_full".into();
    }
    format!("transfer_io: {}", e.kind())
}

fn bundle_error(e: zip::result::ZipError) -> String {
    match e {
        zip::result::ZipError::Io(error) => io_error(error),
        _ => "transfer_bundle_failed".into(),
    }
}

pub(crate) struct Outgoing {
    pub(crate) receipt: Receipt,
    file: File,
    source: Option<Source>,
    digest: Sha256,
    previous: Option<(u64, String)>,
}

fn make_bundle(manifest: FileManifest, alive: Weak<()>) -> Result<(String, std::fs::File), String> {
    let file = tempfile::tempfile().map_err(io_error)?;
    let mut writer = zip::ZipWriter::new(file);
    let mut buf = vec![0u8; CHUNK];
    for entry in manifest.entries {
        if alive.strong_count() == 0 {
            return Err("transfer_cancelled".into());
        }
        let options = SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored)
            .large_file(entry.size >= u32::MAX as u64)
            .unix_permissions(if entry.is_dir || entry.executable {
                0o755
            } else {
                0o644
            });
        if entry.is_dir {
            writer
                .add_directory(entry.rel_path, options)
                .map_err(bundle_error)?;
            continue;
        }
        let mut source = entry.source.open_std()?;
        writer
            .start_file(entry.rel_path, options)
            .map_err(bundle_error)?;
        let mut left = entry.size;
        while left > 0 {
            if alive.strong_count() == 0 {
                return Err("transfer_cancelled".into());
            }
            let n = left.min(CHUNK as u64) as usize;
            source.read_exact(&mut buf[..n]).map_err(io_error)?;
            writer.write_all(&buf[..n]).map_err(io_error)?;
            left -= n as u64;
        }
        entry.source.verify_std(&source)?;
    }
    let mut file = writer.finish().map_err(bundle_error)?;
    file.rewind().map_err(io_error)?;
    let name = if manifest.roots.len() == 1 {
        unique_name(&format!("{}.zip", manifest.roots[0]), &mut HashSet::new())?
    } else {
        "OpenBitFun.zip".into()
    };
    Ok((name, file))
}

impl Outgoing {
    pub(crate) async fn prepare(transfer_id: String, paths: Vec<PathBuf>) -> Result<Self, String> {
        let manifest = tokio::task::spawn_blocking(move || collect_file_manifest(&paths))
            .await
            .map_err(|_| "transfer_selection_failed")??;
        Self::from_manifest(transfer_id, manifest).await
    }

    #[cfg(feature = "sandbox-viewer")]
    pub(crate) async fn prepare_selection(
        transfer_id: String,
        path: PathBuf,
        name: String,
    ) -> Result<Self, String> {
        let manifest = tokio::task::spawn_blocking(move || {
            crate::transfer_files::selection_manifest(&path, name)
        })
        .await
        .map_err(|_| "transfer_selection_failed")??;
        Self::from_manifest(transfer_id, manifest).await
    }

    async fn from_manifest(transfer_id: String, manifest: FileManifest) -> Result<Self, String> {
        let (name, file, source) = if manifest.entries.len() == 1 && !manifest.entries[0].is_dir {
            let item = manifest
                .entries
                .into_iter()
                .next()
                .ok_or("transfer_empty")?;
            (item.rel_path, item.source.open().await?, Some(item.source))
        } else {
            let size = manifest
                .entries
                .iter()
                .try_fold(0u64, |n, e| n.checked_add(e.size))
                .ok_or("transfer_too_large")?;
            check_space(&std::env::temp_dir(), size).await?;
            let alive = Arc::new(());
            let check = Arc::downgrade(&alive);
            let (name, file) = tokio::task::spawn_blocking(move || make_bundle(manifest, check))
                .await
                .map_err(|_| "transfer_bundle_failed")??;
            (name, File::from_std(file), None)
        };
        let total_bytes = file.metadata().await.map_err(io_error)?.len();
        Ok(Self {
            receipt: Receipt {
                transfer_id,
                name,
                total_bytes,
                ..Default::default()
            },
            file,
            source,
            digest: Sha256::new(),
            previous: None,
        })
    }

    /// Retry only the last unacknowledged read. A retry never hashes bytes twice.
    pub(crate) async fn read(&mut self, offset: u64, limit: usize) -> Result<Receipt, String> {
        if let Some((previous, data)) = &self.previous {
            if *previous == offset {
                let mut response = self.receipt.clone();
                response.content_base64 = Some(data.clone());
                return Ok(response);
            }
        }
        if offset != self.receipt.next_offset || self.receipt.complete {
            return Err("transfer_offset_mismatch".into());
        }
        let limit = if limit == 0 { CHUNK } else { limit.min(CHUNK) };
        let count = (self.receipt.total_bytes - offset).min(limit as u64) as usize;
        let mut bytes = vec![0u8; count];
        self.file
            .seek(SeekFrom::Start(offset))
            .await
            .map_err(io_error)?;
        self.file.read_exact(&mut bytes).await.map_err(io_error)?;
        let end = offset + count as u64;
        if end == self.receipt.total_bytes {
            if let Some(source) = &self.source {
                source.verify(&self.file).await?;
            }
        }
        self.digest.update(&bytes);
        self.receipt.next_offset = end;
        if end == self.receipt.total_bytes {
            self.receipt.complete = true;
            self.receipt.sha256 = Some(format!("{:x}", self.digest.clone().finalize()));
        }
        // Retain exactly one encoded chunk. A reread on retry could expose
        // different bytes if the selected file changed after the first send.
        let data = STANDARD.encode(bytes);
        self.previous = Some((offset, data.clone()));
        let mut response = self.receipt.clone();
        response.content_base64 = Some(data);
        Ok(response)
    }
}

enum Staging {
    Downloads(TempPath),
    #[cfg(feature = "sandbox-viewer")]
    Private(PrivateExport, Option<PendingShare>),
}

/// Published downloads belong to the tunnel until the phone has actually
/// requested their terminal status. Closing the tunnel before that point
/// drops the private file, including while the last peer reply is in flight.
#[cfg(feature = "sandbox-viewer")]
#[derive(Clone, Default)]
pub(crate) struct PendingShare(Arc<std::sync::Mutex<Option<PrivateExport>>>);

#[cfg(feature = "sandbox-viewer")]
impl PendingShare {
    pub(crate) fn claim(&self) {
        if let Some(mut export) = self.0.lock().unwrap_or_else(|e| e.into_inner()).take() {
            export.cleanup = None;
        }
    }
}

/// A fresh private selection is invisible to the share sheet until verification.
/// Keep directory handles for cleanup even if the pathname is replaced.
#[cfg(feature = "sandbox-viewer")]
struct PrivateExport {
    root: cap_std::fs::Dir,
    selection: PathBuf,
    cleanup: Option<(cap_std::fs::Dir, String)>,
}

#[cfg(feature = "sandbox-viewer")]
impl PrivateExport {
    fn create(
        path: &Path,
        name: String,
        pending: Option<PendingShare>,
    ) -> Result<(std::fs::File, Staging), String> {
        let selection = PathBuf::from(path.file_name().ok_or("transfer_invalid_id")?);
        let (root, directory) = crate::transfer_files::selection_directory(path, true)?;
        let mut options = cap_std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = match directory.open_with(&name, &options) {
            Ok(file) => file.into_std(),
            Err(e) => {
                drop(directory);
                let _ = root.remove_dir(&selection);
                return Err(io_error(e));
            }
        };
        Ok((
            file,
            Staging::Private(
                Self {
                    root,
                    selection,
                    cleanup: Some((directory, name)),
                },
                pending,
            ),
        ))
    }
}

#[cfg(feature = "sandbox-viewer")]
impl Drop for PrivateExport {
    fn drop(&mut self) {
        if let Some((directory, name)) = self.cleanup.take() {
            let _ = directory.remove_file(name);
            // cap-std opens Windows directories without FILE_SHARE_DELETE.
            // Keep the parent anchored, but close the child before removal.
            drop(directory);
            let _ = self.root.remove_dir(&self.selection);
        }
    }
}

pub(crate) struct Incoming {
    pub(crate) receipt: Receipt,
    file: File,
    // Drop the handle before TempPath on Windows.
    staging: Staging,
    digest: Sha256,
    previous: Option<(u64, [u8; 32])>,
}

/// A transfer can be detached while the disk is flushing. Keep the staging
/// file owned by the session through that wait, until publication is allowed.
pub(crate) struct VerifiedDigest(String);

impl Incoming {
    pub(crate) async fn start(
        directory: &Path,
        transfer_id: String,
        name: String,
        total_bytes: u64,
    ) -> Result<Self, String> {
        validate_component(&name)?;
        tokio::fs::create_dir_all(directory)
            .await
            .map_err(io_error)?;
        check_space(directory, total_bytes).await?;
        let dir = directory.to_owned();
        let (file, staging) = tokio::task::spawn_blocking(move || {
            tempfile::Builder::new()
                .prefix(".openbitfun-")
                .suffix(".partial")
                .tempfile_in(dir)
                .map(|f| f.into_parts())
        })
        .await
        .map_err(|_| "transfer_create_failed")?
        .map_err(io_error)?;
        Ok(Self {
            receipt: Receipt {
                transfer_id,
                name,
                total_bytes,
                ..Default::default()
            },
            file: File::from_std(file),
            staging: Staging::Downloads(staging),
            digest: Sha256::new(),
            previous: None,
        })
    }

    #[cfg(feature = "sandbox-viewer")]
    pub(crate) async fn start_selection(
        directory: PathBuf,
        transfer_id: String,
        name: String,
        total_bytes: u64,
        pending: Option<PendingShare>,
    ) -> Result<Self, String> {
        validate_component(&name)?;
        let path = directory.clone();
        let filename = name.clone();
        let (file, staging) =
            tokio::task::spawn_blocking(move || PrivateExport::create(&path, filename, pending))
                .await
                .map_err(|_| "transfer_create_failed")??;
        let file = Self {
            receipt: Receipt {
                transfer_id,
                name,
                total_bytes,
                ..Default::default()
            },
            file: File::from_std(file),
            staging,
            digest: Sha256::new(),
            previous: None,
        };
        check_space(&directory, total_bytes).await?;
        Ok(file)
    }

    pub(crate) async fn append(&mut self, offset: u64, base64: &str) -> Result<Receipt, String> {
        if base64.len() > CHUNK.div_ceil(3) * 4 {
            return Err("transfer_chunk_too_large".into());
        }
        let bytes = STANDARD
            .decode(base64)
            .map_err(|_| "transfer_invalid_data")?;
        self.append_bytes(offset, &bytes).await
    }

    pub(crate) async fn append_bytes(
        &mut self,
        offset: u64,
        bytes: &[u8],
    ) -> Result<Receipt, String> {
        let end = offset
            .checked_add(bytes.len() as u64)
            .ok_or("transfer_invalid_size")?;
        if end > self.receipt.total_bytes || (bytes.is_empty() && end != self.receipt.total_bytes) {
            return Err("transfer_invalid_size".into());
        }
        let fingerprint = (offset, Sha256::digest(bytes).into());
        if self.previous == Some(fingerprint) {
            return Ok(self.receipt.clone());
        }
        if offset != self.receipt.next_offset {
            return Err("transfer_offset_mismatch".into());
        }
        // Always seek from the confirmed cursor, including after a cancelled
        // asynchronous write. Never append to an unacknowledged prefix.
        self.file
            .seek(SeekFrom::Start(offset))
            .await
            .map_err(io_error)?;
        self.file.write_all(bytes).await.map_err(io_error)?;
        self.file.flush().await.map_err(io_error)?;
        self.digest.update(bytes);
        self.receipt.next_offset = end;
        self.previous = Some(fingerprint);
        Ok(self.receipt.clone())
    }

    #[cfg(feature = "sandbox-viewer")]
    pub(crate) async fn finish_picker(self) -> Result<(), String> {
        let digest = format!("{:x}", self.digest.clone().finalize());
        self.publish(&digest).await.map(|_| ())
    }

    #[cfg(any(feature = "sandbox-viewer", test))]
    pub(crate) async fn publish(self, sha256: &str) -> Result<Receipt, String> {
        let digest = self.verify_and_sync(sha256).await?;
        self.publish_verified(digest).map(|(receipt, _)| receipt)
    }

    pub(crate) async fn verify_and_sync(&self, sha256: &str) -> Result<VerifiedDigest, String> {
        if self.receipt.next_offset != self.receipt.total_bytes
            || self.file.metadata().await.map_err(io_error)?.len() != self.receipt.total_bytes
        {
            return Err("transfer_incomplete".into());
        }
        let digest = format!("{:x}", self.digest.clone().finalize());
        if digest != sha256 {
            return Err("transfer_checksum_mismatch".into());
        }
        self.file.sync_all().await.map_err(io_error)?;
        Ok(VerifiedDigest(digest))
    }

    /// Only the desktop receiver sees the actual no-clobber destination.
    /// Never serialize that path into the authenticated peer receipt.
    pub(crate) fn publish_verified(
        mut self,
        VerifiedDigest(digest): VerifiedDigest,
    ) -> Result<(Receipt, Option<PathBuf>), String> {
        drop(self.file);
        let mut staging = match self.staging {
            Staging::Downloads(path) => path,
            #[cfg(feature = "sandbox-viewer")]
            Staging::Private(mut selection, pending) => {
                if let Some(pending) = pending {
                    *pending.0.lock().map_err(|_| "transfer_state_failed")? = Some(selection);
                } else {
                    selection.cleanup = None;
                }
                self.receipt.complete = true;
                self.receipt.sha256 = Some(digest);
                return Ok((self.receipt, None));
            }
        };
        let directory = staging
            .parent()
            .ok_or("transfer_downloads_unavailable")?
            .to_owned();
        for n in 1..=10_000 {
            let candidate = numbered_name(&self.receipt.name, n)?;
            let destination = directory.join(&candidate);
            match staging.persist_noclobber(&destination) {
                Ok(()) => {
                    self.receipt.name = candidate;
                    self.receipt.complete = true;
                    self.receipt.sha256 = Some(digest);
                    return Ok((self.receipt, Some(destination)));
                }
                Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {
                    staging = error.path
                }
                Err(error) => return Err(io_error(error.error)),
            }
        }
        Err("transfer_name_conflict".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn running_out_of_space_after_preflight_preserves_the_actionable_error() {
        use std::io::ErrorKind;
        for kind in [ErrorKind::StorageFull, ErrorKind::QuotaExceeded] {
            assert_eq!(io_error(kind.into()), "clipboard_storage_full");
            assert_eq!(
                bundle_error(zip::result::ZipError::Io(kind.into())),
                "clipboard_storage_full"
            );
        }
        assert_ne!(
            io_error(ErrorKind::PermissionDenied.into()),
            "clipboard_storage_full"
        );
    }

    #[tokio::test]
    async fn lost_ack_replays_one_chunk_and_preserves_the_previous_file() {
        let dir = tempdir().unwrap();
        let name = "中文 (copy).txt";
        let existing = dir.path().join(name);
        fs::write(&existing, b"keep").unwrap();
        let mut incoming = Incoming::start(dir.path(), "id".into(), name.into(), 6)
            .await
            .unwrap();
        let first = STANDARD.encode(b"123");
        let second = STANDARD.encode(b"456");
        let receipt = incoming.append(0, &first).await.unwrap();
        assert_eq!(receipt.next_offset, 3);
        assert_eq!(incoming.append(0, &first).await.unwrap(), receipt);
        assert_eq!(
            incoming.append(0, &second).await.unwrap_err(),
            "transfer_offset_mismatch"
        );
        assert!(incoming.append(4, &second).await.is_err());
        assert!(incoming.append(3, "??").await.is_err());
        assert!(incoming.append(3, "").await.is_err());
        assert_eq!(incoming.append(3, &second).await.unwrap().next_offset, 6);
        let verified = incoming
            .verify_and_sync(&format!("{:x}", Sha256::digest(b"123456")))
            .await
            .unwrap();
        let (saved, path) = incoming.publish_verified(verified).unwrap();
        assert!(saved.complete);
        assert_eq!(saved.name, "中文 (copy) (2).txt");
        assert_eq!(path, Some(dir.path().join(&saved.name)));
        assert_eq!(fs::read(existing).unwrap(), b"keep");
        assert_eq!(fs::read(dir.path().join(saved.name)).unwrap(), b"123456");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn publish_never_follows_or_replaces_a_downloads_symlink() {
        let temp = tempdir().unwrap();
        let downloads = temp.path().join("Downloads");
        fs::create_dir(&downloads).unwrap();
        let outside = temp.path().join("protected");
        fs::write(&outside, b"unchanged").unwrap();
        std::os::unix::fs::symlink(&outside, downloads.join("note.txt")).unwrap();
        let mut incoming = Incoming::start(&downloads, "id".into(), "note.txt".into(), 3)
            .await
            .unwrap();
        incoming.append(0, "YWJj").await.unwrap();
        let saved = incoming
            .publish(&format!("{:x}", Sha256::digest(b"abc")))
            .await
            .unwrap();
        assert_eq!(saved.name, "note (2).txt");
        assert_eq!(fs::read(downloads.join(saved.name)).unwrap(), b"abc");
        assert!(downloads.join("note.txt").is_symlink());
        assert_eq!(fs::read(outside).unwrap(), b"unchanged");
    }

    #[tokio::test]
    async fn mismatched_digest_partial_or_cancelled_files_are_not_published() {
        let dir = tempdir().unwrap();
        for name in [
            "",
            "/",
            ".",
            "..",
            "../escape",
            "CON.exe",
            "a\\b",
            "doc:stream",
            "NUL",
        ] {
            assert!(Incoming::start(dir.path(), "id".into(), name.into(), 0)
                .await
                .is_err());
        }
        let start = |size| Incoming::start(dir.path(), "id".into(), "new".into(), size);
        let mut incomplete = start(2).await.unwrap();
        incomplete.append(0, "YQ==").await.unwrap();
        assert_eq!(
            incomplete.publish("abc").await.unwrap_err(),
            "transfer_incomplete"
        );
        let mut mismatch = start(1).await.unwrap();
        assert!(mismatch
            .append(0, &"a".repeat(CHUNK / 3 * 4 + 4))
            .await
            .is_err());
        mismatch.append(0, "YQ==").await.unwrap();
        assert_eq!(
            mismatch.publish("abc").await.unwrap_err(),
            "transfer_checksum_mismatch"
        );
        drop(start(100).await.unwrap());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
        let empty = start(0)
            .await
            .unwrap()
            .publish(&format!("{:x}", Sha256::digest(b"")))
            .await
            .unwrap();
        assert!(empty.complete);
        assert!(fs::read(dir.path().join(empty.name)).unwrap().is_empty());
    }

    #[tokio::test]
    async fn read_retry_hashes_once_and_detects_source_changes() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("two parts.bin");
        let body = vec![57; CHUNK + 1];
        fs::write(&file, &body).unwrap();
        let mut source = Outgoing::prepare("id".into(), vec![file.clone()])
            .await
            .unwrap();
        assert!(source.read(1, CHUNK).await.is_err());
        let first = source.read(0, CHUNK).await.unwrap();
        assert_eq!(source.read(0, 4096).await.unwrap(), first);
        assert!(!first.complete);
        let last = source.read(first.next_offset, CHUNK).await.unwrap();
        assert_eq!(source.read(first.next_offset, CHUNK).await.unwrap(), last);
        assert!(source.read(0, CHUNK).await.is_err());
        assert!(last.complete);
        assert_eq!(last.sha256, Some(format!("{:x}", Sha256::digest(body))));
        let mut source = Outgoing::prepare("id2".into(), vec![file.clone()])
            .await
            .unwrap();
        source.read(0, CHUNK).await.unwrap();
        fs::OpenOptions::new()
            .append(true)
            .open(&file)
            .unwrap()
            .write_all(b"+")
            .unwrap();
        assert_eq!(
            source.read(CHUNK as u64, CHUNK).await.unwrap_err(),
            "clipboard_file_changed"
        );
    }

    #[tokio::test]
    async fn bundle_roundtrip_preserves_unicode_and_empty_directories() {
        let dir = tempdir().unwrap();
        let empty = dir.path().join("目录").join("empty");
        fs::create_dir_all(&empty).unwrap();
        fs::write(dir.path().join("目录").join("数据.txt"), "plaintext").unwrap();
        let zero = dir.path().join("blank");
        fs::write(&zero, b"").unwrap();
        let mut source = Outgoing::prepare("id".into(), vec![dir.path().join("目录"), zero])
            .await
            .unwrap();
        let result = source.read(0, CHUNK).await.unwrap();
        assert_eq!(result.name, "OpenBitFun.zip");
        let bytes = STANDARD.decode(result.content_base64.unwrap()).unwrap();
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        assert!(zip.by_name("目录/empty/").unwrap().is_dir());
        assert_eq!(zip.by_name("blank").unwrap().size(), 0);
        let mut text = String::new();
        zip.by_name("目录/数据.txt")
            .unwrap()
            .read_to_string(&mut text)
            .unwrap();
        assert_eq!(text, "plaintext");
    }
}

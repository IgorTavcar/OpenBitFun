//! Full-duplex EasyTier Link TCP clipboard & file-transfer channel for Remote Desktop.
//!
//! Runs directly between Desktop Controller and Desktop Host over `SunshinePorts::clipboard_tcp`
//! (`base + 3`, encrypted by EasyTier Link and authenticated with a per-session secret token):
//! - Transfers **unlimited UTF-8 text**, **lossless PNG images**, and **files & nested folders**
//!   of arbitrary size with O(256 KiB) streaming memory usage.
//! - Zero OBP JSON / base64 overhead and zero NSH JS heap impact.
//! - Mid-transfer preemption: copying a new item while a large file transfer is in flight
//!   immediately cancels the old transfer and streams the new item.

use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use openbitfun_link::Link;
use serde::{Deserialize, Serialize};
use tokio::fs::{self, File};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;

use crate::binaries::runtime_state_dir;
use crate::clipboard::{
    fingerprint_file_paths, os_clipboard_change_token, ClipboardContent, ClipboardFingerprint,
    OsClipboard, ReadOutcome,
};

const HANDSHAKE_MAGIC: &[u8; 4] = b"OBFC";
const PROTOCOL_VERSION: u8 = 1;
const STATUS_OK: u8 = 0;
const STATUS_UNAUTHORIZED: u8 = 1;

const BIND_TIMEOUT: Duration = Duration::from_secs(8);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const POLL_INTERVAL: Duration = Duration::from_millis(300);
const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(20);

const CHUNK_BYTES: usize = 256 * 1024;
const MAX_FRAME_META_BYTES: usize = 1024 * 1024;
const MAX_FRAME_PAYLOAD_BYTES: usize = 1024 * 1024;
const MAX_RETAINED_STAGING_DIRS: usize = 5;
const STALE_STAGING_MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);

const FRAME_TEXT_CHUNK: u8 = 0x01;
const FRAME_IMAGE_CHUNK: u8 = 0x02;
const FRAME_FILES_BEGIN: u8 = 0x03;
const FRAME_FILE_ENTRY_BEGIN: u8 = 0x04;
const FRAME_FILE_CHUNK: u8 = 0x05;
const FRAME_FILES_COMMIT: u8 = 0x06;
const FRAME_TRANSFER_CANCEL: u8 = 0x07;
const FRAME_SYNC_CONTROL: u8 = 0x08;
const FRAME_KEEPALIVE: u8 = 0x09;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TextChunkMeta {
    transfer_id: u64,
    fin: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImageChunkMeta {
    transfer_id: u64,
    width: u32,
    height: u32,
    fin: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FilesBeginMeta {
    transfer_id: u64,
    roots: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileEntryBeginMeta {
    transfer_id: u64,
    rel_path: String,
    is_dir: bool,
    size: u64,
    executable: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TransferIdMeta {
    transfer_id: u64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncControlMeta {
    enabled: bool,
}

#[derive(Default)]
struct PeerSyncState {
    last_os_token: Option<i64>,
    last_fingerprint: Option<ClipboardFingerprint>,
    last_raw_image_hash: Option<u64>,
    last_staged_roots: Vec<PathBuf>,
    retained_staging_dirs: VecDeque<PathBuf>,
}

/// Host-side Link TCP server accepting authenticated desktop controller clipboard channels.
pub struct HostClipboardServer {
    enabled: Arc<AtomicBool>,
    control_tx: watch::Sender<bool>,
    shutdown_tx: watch::Sender<bool>,
    task: Option<JoinHandle<()>>,
}

impl HostClipboardServer {
    pub async fn start(
        link: Arc<Link>,
        virtual_port: u16,
        token: String,
        os_clipboard: OsClipboard,
        initial_enabled: bool,
    ) -> Result<Self, String> {
        let mut listener = link.bind_tcp(virtual_port, BIND_TIMEOUT).await?;
        let enabled = Arc::new(AtomicBool::new(initial_enabled));
        let (control_tx, control_rx) = watch::channel(initial_enabled);
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let enabled_c = Arc::clone(&enabled);

        let task = tokio::spawn(async move {
            cleanup_stale_staging_dirs(&clipboard_staging_root()).await;
            let mut active_conn: Option<(watch::Sender<bool>, JoinHandle<()>)> = None;
            loop {
                let accepted = tokio::select! {
                    biased;
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                        continue;
                    }
                    res = listener.accept() => res,
                };
                match accepted {
                    Ok(mut stream) => {
                        if let Err(err) = server_handshake(&mut stream, &token).await {
                            log::debug!("Clipboard channel handshake rejected: {err}");
                            continue;
                        }
                        // Replace any previous desktop controller connection cleanly.
                        if let Some((old_stop, old_task)) = active_conn.take() {
                            let _ = old_stop.send(true);
                            old_task.abort();
                        }
                        let (conn_stop_tx, conn_stop_rx) = watch::channel(false);
                        let os = os_clipboard.clone();
                        let en = Arc::clone(&enabled_c);
                        let ctrl_rx = control_rx.clone();
                        let handle = tokio::spawn(async move {
                            run_clipboard_peer(
                                stream,
                                os,
                                en,
                                Some(ctrl_rx),
                                conn_stop_rx,
                                false, // host waits for controller initial push instead of overwriting it
                                clipboard_staging_root(),
                            )
                            .await;
                        });
                        active_conn = Some((conn_stop_tx, handle));
                    }
                    Err(err) => {
                        log::debug!("Host clipboard listener on {virtual_port} ended: {err}");
                        break;
                    }
                }
            }
            if let Some((old_stop, old_task)) = active_conn.take() {
                let _ = old_stop.send(true);
                old_task.abort();
                let _ = old_task.await;
            }
        });

        Ok(Self {
            enabled,
            control_tx,
            shutdown_tx,
            task: Some(task),
        })
    }

    pub fn set_enabled(&self, enabled: bool) {
        self.enabled.store(enabled, Ordering::Relaxed);
        let _ = self.control_tx.send(enabled);
    }

    pub async fn shutdown(mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(t) = self.task.take() {
            t.abort();
            let _ = t.await;
        }
    }
}

impl Drop for HostClipboardServer {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(t) = self.task.take() {
            t.abort();
        }
    }
}

/// Controller-side full-duplex clipboard & file streaming bridge connected over EasyTier Link.
pub struct ControllerClipboardBridge {
    shutdown_tx: watch::Sender<bool>,
    task: Option<JoinHandle<()>>,
}

impl ControllerClipboardBridge {
    pub async fn connect(
        link: Arc<Link>,
        target_device_id: String,
        virtual_port: u16,
        token: String,
        initial_enabled: bool,
    ) -> Result<Self, String> {
        let mut stream = link
            .connect(&target_device_id, virtual_port, CONNECT_TIMEOUT)
            .await?;
        client_handshake(&mut stream, &token).await?;

        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let enabled = Arc::new(AtomicBool::new(initial_enabled));
        let os_clipboard = OsClipboard::new();

        let task = tokio::spawn(async move {
            cleanup_stale_staging_dirs(&clipboard_staging_root()).await;
            run_clipboard_peer(
                stream,
                os_clipboard,
                enabled,
                None,
                shutdown_rx,
                true, // controller pushes pre-copied clipboard immediately on connect
                clipboard_staging_root(),
            )
            .await;
        });

        Ok(Self {
            shutdown_tx,
            task: Some(task),
        })
    }

    pub async fn shutdown(mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(t) = self.task.take() {
            t.abort();
            let _ = t.await;
        }
    }
}

impl Drop for ControllerClipboardBridge {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(t) = self.task.take() {
            t.abort();
        }
    }
}

fn clipboard_staging_root() -> PathBuf {
    runtime_state_dir("clipboard-files")
}

// ---------------------------------------------------------------------------
// Handshake
// ---------------------------------------------------------------------------

async fn client_handshake<S>(stream: &mut S, token: &str) -> Result<(), String>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let token_bytes = token.as_bytes();
    if token_bytes.len() > u16::MAX as usize {
        return Err("clipboard token too long".to_string());
    }
    let mut header = Vec::with_capacity(7 + token_bytes.len());
    header.extend_from_slice(HANDSHAKE_MAGIC);
    header.push(PROTOCOL_VERSION);
    header.extend_from_slice(&(token_bytes.len() as u16).to_be_bytes());
    header.extend_from_slice(token_bytes);
    stream
        .write_all(&header)
        .await
        .map_err(|e| format!("clipboard handshake write failed: {e}"))?;
    stream
        .flush()
        .await
        .map_err(|e| format!("clipboard handshake flush failed: {e}"))?;

    let mut reply = [0u8; 6];
    stream
        .read_exact(&mut reply)
        .await
        .map_err(|e| format!("clipboard handshake reply failed: {e}"))?;
    if &reply[0..4] != HANDSHAKE_MAGIC || reply[4] != PROTOCOL_VERSION {
        return Err("invalid clipboard channel protocol header".to_string());
    }
    if reply[5] != STATUS_OK {
        return Err("clipboard channel authentication rejected".to_string());
    }
    Ok(())
}

async fn server_handshake<S>(stream: &mut S, expected_token: &str) -> Result<(), String>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let mut header = [0u8; 7];
    tokio::time::timeout(Duration::from_secs(5), stream.read_exact(&mut header))
        .await
        .map_err(|_| "clipboard handshake timed out".to_string())?
        .map_err(|e| format!("clipboard handshake read failed: {e}"))?;
    if &header[0..4] != HANDSHAKE_MAGIC || header[4] != PROTOCOL_VERSION {
        return Err("invalid clipboard handshake magic/version".to_string());
    }
    let token_len = u16::from_be_bytes([header[5], header[6]]) as usize;
    if token_len == 0 || token_len > 256 {
        return Err("invalid clipboard token length".to_string());
    }
    let mut token_buf = vec![0u8; token_len];
    tokio::time::timeout(Duration::from_secs(5), stream.read_exact(&mut token_buf))
        .await
        .map_err(|_| "clipboard token read timed out".to_string())?
        .map_err(|e| format!("clipboard token read failed: {e}"))?;

    let valid = constant_time_eq(&token_buf, expected_token.as_bytes());
    let mut reply = [0u8; 6];
    reply[0..4].copy_from_slice(HANDSHAKE_MAGIC);
    reply[4] = PROTOCOL_VERSION;
    reply[5] = if valid {
        STATUS_OK
    } else {
        STATUS_UNAUTHORIZED
    };
    let _ = stream.write_all(&reply).await;
    let _ = stream.flush().await;
    if valid {
        Ok(())
    } else {
        Err("clipboard token mismatch".to_string())
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

// ---------------------------------------------------------------------------
// Bidirectional peer loop (shared symmetrically by Host and Controller)
// ---------------------------------------------------------------------------

async fn run_clipboard_peer<S>(
    stream: S,
    os_clipboard: OsClipboard,
    enabled: Arc<AtomicBool>,
    mut control_rx: Option<watch::Receiver<bool>>,
    mut shutdown_rx: watch::Receiver<bool>,
    push_initial: bool,
    staging_root: PathBuf,
) where
    S: AsyncRead + AsyncWrite + Send + 'static,
{
    let (mut reader, mut writer) = tokio::io::split(stream);
    let sync_state = Arc::new(Mutex::new(PeerSyncState::default()));
    let next_transfer_id = Arc::new(AtomicU64::new(1));

    // Snapshot initial OS clipboard so the non-initiating side doesn't immediately overwrite
    // the initiating controller's pre-copied clipboard on connect.
    if !push_initial {
        let init_token = os_clipboard_change_token();
        if let Ok(initial) = os_clipboard.read(true).await {
            if let Ok(mut guard) = sync_state.lock() {
                guard.last_os_token = init_token;
                if let Some(c) = initial {
                    guard.last_fingerprint = Some(c.fingerprint());
                }
            }
        }
    }

    let (outbound_tx, mut outbound_rx) = mpsc::channel::<OutboundOp>(8);
    let (cancel_signal_tx, cancel_signal_rx) = watch::channel(0u64);

    // 1. Writer task: streams queued outbound clipboard items & control frames over Link TCP.
    let writer_shutdown = shutdown_rx.clone();
    let writer_task = tokio::spawn(async move {
        let mut keepalive = tokio::time::interval(KEEPALIVE_INTERVAL);
        keepalive.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut stop = writer_shutdown;
        let mut cancel_rx = cancel_signal_rx;
        loop {
            tokio::select! {
                biased;
                _ = stop.changed() => {
                    if *stop.borrow() {
                        break;
                    }
                }
                maybe_op = outbound_rx.recv() => {
                    let Some(op) = maybe_op else {
                        break;
                    };
                    let res = match op {
                        OutboundOp::SyncControl(en) => {
                            write_json_frame(&mut writer, FRAME_SYNC_CONTROL, &SyncControlMeta { enabled: en }, &[]).await
                        }
                        OutboundOp::Content { transfer_id, content } => {
                            send_clipboard_content(&mut writer, transfer_id, content, &mut cancel_rx).await
                        }
                    };
                    if let Err(err) = res {
                        log::debug!("Clipboard channel write ended: {err}");
                        break;
                    }
                }
                _ = keepalive.tick() => {
                    if write_raw_frame(&mut writer, FRAME_KEEPALIVE, &[], &[]).await.is_err() {
                        break;
                    }
                }
            }
        }
    });

    // 2. Receiver task: reads incoming frames, streams files straight to disk, updates OS clipboard.
    let recv_os = os_clipboard.clone();
    let recv_state = Arc::clone(&sync_state);
    let recv_enabled = Arc::clone(&enabled);
    let recv_staging = staging_root.clone();
    let mut recv_shutdown = shutdown_rx.clone();
    let reader_task = tokio::spawn(async move {
        let mut incoming = IncomingTransfer::None;
        loop {
            let frame_res = tokio::select! {
                biased;
                _ = recv_shutdown.changed() => {
                    if *recv_shutdown.borrow() {
                        break;
                    }
                    continue;
                }
                res = read_raw_frame(&mut reader) => res,
            };
            let Ok((frame_type, meta, payload)) = frame_res else {
                break;
            };
            if let Err(err) = handle_incoming_frame(
                frame_type,
                &meta,
                payload,
                &mut incoming,
                &recv_os,
                &recv_state,
                &recv_enabled,
                &recv_staging,
            )
            .await
            {
                log::debug!("Clipboard incoming frame handling error: {err}");
                incoming.cleanup().await;
            }
        }
        incoming.cleanup().await;
    });

    // 3. Local OS clipboard watcher + SyncControl forwarder.
    let mut poll = tokio::time::interval(POLL_INTERVAL);
    poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        if writer_task.is_finished() || reader_task.is_finished() {
            break;
        }
        tokio::select! {
            biased;
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    break;
                }
            }
            changed = async {
                match control_rx.as_mut() {
                    Some(rx) => rx.changed().await.is_ok(),
                    None => std::future::pending::<bool>().await,
                }
            } => {
                if changed {
                    if let Some(rx) = control_rx.as_ref() {
                        let next_enabled = *rx.borrow();
                        let _ = outbound_tx.try_send(OutboundOp::SyncControl(next_enabled));
                    }
                }
            }
            _ = poll.tick() => {
                if !enabled.load(Ordering::Relaxed) {
                    continue;
                }
                if let Some(content) = poll_local_clipboard_change(&os_clipboard, &sync_state).await {
                    let transfer_id = next_transfer_id.fetch_add(1, Ordering::Relaxed);
                    // Preempt any older large transfer still streaming on the writer task.
                    let _ = cancel_signal_tx.send(transfer_id);
                    if outbound_tx
                        .send(OutboundOp::Content { transfer_id, content })
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
            }
        }
    }

    drop(outbound_tx);
    writer_task.abort();
    reader_task.abort();
    let _ = writer_task.await;
    let _ = reader_task.await;
}

enum OutboundOp {
    SyncControl(bool),
    Content {
        transfer_id: u64,
        content: ClipboardContent,
    },
}

async fn poll_local_clipboard_change(
    os_clipboard: &OsClipboard,
    sync_state: &Arc<Mutex<PeerSyncState>>,
) -> Option<ClipboardContent> {
    let os_token = os_clipboard_change_token();
    let (unchanged_token, last_raw_hash) = {
        let guard = sync_state.lock().ok()?;
        let same = os_token.is_some() && guard.last_os_token == os_token;
        (same, guard.last_raw_image_hash)
    };
    if unchanged_token {
        return None;
    }

    match os_clipboard
        .read_with_image_hint(true, last_raw_hash)
        .await
        .ok()?
    {
        ReadOutcome::Content(content, raw_hash) => {
            let fp = content.fingerprint();
            let mut guard = sync_state.lock().ok()?;
            guard.last_os_token = os_token;
            if guard.last_fingerprint == Some(fp) {
                return None;
            }
            if let ClipboardContent::Files(ref paths) = content {
                if is_echo_of_staged_files(paths, &guard.last_staged_roots) {
                    guard.last_fingerprint = Some(fp);
                    return None;
                }
            }
            guard.last_fingerprint = Some(fp);
            guard.last_raw_image_hash = raw_hash;
            Some(content)
        }
        ReadOutcome::UnchangedImage | ReadOutcome::Empty => {
            if let Ok(mut guard) = sync_state.lock() {
                guard.last_os_token = os_token;
            }
            None
        }
    }
}

fn is_echo_of_staged_files(observed: &[PathBuf], staged: &[PathBuf]) -> bool {
    if observed.is_empty() || observed.len() != staged.len() {
        return false;
    }
    observed.iter().zip(staged.iter()).all(|(a, b)| {
        let ca = a.canonicalize().unwrap_or_else(|_| a.clone());
        let cb = b.canonicalize().unwrap_or_else(|_| b.clone());
        ca == cb
    })
}

// ---------------------------------------------------------------------------
// Outbound streaming (Text / Image / Files & Folders)
// ---------------------------------------------------------------------------

async fn send_clipboard_content<W: AsyncWrite + Unpin>(
    writer: &mut W,
    transfer_id: u64,
    content: ClipboardContent,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<(), String> {
    let is_preempted = |rx: &watch::Receiver<u64>| *rx.borrow() > transfer_id;

    match content {
        ClipboardContent::Text(text) => {
            let bytes = text.as_bytes();
            if bytes.is_empty() {
                return write_json_frame(
                    writer,
                    FRAME_TEXT_CHUNK,
                    &TextChunkMeta {
                        transfer_id,
                        fin: true,
                    },
                    &[],
                )
                .await;
            }
            let total = bytes.len();
            let mut offset = 0usize;
            while offset < total {
                if is_preempted(cancel_rx) {
                    let _ = write_json_frame(
                        writer,
                        FRAME_TRANSFER_CANCEL,
                        &TransferIdMeta { transfer_id },
                        &[],
                    )
                    .await;
                    return Ok(());
                }
                let end = (offset + CHUNK_BYTES).min(total);
                let fin = end == total;
                write_json_frame(
                    writer,
                    FRAME_TEXT_CHUNK,
                    &TextChunkMeta { transfer_id, fin },
                    &bytes[offset..end],
                )
                .await?;
                offset = end;
            }
            Ok(())
        }
        ClipboardContent::ImagePng {
            width,
            height,
            png_bytes,
        } => {
            let total = png_bytes.len();
            let mut offset = 0usize;
            while offset < total {
                if is_preempted(cancel_rx) {
                    let _ = write_json_frame(
                        writer,
                        FRAME_TRANSFER_CANCEL,
                        &TransferIdMeta { transfer_id },
                        &[],
                    )
                    .await;
                    return Ok(());
                }
                let end = (offset + CHUNK_BYTES).min(total);
                let fin = end == total;
                write_json_frame(
                    writer,
                    FRAME_IMAGE_CHUNK,
                    &ImageChunkMeta {
                        transfer_id,
                        width,
                        height,
                        fin,
                    },
                    &png_bytes[offset..end],
                )
                .await?;
                offset = end;
            }
            Ok(())
        }
        ClipboardContent::Files(paths) => {
            let manifest = tokio::task::spawn_blocking(move || collect_file_manifest(&paths))
                .await
                .map_err(|e| format!("failed to collect clipboard file manifest: {e}"))??;
            if manifest.roots.is_empty() || manifest.entries.is_empty() {
                return Ok(());
            }

            write_json_frame(
                writer,
                FRAME_FILES_BEGIN,
                &FilesBeginMeta {
                    transfer_id,
                    roots: manifest.roots,
                },
                &[],
            )
            .await?;

            let mut buf = vec![0u8; CHUNK_BYTES];
            for entry in manifest.entries {
                if is_preempted(cancel_rx) {
                    let _ = write_json_frame(
                        writer,
                        FRAME_TRANSFER_CANCEL,
                        &TransferIdMeta { transfer_id },
                        &[],
                    )
                    .await;
                    return Ok(());
                }

                write_json_frame(
                    writer,
                    FRAME_FILE_ENTRY_BEGIN,
                    &FileEntryBeginMeta {
                        transfer_id,
                        rel_path: entry.rel_path.clone(),
                        is_dir: entry.is_dir,
                        size: entry.size,
                        executable: entry.executable,
                    },
                    &[],
                )
                .await?;

                if entry.is_dir {
                    continue;
                }

                let mut file = match File::open(&entry.source_path).await {
                    Ok(f) => f,
                    Err(err) => {
                        log::warn!(
                            "Skipping unreadable clipboard file {}: {err}",
                            entry.source_path.display()
                        );
                        continue;
                    }
                };
                loop {
                    if is_preempted(cancel_rx) {
                        let _ = write_json_frame(
                            writer,
                            FRAME_TRANSFER_CANCEL,
                            &TransferIdMeta { transfer_id },
                            &[],
                        )
                        .await;
                        return Ok(());
                    }
                    let n = file
                        .read(&mut buf)
                        .await
                        .map_err(|e| format!("failed reading clipboard file: {e}"))?;
                    if n == 0 {
                        break;
                    }
                    write_json_frame(
                        writer,
                        FRAME_FILE_CHUNK,
                        &TransferIdMeta { transfer_id },
                        &buf[..n],
                    )
                    .await?;
                }
            }

            write_json_frame(
                writer,
                FRAME_FILES_COMMIT,
                &TransferIdMeta { transfer_id },
                &[],
            )
            .await
        }
    }
}

// ---------------------------------------------------------------------------
// Inbound reassembly & OS clipboard application
// ---------------------------------------------------------------------------

enum IncomingTransfer {
    None,
    Text {
        transfer_id: u64,
        bytes: Vec<u8>,
    },
    Image {
        transfer_id: u64,
        width: u32,
        height: u32,
        png_bytes: Vec<u8>,
    },
    Files {
        transfer_id: u64,
        staging_dir: PathBuf,
        root_paths: Vec<PathBuf>,
        current_file: Option<OpenStagedFile>,
    },
}

struct OpenStagedFile {
    path: PathBuf,
    file: File,
    executable: bool,
}

impl IncomingTransfer {
    async fn finish_current_file(&mut self) -> Result<(), String> {
        if let Self::Files { current_file, .. } = self {
            if let Some(mut open) = current_file.take() {
                open.file
                    .flush()
                    .await
                    .map_err(|e| format!("failed to flush staged file: {e}"))?;
                drop(open.file);
                #[cfg(unix)]
                if open.executable {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(&open.path, std::fs::Permissions::from_mode(0o755))
                        .await;
                }
                #[cfg(not(unix))]
                let _ = (open.path, open.executable);
            }
        }
        Ok(())
    }

    async fn cleanup(&mut self) {
        let prev = std::mem::replace(self, Self::None);
        if let Self::Files {
            staging_dir,
            current_file,
            ..
        } = prev
        {
            drop(current_file);
            let _ = fs::remove_dir_all(&staging_dir).await;
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_incoming_frame(
    frame_type: u8,
    meta_bytes: &[u8],
    payload: Vec<u8>,
    incoming: &mut IncomingTransfer,
    os_clipboard: &OsClipboard,
    sync_state: &Arc<Mutex<PeerSyncState>>,
    enabled: &Arc<AtomicBool>,
    staging_root: &Path,
) -> Result<(), String> {
    match frame_type {
        FRAME_KEEPALIVE => Ok(()),
        FRAME_SYNC_CONTROL => {
            let meta: SyncControlMeta = serde_json::from_slice(meta_bytes)
                .map_err(|e| format!("invalid SyncControl meta: {e}"))?;
            enabled.store(meta.enabled, Ordering::Relaxed);
            Ok(())
        }
        FRAME_TRANSFER_CANCEL => {
            incoming.cleanup().await;
            Ok(())
        }
        FRAME_TEXT_CHUNK => {
            if !enabled.load(Ordering::Relaxed) {
                incoming.cleanup().await;
                return Ok(());
            }
            let meta: TextChunkMeta = serde_json::from_slice(meta_bytes)
                .map_err(|e| format!("invalid TextChunk meta: {e}"))?;
            let matches_current = matches!(
                incoming,
                IncomingTransfer::Text { transfer_id, .. } if *transfer_id == meta.transfer_id
            );
            if !matches_current {
                incoming.cleanup().await;
                *incoming = IncomingTransfer::Text {
                    transfer_id: meta.transfer_id,
                    bytes: Vec::with_capacity(payload.len()),
                };
            }
            if let IncomingTransfer::Text { bytes, .. } = incoming {
                bytes.extend_from_slice(&payload);
            }
            if meta.fin {
                if let IncomingTransfer::Text { bytes, .. } =
                    std::mem::replace(incoming, IncomingTransfer::None)
                {
                    let text = String::from_utf8(bytes)
                        .map_err(|e| format!("invalid UTF-8 in clipboard text: {e}"))?;
                    apply_received_content(os_clipboard, sync_state, ClipboardContent::Text(text))
                        .await?;
                }
            }
            Ok(())
        }
        FRAME_IMAGE_CHUNK => {
            if !enabled.load(Ordering::Relaxed) {
                incoming.cleanup().await;
                return Ok(());
            }
            let meta: ImageChunkMeta = serde_json::from_slice(meta_bytes)
                .map_err(|e| format!("invalid ImageChunk meta: {e}"))?;
            let matches_current = matches!(
                incoming,
                IncomingTransfer::Image { transfer_id, .. } if *transfer_id == meta.transfer_id
            );
            if !matches_current {
                incoming.cleanup().await;
                *incoming = IncomingTransfer::Image {
                    transfer_id: meta.transfer_id,
                    width: meta.width,
                    height: meta.height,
                    png_bytes: Vec::with_capacity(payload.len()),
                };
            }
            if let IncomingTransfer::Image { png_bytes, .. } = incoming {
                png_bytes.extend_from_slice(&payload);
            }
            if meta.fin {
                if let IncomingTransfer::Image {
                    width,
                    height,
                    png_bytes,
                    ..
                } = std::mem::replace(incoming, IncomingTransfer::None)
                {
                    apply_received_content(
                        os_clipboard,
                        sync_state,
                        ClipboardContent::ImagePng {
                            width,
                            height,
                            png_bytes,
                        },
                    )
                    .await?;
                }
            }
            Ok(())
        }
        FRAME_FILES_BEGIN => {
            if !enabled.load(Ordering::Relaxed) {
                incoming.cleanup().await;
                return Ok(());
            }
            let meta: FilesBeginMeta = serde_json::from_slice(meta_bytes)
                .map_err(|e| format!("invalid FilesBegin meta: {e}"))?;
            incoming.cleanup().await;

            let dir_name = format!("t-{}-{}", meta.transfer_id, uuid::Uuid::new_v4().simple());
            let staging_dir = staging_root.join(dir_name);
            fs::create_dir_all(&staging_dir)
                .await
                .map_err(|e| format!("failed to create clipboard staging dir: {e}"))?;

            let mut root_paths = Vec::with_capacity(meta.roots.len());
            for root in &meta.roots {
                root_paths.push(safe_join_relative(&staging_dir, root)?);
            }
            *incoming = IncomingTransfer::Files {
                transfer_id: meta.transfer_id,
                staging_dir,
                root_paths,
                current_file: None,
            };
            Ok(())
        }
        FRAME_FILE_ENTRY_BEGIN => {
            if !enabled.load(Ordering::Relaxed) {
                incoming.cleanup().await;
                return Ok(());
            }
            let meta: FileEntryBeginMeta = serde_json::from_slice(meta_bytes)
                .map_err(|e| format!("invalid FileEntryBegin meta: {e}"))?;
            incoming.finish_current_file().await?;

            let IncomingTransfer::Files {
                transfer_id,
                staging_dir,
                current_file,
                ..
            } = incoming
            else {
                return Err("received FileEntryBegin without active FilesBegin".to_string());
            };
            if *transfer_id != meta.transfer_id {
                return Err("mismatched transfer_id in FileEntryBegin".to_string());
            }

            let target_path = safe_join_relative(staging_dir, &meta.rel_path)?;
            if meta.is_dir {
                fs::create_dir_all(&target_path)
                    .await
                    .map_err(|e| format!("failed to create staged directory: {e}"))?;
            } else {
                if let Some(parent) = target_path.parent() {
                    fs::create_dir_all(parent)
                        .await
                        .map_err(|e| format!("failed to create staged parent directory: {e}"))?;
                }
                let file = File::create(&target_path)
                    .await
                    .map_err(|e| format!("failed to create staged file: {e}"))?;
                *current_file = Some(OpenStagedFile {
                    path: target_path,
                    file,
                    executable: meta.executable,
                });
            }
            Ok(())
        }
        FRAME_FILE_CHUNK => {
            if !enabled.load(Ordering::Relaxed) {
                incoming.cleanup().await;
                return Ok(());
            }
            let meta: TransferIdMeta = serde_json::from_slice(meta_bytes)
                .map_err(|e| format!("invalid FileChunk meta: {e}"))?;
            let IncomingTransfer::Files {
                transfer_id,
                current_file,
                ..
            } = incoming
            else {
                return Err("received FileChunk without active file transfer".to_string());
            };
            if *transfer_id != meta.transfer_id {
                return Err("mismatched transfer_id in FileChunk".to_string());
            }
            if let Some(open) = current_file.as_mut() {
                open.file
                    .write_all(&payload)
                    .await
                    .map_err(|e| format!("failed writing staged clipboard file: {e}"))?;
            }
            Ok(())
        }
        FRAME_FILES_COMMIT => {
            if !enabled.load(Ordering::Relaxed) {
                incoming.cleanup().await;
                return Ok(());
            }
            let meta: TransferIdMeta = serde_json::from_slice(meta_bytes)
                .map_err(|e| format!("invalid FilesCommit meta: {e}"))?;
            incoming.finish_current_file().await?;

            let prev = std::mem::replace(incoming, IncomingTransfer::None);
            let IncomingTransfer::Files {
                transfer_id,
                staging_dir,
                root_paths,
                ..
            } = prev
            else {
                return Err("received FilesCommit without active file transfer".to_string());
            };
            if transfer_id != meta.transfer_id {
                let _ = fs::remove_dir_all(&staging_dir).await;
                return Err("mismatched transfer_id in FilesCommit".to_string());
            }

            let existing_roots: Vec<PathBuf> =
                root_paths.into_iter().filter(|p| p.exists()).collect();
            if existing_roots.is_empty() {
                let _ = fs::remove_dir_all(&staging_dir).await;
                return Ok(());
            }

            apply_received_files(os_clipboard, sync_state, staging_dir, existing_roots).await
        }
        other => {
            log::debug!("Ignoring unknown clipboard frame type 0x{other:02x}");
            Ok(())
        }
    }
}

async fn apply_received_content(
    os_clipboard: &OsClipboard,
    sync_state: &Arc<Mutex<PeerSyncState>>,
    content: ClipboardContent,
) -> Result<(), String> {
    let fp = content.fingerprint();
    let post_token = os_clipboard.write(content).await?;
    if let Ok(mut guard) = sync_state.lock() {
        guard.last_os_token = post_token;
        guard.last_fingerprint = Some(fp);
        guard.last_raw_image_hash = None;
        guard.last_staged_roots.clear();
    }
    Ok(())
}

async fn apply_received_files(
    os_clipboard: &OsClipboard,
    sync_state: &Arc<Mutex<PeerSyncState>>,
    staging_dir: PathBuf,
    roots: Vec<PathBuf>,
) -> Result<(), String> {
    let fp = fingerprint_file_paths(&roots);
    let post_token = os_clipboard
        .write(ClipboardContent::Files(roots.clone()))
        .await?;

    let mut dirs_to_evict = Vec::new();
    if let Ok(mut guard) = sync_state.lock() {
        guard.last_os_token = post_token;
        guard.last_fingerprint = Some(fp);
        guard.last_raw_image_hash = None;
        guard.last_staged_roots = roots;
        guard.retained_staging_dirs.push_back(staging_dir);
        while guard.retained_staging_dirs.len() > MAX_RETAINED_STAGING_DIRS {
            if let Some(old) = guard.retained_staging_dirs.pop_front() {
                dirs_to_evict.push(old);
            }
        }
    }
    for old in dirs_to_evict {
        let _ = fs::remove_dir_all(&old).await;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// File manifest collection & path sanitization
// ---------------------------------------------------------------------------

struct FileManifest {
    roots: Vec<String>,
    entries: Vec<ManifestEntry>,
}

struct ManifestEntry {
    source_path: PathBuf,
    rel_path: String,
    is_dir: bool,
    size: u64,
    executable: bool,
}

fn collect_file_manifest(paths: &[PathBuf]) -> Result<FileManifest, String> {
    let mut roots = Vec::new();
    let mut entries = Vec::new();
    let mut used_root_names: HashSet<String> = HashSet::new();
    let mut visited_dirs: HashSet<PathBuf> = HashSet::new();

    for raw_path in paths {
        let Ok(meta) = std::fs::metadata(raw_path) else {
            continue;
        };
        let base_name = raw_path
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("item")
            .to_string();
        let root_name = unique_root_name(&base_name, &mut used_root_names);
        roots.push(root_name.clone());

        if meta.is_dir() {
            walk_directory(raw_path, &root_name, &mut entries, &mut visited_dirs);
        } else if meta.is_file() {
            entries.push(ManifestEntry {
                source_path: raw_path.clone(),
                rel_path: root_name,
                is_dir: false,
                size: meta.len(),
                executable: is_executable(&meta),
            });
        }
    }

    Ok(FileManifest { roots, entries })
}

fn walk_directory(
    dir: &Path,
    rel_prefix: &str,
    entries: &mut Vec<ManifestEntry>,
    visited_dirs: &mut HashSet<PathBuf>,
) {
    let canonical = dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf());
    if !visited_dirs.insert(canonical) {
        return;
    }

    entries.push(ManifestEntry {
        source_path: dir.to_path_buf(),
        rel_path: rel_prefix.to_string(),
        is_dir: true,
        size: 0,
        executable: false,
    });

    let Ok(read_dir) = std::fs::read_dir(dir) else {
        return;
    };
    let mut children: Vec<(String, PathBuf)> = read_dir
        .filter_map(Result::ok)
        .filter_map(|e| {
            let name = e.file_name().to_str()?.to_string();
            Some((name, e.path()))
        })
        .collect();
    children.sort_by(|a, b| a.0.cmp(&b.0));

    for (name, child_path) in children {
        let Ok(meta) = std::fs::symlink_metadata(&child_path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            // Follow symlink only if it points to a regular file (never recurse symlinked dirs).
            if let Ok(target_meta) = std::fs::metadata(&child_path) {
                if target_meta.is_file() {
                    entries.push(ManifestEntry {
                        source_path: child_path,
                        rel_path: format!("{rel_prefix}/{name}"),
                        is_dir: false,
                        size: target_meta.len(),
                        executable: is_executable(&target_meta),
                    });
                }
            }
            continue;
        }
        let child_rel = format!("{rel_prefix}/{name}");
        if meta.is_dir() {
            walk_directory(&child_path, &child_rel, entries, visited_dirs);
        } else if meta.is_file() {
            entries.push(ManifestEntry {
                source_path: child_path,
                rel_path: child_rel,
                is_dir: false,
                size: meta.len(),
                executable: is_executable(&meta),
            });
        }
    }
}

fn unique_root_name(base: &str, used: &mut HashSet<String>) -> String {
    if used.insert(base.to_string()) {
        return base.to_string();
    }
    let path = Path::new(base);
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or(base);
    let ext = path.extension().and_then(|e| e.to_str());
    for n in 2..10_000u32 {
        let candidate = match ext {
            Some(e) if !e.is_empty() => format!("{stem} ({n}).{e}"),
            _ => format!("{base} ({n})"),
        };
        if used.insert(candidate.clone()) {
            return candidate;
        }
    }
    format!("{base}-{}", uuid::Uuid::new_v4().simple())
}

fn is_executable(meta: &std::fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        false
    }
}

/// Validates and joins a peer-supplied relative path onto `staging_dir`, rejecting traversal.
pub(crate) fn safe_join_relative(staging_dir: &Path, rel_path: &str) -> Result<PathBuf, String> {
    if rel_path.is_empty() || rel_path.contains('\0') {
        return Err("empty or NUL clipboard relative path".to_string());
    }
    let mut out = staging_dir.to_path_buf();
    let mut count = 0usize;
    for raw_part in rel_path.split(['/', '\\']) {
        if raw_part.is_empty() || raw_part == "." || raw_part == ".." {
            return Err(format!("unsafe clipboard relative path: {rel_path}"));
        }
        // Reject Windows drive prefixes like "C:" on any OS.
        if raw_part.len() >= 2 && raw_part.as_bytes()[1] == b':' {
            return Err(format!(
                "drive-prefixed clipboard relative path: {rel_path}"
            ));
        }
        let sanitized = sanitize_filename_component(raw_part);
        out.push(sanitized);
        count += 1;
    }
    if count == 0 {
        return Err("clipboard relative path had no segments".to_string());
    }
    Ok(out)
}

fn sanitize_filename_component(part: &str) -> String {
    #[cfg(windows)]
    {
        let mut s: String = part
            .chars()
            .map(|c| match c {
                '<' | '>' | ':' | '"' | '|' | '?' | '*' => '_',
                c if c.is_control() => '_',
                other => other,
            })
            .collect();
        while s.ends_with(['.', ' ']) {
            s.pop();
        }
        if s.is_empty() {
            "_".to_string()
        } else {
            s
        }
    }
    #[cfg(not(windows))]
    {
        part.to_string()
    }
}

async fn cleanup_stale_staging_dirs(root: &Path) {
    let Ok(mut entries) = fs::read_dir(root).await else {
        return;
    };
    let now = SystemTime::now();
    while let Ok(Some(entry)) = entries.next_entry().await {
        let Ok(meta) = entry.metadata().await else {
            continue;
        };
        let Ok(modified) = meta.modified() else {
            continue;
        };
        if now.duration_since(modified).unwrap_or_default() > STALE_STAGING_MAX_AGE {
            let _ = fs::remove_dir_all(entry.path()).await;
        }
    }
}

// ---------------------------------------------------------------------------
// Wire frame I/O
// ---------------------------------------------------------------------------

async fn write_json_frame<W: AsyncWrite + Unpin, T: Serialize>(
    writer: &mut W,
    frame_type: u8,
    meta: &T,
    payload: &[u8],
) -> Result<(), String> {
    let meta_bytes =
        serde_json::to_vec(meta).map_err(|e| format!("failed to serialize frame meta: {e}"))?;
    write_raw_frame(writer, frame_type, &meta_bytes, payload).await
}

async fn write_raw_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    frame_type: u8,
    meta: &[u8],
    payload: &[u8],
) -> Result<(), String> {
    let mut header = [0u8; 9];
    header[0] = frame_type;
    header[1..5].copy_from_slice(&(meta.len() as u32).to_be_bytes());
    header[5..9].copy_from_slice(&(payload.len() as u32).to_be_bytes());
    writer
        .write_all(&header)
        .await
        .map_err(|e| format!("clipboard frame header write failed: {e}"))?;
    if !meta.is_empty() {
        writer
            .write_all(meta)
            .await
            .map_err(|e| format!("clipboard frame meta write failed: {e}"))?;
    }
    if !payload.is_empty() {
        writer
            .write_all(payload)
            .await
            .map_err(|e| format!("clipboard frame payload write failed: {e}"))?;
    }
    writer
        .flush()
        .await
        .map_err(|e| format!("clipboard frame flush failed: {e}"))
}

async fn read_raw_frame<R: AsyncRead + Unpin>(
    reader: &mut R,
) -> Result<(u8, Vec<u8>, Vec<u8>), String> {
    let mut header = [0u8; 9];
    reader
        .read_exact(&mut header)
        .await
        .map_err(|e| format!("clipboard frame header read failed: {e}"))?;
    let frame_type = header[0];
    let meta_len = u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize;
    let payload_len = u32::from_be_bytes([header[5], header[6], header[7], header[8]]) as usize;
    if meta_len > MAX_FRAME_META_BYTES || payload_len > MAX_FRAME_PAYLOAD_BYTES {
        return Err(format!(
            "clipboard frame exceeded bounds (meta={meta_len}, payload={payload_len})"
        ));
    }
    let mut meta = vec![0u8; meta_len];
    if meta_len > 0 {
        reader
            .read_exact(&mut meta)
            .await
            .map_err(|e| format!("clipboard frame meta read failed: {e}"))?;
    }
    let mut payload = vec![0u8; payload_len];
    if payload_len > 0 {
        reader
            .read_exact(&mut payload)
            .await
            .map_err(|e| format!("clipboard frame payload read failed: {e}"))?;
    }
    Ok((frame_type, meta, payload))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::clipboard::encode_rgba_to_png;

    #[test]
    fn safe_join_relative_blocks_path_traversal_and_drive_prefixes() {
        let base = PathBuf::from("/tmp/staging");
        assert!(safe_join_relative(&base, "report.pdf").is_ok());
        assert!(safe_join_relative(&base, "dir/sub/file.txt").is_ok());
        assert!(safe_join_relative(&base, "../escape.txt").is_err());
        assert!(safe_join_relative(&base, "a/../../escape.txt").is_err());
        assert!(safe_join_relative(&base, "/etc/passwd").is_err());
        assert!(safe_join_relative(&base, "C:\\Windows\\System32").is_err());
        assert!(safe_join_relative(&base, "bad\0name").is_err());
    }

    #[tokio::test]
    async fn handshake_accepts_matching_token_and_rejects_mismatch() {
        let (mut c, mut s) = tokio::io::duplex(4096);
        let (cr, sr) = tokio::join!(
            client_handshake(&mut c, "secret-token-123"),
            server_handshake(&mut s, "secret-token-123"),
        );
        assert!(cr.is_ok());
        assert!(sr.is_ok());

        let (mut c2, mut s2) = tokio::io::duplex(4096);
        let (cr2, sr2) = tokio::join!(
            client_handshake(&mut c2, "wrong-token"),
            server_handshake(&mut s2, "secret-token-123"),
        );
        assert!(cr2.is_err());
        assert!(sr2.is_err());
    }

    #[tokio::test]
    async fn chunked_streaming_round_trips_large_text_images_and_nested_directories() {
        let src_dir = tempfile::tempdir().unwrap();
        let stage_dir = tempfile::tempdir().unwrap();

        // Create a single >1.5 MiB binary file + a nested folder with files & an empty dir.
        let big_file = src_dir.path().join("archive.bin");
        let big_bytes: Vec<u8> = (0..(1_500_000usize)).map(|i| (i % 251) as u8).collect();
        std::fs::write(&big_file, &big_bytes).unwrap();

        let nested_root = src_dir.path().join("project_bundle");
        std::fs::create_dir_all(nested_root.join("sub/deep")).unwrap();
        std::fs::create_dir_all(nested_root.join("empty_folder")).unwrap();
        std::fs::write(nested_root.join("README.md"), "你好 OpenBitFun").unwrap();
        std::fs::write(nested_root.join("sub/deep/data.txt"), "nested payload").unwrap();

        let (mut writer, mut reader) = tokio::io::duplex(64 * 1024);
        let (_cancel_tx, mut cancel_rx) = watch::channel(0u64);

        let send_paths = vec![big_file.clone(), nested_root.clone()];
        let send_task = tokio::spawn(async move {
            send_clipboard_content(
                &mut writer,
                7,
                ClipboardContent::Files(send_paths),
                &mut cancel_rx,
            )
            .await
            .unwrap();
        });

        let mut incoming = IncomingTransfer::None;
        let mut staged_roots: Option<(PathBuf, Vec<PathBuf>)> = None;
        while let Ok((ft, meta, payload)) = read_raw_frame(&mut reader).await {
            if ft == FRAME_FILES_COMMIT {
                incoming.finish_current_file().await.unwrap();
                if let IncomingTransfer::Files {
                    staging_dir,
                    root_paths,
                    ..
                } = std::mem::replace(&mut incoming, IncomingTransfer::None)
                {
                    staged_roots = Some((staging_dir, root_paths));
                }
                break;
            }
            // Exercise every non-OS-clipboard frame directly.
            let dummy_os = OsClipboard::new();
            let dummy_state = Arc::new(Mutex::new(PeerSyncState::default()));
            let enabled = Arc::new(AtomicBool::new(true));
            handle_incoming_frame(
                ft,
                &meta,
                payload,
                &mut incoming,
                &dummy_os,
                &dummy_state,
                &enabled,
                stage_dir.path(),
            )
            .await
            .unwrap();
        }
        send_task.await.unwrap();

        let (staging_path, roots) = staged_roots.expect("received staged files");
        assert_eq!(roots.len(), 2);
        assert_eq!(
            std::fs::read(staging_path.join("archive.bin")).unwrap(),
            big_bytes
        );
        assert_eq!(
            std::fs::read_to_string(staging_path.join("project_bundle/README.md")).unwrap(),
            "你好 OpenBitFun"
        );
        assert_eq!(
            std::fs::read_to_string(staging_path.join("project_bundle/sub/deep/data.txt")).unwrap(),
            "nested payload"
        );
        assert!(staging_path.join("project_bundle/empty_folder").is_dir());

        // Also verify >2 MiB UTF-8 text and PNG image stream with zero truncation.
        let (mut tw, mut tr) = tokio::io::duplex(64 * 1024);
        let (_ctx2, mut crx2) = watch::channel(0u64);
        let huge_text = "多端剪贴板无限制测试\n".repeat(100_000); // ~3.1 MB
        let expected_text = huge_text.clone();
        let t_send = tokio::spawn(async move {
            send_clipboard_content(&mut tw, 8, ClipboardContent::Text(huge_text), &mut crx2)
                .await
                .unwrap();
            let png = encode_rgba_to_png(&[255, 0, 128, 255, 0, 255, 64, 255], 2, 1).unwrap();
            send_clipboard_content(
                &mut tw,
                9,
                ClipboardContent::ImagePng {
                    width: 2,
                    height: 1,
                    png_bytes: png,
                },
                &mut crx2,
            )
            .await
            .unwrap();
        });

        let mut text_buf = Vec::new();
        let mut img_buf = Vec::new();
        while let Ok((ft, meta, payload)) = read_raw_frame(&mut tr).await {
            match ft {
                FRAME_TEXT_CHUNK => {
                    let m: TextChunkMeta = serde_json::from_slice(&meta).unwrap();
                    text_buf.extend_from_slice(&payload);
                    if m.fin {
                        assert_eq!(String::from_utf8(text_buf.clone()).unwrap(), expected_text);
                    }
                }
                FRAME_IMAGE_CHUNK => {
                    let m: ImageChunkMeta = serde_json::from_slice(&meta).unwrap();
                    img_buf.extend_from_slice(&payload);
                    if m.fin {
                        assert_eq!((m.width, m.height), (2, 1));
                        let decoded = crate::clipboard::decode_png_to_image_data(&img_buf).unwrap();
                        assert_eq!(decoded.bytes.as_ref(), &[255, 0, 128, 255, 0, 255, 64, 255]);
                        break;
                    }
                }
                _ => {}
            }
        }
        t_send.await.unwrap();
    }
}

//! Full-duplex EasyTier Link TCP clipboard & file-transfer channel for Remote Desktop.
//!
//! Runs on a dedicated virtual port (Glass port + 1 or legacy Sunshine base + 3),
//! encrypted by Link and authenticated with a per-session secret.
//! - Transfers **UTF-8 text**, **lossless PNG images**, and **files & nested folders**
//!   in 256 KiB chunks. File contents are streamed, only the manifest is kept in memory.
//! - Zero OBP JSON / base64 overhead and zero NSH JS heap impact.
//! - Mid-transfer preemption: copying a new item while a large file transfer is in flight
//!   immediately cancels the old transfer and streams the new item.

mod paste;
pub(crate) use paste::PasteGate;

use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use openbitfun_link::Link;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::fs::{self, File};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;

use crate::binaries::runtime_state_dir;
use crate::clipboard::{
    fingerprint_file_paths, validate_image_size, ClipboardContent, ClipboardFingerprint,
    OsClipboard, ReadOutcome, MAX_PNG_BYTES, MAX_TEXT_BYTES,
};

const HANDSHAKE_MAGIC: &[u8; 4] = b"OBFC";
const PROTOCOL_VERSION: u8 = 1;
const STATUS_OK: u8 = 0;
const STATUS_UNAUTHORIZED: u8 = 1;

const BIND_TIMEOUT: Duration = Duration::from_secs(8);
// A revision query is cheap on macOS and Windows. On X11 each probe invokes
// the current selection owner, so use a slower cadence there.
const POLL_INTERVAL: Duration =
    Duration::from_millis(if cfg!(target_os = "linux") { 120 } else { 65 });
const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(20);

const CHUNK_BYTES: usize = 256 * 1024;
const MAX_FRAME_META_BYTES: usize = 1024 * 1024;
const MAX_FRAME_PAYLOAD_BYTES: usize = 1024 * 1024;
use crate::transfer_files::{
    check_space, collect_file_manifest, private_dir, safe_join_relative, validate_component,
    MAX_MANIFEST_ENTRIES, MAX_PATH_BYTES,
};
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
// A host only writes receipts to a controller which requested them. Old
// versions ignore unknown frame types and optional SyncControl fields.
const FRAME_REQUEST_RECEIPTS: u8 = 0x0a;
const FRAME_APPLIED: u8 = 0x0b;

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

/// Old peers ignore these additional commit fields. A missing digest keeps
/// the legacy wire format, with mandatory per-entry size and root checks.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FilesCommitMeta {
    transfer_id: u64,
    #[serde(default)]
    entries: Option<usize>,
    #[serde(default)]
    sha256: Option<String>,
}

fn hash_entry(hash: &mut Sha256, entry: &FileEntryBeginMeta) {
    hash.update((entry.rel_path.len() as u64).to_be_bytes());
    hash.update(entry.rel_path.as_bytes());
    hash.update([entry.is_dir as u8, entry.executable as u8]);
    hash.update(entry.size.to_be_bytes());
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncControlMeta {
    enabled: bool,
    #[serde(default)]
    confirms_writes: bool,
}

#[derive(Default)]
struct PeerSyncState {
    primed: bool,
    confirms_writes: bool,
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
                        let handshake = tokio::select! {
                            biased;
                            _ = shutdown_rx.changed() => break,
                            res = server_handshake(&mut stream, &token) => res,
                        };
                        if let Err(err) = handshake {
                            log::debug!("Clipboard channel handshake rejected: {err}");
                            continue;
                        }
                        // Replace any previous desktop controller connection cleanly.
                        if let Some((old_stop, old_task)) = active_conn.take() {
                            let _ = old_stop.send(true);
                            let _ = old_task.await;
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
                                None,
                                conn_stop_rx,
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
        self.enabled.store(enabled, Ordering::Release);
        let _ = self.control_tx.send(enabled);
    }

    pub async fn shutdown(mut self) {
        self.set_enabled(false);
        let _ = self.shutdown_tx.send(true);
        if let Some(mut task) = self.task.take() {
            if tokio::time::timeout(Duration::from_secs(2), &mut task)
                .await
                .is_err()
            {
                task.abort();
                let _ = task.await;
            }
        }
    }
}

impl Drop for HostClipboardServer {
    fn drop(&mut self) {
        self.enabled.store(false, Ordering::Release);
        let _ = self.shutdown_tx.send(true);
    }
}

/// Controller-side full-duplex clipboard & file streaming bridge connected over EasyTier Link.
pub struct ControllerClipboardBridge {
    #[cfg(feature = "viewer")]
    pub(crate) paste: PasteGate,
    shutdown_tx: watch::Sender<bool>,
    task: Option<JoinHandle<()>>,
}

impl ControllerClipboardBridge {
    /// New sessions establish a baseline on each attachment. Reconnecting must
    /// neither send a pre-session clipboard nor replay the last file transfer.
    #[cfg(feature = "viewer")]
    pub(crate) async fn connect_stream(
        link: Arc<Link>,
        target_device_id: String,
        virtual_port: u16,
        token: String,
        initial_enabled: bool,
    ) -> Result<Self, String> {
        let mut stream = connect_channel(&link, &target_device_id, virtual_port, &token).await?;
        let (shutdown_tx, mut stop) = watch::channel(false);
        let paste = PasteGate::default();
        let worker = paste.clone();
        let enabled = Arc::new(AtomicBool::new(initial_enabled));
        let task = tokio::spawn(async move {
            let os = OsClipboard::new();
            let staging = clipboard_staging_root();
            cleanup_stale_staging_dirs(&staging).await;
            loop {
                run_clipboard_peer(
                    stream,
                    os.clone(),
                    enabled.clone(),
                    None,
                    Some(&worker),
                    stop.clone(),
                    staging.clone(),
                )
                .await;
                if *stop.borrow() {
                    break;
                }
                let reconnect = async {
                    let mut backoff = Duration::from_millis(250);
                    loop {
                        tokio::time::sleep(backoff).await;
                        if let Ok(s) =
                            connect_channel(&link, &target_device_id, virtual_port, &token).await
                        {
                            return s;
                        }
                        backoff = (backoff * 2).min(Duration::from_secs(3));
                    }
                };
                tokio::select! {
                    _ = stop.changed() => break,
                    result = reconnect => stream = result,
                }
            }
        });
        Ok(Self {
            paste,
            shutdown_tx,
            task: Some(task),
        })
    }

    pub async fn connect(
        link: Arc<Link>,
        target_device_id: String,
        virtual_port: u16,
        token: String,
        initial_enabled: bool,
    ) -> Result<Self, String> {
        let stream = connect_channel(&link, &target_device_id, virtual_port, &token).await?;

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
                None,
                shutdown_rx,
                clipboard_staging_root(),
            )
            .await;
        });

        Ok(Self {
            #[cfg(feature = "viewer")]
            paste: PasteGate::default(),
            shutdown_tx,
            task: Some(task),
        })
    }

    pub async fn shutdown(mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(mut task) = self.task.take() {
            if tokio::time::timeout(Duration::from_secs(2), &mut task)
                .await
                .is_err()
            {
                task.abort();
                let _ = task.await;
            }
        }
    }
}

impl Drop for ControllerClipboardBridge {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
    }
}

fn clipboard_staging_root() -> PathBuf {
    runtime_state_dir("clipboard-files")
}

// ---------------------------------------------------------------------------
// Handshake
// ---------------------------------------------------------------------------

async fn connect_channel(
    link: &Link,
    device: &str,
    port: u16,
    token: &str,
) -> Result<openbitfun_link::LinkStream, String> {
    let mut stream = crate::viewer_tunnel::connect(link, device, port).await?;
    tokio::time::timeout(Duration::from_secs(5), client_handshake(&mut stream, token))
        .await
        .map_err(|_| "clipboard_handshake_timeout")??;
    Ok(stream)
}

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

    let valid = bool::from(token_buf.as_slice().ct_eq(expected_token.as_bytes()));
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

// ---------------------------------------------------------------------------
// Bidirectional peer loop (shared symmetrically by Host and Controller)
// ---------------------------------------------------------------------------

/// Bind an incoming selection to the connection and to the policy that
/// accepted its first chunk. A disable/enable pair is still a new grant,
/// even if the OS worker was busy for both changes.
fn incoming_clipboard(
    clipboard: &OsClipboard,
    enabled: &Arc<AtomicBool>,
    mut policy: Option<watch::Receiver<bool>>,
    stop: watch::Receiver<bool>,
) -> OsClipboard {
    let enabled = enabled.clone();
    let admitted = policy.as_mut().is_none_or(|rx| *rx.borrow_and_update());
    clipboard.guard_writes(move || {
        admitted
            && enabled.load(Ordering::Acquire)
            && stop.has_changed().is_ok_and(|changed| !changed)
            && policy
                .as_ref()
                .is_none_or(|rx| rx.has_changed().is_ok_and(|changed| !changed))
    })
}

async fn run_clipboard_peer<S>(
    stream: S,
    os_clipboard: OsClipboard,
    enabled: Arc<AtomicBool>,
    mut control_rx: Option<watch::Receiver<bool>>,
    paste: Option<&PasteGate>,
    mut shutdown_rx: watch::Receiver<bool>,
    staging_root: PathBuf,
) where
    S: AsyncRead + AsyncWrite + Send + 'static,
{
    if *shutdown_rx.borrow() {
        return;
    }
    #[cfg(target_os = "linux")]
    let os_clipboard = os_clipboard.observing().await;
    let host = control_rx.is_some();
    let (mut reader, writer) = tokio::io::split(stream);
    let mut writer = crate::burst::Paced::clipboard(writer);
    let state = Arc::new(Mutex::new(PeerSyncState::default()));
    let (tx, mut rx) = mpsc::channel::<OutboundOp>(2);
    let (cancel, mut cancelled) = watch::channel(0u64);
    let mut requests = paste.map(PasteGate::attach);
    let (receipt, applied) = watch::channel(0u64);
    // Neither re-enabling sync nor reconnecting proves that an interrupted
    // selection reached the host. Require another copy in that case.
    let block_unconfirmed = || {
        if let Some(gate) = paste.filter(|_| *applied.borrow() != *cancel.borrow()) {
            gate.set_blocked(true);
        }
    };
    // A background OS read must not replace the peer's newly written
    // fingerprint or queue its own stale snapshot as a new copy.
    let clipboard_io = tokio::sync::Mutex::new(IncomingTransfer::None);

    // Keep both halves scoped to the owning connection. An aborted parent
    // cannot leave a detached reader writing to a former user's clipboard.
    {
        let may_commit = async |transfer_id| {
            let mut incoming = clipboard_io.lock().await;
            let active = || enabled.load(Ordering::Acquire) && transfer_id == *cancel.borrow();
            if !active() {
                return false;
            }
            let selected = still_selected(&os_clipboard, &state).await;
            if !active() {
                return false;
            }
            if matches!(selected, Ok(true)) {
                return true;
            }
            // A change can fit entirely between two polling ticks. Retry
            // an unreadable selection even if its OS token stays the same.
            cancel.send_modify(|id| *id += 1);
            if let Some(gate) = paste {
                gate.set_blocked(true);
            }
            if let Ok(mut guard) = state.lock() {
                guard.last_os_token = None;
                guard.last_fingerprint = None;
                guard.last_raw_image_hash = None;
            }
            if selected.is_ok() && incoming.id().is_some() {
                incoming.discard(None).await;
            }
            false
        };
        let write = async {
            if paste.is_some()
                && write_raw_frame(&mut writer, FRAME_REQUEST_RECEIPTS, &[], &[])
                    .await
                    .is_err()
            {
                return;
            }
            let mut heartbeat = tokio::time::interval(KEEPALIVE_INTERVAL);
            heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                let result = tokio::select! {
                    op = rx.recv() => match op {
                        Some(OutboundOp::SyncControl(value)) => {
                            write_json_frame(&mut writer, FRAME_SYNC_CONTROL, &SyncControlMeta { enabled: value, confirms_writes: true }, &[]).await
                        }
                        Some(OutboundOp::Applied(transfer_id)) => {
                            write_json_frame(&mut writer, FRAME_APPLIED, &TransferIdMeta { transfer_id }, &[]).await
                        }
                        Some(OutboundOp::Content { transfer_id, content }) => {
                            if !enabled.load(Ordering::Acquire) || transfer_id < *cancelled.borrow() { continue; }
                            send_clipboard_content(
                                &mut writer, transfer_id, content, &mut cancelled, may_commit(transfer_id),
                            ).await
                        }
                        None => break,
                    },
                    _ = heartbeat.tick() => write_raw_frame(&mut writer, FRAME_KEEPALIVE, &[], &[]).await,
                };
                if result.is_err() {
                    break;
                }
            }
        };
        let mut policy = control_rx.clone();
        let stop = shutdown_rx.clone();
        let read = async {
            let mut requested_receipts = false;
            let mut receiver = os_clipboard.clone();
            while let Ok(Ok((kind, meta, payload))) =
                tokio::time::timeout(KEEPALIVE_INTERVAL * 3, read_raw_frame(&mut reader)).await
            {
                // Only the authenticated OBP command can change the host's
                // policy. The media channel cannot turn synchronization on.
                if kind == FRAME_SYNC_CONTROL && host {
                    break;
                }
                if kind == FRAME_REQUEST_RECEIPTS {
                    if !host || !meta.is_empty() || !payload.is_empty() {
                        break;
                    }
                    requested_receipts = true;
                    continue;
                }
                if kind == FRAME_APPLIED {
                    if host || paste.is_none() || !payload.is_empty() {
                        break;
                    }
                    let Ok(TransferIdMeta { transfer_id }) = serde_json::from_slice(&meta) else {
                        break;
                    };
                    if transfer_id == *cancel.borrow() {
                        receipt.send_replace(transfer_id);
                    }
                    continue;
                }
                let mut incoming = clipboard_io.lock().await;
                if let Some(policy) = policy.as_mut() {
                    if policy.has_changed().unwrap_or(true) {
                        let _ = policy.borrow_and_update();
                        incoming.discard(None).await;
                    }
                }
                if incoming.id().is_none()
                    && matches!(
                        kind,
                        FRAME_TEXT_CHUNK | FRAME_IMAGE_CHUNK | FRAME_FILES_BEGIN
                    )
                {
                    receiver =
                        incoming_clipboard(&os_clipboard, &enabled, policy.clone(), stop.clone());
                }
                let result = handle_incoming_frame(
                    kind,
                    &meta,
                    payload,
                    &mut incoming,
                    &receiver,
                    &state,
                    &enabled,
                    &staging_root,
                )
                .await;
                drop(incoming);
                let Ok(committed) = result else {
                    break;
                };
                if committed.is_some() {
                    // On either peer an old outgoing file must not delay
                    // the new selection's receipt behind its entire body.
                    cancel.send_modify(|id| *id += 1);
                    if let Some(gate) = paste {
                        // An incoming host selection is already on the
                        // host. Supersede old waiters without echoing it.
                        receipt.send_replace(*cancel.borrow());
                        gate.set_blocked(false);
                    }
                }
                if let Some(id) =
                    committed.filter(|_| requested_receipts && enabled.load(Ordering::Acquire))
                {
                    if tx.send(OutboundOp::Applied(id)).await.is_err() {
                        break;
                    }
                }
                if kind == FRAME_SYNC_CONTROL && !enabled.load(Ordering::Acquire) {
                    block_unconfirmed();
                    cancel.send_modify(|id| *id += 1);
                    receipt.send_replace(*cancel.borrow());
                }
            }
        };
        let poll = async {
            let mut tick = tokio::time::interval(POLL_INTERVAL);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            if let Some(control) = &mut control_rx {
                control.mark_changed();
            }
            loop {
                let waiter = tokio::select! {
                    biased;
                    changed = async {
                        match &mut control_rx {
                            Some(rx) => rx.changed().await.is_ok(),
                            None => std::future::pending::<bool>().await,
                        }
                    } => {
                        if !changed { break; }
                        let active = enabled.load(Ordering::Acquire);
                        if let Ok(mut guard) = state.lock() { guard.primed = false; }
                        cancel.send_modify(|id| *id += 1);
                        if tx.send(OutboundOp::SyncControl(active)).await.is_err() { break; }
                        continue;
                    }
                    request = async {
                        match &mut requests {
                            Some(rx) => rx.recv().await,
                            None => std::future::pending().await,
                        }
                    } => match request { Some(r) => Some(r), None => break },
                    _ = tick.tick() => None,
                };
                if !enabled.load(Ordering::Acquire) {
                    continue;
                }
                let mut incoming = clipboard_io.lock().await;
                if !state.lock().is_ok_and(|s| s.primed) {
                    prime(&os_clipboard, &state).await;
                    continue;
                }
                let change =
                    poll_local_clipboard_change(&os_clipboard, &state, waiter.is_some()).await;
                if !enabled.load(Ordering::Acquire) {
                    continue;
                }
                let Ok(change) = change else {
                    continue;
                };
                if !matches!(change, LocalChange::Unchanged) {
                    // Clearing only revokes this selection and its ACK.
                    // Never send an empty write to the peer's clipboard.
                    cancel.send_modify(|id| *id += 1);
                    if let Some(gate) = paste {
                        gate.set_blocked(matches!(change, LocalChange::Cleared));
                    }
                    // A reverse transfer already in progress predates this
                    // local selection. Release its staging area immediately
                    // and ignore its tail, even if the socket is stalled.
                    if incoming.id().is_some() {
                        incoming.discard(None).await;
                    }
                }
                drop(incoming);
                let expected = *cancel.borrow();
                let pending = *applied.borrow() != expected;
                if let LocalChange::Copied(content) = change {
                    if tx
                        .send(OutboundOp::Content {
                            transfer_id: expected,
                            content,
                        })
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                if let Some(waiter) = waiter {
                    if paste.is_some_and(PasteGate::can_paste)
                        && state.lock().is_ok_and(|s| s.primed && s.confirms_writes)
                    {
                        let _ = waiter.send(paste::Ticket {
                            revision: cancel.subscribe(),
                            applied: applied.clone(),
                            expected,
                            pending,
                        });
                    }
                }
            }
        };

        tokio::select! {
            biased;
            _ = shutdown_rx.changed() => {},
            _ = read => {},
            _ = write => {},
            _ = poll => {},
        }
    }
    block_unconfirmed();
    clipboard_io.into_inner().cleanup().await;
}

// Snapshot only a revision where the OS supplies one. No clipboard payload
// should leave a device just because a viewer opened or a route changed.
async fn prime(os: &OsClipboard, state: &Mutex<PeerSyncState>) {
    let Ok(token) = os.confirmed_change_token().await else {
        return;
    };
    let content = if token.is_none() {
        let Ok(value) = os.read(true).await else {
            return;
        };
        value
    } else {
        None
    };
    if let Ok(mut guard) = state.lock() {
        guard.last_os_token = token;
        guard.last_fingerprint = content.map(|c| c.fingerprint());
        guard.last_raw_image_hash = None;
        guard.primed = true;
    }
}

enum OutboundOp {
    SyncControl(bool),
    Applied(u64),
    Content {
        transfer_id: u64,
        content: ClipboardContent,
    },
}

enum LocalChange {
    Unchanged,
    Cleared,
    Copied(ClipboardContent),
}

// Only check immediately before publishing a staged selection. A token is
// sufficient on Windows, macOS and XFIXES. A tokenless desktop must compare
// the actual selection without re-encoding an unchanged image.
async fn still_selected(os: &OsClipboard, state: &Mutex<PeerSyncState>) -> Result<bool, String> {
    let (token, fingerprint, hint) = {
        let s = state.lock().map_err(|_| "clipboard_unavailable")?;
        (s.last_os_token, s.last_fingerprint, s.last_raw_image_hash)
    };
    let current = os.confirmed_change_token().await?;
    if current.is_some() || token.is_some() {
        return Ok(current == token);
    }
    Ok(match os.read_with_image_hint(true, hint).await? {
        ReadOutcome::Content(c, _) => Some(c.fingerprint()) == fingerprint,
        ReadOutcome::UnchangedImage => true,
        ReadOutcome::Empty => false,
    })
}

async fn poll_local_clipboard_change(
    os_clipboard: &OsClipboard,
    sync_state: &Mutex<PeerSyncState>,
    paste_requested: bool,
) -> Result<LocalChange, String> {
    // XFIXES notifications can be queued behind a local paste shortcut.
    // Only a paste needs the additional server round trip on an idle desktop.
    let os_token = if paste_requested {
        os_clipboard.confirmed_change_token().await?
    } else {
        os_clipboard.change_token()
    };
    let last_raw_hash = {
        let guard = sync_state.lock().map_err(|_| "clipboard_unavailable")?;
        if os_token.is_some() && guard.last_os_token == os_token {
            return Ok(LocalChange::Unchanged);
        }
        guard.last_raw_image_hash
    };

    let observed = os_clipboard
        .read_with_image_hint(true, last_raw_hash)
        .await?;
    // Rendering delayed clipboard formats (especially images) can take
    // longer than the next copy. Never publish the superseded selection.
    if os_token != os_clipboard.change_token() {
        return Err("clipboard_changed".into());
    }
    let mut guard = sync_state.lock().map_err(|_| "clipboard_unavailable")?;
    Ok(observe_local(&mut guard, observed, os_token))
}

fn observe_local(
    guard: &mut PeerSyncState,
    observed: ReadOutcome,
    os_token: Option<i64>,
) -> LocalChange {
    let outbound = match observed {
        ReadOutcome::Content(content, raw_hash) => {
            let fp = content.fingerprint();
            let echo = repeated_selection(guard, &content, fp, os_token);
            guard.last_fingerprint = Some(fp);
            guard.last_raw_image_hash = raw_hash;
            if echo {
                LocalChange::Unchanged
            } else {
                LocalChange::Copied(content)
            }
        }
        ReadOutcome::Empty => {
            // A token-only baseline deliberately has no fingerprint. On
            // tokenless systems, repeated empty polls are not new clears.
            let changed = guard.last_fingerprint.is_some()
                || guard
                    .last_os_token
                    .zip(os_token)
                    .is_some_and(|(a, b)| a != b);
            guard.last_fingerprint = None;
            guard.last_raw_image_hash = None;
            guard.last_staged_roots.clear();
            if changed {
                LocalChange::Cleared
            } else {
                LocalChange::Unchanged
            }
        }
        ReadOutcome::UnchangedImage => LocalChange::Unchanged,
    };
    guard.last_os_token = os_token;
    outbound
}

fn repeated_selection(
    previous: &PeerSyncState,
    content: &ClipboardContent,
    fingerprint: ClipboardFingerprint,
    token: Option<i64>,
) -> bool {
    if let ClipboardContent::Files(paths) = content {
        if is_echo_of_staged_files(paths, &previous.last_staged_roots) {
            return true;
        }
        // Editing a nested file need not change the root's metadata. A new
        // OS copy is authoritative without recursively hashing every folder.
        if previous
            .last_os_token
            .zip(token)
            .is_some_and(|(old, new)| old != new)
        {
            return false;
        }
    }
    previous.last_fingerprint == Some(fingerprint)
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

const SINGLE_FRAME_BYTES: usize = 4096;

fn chunk_end(offset: usize, total: usize) -> usize {
    // The header (including fin) precedes a potentially backpressured
    // payload. Reserve the final byte of a large copy so a cancellation
    // during that payload still wins. Small text stays a single frame.
    if total <= SINGLE_FRAME_BYTES || offset + 1 == total {
        total
    } else {
        (offset + CHUNK_BYTES).min(total - 1)
    }
}

async fn cancel_transfer<W: AsyncWrite + Unpin>(
    writer: &mut W,
    transfer_id: u64,
) -> Result<(), String> {
    write_json_frame(
        writer,
        FRAME_TRANSFER_CANCEL,
        &TransferIdMeta { transfer_id },
        &[],
    )
    .await
}

async fn send_clipboard_content<W: AsyncWrite + Unpin>(
    writer: &mut W,
    transfer_id: u64,
    content: ClipboardContent,
    cancel_rx: &mut watch::Receiver<u64>,
    may_commit: impl std::future::Future<Output = bool>,
) -> Result<(), String> {
    tokio::pin!(may_commit);
    let is_preempted = |rx: &watch::Receiver<u64>| *rx.borrow() > transfer_id;

    match content {
        ClipboardContent::Text(text) => {
            let bytes = text.as_bytes();
            if bytes.len() > MAX_TEXT_BYTES {
                return Err("clipboard_text_too_large".into());
            }
            let total = bytes.len();
            let mut offset = 0usize;
            while offset < total {
                if is_preempted(cancel_rx) {
                    return cancel_transfer(writer, transfer_id).await;
                }
                let end = chunk_end(offset, total);
                let fin = end == total;
                if fin && offset > 0 && !may_commit.as_mut().await {
                    return cancel_transfer(writer, transfer_id).await;
                }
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
            validate_image_size(width, height)?;
            let total = png_bytes.len();
            if total == 0 || total > MAX_PNG_BYTES {
                return Err("clipboard_invalid_png".into());
            }
            let mut offset = 0usize;
            while offset < total {
                if is_preempted(cancel_rx) {
                    return cancel_transfer(writer, transfer_id).await;
                }
                let end = chunk_end(offset, total);
                let fin = end == total;
                if fin && offset > 0 && !may_commit.as_mut().await {
                    return cancel_transfer(writer, transfer_id).await;
                }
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
            if is_preempted(cancel_rx) || manifest.roots.is_empty() || manifest.entries.is_empty() {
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

            let mut digest = Sha256::new();
            let entries = manifest.entries.len();
            let mut buf = vec![0u8; CHUNK_BYTES];
            for entry in manifest.entries {
                if is_preempted(cancel_rx) {
                    return cancel_transfer(writer, transfer_id).await;
                }

                let metadata = FileEntryBeginMeta {
                    transfer_id,
                    rel_path: entry.rel_path,
                    is_dir: entry.is_dir,
                    size: entry.size,
                    executable: entry.executable,
                };
                hash_entry(&mut digest, &metadata);
                write_json_frame(writer, FRAME_FILE_ENTRY_BEGIN, &metadata, &[]).await?;
                if entry.is_dir {
                    continue;
                }

                let mut file = entry.source.open().await?;
                let mut remaining = entry.size;

                loop {
                    if is_preempted(cancel_rx) {
                        return cancel_transfer(writer, transfer_id).await;
                    }
                    let n = file
                        .read(&mut buf)
                        .await
                        .map_err(|e| format!("failed reading clipboard file: {e}"))?;
                    if is_preempted(cancel_rx) {
                        return cancel_transfer(writer, transfer_id).await;
                    }
                    if n == 0 {
                        if remaining != 0 {
                            return Err("clipboard_file_changed".into());
                        }
                        entry.source.verify(&file).await?;
                        break;
                    }
                    remaining = remaining
                        .checked_sub(n as u64)
                        .ok_or("clipboard_file_changed")?;
                    digest.update(&buf[..n]);
                    write_json_frame(
                        writer,
                        FRAME_FILE_CHUNK,
                        &TransferIdMeta { transfer_id },
                        &buf[..n],
                    )
                    .await?;
                }
            }

            if is_preempted(cancel_rx) || !may_commit.as_mut().await {
                return cancel_transfer(writer, transfer_id).await;
            }
            write_json_frame(
                writer,
                FRAME_FILES_COMMIT,
                &FilesCommitMeta {
                    transfer_id,
                    entries: Some(entries),
                    sha256: Some(format!("{:x}", digest.finalize())),
                },
                &[],
            )
            .await
        }
    }
}

// ---------------------------------------------------------------------------
// Inbound reassembly & OS clipboard application
// ---------------------------------------------------------------------------

#[derive(Default)]
struct ReceivedManifest {
    outstanding_roots: HashSet<String>,
    directories: HashSet<String>,
    path_bytes: usize,
    count: usize,
    digest: Sha256,
}

impl ReceivedManifest {
    fn new(roots: &[String]) -> Result<Self, String> {
        if roots.is_empty() || roots.len() > MAX_MANIFEST_ENTRIES {
            return Err("clipboard_invalid_file_selection".into());
        }
        let mut manifest = Self::default();
        for root in roots {
            validate_component(root)?;
            if !manifest.outstanding_roots.insert(root.clone()) {
                return Err("clipboard_duplicate_root".into());
            }
        }
        Ok(manifest)
    }

    fn begin_entry(&mut self, meta: &FileEntryBeginMeta) -> Result<(), String> {
        self.count += 1;
        self.path_bytes = self.path_bytes.saturating_add(meta.rel_path.len());
        if self.count > MAX_MANIFEST_ENTRIES || self.path_bytes > MAX_PATH_BYTES {
            return Err("clipboard_manifest_too_large".into());
        }
        let known_parent = match meta.rel_path.rsplit_once('/') {
            Some((parent, _)) => self.directories.contains(parent),
            None => self.outstanding_roots.remove(&meta.rel_path),
        };
        if !known_parent {
            return Err("clipboard_undeclared_path".into());
        }
        if meta.is_dir {
            if meta.size != 0 || meta.executable || !self.directories.insert(meta.rel_path.clone())
            {
                return Err("clipboard_invalid_directory".into());
            }
        }
        hash_entry(&mut self.digest, meta);
        Ok(())
    }

    fn verify(&self, commit: &FilesCommitMeta) -> Result<(), String> {
        if !self.outstanding_roots.is_empty() || self.count == 0 {
            return Err("clipboard_missing_file".into());
        }
        match (commit.entries, commit.sha256.as_deref()) {
            (None, None) => Ok(()), // Pre-digest v1 peers still undergo exact per-file size checks.
            (Some(total), Some(hash))
                if total == self.count
                    && hash == format!("{:x}", self.digest.clone().finalize()) =>
            {
                Ok(())
            }
            _ => Err("clipboard_integrity_failed".into()),
        }
    }
}

enum IncomingTransfer {
    None,
    // Ordered, connection-local high water mark, never a clipboard payload.
    Discarded(u64),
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
        manifest: Box<ReceivedManifest>,
    },
}

struct OpenStagedFile {
    path: PathBuf,
    file: File,
    remaining: u64,
    executable: bool,
}

impl IncomingTransfer {
    fn id(&self) -> Option<u64> {
        match self {
            Self::Text { transfer_id, .. }
            | Self::Files { transfer_id, .. }
            | Self::Image { transfer_id, .. } => Some(*transfer_id),
            Self::None | Self::Discarded(_) => None,
        }
    }

    async fn discard(&mut self, id: Option<u64>) {
        let previous = match self {
            Self::Discarded(old) => Some(*old),
            _ => self.id(),
        };
        if let Some(last) = previous.max(id) {
            self.cleanup().await;
            *self = Self::Discarded(last);
        }
    }

    async fn validate_commit(&mut self, meta_bytes: &[u8]) -> Result<(), String> {
        let commit: FilesCommitMeta =
            serde_json::from_slice(meta_bytes).map_err(|_| "invalid FilesCommit meta")?;
        if self.id() != Some(commit.transfer_id) {
            return Err("clipboard_transfer_id_mismatch".into());
        }
        self.finish_current_file().await?;
        match self {
            Self::Files { manifest, .. } => manifest.verify(&commit),
            _ => Err("clipboard_missing_file".into()),
        }
    }

    async fn finish_current_file(&mut self) -> Result<(), String> {
        if let Self::Files { current_file, .. } = self {
            if let Some(mut open) = current_file.take() {
                if open.remaining != 0 {
                    return Err("clipboard_file_incomplete".into());
                }
                open.file
                    .flush()
                    .await
                    .map_err(|e| format!("failed to flush staged file: {e}"))?;
                drop(open.file);
                #[cfg(unix)]
                if open.executable {
                    use std::os::unix::fs::PermissionsExt;
                    fs::set_permissions(&open.path, std::fs::Permissions::from_mode(0o700))
                        .await
                        .map_err(|e| format!("failed to set executable bit: {e}"))?;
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
    enabled: &AtomicBool,
    staging_root: &Path,
) -> Result<Option<u64>, String> {
    // All payload frames share transferId, including legacy senders that
    // have no offset or first-chunk flag. Remember a suppressed transfer
    // even if its first chunk arrived while synchronization was off.
    if matches!(frame_type, FRAME_TEXT_CHUNK..=FRAME_FILES_COMMIT) {
        let active = enabled.load(Ordering::Acquire);
        if !active || matches!(incoming, IncomingTransfer::Discarded(_)) {
            let id = serde_json::from_slice::<TransferIdMeta>(meta_bytes)
                .map_err(|_| "invalid clipboard transfer id")?
                .transfer_id;
            if !active {
                incoming.discard(Some(id)).await;
                return Ok(None);
            }
            if matches!(incoming, IncomingTransfer::Discarded(old) if id <= *old) {
                return Ok(None);
            }
            *incoming = IncomingTransfer::None;
        }
    }
    match frame_type {
        FRAME_KEEPALIVE => Ok(None),
        FRAME_SYNC_CONTROL => {
            let meta: SyncControlMeta = serde_json::from_slice(meta_bytes)
                .map_err(|e| format!("invalid SyncControl meta: {e}"))?;
            let changed = enabled.swap(meta.enabled, Ordering::AcqRel) != meta.enabled;
            if !meta.enabled {
                incoming.discard(None).await;
            }
            if changed {
                if let Ok(mut guard) = sync_state.lock() {
                    guard.primed = false;
                }
            }
            if let Ok(mut guard) = sync_state.lock() {
                guard.confirms_writes = meta.confirms_writes;
            }
            Ok(None)
        }
        FRAME_TRANSFER_CANCEL => {
            let cancel: TransferIdMeta =
                serde_json::from_slice(meta_bytes).map_err(|_| "invalid clipboard cancellation")?;
            if incoming.id() == Some(cancel.transfer_id) {
                if matches!(incoming, IncomingTransfer::Files { .. }) {
                    // A new FilesBegin is an unambiguous restart, even if
                    // an older peer reuses the cancelled manifest id.
                    incoming.cleanup().await;
                } else {
                    incoming.discard(None).await;
                }
            }
            Ok(None)
        }
        FRAME_TEXT_CHUNK => {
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
                if bytes.len().saturating_add(payload.len()) > MAX_TEXT_BYTES {
                    return Err("clipboard_text_too_large".into());
                }
                bytes.extend_from_slice(&payload);
            }
            if meta.fin {
                if let IncomingTransfer::Text { bytes, .. } =
                    std::mem::replace(incoming, IncomingTransfer::None)
                {
                    // A legacy empty selection must not erase an unrelated
                    // local clipboard or authorize a paste of its contents.
                    if bytes.is_empty() {
                        return Ok(None);
                    }
                    let text = String::from_utf8(bytes)
                        .map_err(|e| format!("invalid UTF-8 in clipboard text: {e}"))?;
                    apply_received_content(os_clipboard, sync_state, ClipboardContent::Text(text))
                        .await?;
                    return Ok(Some(meta.transfer_id));
                }
            }
            Ok(None)
        }
        FRAME_IMAGE_CHUNK => {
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
            if let IncomingTransfer::Image {
                width,
                height,
                png_bytes,
                ..
            } = incoming
            {
                validate_image_size(meta.width, meta.height)?;
                if *width != meta.width || *height != meta.height {
                    return Err("clipboard_image_dimensions_mismatch".into());
                }
                if png_bytes.len().saturating_add(payload.len()) > MAX_PNG_BYTES {
                    return Err("clipboard_image_too_large".into());
                }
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
                    return Ok(Some(meta.transfer_id));
                }
            }
            Ok(None)
        }
        FRAME_FILES_BEGIN => {
            let meta: FilesBeginMeta = serde_json::from_slice(meta_bytes)
                .map_err(|e| format!("invalid FilesBegin meta: {e}"))?;
            incoming.cleanup().await;

            let manifest = Box::new(ReceivedManifest::new(&meta.roots)?);
            let dir_name = format!("t-{}-{}", meta.transfer_id, uuid::Uuid::new_v4().simple());
            let staging_dir = staging_root.join(dir_name);
            let root_paths = meta
                .roots
                .iter()
                .map(|name| staging_dir.join(name))
                .collect();
            fs::create_dir_all(staging_root)
                .await
                .map_err(|e| format!("failed to create clipboard root: {e}"))?;
            private_dir(&staging_dir).await?;
            *incoming = IncomingTransfer::Files {
                transfer_id: meta.transfer_id,
                staging_dir,
                root_paths,
                current_file: None,
                manifest,
            };
            Ok(None)
        }
        FRAME_FILE_ENTRY_BEGIN => {
            let meta: FileEntryBeginMeta = serde_json::from_slice(meta_bytes)
                .map_err(|e| format!("invalid FileEntryBegin meta: {e}"))?;
            if incoming.id() != Some(meta.transfer_id) {
                return Err("clipboard_transfer_id_mismatch".into());
            }
            incoming.finish_current_file().await?;
            let IncomingTransfer::Files {
                staging_dir,
                current_file,
                manifest,
                ..
            } = incoming
            else {
                return Err("clipboard_missing_manifest".into());
            };
            let target_path = safe_join_relative(staging_dir, &meta.rel_path)?;
            manifest.begin_entry(&meta)?;
            if meta.is_dir {
                private_dir(&target_path).await?;
            } else {
                check_space(staging_dir, meta.size).await?;
                let file = File::create_new(&target_path)
                    .await
                    .map_err(|e| format!("failed to create staged file: {e}"))?;
                *current_file = Some(OpenStagedFile {
                    path: target_path,
                    file,
                    remaining: meta.size,
                    executable: meta.executable,
                });
            }
            Ok(None)
        }
        FRAME_FILE_CHUNK => {
            let meta: TransferIdMeta = serde_json::from_slice(meta_bytes)
                .map_err(|e| format!("invalid FileChunk meta: {e}"))?;
            let IncomingTransfer::Files {
                transfer_id,
                current_file: Some(open),
                manifest,
                ..
            } = incoming
            else {
                return Err("clipboard_missing_file".into());
            };
            if *transfer_id != meta.transfer_id {
                return Err("clipboard_transfer_id_mismatch".into());
            }
            open.remaining = open
                .remaining
                .checked_sub(payload.len() as u64)
                .ok_or("clipboard_file_size_exceeded")?;
            open.file
                .write_all(&payload)
                .await
                .map_err(|e| format!("failed writing staged clipboard file: {e}"))?;
            manifest.digest.update(&payload);
            Ok(None)
        }
        FRAME_FILES_COMMIT => {
            incoming.validate_commit(meta_bytes).await?;
            let IncomingTransfer::Files {
                transfer_id,
                staging_dir,
                root_paths,
                ..
            } = incoming
            else {
                return Err("clipboard_missing_manifest".into());
            };
            // Keep ownership until the OS accepts the complete selection. The
            // connection's cleanup path removes abandoned or rejected batches.
            if enabled.load(Ordering::Acquire) {
                apply_received_files(
                    os_clipboard,
                    sync_state,
                    staging_dir.clone(),
                    root_paths.clone(),
                )
                .await?;
                let committed = *transfer_id;
                *incoming = IncomingTransfer::None;
                return Ok(Some(committed));
            } else {
                incoming.cleanup().await;
            }
            Ok(None)
        }

        other => {
            log::debug!("Ignoring unknown clipboard frame type 0x{other:02x}");
            Ok(None)
        }
    }
}

async fn apply_received_content(
    os_clipboard: &OsClipboard,
    sync_state: &Arc<Mutex<PeerSyncState>>,
    content: ClipboardContent,
) -> Result<(), String> {
    let fp = content.fingerprint();
    let stamp = os_clipboard.write_with_stamp(content).await?;
    if let Ok(mut guard) = sync_state.lock() {
        guard.last_os_token = stamp.token;
        guard.last_fingerprint = Some(fp);
        guard.last_raw_image_hash = stamp.pixel_hash;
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
// Only staging directories generated by this channel can be garbage collected.
fn is_staging_name(name: &str) -> bool {
    let Some((id, uuid)) = name.strip_prefix("t-").and_then(|v| v.split_once('-')) else {
        return false;
    };
    id.parse::<u64>().is_ok() && uuid.len() == 32 && uuid.bytes().all(|b| b.is_ascii_hexdigit())
}

async fn cleanup_stale_staging_dirs(root: &Path) {
    let Ok(mut entries) = fs::read_dir(root).await else {
        return;
    };
    let now = SystemTime::now();
    while let Ok(Some(entry)) = entries.next_entry().await {
        if !entry.file_name().to_str().is_some_and(is_staging_name) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(entry.path()).await else {
            continue;
        };
        if !meta.is_dir() || meta.is_symlink() {
            continue;
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes() & 0x400 != 0 {
                continue;
            }
        }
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
    if meta.len() > MAX_FRAME_META_BYTES || payload.len() > MAX_FRAME_PAYLOAD_BYTES {
        return Err("clipboard_frame_too_large".into());
    }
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

    #[test]
    fn clipboard_clear_is_a_transition_and_recopying_identical_content_is_fresh() {
        let dir = tempfile::tempdir().unwrap();
        let paths = vec![dir.path().to_owned()];
        for token in [None, Some(10)] {
            let mut state = PeerSyncState {
                last_os_token: token,
                ..Default::default()
            };
            assert!(matches!(
                observe_local(&mut state, ReadOutcome::Empty, token),
                LocalChange::Unchanged
            ));
            if token.is_some() {
                // Initial attachment reads only a token on macOS, Windows and XFIXES.
                assert!(matches!(
                    observe_local(&mut state, ReadOutcome::Empty, Some(11)),
                    LocalChange::Cleared
                ));
            }
            for content in [
                ClipboardContent::Text("same".into()),
                ClipboardContent::ImagePng {
                    width: 1,
                    height: 1,
                    png_bytes: vec![1],
                },
                ClipboardContent::Files(paths.clone()),
            ] {
                state.last_fingerprint = Some(content.fingerprint());
                state.last_raw_image_hash = Some(13);
                state.last_staged_roots = paths.clone();
                let empty = token.map(|_| 12);
                assert!(matches!(
                    observe_local(&mut state, ReadOutcome::Empty, empty),
                    LocalChange::Cleared
                ));
                assert!(state.last_raw_image_hash.is_none() && state.last_staged_roots.is_empty());
                assert!(matches!(
                    observe_local(&mut state, ReadOutcome::Empty, empty),
                    LocalChange::Unchanged
                ));
                assert!(matches!(
                    observe_local(
                        &mut state,
                        ReadOutcome::Content(content, None),
                        token.map(|_| 13)
                    ),
                    LocalChange::Copied(_)
                ));
            }
        }
    }

    #[cfg(feature = "viewer")]
    #[tokio::test]
    async fn clipboard_clear_blocks_an_old_ack_until_a_new_local_or_host_copy() {
        let root = tempfile::tempdir().unwrap();
        let (os, selection) = OsClipboard::test_selection();
        let gate = PasteGate::default();
        let worker = gate.clone();
        let (stop, shutdown) = watch::channel(false);
        let (viewer, mut remote) = tokio::io::duplex(4096);
        let stage = root.path().to_owned();
        let task = tokio::spawn(async move {
            run_clipboard_peer(
                viewer,
                os,
                Arc::new(AtomicBool::new(true)),
                None,
                Some(&worker),
                shutdown,
                stage,
            )
            .await;
        });
        tokio::time::timeout(Duration::from_secs(3), async {
            assert_eq!(
                read_raw_frame(&mut remote).await.unwrap().0,
                FRAME_REQUEST_RECEIPTS
            );
            write_json_frame(
                &mut remote,
                FRAME_SYNC_CONTROL,
                &SyncControlMeta {
                    enabled: true,
                    confirms_writes: true,
                },
                &[],
            )
            .await
            .unwrap();
            // An initially empty controller leaves the host's local paste available.
            while gate.prepare().await.is_err() {
                tokio::task::yield_now().await;
            }
            *selection.lock().unwrap() = Some(ClipboardContent::Text("first".into()));
            let request = gate.clone();
            let pending = tokio::spawn(async move { request.prepare().await });
            let id = loop {
                let (kind, meta, payload) = read_raw_frame(&mut remote).await.unwrap();
                if kind == FRAME_KEEPALIVE {
                    continue;
                }
                assert_eq!(kind, FRAME_TEXT_CHUNK);
                assert_eq!(payload, b"first");
                break serde_json::from_slice::<TransferIdMeta>(&meta).unwrap();
            };
            // Stall a simultaneous incoming folder before its commit.
            write_json_frame(
                &mut remote,
                FRAME_FILES_BEGIN,
                &FilesBeginMeta {
                    transfer_id: 20,
                    roots: vec!["folder".into()],
                },
                &[],
            )
            .await
            .unwrap();
            while std::fs::read_dir(root.path()).unwrap().next().is_none() {
                tokio::task::yield_now().await;
            }
            *selection.lock().unwrap() = None;
            write_json_frame(&mut remote, FRAME_APPLIED, &id, &[])
                .await
                .unwrap();
            assert!(pending.await.unwrap().is_err());
            assert!(gate.prepare().await.is_err());
            assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);
            write_json_frame(
                &mut remote,
                FRAME_FILES_COMMIT,
                &TransferIdMeta { transfer_id: 20 },
                &[],
            )
            .await
            .unwrap();
            write_json_frame(
                &mut remote,
                FRAME_TEXT_CHUNK,
                &TextChunkMeta {
                    transfer_id: 21,
                    fin: true,
                },
                b"fresh",
            )
            .await
            .unwrap();
            while selection.lock().unwrap().is_none() {
                tokio::task::yield_now().await;
            }
            gate.prepare().await.unwrap();
            assert_eq!(
                *selection.lock().unwrap(),
                Some(ClipboardContent::Text("fresh".into()))
            );
            stop.send_replace(true);
            task.await.unwrap();
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn clipboard_clear_during_the_last_payload_prevents_commit() {
        let root = tempfile::tempdir().unwrap();
        for content in [
            ClipboardContent::Text("a".repeat(8192)),
            ClipboardContent::ImagePng {
                width: 32,
                height: 64,
                png_bytes: vec![1; 8192],
            },
            ClipboardContent::Files(vec![root.path().to_owned()]),
        ] {
            let folder = matches!(content, ClipboardContent::Files(_));
            let before_next_poll = matches!(content, ClipboardContent::Text(_));
            let (os, selection) = OsClipboard::test_selection();
            *selection.lock().unwrap() = Some(content.clone());
            let state = Mutex::new(PeerSyncState {
                last_fingerprint: Some(content.fingerprint()),
                ..Default::default()
            });
            assert!(still_selected(&os, &state).await.unwrap());
            let (mut writer, mut reader) = tokio::io::duplex(if folder { 1 } else { 512 });
            let (cancel, mut cancelled) = watch::channel(7u64);
            let sender = tokio::spawn(async move {
                let check = async { still_selected(&os, &state).await.unwrap() };
                send_clipboard_content(&mut writer, 7, content, &mut cancelled, check)
                    .await
                    .unwrap();
            });
            if folder {
                assert_eq!(
                    read_raw_frame(&mut reader).await.unwrap().0,
                    FRAME_FILES_BEGIN
                );
            }
            let first = [reader.read_u8().await.unwrap()];
            if before_next_poll {
                *selection.lock().unwrap() = None;
            } else {
                cancel.send_replace(8);
            }
            let mut reader = AsyncReadExt::chain(&first[..], reader);
            let (_, meta, _) = read_raw_frame(&mut reader).await.unwrap();
            if !folder {
                assert!(!serde_json::from_slice::<TextChunkMeta>(&meta).unwrap().fin);
            }
            assert_eq!(
                read_raw_frame(&mut reader).await.unwrap().0,
                FRAME_TRANSFER_CANCEL
            );
            sender.await.unwrap();
        }
    }

    #[test]
    fn queued_selection_cannot_survive_detach_reenable_or_connection_replacement() {
        let (os, _) = OsClipboard::test_selection();
        let enabled = Arc::new(AtomicBool::new(true));
        let (control, policy) = watch::channel(true);
        let (stop, stopped) = watch::channel(false);
        let incoming = || incoming_clipboard(&os, &enabled, Some(policy.clone()), stopped.clone());
        let first = incoming();
        assert!(first.writes_allowed());
        control.send_replace(false);
        control.send_replace(true);
        assert!(!first.writes_allowed());
        let next = incoming();
        assert!(next.writes_allowed());
        stop.send_replace(true);
        assert!(!next.writes_allowed());
    }
    use crate::clipboard::encode_rgba_to_png;

    #[test]
    fn recopied_folders_can_have_the_same_root_fingerprint_but_staged_files_never_echo() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("child");
        std::fs::create_dir(&nested).unwrap();
        let paths = vec![dir.path().to_owned()];
        let content = ClipboardContent::Files(paths.clone());
        let mut state = PeerSyncState {
            last_os_token: Some(4),
            last_fingerprint: Some(content.fingerprint()),
            ..Default::default()
        };
        std::fs::write(nested.join("new"), b"updated").unwrap();
        let current = content.fingerprint();
        assert!(repeated_selection(&state, &content, current, Some(4)));
        assert!(repeated_selection(&state, &content, current, None));
        assert!(!repeated_selection(&state, &content, current, Some(5)));
        state.last_staged_roots = paths;
        state.last_fingerprint = None;
        assert!(repeated_selection(&state, &content, current, Some(5)));
    }

    #[test]
    fn file_roots_and_paths_are_portable_and_bounded() {
        let temp = tempfile::tempdir().unwrap();
        for name in [
            "CON", "nul.txt", "com1.log", "a\\b", "D:notes", "x:zone", "a/b", "..", "x. ", "x\0",
        ] {
            assert!(
                ReceivedManifest::new(&[name.to_owned()]).is_err(),
                "{name:?}"
            );
        }
        assert!(ReceivedManifest::new(&["x".into(), "x".into()]).is_err());
        assert!(safe_join_relative(temp.path(), &"x/".repeat(150)).is_err());
        assert!(is_staging_name("t-741-00112233445566778899aabbccddeeff"));
        assert!(!is_staging_name("t-741-other"));
        let mut used = HashSet::new();
        for (input, expected) in [
            ("中文.txt", "中文.txt"),
            ("a:note", "a_note"),
            ("NUL.txt", "_NUL.txt"),
            ("A.TXT", "A.TXT"),
            ("a.txt", "a (2).txt"),
        ] {
            assert_eq!(
                crate::transfer_files::unique_name(input, &mut used).unwrap(),
                expected
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn manifest_refuses_links_unreadable_entries_and_path_swaps() {
        use std::os::unix::fs::symlink;
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("chosen");
        let other = temp.path().join("other");
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(&other, "bb").unwrap();
        let file = dir.join("item");
        std::fs::write(&file, "aa").unwrap();
        let manifest = collect_file_manifest(std::slice::from_ref(&dir)).unwrap();
        let entry = &manifest.entries[1];
        assert!(entry.source.open().await.is_ok());
        std::fs::remove_file(&file).unwrap();
        assert!(collect_file_manifest(&[other.clone(), file.clone()]).is_err());
        symlink(&other, &file).unwrap();
        assert!(entry.source.open().await.is_err());
        assert!(collect_file_manifest(&[file]).is_err());
        assert!(collect_file_manifest(&[dir]).is_err());
    }

    #[tokio::test]
    async fn never_resume_a_partial_selection_across_a_sync_change() {
        use serde_json::json;
        let root = tempfile::tempdir().unwrap();
        let os = OsClipboard::test_selection().0.guard_writes(|| false);
        let state = Arc::new(Mutex::new(PeerSyncState::default()));
        let enabled = AtomicBool::new(true);
        let mut incoming = IncomingTransfer::None;
        macro_rules! frame {
            ($kind:expr, $meta:expr, $data:expr) => {
                assert_eq!(
                    handle_incoming_frame(
                        $kind,
                        &serde_json::to_vec(&$meta).unwrap(),
                        $data,
                        &mut incoming,
                        &os,
                        &state,
                        &enabled,
                        root.path(),
                    )
                    .await
                    .unwrap(),
                    None
                )
            };
        }
        let text = |id, fin| json!({"transferId":id, "fin":fin});
        // No offset or first-chunk marker in the old wire format.
        frame!(FRAME_TEXT_CHUNK, text(5, false), b"before".to_vec());
        frame!(FRAME_SYNC_CONTROL, json!({"enabled":false}), vec![]);
        frame!(FRAME_SYNC_CONTROL, json!({"enabled":true}), vec![]);
        frame!(FRAME_TEXT_CHUNK, text(5, true), b"after".to_vec());
        assert!(matches!(incoming, IncomingTransfer::Discarded(5)));

        enabled.store(false, Ordering::Release);
        frame!(FRAME_TEXT_CHUNK, text(6, false), b"during".to_vec());
        enabled.store(true, Ordering::Release);
        frame!(FRAME_TEXT_CHUNK, text(6, true), b"tail".to_vec());
        assert!(matches!(incoming, IncomingTransfer::Discarded(6)));

        let image = |fin| json!({"transferId":7,"width":1,"height":1,"fin":fin});
        frame!(FRAME_IMAGE_CHUNK, image(false), vec![0]);
        enabled.store(false, Ordering::Release);
        frame!(FRAME_IMAGE_CHUNK, image(false), vec![1]);
        enabled.store(true, Ordering::Release);
        frame!(FRAME_IMAGE_CHUNK, image(true), vec![2]);

        frame!(
            FRAME_FILES_BEGIN,
            json!({"transferId":8,"roots":["test"]}),
            vec![]
        );
        frame!(FRAME_SYNC_CONTROL, json!({"enabled":false}), vec![]);
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);
        frame!(FRAME_SYNC_CONTROL, json!({"enabled":true}), vec![]);
        frame!(FRAME_FILES_COMMIT, json!({"transferId":8}), vec![]);
        frame!(FRAME_TEXT_CHUNK, text(9, false), b"fresh".to_vec());
        assert!(
            matches!(incoming, IncomingTransfer::Text { transfer_id: 9, ref bytes } if bytes == b"fresh")
        );
    }

    #[tokio::test]
    async fn rejects_partial_or_invalid_files_before_writing_the_clipboard() {
        use serde_json::json;
        let root = tempfile::tempdir().unwrap();
        let (dummy_os, selection) = OsClipboard::test_selection();
        let state = Arc::new(Mutex::new(PeerSyncState::default()));
        let active = Arc::new(AtomicBool::new(true));
        let mut incoming = IncomingTransfer::None;
        macro_rules! frame {
            ($kind:expr,$meta:expr,$data:expr) => {
                handle_incoming_frame(
                    $kind,
                    &serde_json::to_vec(&$meta).unwrap(),
                    $data,
                    &mut incoming,
                    &dummy_os,
                    &state,
                    &active,
                    root.path(),
                )
                .await
            };
        }
        let private = Some(ClipboardContent::Text("private".into()));
        *selection.lock().unwrap() = private.clone();
        assert_eq!(
            frame!(FRAME_TEXT_CHUNK, json!({"transferId":3,"fin":true}), vec![]).unwrap(),
            None
        );
        assert_eq!(*selection.lock().unwrap(), private);
        let id = json!({"transferId":4});
        let begin = json!({"transferId":4,"roots":["doc"]});
        let entry =
            json!({"transferId":4,"relPath":"doc","size":2,"isDir":false,"executable":false});
        frame!(FRAME_FILES_BEGIN, begin, vec![]).unwrap();
        assert!(frame!(FRAME_FILE_CHUNK, id, vec![0]).is_err());
        assert!(frame!(FRAME_FILES_COMMIT, id, vec![]).is_err());
        frame!(FRAME_FILE_ENTRY_BEGIN, entry, vec![]).unwrap();
        frame!(FRAME_FILE_CHUNK, id, vec![0]).unwrap();
        assert!(frame!(FRAME_FILES_COMMIT, id, vec![]).is_err());
        incoming.cleanup().await;
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);

        frame!(FRAME_FILES_BEGIN, begin, vec![]).unwrap();
        frame!(FRAME_FILE_ENTRY_BEGIN, entry, vec![]).unwrap();
        assert!(frame!(FRAME_FILE_CHUNK, id, vec![0; 3]).is_err());
        frame!(FRAME_TRANSFER_CANCEL, json!({"transferId":1}), vec![]).unwrap();
        assert_eq!(incoming.id(), Some(4));
        frame!(FRAME_TRANSFER_CANCEL, id, vec![]).unwrap();
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);

        frame!(FRAME_FILES_BEGIN, begin, vec![]).unwrap();
        let mut invalid = entry.clone();
        invalid["relPath"] = json!("other/doc");
        assert!(frame!(FRAME_FILE_ENTRY_BEGIN, invalid, vec![]).is_err());
        frame!(FRAME_FILES_BEGIN, begin, vec![]).unwrap();
        frame!(FRAME_FILE_ENTRY_BEGIN, entry, vec![]).unwrap();
        frame!(FRAME_FILE_CHUNK, id, vec![0; 2]).unwrap();
        assert!(frame!(
            FRAME_FILES_COMMIT,
            json!({"transferId":4,"entries":1,"sha256":"bad"}),
            vec![]
        )
        .is_err());
        // Older peers commit with just a transfer id, still subject to size checks.
        incoming
            .validate_commit(&serde_json::to_vec(&id).unwrap())
            .await
            .unwrap();
        incoming.cleanup().await;
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);

        let image = json!({"transferId":5,"width":4,"height":1,"fin":false});
        frame!(FRAME_IMAGE_CHUNK, image, vec![0]).unwrap();
        assert!(frame!(
            FRAME_IMAGE_CHUNK,
            json!({"transferId":5,"width":3,"height":1,"fin":true}),
            vec![0]
        )
        .is_err());
        assert!(frame!(
            FRAME_IMAGE_CHUNK,
            json!({"transferId":5,"width":16384,"height":16384,"fin":true}),
            vec![0]
        )
        .is_err());
    }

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
                async { true },
            )
            .await
            .unwrap();
        });

        let mut incoming = IncomingTransfer::None;
        let mut staged_roots: Option<(PathBuf, Vec<PathBuf>)> = None;
        let (dummy_os, _) = OsClipboard::test_selection();
        while let Ok((ft, meta, payload)) = read_raw_frame(&mut reader).await {
            if ft == FRAME_FILES_COMMIT {
                let commit: FilesCommitMeta = serde_json::from_slice(&meta).unwrap();
                assert!(commit.entries.is_some());
                assert_eq!(commit.sha256.unwrap().len(), 64);
                incoming.validate_commit(&meta).await.unwrap();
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
            send_clipboard_content(
                &mut tw,
                8,
                ClipboardContent::Text(huge_text),
                &mut crx2,
                async { true },
            )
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
                async { true },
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

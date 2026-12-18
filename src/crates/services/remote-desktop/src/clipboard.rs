//! Native OS clipboard engine for Remote Desktop sessions.
//!
//! Supports all three native OS clipboard content kinds with zero artificial size caps:
//! 1. **Files & Folders** (`NSPasteboard` file URLs on macOS, Win32 `CF_HDROP` on Windows,
//!    X11/Wayland `text/uri-list` on Linux) — checked first so copying files in Finder or
//!    Explorer transfers the real files/directories instead of just their filename text.
//! 2. **Text** (unlimited UTF-8 / multiline / CJK).
//! 3. **Images / Screenshots** (lossless PNG over the wire, decoded to native RGBA `ImageData`).
//!
//! Performance & OS friendliness:
//! - macOS checks `[[NSPasteboard generalPasteboard] changeCount]` before touching pasteboard data.
//! - Windows checks `GetClipboardSequenceNumber()` before calling `OpenClipboard`, avoiding any
//!   clipboard lock contention with Excel, Explorer, or other desktop apps.
//! - A dedicated long-lived worker thread holds the `arboard::Clipboard` handle so Linux X11
//!   selection ownership persists after writing.

use std::borrow::Cow;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex};
use std::time::UNIX_EPOCH;

use arboard::ImageData;
use base64::Engine;
use image::codecs::png::PngEncoder;
use image::{ExtendedColorType, ImageEncoder, ImageFormat};

/// Full native clipboard payload observed on or written to the OS clipboard.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClipboardContent {
    Text(String),
    ImagePng {
        width: u32,
        height: u32,
        png_bytes: Vec<u8>,
    },
    Files(Vec<PathBuf>),
}

/// Compact content fingerprint used for change detection and echo suppression without holding
/// multi-megabyte buffers or hashing file contents on disk.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClipboardFingerprint {
    pub kind: u8,
    pub size: u64,
    pub hash: u64,
}

impl ClipboardContent {
    pub fn fingerprint(&self) -> ClipboardFingerprint {
        let mut h = DefaultHasher::new();
        match self {
            Self::Text(text) => {
                text.hash(&mut h);
                ClipboardFingerprint {
                    kind: 1,
                    size: text.len() as u64,
                    hash: h.finish(),
                }
            }
            Self::ImagePng {
                width,
                height,
                png_bytes,
            } => {
                width.hash(&mut h);
                height.hash(&mut h);
                png_bytes.hash(&mut h);
                ClipboardFingerprint {
                    kind: 2,
                    size: png_bytes.len() as u64,
                    hash: h.finish(),
                }
            }
            Self::Files(paths) => {
                let fp = fingerprint_file_paths(paths);
                fp
            }
        }
    }
}

/// Computes a fast metadata-only fingerprint for copied file/folder paths (never reads file data).
pub fn fingerprint_file_paths(paths: &[PathBuf]) -> ClipboardFingerprint {
    let mut h = DefaultHasher::new();
    let mut total_size = 0u64;
    for path in paths {
        let norm = path.canonicalize().unwrap_or_else(|_| path.clone());
        norm.hash(&mut h);
        if let Ok(meta) = std::fs::metadata(&norm) {
            meta.is_dir().hash(&mut h);
            let len = meta.len();
            len.hash(&mut h);
            total_size = total_size.saturating_add(len);
            if let Ok(mtime) = meta.modified() {
                if let Ok(dur) = mtime.duration_since(UNIX_EPOCH) {
                    dur.as_secs().hash(&mut h);
                    dur.subsec_nanos().hash(&mut h);
                }
            }
        }
    }
    ClipboardFingerprint {
        kind: 3,
        size: total_size,
        hash: h.finish(),
    }
}

/// Encodes raw RGBA pixels into lossless PNG bytes.
pub fn encode_rgba_to_png(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    let mut png = Vec::new();
    PngEncoder::new(&mut png)
        .write_image(rgba, width, height, ExtendedColorType::Rgba8)
        .map_err(|e| format!("failed to encode clipboard image as PNG: {e}"))?;
    Ok(png)
}

/// Decodes PNG bytes into `arboard::ImageData` (RGBA8).
pub fn decode_png_to_image_data(png_bytes: &[u8]) -> Result<ImageData<'static>, String> {
    let img = image::load_from_memory_with_format(png_bytes, ImageFormat::Png)
        .map_err(|e| format!("failed to decode clipboard PNG image: {e}"))?;
    let rgba = img.to_rgba8();
    let (width, height) = rgba.dimensions();
    Ok(ImageData {
        width: width as usize,
        height: height as usize,
        bytes: Cow::Owned(rgba.into_raw()),
    })
}

/// Returns an OS-native monotonically changing clipboard revision counter when supported
/// (macOS `NSPasteboard.changeCount`, Windows `GetClipboardSequenceNumber`).
/// Returns `None` on platforms without a lock-free sequence counter (Linux).
pub fn os_clipboard_change_token() -> Option<i64> {
    #[cfg(target_os = "macos")]
    {
        macos_pasteboard_change_count()
    }
    #[cfg(windows)]
    {
        Some(unsafe { windows::Win32::System::DataExchange::GetClipboardSequenceNumber() as i64 })
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        None
    }
}

#[cfg(target_os = "macos")]
fn macos_pasteboard_change_count() -> Option<i64> {
    use std::ffi::{c_char, c_void};

    #[link(name = "AppKit", kind = "framework")]
    extern "C" {}

    extern "C" {
        fn objc_getClass(name: *const c_char) -> *mut c_void;
        fn sel_registerName(name: *const c_char) -> *mut c_void;
        fn objc_msgSend();
    }

    unsafe {
        let cls = objc_getClass(c"NSPasteboard".as_ptr());
        if cls.is_null() {
            return None;
        }
        let sel_general = sel_registerName(c"generalPasteboard".as_ptr());
        let sel_count = sel_registerName(c"changeCount".as_ptr());
        if sel_general.is_null() || sel_count.is_null() {
            return None;
        }
        let msg_get_pb: unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void =
            std::mem::transmute(objc_msgSend as *const ());
        let pb = msg_get_pb(cls, sel_general);
        if pb.is_null() {
            return None;
        }
        let msg_count: unsafe extern "C" fn(*mut c_void, *mut c_void) -> isize =
            std::mem::transmute(objc_msgSend as *const ());
        Some(msg_count(pb, sel_count) as i64)
    }
}

enum WorkerCommand {
    Read {
        include_files: bool,
        last_raw_image_hash: Option<u64>,
        reply: mpsc::Sender<Result<ReadWorkerResult, String>>,
    },
    Write {
        content: ClipboardContent,
        reply: mpsc::Sender<Result<Option<i64>, String>>,
    },
}

enum ReadWorkerResult {
    Content(ClipboardContent, Option<u64>),
    UnchangedImage,
    Empty,
}

/// Long-lived dedicated OS clipboard thread keeping the `arboard::Clipboard` instance alive
/// (essential for X11 clipboard ownership persistence on Linux and clean reuse everywhere).
#[derive(Clone)]
pub struct OsClipboard {
    tx: mpsc::Sender<WorkerCommand>,
}

impl Default for OsClipboard {
    fn default() -> Self {
        Self::new()
    }
}

impl OsClipboard {
    pub fn new() -> Self {
        let (tx, rx) = mpsc::channel::<WorkerCommand>();
        let _ = std::thread::Builder::new()
            .name("openbitfun-rd-clipboard".to_string())
            .spawn(move || run_clipboard_worker(rx));
        Self { tx }
    }

    /// Reads the current OS clipboard content (Files -> Text -> Image).
    pub async fn read(&self, include_files: bool) -> Result<Option<ClipboardContent>, String> {
        self.read_with_image_hint(include_files, None)
            .await
            .map(|r| match r {
                ReadOutcome::Content(c, _) => Some(c),
                ReadOutcome::UnchangedImage | ReadOutcome::Empty => None,
            })
    }

    /// Reads the current OS clipboard, skipping PNG compression if the raw RGBA image matches
    /// `last_raw_image_hash`.
    pub async fn read_with_image_hint(
        &self,
        include_files: bool,
        last_raw_image_hash: Option<u64>,
    ) -> Result<ReadOutcome, String> {
        let tx = self.tx.clone();
        tokio::task::spawn_blocking(move || {
            let (reply_tx, reply_rx) = mpsc::channel();
            tx.send(WorkerCommand::Read {
                include_files,
                last_raw_image_hash,
                reply: reply_tx,
            })
            .map_err(|_| "clipboard worker unavailable".to_string())?;
            let res = reply_rx
                .recv()
                .map_err(|_| "clipboard worker closed".to_string())??;
            Ok(match res {
                ReadWorkerResult::Content(c, raw_hash) => ReadOutcome::Content(c, raw_hash),
                ReadWorkerResult::UnchangedImage => ReadOutcome::UnchangedImage,
                ReadWorkerResult::Empty => ReadOutcome::Empty,
            })
        })
        .await
        .map_err(|e| format!("clipboard read join failed: {e}"))?
    }

    /// Writes `content` to the native OS clipboard and returns the post-write OS change token.
    pub async fn write(&self, content: ClipboardContent) -> Result<Option<i64>, String> {
        let tx = self.tx.clone();
        tokio::task::spawn_blocking(move || {
            let (reply_tx, reply_rx) = mpsc::channel();
            tx.send(WorkerCommand::Write {
                content,
                reply: reply_tx,
            })
            .map_err(|_| "clipboard worker unavailable".to_string())?;
            reply_rx
                .recv()
                .map_err(|_| "clipboard worker closed".to_string())?
        })
        .await
        .map_err(|e| format!("clipboard write join failed: {e}"))?
    }
}

pub enum ReadOutcome {
    Content(ClipboardContent, Option<u64>),
    UnchangedImage,
    Empty,
}

fn run_clipboard_worker(rx: mpsc::Receiver<WorkerCommand>) {
    let mut clipboard: Option<arboard::Clipboard> = None;

    while let Ok(cmd) = rx.recv() {
        if clipboard.is_none() {
            clipboard = arboard::Clipboard::new().ok();
        }
        match cmd {
            WorkerCommand::Read {
                include_files,
                last_raw_image_hash,
                reply,
            } => {
                let res = match clipboard.as_mut() {
                    Some(cb) => read_from_arboard(cb, include_files, last_raw_image_hash),
                    None => Err("clipboard_unavailable: failed to open OS clipboard".to_string()),
                };
                if res.is_err() {
                    // Drop handle so the next attempt re-opens cleanly if OS session changed.
                    clipboard = None;
                }
                let _ = reply.send(res);
            }
            WorkerCommand::Write { content, reply } => {
                let res = match clipboard.as_mut() {
                    Some(cb) => write_to_arboard(cb, content).map(|()| os_clipboard_change_token()),
                    None => Err("clipboard_unavailable: failed to open OS clipboard".to_string()),
                };
                if res.is_err() {
                    clipboard = None;
                }
                let _ = reply.send(res);
            }
        }
    }
}

fn read_from_arboard(
    cb: &mut arboard::Clipboard,
    include_files: bool,
    last_raw_image_hash: Option<u64>,
) -> Result<ReadWorkerResult, String> {
    // 1. Files & Folders FIRST so copying files in Finder/Explorer syncs real files rather than
    //    their plain-text filename representation.
    if include_files {
        if let Ok(paths) = cb.get().file_list() {
            let existing: Vec<PathBuf> = paths.into_iter().filter(|p| p.exists()).collect();
            if !existing.is_empty() {
                return Ok(ReadWorkerResult::Content(
                    ClipboardContent::Files(existing),
                    None,
                ));
            }
        }
    }

    // 2. Text (unlimited UTF-8).
    match cb.get_text() {
        Ok(text) if !text.is_empty() => {
            return Ok(ReadWorkerResult::Content(
                ClipboardContent::Text(text),
                None,
            ));
        }
        Ok(_) | Err(arboard::Error::ContentNotAvailable) => {}
        Err(err) => {
            log::debug!("Clipboard text read returned error: {err}");
        }
    }

    // 3. Images / Screenshots (lossless PNG).
    match cb.get_image() {
        Ok(img) if img.width > 0 && img.height > 0 && !img.bytes.is_empty() => {
            let mut h = DefaultHasher::new();
            img.width.hash(&mut h);
            img.height.hash(&mut h);
            img.bytes.as_ref().hash(&mut h);
            let raw_hash = h.finish();
            if last_raw_image_hash == Some(raw_hash) {
                return Ok(ReadWorkerResult::UnchangedImage);
            }
            let png_bytes =
                encode_rgba_to_png(img.bytes.as_ref(), img.width as u32, img.height as u32)?;
            return Ok(ReadWorkerResult::Content(
                ClipboardContent::ImagePng {
                    width: img.width as u32,
                    height: img.height as u32,
                    png_bytes,
                },
                Some(raw_hash),
            ));
        }
        Ok(_) | Err(arboard::Error::ContentNotAvailable) => {}
        Err(err) => {
            log::debug!("Clipboard image read returned error: {err}");
        }
    }

    Ok(ReadWorkerResult::Empty)
}

fn write_to_arboard(cb: &mut arboard::Clipboard, content: ClipboardContent) -> Result<(), String> {
    match content {
        ClipboardContent::Text(text) => cb
            .set_text(text)
            .map_err(|e| format!("clipboard_write_failed: {e}")),
        ClipboardContent::ImagePng { png_bytes, .. } => {
            let img = decode_png_to_image_data(&png_bytes)?;
            cb.set_image(img)
                .map_err(|e| format!("clipboard_write_image_failed: {e}"))
        }
        ClipboardContent::Files(paths) => {
            let existing: Vec<&Path> = paths
                .iter()
                .map(PathBuf::as_path)
                .filter(|p| p.exists())
                .collect();
            if existing.is_empty() {
                return Err("clipboard_write_files_failed: no existing files to place".to_string());
            }
            cb.set()
                .file_list(&existing)
                .map_err(|e| format!("clipboard_write_files_failed: {e}"))
        }
    }
}

// ---------------------------------------------------------------------------
// Mobile OBP clipboard tracker (text + PNG images; desktop uses Link TCP channel)
// ---------------------------------------------------------------------------

#[derive(Default)]
struct MobileClipboardInner {
    seq: u64,
    last_os_token: Option<i64>,
    last_fingerprint: Option<ClipboardFingerprint>,
    last_raw_image_hash: Option<u64>,
    last_text: Option<String>,
    last_image_png_base64: Option<String>,
}

/// Host clipboard helper for mobile controllers over `remote_desktop_control` (text + PNG image).
#[derive(Clone)]
pub struct HostClipboardManager {
    os: OsClipboard,
    inner: Arc<Mutex<MobileClipboardInner>>,
}

/// Result of checking the controlled host's OS clipboard against a mobile controller watermark.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClipboardPollResult {
    pub seq: u64,
    pub changed: bool,
    pub text: Option<String>,
    pub image_png_base64: Option<String>,
}

impl Default for HostClipboardManager {
    fn default() -> Self {
        Self::new()
    }
}

impl HostClipboardManager {
    pub fn new() -> Self {
        Self {
            os: OsClipboard::new(),
            inner: Arc::new(Mutex::new(MobileClipboardInner::default())),
        }
    }

    pub fn os_clipboard(&self) -> OsClipboard {
        self.os.clone()
    }

    /// Reads the host OS clipboard (text or PNG image) when newer than `since_seq`.
    pub async fn read_if_changed(&self, since_seq: u64) -> Result<ClipboardPollResult, String> {
        let os_token = os_clipboard_change_token();
        let (skip_read, last_raw_hash) = {
            let guard = self
                .inner
                .lock()
                .map_err(|_| "clipboard state lock poisoned".to_string())?;
            let unchanged_token = os_token.is_some() && guard.last_os_token == os_token;
            (unchanged_token, guard.last_raw_image_hash)
        };

        if !skip_read {
            match self.os.read_with_image_hint(false, last_raw_hash).await? {
                ReadOutcome::Content(content, raw_hash) => {
                    let fp = content.fingerprint();
                    let mut guard = self
                        .inner
                        .lock()
                        .map_err(|_| "clipboard state lock poisoned".to_string())?;
                    guard.last_os_token = os_token;
                    if guard.last_fingerprint != Some(fp) {
                        guard.last_fingerprint = Some(fp);
                        guard.last_raw_image_hash = raw_hash;
                        match content {
                            ClipboardContent::Text(t) => {
                                guard.last_text = Some(t);
                                guard.last_image_png_base64 = None;
                            }
                            ClipboardContent::ImagePng { png_bytes, .. } => {
                                guard.last_text = None;
                                guard.last_image_png_base64 = Some(
                                    base64::engine::general_purpose::STANDARD.encode(&png_bytes),
                                );
                            }
                            ClipboardContent::Files(_) => {}
                        }
                        guard.seq = guard.seq.saturating_add(1);
                    }
                }
                ReadOutcome::UnchangedImage | ReadOutcome::Empty => {
                    if let Ok(mut guard) = self.inner.lock() {
                        guard.last_os_token = os_token;
                    }
                }
            }
        }

        let guard = self
            .inner
            .lock()
            .map_err(|_| "clipboard state lock poisoned".to_string())?;
        if guard.seq > since_seq {
            Ok(ClipboardPollResult {
                seq: guard.seq,
                changed: true,
                text: guard.last_text.clone(),
                image_png_base64: guard.last_image_png_base64.clone(),
            })
        } else {
            Ok(ClipboardPollResult {
                seq: guard.seq,
                changed: false,
                text: None,
                image_png_base64: None,
            })
        }
    }

    /// Writes UTF-8 text or a PNG image received from a mobile controller into the host's native
    /// OS clipboard and advances the local watermark to prevent echo loops.
    pub async fn write_from_controller(
        &self,
        text: Option<String>,
        image_png_base64: Option<String>,
    ) -> Result<u64, String> {
        let (content, stored_text, stored_b64) =
            if let Some(b64) = image_png_base64.filter(|s| !s.is_empty()) {
                let png_bytes = base64::engine::general_purpose::STANDARD
                    .decode(b64.trim())
                    .map_err(|e| format!("invalid clipboard image base64: {e}"))?;
                let decoded = decode_png_to_image_data(&png_bytes)?;
                (
                    ClipboardContent::ImagePng {
                        width: decoded.width as u32,
                        height: decoded.height as u32,
                        png_bytes,
                    },
                    None,
                    Some(b64),
                )
            } else if let Some(t) = text {
                (ClipboardContent::Text(t.clone()), Some(t), None)
            } else {
                return Err("clipboard payload is empty".to_string());
            };

        let fp = content.fingerprint();
        let post_token = self.os.write(content).await?;

        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "clipboard state lock poisoned".to_string())?;
        guard.last_os_token = post_token;
        guard.last_fingerprint = Some(fp);
        guard.last_raw_image_hash = None;
        guard.last_text = stored_text;
        guard.last_image_png_base64 = stored_b64;
        guard.seq = guard.seq.saturating_add(1);
        Ok(guard.seq)
    }

    #[cfg(test)]
    fn apply_observed_for_test(
        &self,
        content: ClipboardContent,
        since_seq: u64,
    ) -> ClipboardPollResult {
        let fp = content.fingerprint();
        let mut guard = self.inner.lock().unwrap();
        if guard.last_fingerprint != Some(fp) {
            guard.last_fingerprint = Some(fp);
            match content {
                ClipboardContent::Text(t) => {
                    guard.last_text = Some(t);
                    guard.last_image_png_base64 = None;
                }
                ClipboardContent::ImagePng { png_bytes, .. } => {
                    guard.last_text = None;
                    guard.last_image_png_base64 =
                        Some(base64::engine::general_purpose::STANDARD.encode(&png_bytes));
                }
                ClipboardContent::Files(_) => {}
            }
            guard.seq = guard.seq.saturating_add(1);
        }
        if guard.seq > since_seq {
            ClipboardPollResult {
                seq: guard.seq,
                changed: true,
                text: guard.last_text.clone(),
                image_png_base64: guard.last_image_png_base64.clone(),
            }
        } else {
            ClipboardPollResult {
                seq: guard.seq,
                changed: false,
                text: None,
                image_png_base64: None,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn png_encode_decode_round_trips_exact_rgba() {
        // 2x2 RGBA test image
        let rgba: Vec<u8> = vec![
            255, 0, 0, 255, 0, 255, 0, 255, // row 0
            0, 0, 255, 255, 255, 255, 0, 128, // row 1
        ];
        let png = encode_rgba_to_png(&rgba, 2, 2).expect("encode png");
        let decoded = decode_png_to_image_data(&png).expect("decode png");
        assert_eq!(decoded.width, 2);
        assert_eq!(decoded.height, 2);
        assert_eq!(decoded.bytes.as_ref(), rgba.as_slice());
    }

    #[test]
    fn clipboard_watermark_handles_large_text_and_images_without_truncation() {
        let mgr = HostClipboardManager::new();
        let huge_text = "你好世界-".repeat(300_000); // > 3.9 MB, must NOT be truncated
        let first = mgr.apply_observed_for_test(ClipboardContent::Text(huge_text.clone()), 0);
        assert!(first.changed);
        assert_eq!(first.seq, 1);
        assert_eq!(first.text.as_deref(), Some(huge_text.as_str()));

        let same = mgr.apply_observed_for_test(ClipboardContent::Text(huge_text), first.seq);
        assert!(!same.changed);
        assert_eq!(same.seq, 1);

        let png = encode_rgba_to_png(&[10, 20, 30, 255], 1, 1).unwrap();
        let img = mgr.apply_observed_for_test(
            ClipboardContent::ImagePng {
                width: 1,
                height: 1,
                png_bytes: png.clone(),
            },
            first.seq,
        );
        assert!(img.changed);
        assert_eq!(img.seq, 2);
        assert!(img.text.is_none());
        assert_eq!(
            img.image_png_base64.as_deref(),
            Some(
                base64::engine::general_purpose::STANDARD
                    .encode(&png)
                    .as_str()
            )
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_change_count_is_readable() {
        let count = os_clipboard_change_token();
        assert!(count.is_some());
    }
}

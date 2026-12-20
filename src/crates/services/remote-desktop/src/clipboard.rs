//! Native OS clipboard engine for Remote Desktop sessions.
//!
//! Files stream independently of bounded, in-memory text and image payloads.
//! 1. **Files & Folders** (`NSPasteboard` file URLs on macOS, Win32 `CF_HDROP` on Windows,
//!    X11/Wayland `text/uri-list` on Linux) — checked first so copying files in Finder or
//!    Explorer transfers the real files/directories instead of just their filename text.
//! 2. **Text** (UTF-8 / multiline / CJK).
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

#[cfg(windows)]
#[path = "clipboard/windows_files.rs"]
mod windows_files;

#[cfg(target_os = "linux")]
#[path = "clipboard/x11.rs"]
mod x11;
#[cfg(target_os = "linux")]
use x11::Clock;
#[cfg(target_os = "linux")]
pub(crate) use x11::FileBoundary;

#[cfg(not(target_os = "linux"))]
#[derive(Clone, Default)]
struct Clock {}

#[cfg(not(target_os = "linux"))]
impl Clock {
    fn token(&self) -> Option<i64> {
        os_clipboard_change_token()
    }
}

pub(crate) const MAX_TEXT_BYTES: usize = 32 * 1024 * 1024;
// OBP admits a 32 MiB JSON envelope. Each UTF-16 unit may expand to six
// ASCII bytes when escaped. The image payload is standard base64.
pub(crate) const MOBILE_LIMITS:
    openbitfun_product_domains::remote_desktop::RemoteDesktopClipboardLimits =
    openbitfun_product_domains::remote_desktop::RemoteDesktopClipboardLimits {
        max_image_bytes: 23 * 1024 * 1024,
        max_text_units: 4 * 1024 * 1024,
    };

fn fits_mobile_text(text: &str) -> bool {
    let units = MOBILE_LIMITS.max_text_units as usize;
    text.len() <= units || text.encode_utf16().nth(units).is_none()
}

// A full 8K RGBA desktop fits, including its PNG container and row filters.
pub(crate) const MAX_PNG_BYTES: usize = 160 * 1024 * 1024;
const MAX_PIXELS: u64 = 8192 * 4320;

pub(crate) fn validate_image_size(width: u32, height: u32) -> Result<(), String> {
    if width == 0
        || height == 0
        || width.max(height) > 16384
        || u64::from(width) * u64::from(height) > MAX_PIXELS
    {
        return Err("clipboard_invalid_image_dimensions".into());
    }
    Ok(())
}

/// Full native clipboard payload observed on or written to the OS clipboard.
#[derive(Clone, PartialEq, Eq)]
pub enum ClipboardContent {
    Text(String),
    ImagePng {
        width: u32,
        height: u32,
        png_bytes: Vec<u8>,
    },
    Files(Vec<PathBuf>),
}

impl std::fmt::Debug for ClipboardContent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Text(text) => f.debug_struct("Text").field("bytes", &text.len()).finish(),
            Self::Files(paths) => f
                .debug_struct("Files")
                .field("count", &paths.len())
                .finish(),
            Self::ImagePng { width, height, .. } => f
                .debug_struct("ImagePng")
                .field("width", width)
                .field("height", height)
                .finish_non_exhaustive(),
        }
    }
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
    validate_image_size(width, height)?;
    if rgba.len() != width as usize * height as usize * 4 {
        return Err("clipboard_invalid_image_buffer".into());
    }
    let mut png = Vec::new();
    PngEncoder::new(&mut png)
        .write_image(rgba, width, height, ExtendedColorType::Rgba8)
        .map_err(|e| format!("failed to encode clipboard image as PNG: {e}"))?;
    Ok(png)
}

/// Decodes PNG bytes into `arboard::ImageData` (RGBA8).
pub fn decode_png_to_image_data(png_bytes: &[u8]) -> Result<ImageData<'static>, String> {
    if png_bytes.len() > MAX_PNG_BYTES {
        return Err("clipboard_image_too_large".into());
    }
    let reader =
        || image::ImageReader::with_format(std::io::Cursor::new(png_bytes), ImageFormat::Png);
    let (width, height) = reader()
        .into_dimensions()
        .map_err(|_| "clipboard_invalid_png")?;
    validate_image_size(width, height)?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(width);
    limits.max_image_height = Some(height);
    limits.max_alloc = Some(2 * MAX_PNG_BYTES as u64);
    let mut limited = reader();
    limited.limits(limits);
    let img = limited
        .decode()
        .map_err(|e| format!("failed to decode clipboard PNG image: {e}"))?;
    let rgba = img.into_rgba8();
    let (width, height) = rgba.dimensions();
    Ok(ImageData {
        width: width as usize,
        height: height as usize,
        bytes: Cow::Owned(rgba.into_raw()),
    })
}

/// NSH preserves a phone pasteboard's original JPEG/GIF bytes. Inspect the
/// signature, not the historical field name or a data URL's claimed MIME.
/// Keep a canonical PNG for the native writer and every subsequent reader.
fn mobile_image(encoded: String) -> Result<(ClipboardContent, Option<String>), String> {
    use image::ImageDecoder;

    const MAX_MOBILE_IMAGE_BYTES: usize = MOBILE_LIMITS.max_image_bytes as usize;
    if encoded.len() > MAX_MOBILE_IMAGE_BYTES.div_ceil(3) * 4 {
        return Err("clipboard_image_too_large".into());
    }
    let engine = base64::engine::general_purpose::STANDARD;
    let bytes = engine
        .decode(encoded.trim())
        .map_err(|_| "clipboard_invalid_image")?;
    if bytes.len() > MAX_MOBILE_IMAGE_BYTES {
        return Err("clipboard_image_too_large".into());
    }
    let format = image::guess_format(&bytes).map_err(|_| "clipboard_invalid_image")?;
    if !matches!(
        format,
        ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::Gif
    ) {
        return Err("clipboard_unsupported_image".into());
    }
    let mut reader = image::ImageReader::with_format(std::io::Cursor::new(&bytes), format);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(16384);
    limits.max_image_height = Some(16384);
    limits.max_alloc = Some(2 * MAX_PNG_BYTES as u64);
    reader.limits(limits);
    let mut decoder = reader
        .into_decoder()
        .map_err(|_| "clipboard_invalid_image")?;
    let (width, height) = decoder.dimensions();
    validate_image_size(width, height)?;
    if format == ImageFormat::Png {
        // The native worker validates and decodes PNG pixels on write.
        drop(decoder);
        return Ok((
            ClipboardContent::ImagePng {
                width,
                height,
                png_bytes: bytes,
            },
            Some(encoded),
        ));
    }

    let orientation = decoder
        .orientation()
        .map_err(|_| "clipboard_invalid_image")?;
    // A native clipboard image represents one still, even for animated GIFs.
    let mut image =
        image::DynamicImage::from_decoder(decoder).map_err(|_| "clipboard_invalid_image")?;
    image.apply_orientation(orientation);
    let rgba = image.into_rgba8();
    let (width, height) = rgba.dimensions();
    let png_bytes = encode_rgba_to_png(&rgba, width, height)?;
    // A compressed camera image may expand beyond the return-message
    // budget. It still belongs on the host clipboard, without a large echo.
    let canonical = (png_bytes.len() <= MAX_MOBILE_IMAGE_BYTES).then(|| engine.encode(&png_bytes));
    Ok((
        ClipboardContent::ImagePng {
            width,
            height,
            png_bytes,
        },
        canonical,
    ))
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
        let count = unsafe { windows::Win32::System::DataExchange::GetClipboardSequenceNumber() };
        (count != 0).then_some(i64::from(count))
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

pub(crate) struct WriteStamp {
    pub token: Option<i64>,
    pub pixel_hash: Option<u64>,
}

type WriteCheck = Arc<dyn Fn() -> bool + Send + Sync>;

#[cfg(feature = "host")]
pub(crate) type FileSelection = tokio::sync::oneshot::Receiver<Result<Vec<PathBuf>, String>>;

enum WorkerCommand {
    #[cfg(target_os = "linux")]
    Confirm {
        after: Option<FileBoundary>,
        reply: tokio::sync::oneshot::Sender<Result<Option<i64>, String>>,
    },
    #[cfg(feature = "host")]
    Files(tokio::sync::oneshot::Sender<Result<Vec<PathBuf>, String>>),
    Read {
        include_files: bool,
        last_raw_image_hash: Option<u64>,
        reply: mpsc::Sender<Result<ReadWorkerResult, String>>,
    },
    Write {
        content: ClipboardContent,
        allowed: WriteCheck,
        reply: tokio::sync::oneshot::Sender<Result<WriteStamp, String>>,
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
    clock: Clock,
    writable: WriteCheck,
    #[cfg(test)]
    simulated: bool,
}

impl Default for OsClipboard {
    fn default() -> Self {
        Self::new()
    }
}

impl OsClipboard {
    pub fn new() -> Self {
        let (tx, rx) = mpsc::channel::<WorkerCommand>();
        let clock = Clock::default();
        let worker_clock = clock.clone();
        let _ = std::thread::Builder::new()
            .name("openbitfun-rd-clipboard".to_string())
            .spawn(move || run_clipboard_worker(rx, worker_clock));
        Self {
            tx,
            clock,
            writable: Arc::new(|| true),
            #[cfg(test)]
            simulated: false,
        }
    }

    /// Retain all owner checks when a connection adds a more specific lifetime.
    pub(crate) fn guard_writes(&self, allowed: impl Fn() -> bool + Send + Sync + 'static) -> Self {
        let mut guarded = self.clone();
        let parent = self.writable.clone();
        guarded.writable = Arc::new(move || allowed() && parent());
        guarded
    }

    pub(crate) fn writes_allowed(&self) -> bool {
        (self.writable)()
    }

    #[cfg(test)]
    fn simulated() -> (Self, mpsc::Receiver<WorkerCommand>) {
        let (tx, rx) = mpsc::channel();
        (
            Self {
                tx,
                clock: Clock::default(),
                writable: Arc::new(|| true),
                simulated: true,
            },
            rx,
        )
    }

    /// Exercise the peer loop with a tokenless clipboard and no native IO.
    #[cfg(test)]
    pub(crate) fn test_selection() -> (Self, Arc<Mutex<Option<ClipboardContent>>>) {
        let (os, rx) = Self::simulated();
        let selection = Arc::new(Mutex::new(None::<ClipboardContent>));
        let current = selection.clone();
        std::thread::spawn(move || {
            for command in rx {
                match command {
                    WorkerCommand::Read { reply, .. } => {
                        let value = current
                            .lock()
                            .unwrap()
                            .clone()
                            .map_or(ReadWorkerResult::Empty, |content| {
                                ReadWorkerResult::Content(content, None)
                            });
                        let _ = reply.send(Ok(value));
                    }
                    WorkerCommand::Write {
                        content,
                        allowed,
                        reply,
                    } => {
                        assert!(allowed());
                        *current.lock().unwrap() = Some(content);
                        let _ = reply.send(Ok(WriteStamp {
                            token: None,
                            pixel_hash: None,
                        }));
                    }
                    #[cfg(any(target_os = "linux", feature = "host"))]
                    _ => panic!("unexpected selection command"),
                }
            }
        });
        (os, selection)
    }

    /// A deterministic selection owner, with no OS handles or native data.
    #[cfg(all(test, feature = "host"))]
    pub(crate) fn test_files() -> (
        Self,
        impl Fn() -> tokio::sync::oneshot::Sender<Result<Vec<PathBuf>, String>>,
    ) {
        let (os, rx) = Self::simulated();
        (os, move || {
            match rx.try_recv().expect("missing file request") {
                WorkerCommand::Files(tx) => tx,
                _ => panic!("a file offer must only query the file list"),
            }
        })
    }

    /// Only a live desktop session keeps an X11 observation socket open.
    #[cfg(target_os = "linux")]
    pub(crate) async fn observing(mut self) -> Self {
        #[cfg(test)]
        if self.simulated {
            return self;
        }
        self.clock.observe().await;
        self
    }

    pub(crate) fn change_token(&self) -> Option<i64> {
        #[cfg(test)]
        if self.simulated {
            return None;
        }
        self.clock.token()
    }

    /// A synchronization boundary needs a confirmed selection. Ordinary
    /// Linux polls continue to read queued XFIXES notifications without IO.
    pub(crate) async fn confirmed_change_token(&self) -> Result<Option<i64>, String> {
        #[cfg(target_os = "linux")]
        return self.confirm_selection(None).await;
        #[cfg(not(target_os = "linux"))]
        Ok(self.change_token())
    }

    #[cfg(all(target_os = "linux", feature = "host"))]
    pub(crate) fn file_boundary(&self) -> Option<FileBoundary> {
        self.clock.file_boundary()
    }

    #[cfg(target_os = "linux")]
    pub(crate) async fn confirm_selection(
        &self,
        after: Option<&FileBoundary>,
    ) -> Result<Option<i64>, String> {
        #[cfg(test)]
        if self.simulated {
            return Ok(None);
        }
        let (reply, rx) = tokio::sync::oneshot::channel();
        self.tx
            .send(WorkerCommand::Confirm {
                after: after.cloned(),
                reply,
            })
            .map_err(|_| "clipboard_unavailable")?;
        tokio::time::timeout(std::time::Duration::from_secs(1), rx)
            .await
            .map_err(|_| "clipboard_unavailable")?
            .map_err(|_| "clipboard_unavailable")?
    }

    /// Query the OS's file-list format only. Explicit transfer must not read
    /// or encode a text selection or screenshot, even if sync is disabled.
    #[cfg(feature = "host")]
    pub(crate) fn queue_file_paths(&self) -> FileSelection {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let _ = self.tx.send(WorkerCommand::Files(tx));
        rx
    }

    #[cfg(feature = "host")]
    pub(crate) async fn file_paths(&self) -> Result<Vec<PathBuf>, String> {
        self.queue_file_paths()
            .await
            .map_err(|_| "clipboard_unavailable")?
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
        Ok(self.write_with_stamp(content).await?.token)
    }

    pub(crate) async fn write_with_stamp(
        &self,
        content: ClipboardContent,
    ) -> Result<WriteStamp, String> {
        let (reply, receipt) = tokio::sync::oneshot::channel();
        self.tx
            .send(WorkerCommand::Write {
                content,
                allowed: self.writable.clone(),
                reply,
            })
            .map_err(|_| "clipboard worker unavailable")?;
        receipt.await.map_err(|_| "clipboard worker closed")?
    }
}

pub enum ReadOutcome {
    Content(ClipboardContent, Option<u64>),
    UnchangedImage,
    Empty,
}

fn run_clipboard_worker(rx: mpsc::Receiver<WorkerCommand>, clock: Clock) {
    let mut clipboard: Option<arboard::Clipboard> = None;

    while let Ok(cmd) = rx.recv() {
        #[cfg(target_os = "linux")]
        let needs_handle = !matches!(cmd, WorkerCommand::Confirm { .. });
        #[cfg(not(target_os = "linux"))]
        let needs_handle = true;
        if needs_handle && clipboard.is_none() {
            clipboard = arboard::Clipboard::new().ok();
        }
        match cmd {
            #[cfg(target_os = "linux")]
            WorkerCommand::Confirm { reply, after } => {
                if !reply.is_closed() {
                    let _ = reply.send(clock.confirmed(after.as_ref()));
                }
            }
            #[cfg(feature = "host")]
            WorkerCommand::Files(reply) => {
                if reply.is_closed() {
                    continue;
                }
                let paths = match clipboard.as_mut() {
                    Some(cb) => read_files(cb).map_err(|_| "clipboard_files_unavailable".into()),
                    None => Err("clipboard_unavailable".into()),
                };
                let _ = reply.send(paths);
            }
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
            WorkerCommand::Write {
                content,
                allowed,
                reply,
            } => {
                // Dropping a request also withdraws a queued write. Do not let a
                // former session replace the selection after an expensive decode.
                let permitted = || !reply.is_closed() && allowed();
                if !permitted() {
                    let _ = reply.send(Err("clipboard_disabled".into()));
                    continue;
                }
                let res = match clipboard.as_mut() {
                    Some(cb) => {
                        write_to_arboard(cb, content, &permitted).map(|pixel_hash| WriteStamp {
                            pixel_hash,
                            #[cfg(target_os = "linux")]
                            token: clock.confirmed(None).ok().flatten(),
                            #[cfg(not(target_os = "linux"))]
                            token: clock.token(),
                        })
                    }
                    None => Err("clipboard_unavailable: failed to open OS clipboard".to_string()),
                };
                if res
                    .as_ref()
                    .is_err_and(|error| error != "clipboard_disabled")
                {
                    clipboard = None;
                }
                let _ = reply.send(res);
            }
        }
    }
}

// Explorer and clipboard managers can briefly hold the native clipboard.
// Retry occupied handles on the dedicated clipboard thread only.
fn retry_busy<T>(mut f: impl FnMut() -> Result<T, arboard::Error>) -> Result<T, arboard::Error> {
    for ms in [5, 15, 40, 80] {
        match f() {
            Err(arboard::Error::ClipboardOccupied) => {
                std::thread::sleep(std::time::Duration::from_millis(ms))
            }
            other => return other,
        }
    }
    f()
}

fn read_files(cb: &mut arboard::Clipboard) -> Result<Vec<PathBuf>, String> {
    let files = retry_busy(|| cb.get().file_list());
    #[cfg(windows)]
    let advertised = windows_files::advertised;
    #[cfg(not(windows))]
    let advertised = || false;
    resolve_files(files, advertised)
}

fn resolve_files(
    files: Result<Vec<PathBuf>, arboard::Error>,
    advertised: impl Fn() -> bool,
) -> Result<Vec<PathBuf>, String> {
    match files {
        Ok(paths) if !paths.is_empty() => Ok(paths),
        Err(arboard::Error::ClipboardOccupied) => Err("clipboard_occupied".into()),
        // arboard on Windows also reports ContentNotAvailable when delayed
        // rendering of an advertised CF_HDROP failed. Never fall through to a
        // stale text/preview format or mark that revision as cleared.
        Ok(_) | Err(arboard::Error::ContentNotAvailable) if !advertised() => Ok(Vec::new()),
        _ => Err("clipboard_files_unavailable".into()),
    }
}

fn read_from_arboard(
    cb: &mut arboard::Clipboard,
    include_files: bool,
    last_raw_image_hash: Option<u64>,
) -> Result<ReadWorkerResult, String> {
    // A file selection may also advertise a filename, preview or even a
    // stale text/image format. Text-only controllers must see the transition
    // to empty, never that secondary representation or the local paths.
    let paths = read_files(cb)?;
    if !paths.is_empty() {
        return Ok(if include_files {
            ReadWorkerResult::Content(ClipboardContent::Files(paths), None)
        } else {
            ReadWorkerResult::Empty
        });
    }

    // 2. Text (UTF-8).
    let mut unavailable = false;
    match retry_busy(|| cb.get_text()) {
        Ok(text) if !text.is_empty() => {
            if text.len() > MAX_TEXT_BYTES {
                return Err("clipboard_text_too_large".into());
            }
            return Ok(ReadWorkerResult::Content(
                ClipboardContent::Text(text),
                None,
            ));
        }
        Ok(_) | Err(arboard::Error::ContentNotAvailable) => {}
        Err(arboard::Error::ClipboardOccupied) => return Err("clipboard_occupied".into()),
        Err(err) => {
            log::debug!("Clipboard text read returned error: {err}");
            unavailable = true;
        }
    }

    // 3. Images / Screenshots (lossless PNG).
    match retry_busy(|| cb.get_image()) {
        Ok(img) if img.width > 0 && img.height > 0 && !img.bytes.is_empty() => {
            let raw_hash = pixel_hash(&img);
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
        Err(arboard::Error::ClipboardOccupied) => return Err("clipboard_occupied".into()),
        Err(err) => {
            log::debug!("Clipboard image read returned error: {err}");
            unavailable = true;
        }
    }

    // Only cache an empty selection if every format was actually absent.
    // An inaccessible pasteboard or transient decode failure is retryable.
    if unavailable {
        Err("clipboard_unavailable".into())
    } else {
        Ok(ReadWorkerResult::Empty)
    }
}

// A phone and the OS can use different PNG filters or compression levels
// for the same image. Compare dimensions and decoded bytes before deciding
// a new selection should replace the sender's original clipboard.
fn pixel_hash(image: &ImageData<'_>) -> u64 {
    let mut hash = DefaultHasher::new();
    image.width.hash(&mut hash);
    image.height.hash(&mut hash);
    image.bytes.as_ref().hash(&mut hash);
    hash.finish()
}

fn retry_write<T>(
    allowed: &dyn Fn() -> bool,
    error: &str,
    mut write: impl FnMut() -> Result<T, arboard::Error>,
) -> Result<T, String> {
    // A busy clipboard can outlast the authority that queued this request.
    retry_busy(|| allowed().then(&mut write).transpose())
        .map_err(|err| format!("{error}: {err}"))?
        .ok_or_else(|| "clipboard_disabled".into())
}

fn write_to_arboard(
    cb: &mut arboard::Clipboard,
    content: ClipboardContent,
    allowed: &dyn Fn() -> bool,
) -> Result<Option<u64>, String> {
    match content {
        ClipboardContent::Text(text) => retry_write(allowed, "clipboard_write_failed", || {
            cb.set_text(text.as_str())
        })
        .map(|()| None),
        ClipboardContent::ImagePng {
            png_bytes,
            width,
            height,
        } => {
            let img = decode_png_to_image_data(&png_bytes)?;
            if img.width != width as usize || img.height != height as usize {
                return Err("clipboard_image_dimensions_mismatch".into());
            }
            let raw_hash = pixel_hash(&img);
            retry_write(allowed, "clipboard_write_image_failed", || {
                cb.set_image(ImageData {
                    width: img.width,
                    height: img.height,
                    bytes: Cow::Borrowed(img.bytes.as_ref()),
                })
            })
            .map(|()| Some(raw_hash))
        }
        ClipboardContent::Files(paths) => {
            let existing: Vec<&Path> = paths
                .iter()
                .map(PathBuf::as_path)
                .filter(|p| p.exists())
                .collect();
            if existing.is_empty() || existing.len() != paths.len() {
                return Err("clipboard_write_files_failed: incomplete file selection".to_string());
            }
            #[cfg(windows)]
            return windows_files::replace(&existing, allowed).map(|()| None);
            #[cfg(not(windows))]
            {
                retry_write(allowed, "clipboard_write_files_failed", || {
                    cb.set().file_list(&existing)
                })?;
                #[cfg(target_os = "linux")]
                if x11::local_display() {
                    // arboard flushes SetSelectionOwner but returns before X
                    // necessarily processes it. Its file-list read first asks
                    // GetSelectionOwner on the *writer's* connection, ordering
                    // our completion before a later attachment on another socket.
                    if !allowed() {
                        return Err("clipboard_disabled".into());
                    }
                    let published = cb
                        .get()
                        .file_list()
                        .map_err(|_| "clipboard_write_files_failed")?;
                    if published.len() != existing.len()
                        || !existing.iter().zip(published).all(|(src, dst)| {
                            src.canonicalize().is_ok_and(|expected| expected == dst)
                        })
                    {
                        return Err("clipboard_write_files_failed: selection changed".into());
                    }
                }
                Ok(None)
            }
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
    too_large: bool,
}

impl MobileClipboardInner {
    fn forget_content(&mut self, token: Option<i64>) {
        // Invalidate one outstanding paste receipt, but do not keep advancing
        // on successive polls of the same empty or file-only clipboard.
        if self.too_large || self.last_text.is_some() || self.last_image_png_base64.is_some() {
            self.seq = self.seq.saturating_add(1);
        }
        self.last_os_token = token;
        self.too_large = false;
        self.last_text = None;
        self.last_image_png_base64 = None;
        self.last_raw_image_hash = None;
        self.last_fingerprint = None;
    }

    fn observe(&mut self, outcome: ReadOutcome, token: Option<i64>) {
        self.last_os_token = token;
        let (content, raw_hash) = match outcome {
            ReadOutcome::UnchangedImage => return,
            ReadOutcome::Empty | ReadOutcome::Content(ClipboardContent::Files(_), _) => {
                return self.forget_content(token);
            }
            ReadOutcome::Content(content, hash) => (content, hash),
        };
        let fingerprint = content.fingerprint();
        self.last_raw_image_hash = raw_hash;
        if self.last_fingerprint == Some(fingerprint) {
            return;
        }
        self.last_fingerprint = Some(fingerprint);
        self.last_text = None;
        self.last_image_png_base64 = None;
        match content {
            ClipboardContent::Text(text) => {
                self.too_large = !fits_mobile_text(&text);
                if !self.too_large {
                    self.last_text = Some(text);
                }
            }
            ClipboardContent::ImagePng { png_bytes, .. } => {
                self.too_large = png_bytes.len() > MOBILE_LIMITS.max_image_bytes as usize;
                if !self.too_large {
                    self.last_image_png_base64 =
                        Some(base64::engine::general_purpose::STANDARD.encode(png_bytes));
                }
            }
            ClipboardContent::Files(_) => unreachable!("file selections were filtered"),
        }
        self.seq = self.seq.saturating_add(1);
    }

    fn poll(&self, since_seq: u64) -> ClipboardPollResult {
        let changed = self.seq > since_seq
            && (self.last_text.is_some() || self.last_image_png_base64.is_some());
        ClipboardPollResult {
            seq: self.seq,
            changed,
            too_large: self.too_large && self.seq > since_seq,
            text: if changed {
                self.last_text.clone()
            } else {
                None
            },
            image_png_base64: if changed {
                self.last_image_png_base64.clone()
            } else {
                None
            },
        }
    }
}

/// Host clipboard helper for mobile controllers over `remote_desktop_control` (text + PNG image).
#[derive(Clone)]
pub struct HostClipboardManager {
    os: OsClipboard,
    inner: Arc<Mutex<MobileClipboardInner>>,
    access: Arc<tokio::sync::Mutex<()>>,
}

/// Result of checking the controlled host's OS clipboard against a mobile controller watermark.
#[derive(Clone, PartialEq, Eq)]
pub struct ClipboardPollResult {
    pub seq: u64,
    pub changed: bool,
    pub too_large: bool,
    pub text: Option<String>,
    pub image_png_base64: Option<String>,
}

impl std::fmt::Debug for ClipboardPollResult {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClipboardPollResult")
            .field("seq", &self.seq)
            .field("changed", &self.changed)
            .finish_non_exhaustive()
    }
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
            access: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    pub fn os_clipboard(&self) -> OsClipboard {
        self.os.clone()
    }

    #[cfg(feature = "host")]
    pub(crate) fn guard_writes(&self, allowed: impl Fn() -> bool + Send + Sync + 'static) -> Self {
        Self {
            os: self.os.guard_writes(allowed),
            ..self.clone()
        }
    }

    /// Reads the host OS clipboard (text or PNG image) when newer than `since_seq`.
    pub async fn read_if_changed(&self, since_seq: u64) -> Result<ClipboardPollResult, String> {
        let _access = self.access.lock().await;
        let os_token = self.os.change_token();
        let (skip_read, last_raw_hash) = {
            let guard = self
                .inner
                .lock()
                .map_err(|_| "clipboard state lock poisoned".to_string())?;
            let unchanged_token = os_token.is_some() && guard.last_os_token == os_token;
            (unchanged_token, guard.last_raw_image_hash)
        };

        let observed = if skip_read {
            None
        } else {
            Some(self.os.read_with_image_hint(false, last_raw_hash).await?)
        };
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "clipboard state lock poisoned".to_string())?;
        if let Some(outcome) = observed {
            guard.observe(outcome, os_token);
        }
        Ok(guard.poll(since_seq))
    }

    /// Writes UTF-8 text or an image received from a mobile controller into the host's native
    /// OS clipboard and advances the local watermark to prevent echo loops.
    pub async fn write_from_controller(
        &self,
        text: Option<String>,
        image_png_base64: Option<String>,
    ) -> Result<u64, String> {
        let _access = self.access.lock().await;
        if !self.os.writes_allowed() {
            return Err("clipboard_disabled".into());
        }
        let (content, stored_text, stored_b64) =
            if let Some(b64) = image_png_base64.filter(|s| !s.is_empty()) {
                let (image, canonical) = tokio::task::spawn_blocking(move || mobile_image(b64))
                    .await
                    .map_err(|_| "clipboard_image_worker_failed")??;
                (image, None, canonical)
            } else if let Some(t) = text {
                if !fits_mobile_text(&t) {
                    return Err("clipboard_text_too_large".into());
                }
                (ClipboardContent::Text(t.clone()), Some(t), None)
            } else {
                return Err("clipboard payload is empty".to_string());
            };

        let fp = content.fingerprint();
        let stamp = self.os.write_with_stamp(content).await?;

        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "clipboard state lock poisoned".to_string())?;
        guard.last_os_token = stamp.token;
        guard.last_fingerprint = Some(fp);
        guard.last_raw_image_hash = stamp.pixel_hash;
        guard.too_large = stored_text.is_none() && stored_b64.is_none();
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
        let mut guard = self.inner.lock().unwrap();
        guard.observe(ReadOutcome::Content(content, None), None);
        guard.poll(since_seq)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clipboard_clear_distinguishes_missing_and_unreadable_file_formats() {
        use arboard::Error::{ClipboardOccupied, ContentNotAvailable, ConversionFailure};
        assert_eq!(
            resolve_files(Err(ContentNotAvailable), || false),
            Ok(vec![])
        );
        assert!(resolve_files(Err(ContentNotAvailable), || true).is_err());
        assert!(resolve_files(Ok(vec![]), || true).is_err());
        assert!(resolve_files(Err(ClipboardOccupied), || false).is_err());
        assert!(resolve_files(Err(ConversionFailure), || false).is_err());
        let files = vec![PathBuf::from("selected")];
        assert_eq!(resolve_files(Ok(files.clone()), || panic!()), Ok(files));
    }

    #[test]
    fn clipboard_retry_stops_before_the_next_native_write_when_authority_ends() {
        let active = std::cell::Cell::new(true);
        let mut attempts = 0;
        let result = retry_write(&|| active.get(), "occupied", || {
            attempts += 1;
            active.set(false);
            Err::<(), _>(arboard::Error::ClipboardOccupied)
        });
        assert_eq!(result.unwrap_err(), "clipboard_disabled");
        assert_eq!(attempts, 1);
    }

    #[tokio::test]
    async fn dropping_a_queued_write_closes_its_worker_receipt() {
        let (os, worker) = OsClipboard::simulated();
        let mut write = Box::pin(os.write(ClipboardContent::Text("fixture".into())));
        tokio::select! {
            biased;
            _ = &mut write => panic!("the worker is deliberately stalled"),
            _ = std::future::ready(()) => {}
        }
        let WorkerCommand::Write { reply, .. } = worker.try_recv().unwrap() else {
            panic!("missing queued write");
        };
        assert!(!reply.is_closed());
        drop(write);
        assert!(reply.is_closed());
    }

    // Use a disposable compositor advertising data-control, with XWayland disabled.
    #[cfg(all(target_os = "linux", feature = "host"))]
    #[tokio::test]
    #[ignore = "writes to the test Wayland compositor clipboard"]
    async fn wayland_data_control_round_trips_text_without_x11_or_mobile_echo() {
        assert_eq!(std::env::var("OPENBITFUN_TEST_WAYLAND").as_deref(), Ok("1"));
        assert!(std::env::var_os("WAYLAND_DISPLAY").is_some());
        assert!(std::env::var_os("DISPLAY").is_none());
        let host = HostClipboardManager::new();
        let desktop = OsClipboard::new();
        let mut seq = 0;
        for i in 0..3 {
            let local = format!("Desktop 文本\n{i} 🌐");
            let remote = format!("Mobile 文本\n{i} 🌐");
            desktop
                .write(ClipboardContent::Text(local.clone()))
                .await
                .unwrap();
            let copied = host.read_if_changed(seq).await.unwrap();
            assert!(copied.changed && copied.text.as_deref() == Some(local.as_str()));
            seq = host
                .write_from_controller(Some(remote.clone()), None)
                .await
                .unwrap();
            assert!(seq > copied.seq);
            assert!(matches!(
                desktop.read(false).await.unwrap(),
                Some(ClipboardContent::Text(text)) if text == remote
            ));
            let echo = host.read_if_changed(seq).await.unwrap();
            assert!(!echo.changed && echo.text.is_none());
        }
    }

    // Run only on a disposable X server. This exercises real ownership
    // changes, the OS worker, both PNG encoders and the mobile revision.
    #[cfg(all(target_os = "linux", feature = "host"))]
    #[tokio::test]
    #[ignore = "writes to the test X server clipboard under xvfb-run"]
    async fn x11_does_not_echo_the_same_pixels_in_a_different_png_encoding() {
        assert_eq!(std::env::var("OPENBITFUN_TEST_XVFB").as_deref(), Ok("1"));
        assert!(std::env::var_os("WAYLAND_DISPLAY").is_none());
        let w = 137;
        let h = 81;
        let mut pixels = vec![255; w * h * 4];
        for (n, px) in pixels.chunks_exact_mut(4).enumerate() {
            px[0] = n as u8;
            px[1] = (n / 7) as u8;
        }
        let mut incoming = vec![];
        PngEncoder::new_with_quality(
            &mut incoming,
            image::codecs::png::CompressionType::Best,
            image::codecs::png::FilterType::Paeth,
        )
        .write_image(&pixels, w as u32, h as u32, ExtendedColorType::Rgba8)
        .unwrap();
        let engine = base64::engine::general_purpose::STANDARD;
        let host = HostClipboardManager::new();
        let seq = host
            .write_from_controller(None, Some(engine.encode(&incoming)))
            .await
            .unwrap();
        let ReadOutcome::Content(ClipboardContent::ImagePng { png_bytes, .. }, _) =
            host.os.read_with_image_hint(false, None).await.unwrap()
        else {
            panic!("missing clipboard image")
        };
        assert_ne!(incoming, png_bytes);
        assert_eq!(
            decode_png_to_image_data(&png_bytes).unwrap().bytes.as_ref(),
            pixels
        );
        for _ in 0..3 {
            let receipt = host.read_if_changed(seq).await.unwrap();
            assert!(!receipt.changed && receipt.image_png_base64.is_none());
            assert_eq!(receipt.seq, seq);
        }
        pixels[0] ^= 1;
        host.os
            .write(ClipboardContent::ImagePng {
                width: w as u32,
                height: h as u32,
                png_bytes: encode_rgba_to_png(&pixels, w as u32, h as u32).unwrap(),
            })
            .await
            .unwrap();
        let updated = host.read_if_changed(seq).await.unwrap();
        assert!(updated.changed && updated.seq > seq);
        let png = engine.decode(updated.image_png_base64.unwrap()).unwrap();
        assert_eq!(
            decode_png_to_image_data(&png).unwrap().bytes.as_ref(),
            pixels
        );
    }

    #[test]
    #[cfg(feature = "host")]
    fn oversize_mobile_clipboard_advances_once_and_never_reuses_previous_data() {
        let limit = MOBILE_LIMITS.max_text_units as usize;
        let mut text = "🙂".repeat(limit / 2);
        assert!(fits_mobile_text(&text));
        text.push('\0');
        assert!(!fits_mobile_text(&text));
        let mut mobile = MobileClipboardInner::default();
        let observe = |mobile: &mut MobileClipboardInner, clip| {
            mobile.observe(ReadOutcome::Content(clip, None), None)
        };
        observe(&mut mobile, ClipboardContent::Text("previous".into()));
        let before = mobile.poll(0).seq;
        observe(&mut mobile, ClipboardContent::Text(text));
        let large = mobile.poll(before);
        assert!(large.too_large && !large.changed && large.seq > before);
        assert_eq!(large.text, None);
        assert!(!mobile.poll(large.seq).too_large);
        assert!(!mobile.poll(u64::MAX).too_large);
        observe(
            &mut mobile,
            ClipboardContent::ImagePng {
                png_bytes: vec![42; MOBILE_LIMITS.max_image_bytes as usize + 1],
                width: 3840,
                height: 2160,
            },
        );
        let image = mobile.poll(large.seq);
        assert!(image.too_large && !image.changed && image.image_png_base64.is_none());
        assert!(mobile.last_image_png_base64.is_none());
        mobile.observe(ReadOutcome::Empty, None);
        let empty = mobile.poll(image.seq);
        assert!(empty.seq > image.seq && !empty.too_large);
        observe(&mut mobile, ClipboardContent::Text("after".into()));
        assert_eq!(mobile.poll(empty.seq).text.as_deref(), Some("after"));
    }

    #[test]
    #[cfg(feature = "host")]
    fn normalizes_phone_photos_with_orientation_and_animated_gifs_to_still_png() {
        let check = |bytes: &[u8], dims: (u32, u32)| {
            let engine = base64::engine::general_purpose::STANDARD;
            let (clip, cache) = mobile_image(engine.encode(bytes)).unwrap();
            let ClipboardContent::ImagePng {
                width,
                height,
                png_bytes,
            } = clip
            else {
                panic!("expected PNG")
            };
            assert_eq!((width, height), dims);
            assert_eq!(cache, Some(engine.encode(&png_bytes)));
            let decoded = decode_png_to_image_data(&png_bytes).unwrap();
            assert_eq!((decoded.width as u32, decoded.height as u32), dims);
            decoded.bytes
        };
        let mut jpeg = vec![];
        let mut encoder = image::codecs::jpeg::JpegEncoder::new(&mut jpeg);
        // Big-endian TIFF IFD with orientation = 6 (90 degrees clockwise).
        encoder
            .set_exif_metadata(vec![
                77, 77, 0, 42, 0, 0, 0, 8, 0, 1, 1, 18, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0,
            ])
            .unwrap();
        encoder
            .encode(&[127; 2 * 3 * 3], 2, 3, ExtendedColorType::Rgb8)
            .unwrap();
        check(&jpeg, (3, 2));

        let mut gif = vec![];
        let mut encoder = image::codecs::gif::GifEncoder::new(&mut gif);
        for color in [[0, 255, 0, 255], [255, 0, 0, 255]] {
            encoder
                .encode_frame(image::Frame::new(image::RgbaImage::from_pixel(
                    2,
                    1,
                    image::Rgba(color),
                )))
                .unwrap();
        }
        drop(encoder);
        assert_eq!(
            check(&gif, (2, 1)).as_ref(),
            &[0, 255, 0, 255, 0, 255, 0, 255]
        );
        let png = encode_rgba_to_png(&[1, 2, 3, 4], 1, 1).unwrap();
        assert_eq!(check(&png, (1, 1)).as_ref(), &[1, 2, 3, 4]);
        let bad = |bytes: &[u8]| {
            mobile_image(base64::engine::general_purpose::STANDARD.encode(bytes)).unwrap_err()
        };
        assert_eq!(bad(&jpeg[..10]), "clipboard_invalid_image");
        assert_eq!(bad(b"arbitrary bytes"), "clipboard_invalid_image");
        assert_eq!(bad(b"BMthis is not a PNG"), "clipboard_unsupported_image");
        gif[6..10].copy_from_slice(&[0x00, 0x20, 0x00, 0x20]); // 8192 square
        assert_eq!(bad(&gif), "clipboard_invalid_image_dimensions");
    }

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
    fn empty_or_file_only_clipboard_invalidates_one_mobile_receipt() {
        let mut mobile = MobileClipboardInner::default();
        mobile.observe(ReadOutcome::Empty, Some(1));
        assert_eq!(mobile.poll(0).seq, 0);
        let text = || ReadOutcome::Content(ClipboardContent::Text("原文".into()), None);
        mobile.observe(text(), Some(2));
        let old = mobile.poll(0);
        assert!(old.changed);
        mobile.observe(ReadOutcome::Empty, Some(3));
        let cleared = mobile.poll(old.seq);
        assert_eq!(cleared.seq, old.seq + 1);
        assert!(!cleared.changed);
        assert!(cleared.text.is_none() && cleared.image_png_base64.is_none());
        mobile.observe(ReadOutcome::Empty, Some(4));
        assert_eq!(mobile.poll(0), cleared);
        mobile.observe(text(), Some(5));
        assert_eq!(mobile.poll(cleared.seq).text, old.text);

        let image = || {
            ReadOutcome::Content(
                ClipboardContent::ImagePng {
                    width: 1,
                    height: 1,
                    png_bytes: encode_rgba_to_png(&[10, 20, 30, 255], 1, 1).unwrap(),
                },
                Some(123),
            )
        };
        mobile.observe(image(), Some(6));
        let before_files = mobile.poll(cleared.seq);
        assert!(before_files.image_png_base64.is_some());
        let files =
            || ReadOutcome::Content(ClipboardContent::Files(vec!["private.txt".into()]), None);
        mobile.observe(files(), Some(7));
        let after_files = mobile.poll(0);
        assert_eq!(after_files.seq, before_files.seq + 1);
        assert!(!after_files.changed);
        assert!(after_files.text.is_none() && after_files.image_png_base64.is_none());
        assert!(mobile.last_raw_image_hash.is_none() && mobile.last_fingerprint.is_none());
        mobile.observe(files(), Some(8));
        assert_eq!(mobile.poll(0), after_files);
        mobile.observe(image(), Some(9));
        assert_eq!(
            mobile.poll(after_files.seq).image_png_base64,
            before_files.image_png_base64
        );
    }

    #[test]
    fn clipboard_watermark_handles_large_text_and_images_without_truncation() {
        let mgr = HostClipboardManager::new();
        let huge_text = "你好世界-".repeat(300_000); // > 3.9 MB, must NOT be truncated
        let first = mgr.apply_observed_for_test(ClipboardContent::Text(huge_text.clone()), 0);
        assert!(format!("{first:?}").len() < 128);
        assert!(
            !format!("{:?}", ClipboardContent::Text("private text".into()))
                .contains("private text")
        );
        assert!(!format!(
            "{:?}",
            ClipboardContent::Files(vec![PathBuf::from("private-file")])
        )
        .contains("private-file"));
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

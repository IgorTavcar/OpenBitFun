//! Logging Configuration

use chrono::Local;
use openbitfun_core::infrastructure::get_path_manager_arc;
use serde::Serialize;
use serde_json::Value;
use std::fmt::{self, Write as _};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicU8, Ordering},
    Mutex, OnceLock, RwLock,
};
use std::thread;

const SESSION_DIR_PATTERN: &str = r"^\d{8}T\d{6}$";
const MAX_LOG_SESSIONS: usize = 10;
const FLASHGREP_LOG_TARGET_PREFIX: &str = "flashgrep";
const FLOW_CHAT_LOG_FILE_NAME: &str = "flowchat.log";
const LOG_MAX_FILE_SIZE: u64 = 10 * 1024 * 1024;
const MAX_RECORD_BYTES: usize = 32 * 1024;
const FLOW_CHAT_LOG_MAX_BATCH_ENTRIES: usize = 256;
const FLOW_CHAT_LOG_MAX_BATCH_BYTES: usize = 1024 * 1024;
const FLOW_CHAT_LOG_MAX_ENTRY_BYTES: usize = 32 * 1024;
pub const EARLY_STARTUP_LOG_FILE_NAME: &str = "early-startup.log";
pub const NATIVE_STARTUP_TRACE_FILE_NAME: &str = "native-startup-trace.jsonl";
static SESSION_LOG_DIR: OnceLock<PathBuf> = OnceLock::new();
static GLOBAL_LOG_ROUTER: OnceLock<&'static SwitchingLogger> = OnceLock::new();
// Default to Debug in early development for easier diagnostics
static CURRENT_LOG_LEVEL: AtomicU8 = AtomicU8::new(level_filter_to_u8(log::LevelFilter::Debug));
static FLOW_CHAT_DIAGNOSTICS_WRITE_LOCK: Mutex<()> = Mutex::new(());

struct EarlyFileLogger {
    path: PathBuf,
    file: Mutex<Option<File>>,
}

impl EarlyFileLogger {
    fn new(path: PathBuf) -> Self {
        let file = (|| {
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)?;
            }
            OpenOptions::new().create(true).append(true).open(&path)
        })();
        let file = match file {
            Ok(file) => Some(file),
            Err(error) => {
                eprintln!(
                    "Warning: Failed to open early startup log {}, falling back to stderr: {}",
                    path.display(),
                    error
                );
                None
            }
        };
        Self {
            path,
            file: Mutex::new(file),
        }
    }

    fn write_record(&self, record: &log::Record<'_>) {
        let line = format_early_log_record(record);
        let Ok(mut file_guard) = self.file.lock() else {
            eprintln!("Warning: Early startup log writer lock is poisoned");
            return;
        };
        let Some(file) = file_guard.as_mut() else {
            eprintln!("{}", line.trim_end());
            return;
        };
        if let Err(error) = file.write_all(line.as_bytes()).and_then(|_| file.flush()) {
            eprintln!(
                "Warning: Failed to write early startup log {}: {}",
                self.path.display(),
                error
            );
            *file_guard = None;
            eprintln!("{}", line.trim_end());
        }
    }

    fn write_handoff_boundary(&self) {
        let Ok(mut file_guard) = self.file.lock() else {
            eprintln!("Warning: Early startup log writer lock is poisoned during handoff");
            return;
        };
        let Some(file) = file_guard.as_mut() else {
            return;
        };
        let line = format!(
            "[{}][tid:{}][INFO][openbitfun_desktop::logging] Early startup logging handoff completed: runtime_backend=fern\n",
            Local::now().format("%Y-%m-%dT%H:%M:%S%.3f"),
            get_thread_id()
        );
        if let Err(error) = file.write_all(line.as_bytes()).and_then(|_| file.flush()) {
            eprintln!(
                "Warning: Failed to finalize early startup log {}: {}",
                self.path.display(),
                error
            );
        }
    }
}

enum LogBackend {
    Early(EarlyFileLogger),
    Runtime(Box<dyn log::Log>),
}

struct SwitchingLogger {
    backend: RwLock<LogBackend>,
}

impl SwitchingLogger {
    fn new(early_logger: EarlyFileLogger) -> Self {
        Self {
            backend: RwLock::new(LogBackend::Early(early_logger)),
        }
    }

    fn install_runtime_backend(
        &self,
        runtime_logger: Box<dyn log::Log>,
    ) -> Result<PathBuf, String> {
        let mut backend = self
            .backend
            .write()
            .map_err(|_| "Global log router lock is poisoned".to_string())?;
        let early_log_path = match &*backend {
            LogBackend::Early(early_logger) => {
                early_logger.write_handoff_boundary();
                early_logger.path.clone()
            }
            LogBackend::Runtime(_) => {
                return Err("Runtime logging backend is already installed".to_string())
            }
        };
        *backend = LogBackend::Runtime(runtime_logger);
        Ok(early_log_path)
    }
}

impl log::Log for SwitchingLogger {
    fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
        self.backend
            .read()
            .map(|backend| match &*backend {
                LogBackend::Early(_) => true,
                LogBackend::Runtime(logger) => logger.enabled(metadata),
            })
            .unwrap_or(false)
    }

    fn log(&self, record: &log::Record<'_>) {
        if let Ok(backend) = self.backend.read() {
            match &*backend {
                LogBackend::Early(logger) => logger.write_record(record),
                LogBackend::Runtime(logger) => logger.log(record),
            }
        }
    }

    fn flush(&self) {
        if let Ok(backend) = self.backend.read() {
            match &*backend {
                LogBackend::Early(logger) => {
                    if let Ok(mut file_guard) = logger.file.lock() {
                        if let Some(file) = file_guard.as_mut() {
                            let _ = file.flush();
                        }
                    }
                }
                LogBackend::Runtime(logger) => logger.flush(),
            }
        }
    }
}

fn format_early_log_record(record: &log::Record<'_>) -> String {
    format!(
        "[{}][tid:{}][{}][{}] {}\n",
        Local::now().format("%Y-%m-%dT%H:%M:%S%.3f"),
        get_thread_id(),
        record.level(),
        record.target(),
        record.args()
    )
}

fn get_thread_id() -> u64 {
    let thread_id = thread::current().id();
    let id_str = format!("{:?}", thread_id);
    id_str
        .trim_start_matches("ThreadId(")
        .trim_end_matches(')')
        .parse()
        .unwrap_or(0)
}

#[derive(Debug, Clone)]
pub struct LogConfig {
    pub level: log::LevelFilter,
    pub is_debug: bool,
    pub session_log_dir: PathBuf,
}

fn resolve_logs_root() -> PathBuf {
    if let Some(path) = std::env::var_os("OPENBITFUN_LOG_DIR").map(PathBuf::from) {
        return path;
    }

    if let Some(path) = std::env::var_os("OPENBITFUN_E2E_LOG_DIR").map(PathBuf::from) {
        return path;
    }

    get_path_manager_arc().logs_dir()
}

impl LogConfig {
    pub fn new(is_debug: bool) -> Self {
        let level = resolve_default_level(is_debug);

        let session_log_dir = create_session_log_dir();

        Self {
            level,
            is_debug,
            session_log_dir,
        }
    }
}

pub fn early_startup_log_path(session_log_dir: &Path) -> PathBuf {
    session_log_dir.join(EARLY_STARTUP_LOG_FILE_NAME)
}

pub fn native_startup_trace_path(session_log_dir: &Path) -> PathBuf {
    session_log_dir.join(NATIVE_STARTUP_TRACE_FILE_NAME)
}

pub fn install_early_file_logging(session_log_dir: &Path) -> Result<(), String> {
    let early_log_path = early_startup_log_path(session_log_dir);
    let early_logger = EarlyFileLogger::new(early_log_path.clone());
    let router = Box::leak(Box::new(SwitchingLogger::new(early_logger)));
    log::set_logger(router)
        .map_err(|_| "Failed to install global early startup logger".to_string())?;
    GLOBAL_LOG_ROUTER
        .set(router)
        .map_err(|_| "Global early startup logger is already registered".to_string())?;
    log::set_max_level(log::LevelFilter::Trace);
    log::info!(
        "Early startup logging initialized: path={}",
        early_log_path.display()
    );
    Ok(())
}

const fn level_filter_to_u8(level: log::LevelFilter) -> u8 {
    match level {
        log::LevelFilter::Off => 0,
        log::LevelFilter::Error => 1,
        log::LevelFilter::Warn => 2,
        log::LevelFilter::Info => 3,
        log::LevelFilter::Debug => 4,
        log::LevelFilter::Trace => 5,
    }
}

const fn u8_to_level_filter(value: u8) -> log::LevelFilter {
    match value {
        0 => log::LevelFilter::Off,
        1 => log::LevelFilter::Error,
        2 => log::LevelFilter::Warn,
        3 => log::LevelFilter::Info,
        4 => log::LevelFilter::Debug,
        5 => log::LevelFilter::Trace,
        _ => log::LevelFilter::Info,
    }
}

// Default to Debug in early development for easier diagnostics
fn resolve_default_level(_is_debug: bool) -> log::LevelFilter {
    log::LevelFilter::Debug
}

pub fn parse_log_level(value: &str) -> Option<log::LevelFilter> {
    match value.trim().to_lowercase().as_str() {
        "trace" => Some(log::LevelFilter::Trace),
        "debug" => Some(log::LevelFilter::Debug),
        "info" => Some(log::LevelFilter::Info),
        "warn" => Some(log::LevelFilter::Warn),
        "error" => Some(log::LevelFilter::Error),
        "off" => Some(log::LevelFilter::Off),
        _ => None,
    }
}

pub fn level_to_str(level: log::LevelFilter) -> &'static str {
    match level {
        log::LevelFilter::Trace => "trace",
        log::LevelFilter::Debug => "debug",
        log::LevelFilter::Info => "info",
        log::LevelFilter::Warn => "warn",
        log::LevelFilter::Error => "error",
        log::LevelFilter::Off => "off",
    }
}

pub fn register_runtime_log_state(initial_level: log::LevelFilter, session_log_dir: PathBuf) {
    let _ = SESSION_LOG_DIR.set(session_log_dir);
    CURRENT_LOG_LEVEL.store(level_filter_to_u8(initial_level), Ordering::Relaxed);
    log::set_max_level(initial_level);
}

pub fn current_runtime_log_level() -> log::LevelFilter {
    u8_to_level_filter(CURRENT_LOG_LEVEL.load(Ordering::Relaxed))
}

pub fn apply_runtime_log_level(level: log::LevelFilter, source: &str) {
    let old_level = current_runtime_log_level();
    if old_level == level {
        return;
    }

    log::set_max_level(level);
    CURRENT_LOG_LEVEL.store(level_filter_to_u8(level), Ordering::Relaxed);
    log::info!(
        "Runtime log level updated: old_level={}, new_level={}, source={}",
        level_to_str(old_level),
        level_to_str(level),
        source
    );
}

pub fn session_log_dir() -> Option<PathBuf> {
    SESSION_LOG_DIR.get().cloned()
}

pub fn flow_chat_log_path() -> PathBuf {
    session_log_dir()
        .unwrap_or_else(resolve_logs_root)
        .join(FLOW_CHAT_LOG_FILE_NAME)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeLoggingInfo {
    pub effective_level: String,
    pub session_log_dir: String,
    pub early_startup_log_path: String,
    pub native_startup_trace_path: String,
    pub app_log_path: String,
    pub ai_log_path: String,
    pub flashgrep_log_path: String,
    pub webview_log_path: String,
    pub flow_chat_log_path: String,
    pub previous_unexpected_exit: Option<crate::crash_diagnostics::UnexpectedExitInfo>,
}

pub fn get_runtime_logging_info() -> RuntimeLoggingInfo {
    let fallback_dir = resolve_logs_root();
    let session_dir = session_log_dir().unwrap_or(fallback_dir);

    RuntimeLoggingInfo {
        effective_level: level_to_str(current_runtime_log_level()).to_string(),
        session_log_dir: session_dir.to_string_lossy().to_string(),
        early_startup_log_path: early_startup_log_path(&session_dir)
            .to_string_lossy()
            .to_string(),
        native_startup_trace_path: native_startup_trace_path(&session_dir)
            .to_string_lossy()
            .to_string(),
        app_log_path: session_dir.join("app.log").to_string_lossy().to_string(),
        ai_log_path: session_dir.join("ai.log").to_string_lossy().to_string(),
        flashgrep_log_path: session_dir
            .join("flashgrep.log")
            .to_string_lossy()
            .to_string(),
        webview_log_path: session_dir
            .join("webview.log")
            .to_string_lossy()
            .to_string(),
        flow_chat_log_path: session_dir
            .join(FLOW_CHAT_LOG_FILE_NAME)
            .to_string_lossy()
            .to_string(),
        previous_unexpected_exit: crate::crash_diagnostics::previous_unexpected_exit(),
    }
}

fn rotated_log_path(path: &Path, index: usize) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(format!(".{index}"));
    PathBuf::from(name)
}

fn rotate_log(path: &Path) -> io::Result<()> {
    let first = rotated_log_path(path, 1);
    match fs::rename(&first, rotated_log_path(path, 2)) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    fs::rename(path, first)
}

// fern serializes access and flushes after each formatted record. Keep the
// record together across its write() calls, even when a formatter emits
// multiple lines. The cap also protects against oversized third-party logs.
struct RuntimeLogWriter {
    path: PathBuf,
    file: Option<File>,
    size: u64,
    limit: u64,
    record: Vec<u8>,
    truncated: bool,
}

impl RuntimeLogWriter {
    fn open(path: PathBuf, limit: u64) -> io::Result<Self> {
        let file = OpenOptions::new().create(true).append(true).open(&path)?;
        let size = file.metadata()?.len();
        Ok(Self {
            path,
            file: Some(file),
            size,
            limit,
            record: Vec::new(),
            truncated: false,
        })
    }

    fn flush_record(&mut self) -> io::Result<()> {
        if self.size > 0 && self.size.saturating_add(self.record.len() as u64) > self.limit {
            // Close the active handle before renaming it on Windows.
            self.file.take();
            rotate_log(&self.path)?;
            self.size = 0;
        }
        if self.file.is_none() {
            self.file = Some(
                OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&self.path)?,
            );
        }
        let file = self.file.as_mut().expect("opened log file");
        file.write_all(&self.record)?;
        self.size += self.record.len() as u64;
        file.flush()
    }
}

impl Write for RuntimeLogWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let keep = buf.len().min(MAX_RECORD_BYTES - self.record.len());
        self.record.extend_from_slice(&buf[..keep]);
        self.truncated |= keep < buf.len();
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        if self.record.is_empty() {
            return Ok(());
        }
        if self.truncated {
            const MARKER: &[u8] = b" [truncated]\n";
            self.record.truncate(MAX_RECORD_BYTES - MARKER.len());
            if let Err(error) = std::str::from_utf8(&self.record) {
                self.record.truncate(error.valid_up_to());
            }
            self.record.extend_from_slice(MARKER);
        }
        let result = self.flush_record();
        self.record.clear();
        self.truncated = false;
        result
    }
}

fn rotate_flow_chat_log_if_needed(
    path: &Path,
    incoming_bytes: usize,
    max_file_size: u64,
) -> Result<(), String> {
    match fs::metadata(path) {
        Ok(metadata) if metadata.len().saturating_add(incoming_bytes as u64) > max_file_size => {
            rotate_log(path).map_err(|error| format!("Failed to rotate Flow Chat log: {error}"))
        }
        Ok(_) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("Failed to inspect Flow Chat log: {error}")),
    }
}

fn serialize_flow_chat_diagnostics(entries: &[Value]) -> Result<Vec<u8>, String> {
    if entries.is_empty() {
        return Ok(Vec::new());
    }
    if entries.len() > FLOW_CHAT_LOG_MAX_BATCH_ENTRIES {
        return Err(format!(
            "Flow Chat diagnostics batch exceeds {} entries",
            FLOW_CHAT_LOG_MAX_BATCH_ENTRIES
        ));
    }

    let mut output = Vec::new();
    for entry in entries {
        if !entry.is_object() {
            return Err("Flow Chat diagnostics entries must be JSON objects".to_string());
        }
        let serialized = serde_json::to_vec(entry)
            .map_err(|error| format!("Failed to serialize Flow Chat diagnostic: {}", error))?;
        if serialized.len() > FLOW_CHAT_LOG_MAX_ENTRY_BYTES {
            return Err(format!(
                "Flow Chat diagnostic entry exceeds {} bytes",
                FLOW_CHAT_LOG_MAX_ENTRY_BYTES
            ));
        }
        if output.len() + serialized.len() + 1 > FLOW_CHAT_LOG_MAX_BATCH_BYTES {
            return Err(format!(
                "Flow Chat diagnostics batch exceeds {} bytes",
                FLOW_CHAT_LOG_MAX_BATCH_BYTES
            ));
        }
        output.extend_from_slice(&serialized);
        output.push(b'\n');
    }
    Ok(output)
}

pub fn append_flow_chat_diagnostics(entries: &[Value]) -> Result<usize, String> {
    if entries.is_empty() {
        return Ok(0);
    }

    let output = serialize_flow_chat_diagnostics(entries)?;
    let _guard = FLOW_CHAT_DIAGNOSTICS_WRITE_LOCK
        .lock()
        .map_err(|_| "Flow Chat diagnostics writer lock is poisoned".to_string())?;
    let path = flow_chat_log_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("Failed to create Flow Chat log directory: {}", error))?;
    }
    rotate_flow_chat_log_if_needed(&path, output.len(), LOG_MAX_FILE_SIZE)?;
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|error| format!("Failed to open Flow Chat log: {}", error))?;
    file.write_all(&output)
        .map_err(|error| format!("Failed to write Flow Chat log: {}", error))?;
    file.flush()
        .map_err(|error| format!("Failed to flush Flow Chat log: {}", error))?;
    Ok(entries.len())
}

fn is_flashgrep_target(target: &str) -> bool {
    target.starts_with(FLASHGREP_LOG_TARGET_PREFIX)
}

pub fn create_session_log_dir() -> PathBuf {
    let logs_root = resolve_logs_root();

    let timestamp = Local::now().format("%Y%m%dT%H%M%S").to_string();
    let session_dir = logs_root.join(&timestamp);

    if let Err(e) = std::fs::create_dir_all(&logs_root) {
        eprintln!("Warning: Failed to create logs root directory: {}", e);
        return logs_root;
    }

    if let Err(e) = std::fs::create_dir_all(&session_dir) {
        eprintln!("Warning: Failed to create log session directory: {}", e);
        return logs_root;
    }

    session_dir
}

/// Per-target levels of the runtime logger. Targets that emit hot-path trace diagnostics during event routing
/// keep debug diagnostics, warnings and errors without drowning app traces.
const TARGET_LEVELS: &[(&str, log::LevelFilter)] = &[
    ("ignore", log::LevelFilter::Off),
    ("ignore::walk", log::LevelFilter::Off),
    ("globset", log::LevelFilter::Off),
    ("tracing", log::LevelFilter::Off),
    ("opentelemetry_sdk", log::LevelFilter::Off),
    ("opentelemetry-otlp", log::LevelFilter::Off),
    ("notify", log::LevelFilter::Warn),
    ("html5ever", log::LevelFilter::Warn),
    ("selectors", log::LevelFilter::Warn),
    (
        "openbitfun_core::agentic::events::queue",
        log::LevelFilter::Debug,
    ),
    (
        "openbitfun_core::agentic::events::router",
        log::LevelFilter::Debug,
    ),
    (
        "openbitfun_agent_runtime::event_queue",
        log::LevelFilter::Debug,
    ),
    (
        "openbitfun_agent_runtime::event_router",
        log::LevelFilter::Debug,
    ),
    ("hyper_util", log::LevelFilter::Info),
    ("h2", log::LevelFilter::Info),
    ("portable_pty", log::LevelFilter::Info),
    ("russh", log::LevelFilter::Info),
    ("grep_searcher", log::LevelFilter::Warn),
    // OpenBitFun Link (the EasyTier fork): its debug level dumps whole route
    // tables and sessions several times a second; keep info and up, and the
    // route sync at warn (same policy as the phone's logger).
    ("easytier_core", log::LevelFilter::Info),
    (
        "easytier_core::connectivity::stun::client",
        log::LevelFilter::Warn,
    ),
    ("easytier_core::peers::route", log::LevelFilter::Warn),
    ("easytier_core::peers::peer_center", log::LevelFilter::Warn),
    (
        "easytier_core::peers::foreign_network",
        log::LevelFilter::Warn,
    ),
    (
        "easytier_core::peers::relay_peer_map",
        log::LevelFilter::Warn,
    ),
    ("easytier", log::LevelFilter::Info),
];

fn is_app_log_target(target: &str) -> bool {
    !target.starts_with("ai") && !target.starts_with("webview") && !is_flashgrep_target(target)
}

/// The runtime logger: per-target levels and the session files `app.log`,
/// `ai.log`, `flashgrep.log` and `webview.log` (UI logs), plus stdout in
/// debug builds.
/// Each file keeps two rotated backups in the same session directory.
pub fn install_native_runtime_logging(config: &LogConfig) -> Result<(), String> {
    let session_dir = &config.session_log_dir;
    let file = |name: &str| -> Result<Box<dyn Write + Send>, String> {
        let writer =
            RuntimeLogWriter::open(session_dir.join(format!("{name}.log")), LOG_MAX_FILE_SIZE)
                .map_err(|error| format!("Failed to open {name}.log: {error}"))?;
        Ok(Box::new(writer))
    };
    let mut dispatch = fern::Dispatch::new().level(log::LevelFilter::Trace);
    for (target, level) in TARGET_LEVELS {
        dispatch = dispatch.level_for(*target, *level);
    }
    let plain = |out: fern::FormatCallback, message: &std::fmt::Arguments, record: &log::Record| {
        format_log_plain(out, message, record)
    };
    if config.is_debug {
        dispatch = dispatch.chain(
            fern::Dispatch::new()
                .filter(|metadata| is_app_log_target(metadata.target()))
                .format(plain)
                .chain(std::io::stdout()),
        );
    }
    dispatch = dispatch
        .chain(
            fern::Dispatch::new()
                .filter(|metadata| is_app_log_target(metadata.target()))
                .format(plain)
                .chain(file("app")?),
        )
        .chain(
            fern::Dispatch::new()
                .filter(|metadata| metadata.target().starts_with("ai"))
                .format(plain)
                .chain(file("ai")?),
        )
        .chain(
            fern::Dispatch::new()
                .filter(|metadata| is_flashgrep_target(metadata.target()))
                .format(plain)
                .chain(file("flashgrep")?),
        )
        .chain(
            fern::Dispatch::new()
                .filter(|metadata| metadata.target().starts_with("webview"))
                .format(plain)
                .chain(file("webview")?),
        );
    let (_max_level, runtime_logger) = dispatch.into_log();
    let router = GLOBAL_LOG_ROUTER
        .get()
        .copied()
        .ok_or_else(|| "Global early startup logger is not installed".to_string())?;
    let early_log_path = router.install_runtime_backend(runtime_logger)?;
    log::info!(
        "Runtime logging backend ready: early_startup_log_path={}",
        early_log_path.display()
    );
    Ok(())
}

// fern appends its newline after the formatter returns.
struct BoundedLogLine(String);

impl fmt::Write for BoundedLogLine {
    fn write_str(&mut self, value: &str) -> fmt::Result {
        let remaining = MAX_RECORD_BYTES - 1 - self.0.len();
        if value.len() <= remaining {
            self.0.push_str(value);
            return Ok(());
        }

        self.0
            .push_str(&value[..value.floor_char_boundary(remaining)]);
        Err(fmt::Error)
    }
}

fn format_log_plain(
    out: fern::FormatCallback,
    message: &std::fmt::Arguments,
    record: &log::Record,
) {
    let target = record.target();
    let simplified_target = if target.starts_with("webview:") {
        "webview"
    } else {
        target
    };

    // Evaluate user Display/Debug implementations before fern takes any output lock.
    let mut line = BoundedLogLine(String::new());
    if write!(
        line,
        "[{}][tid:{}][{}][{}] {}",
        chrono::Local::now().format("%Y-%m-%dT%H:%M:%S%.3f"),
        get_thread_id(),
        record.level(),
        simplified_target,
        message
    )
    .is_err()
    {
        const MARKER: &str = " [truncated]";
        let end = line
            .0
            .floor_char_boundary(MAX_RECORD_BYTES - 1 - MARKER.len());
        line.0.truncate(end);
        line.0.push_str(MARKER);
    }
    out.finish(format_args!("{}", line.0));
}

pub async fn cleanup_old_log_sessions() {
    tokio::time::sleep(tokio::time::Duration::from_secs(10)).await;

    let logs_root = resolve_logs_root();

    if let Err(e) = do_cleanup_log_sessions(&logs_root, MAX_LOG_SESSIONS).await {
        log::warn!("Failed to cleanup old log sessions: {}", e);
    }
}

async fn do_cleanup_log_sessions(
    logs_root: &PathBuf,
    max_sessions: usize,
) -> Result<(), std::io::Error> {
    let regex = regex::Regex::new(SESSION_DIR_PATTERN).map_err(|e| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!("Invalid session dir pattern: {}", e),
        )
    })?;
    let mut entries = tokio::fs::read_dir(logs_root).await?;
    let mut session_dirs: Vec<String> = Vec::new();

    while let Some(entry) = entries.next_entry().await? {
        let metadata = entry.metadata().await?;
        if !metadata.is_dir() {
            continue;
        }

        let name = entry.file_name().to_string_lossy().to_string();
        if regex.is_match(&name) {
            session_dirs.push(name);
        }
    }

    session_dirs.sort();

    if session_dirs.len() <= max_sessions {
        return Ok(());
    }

    let excess_count = session_dirs.len() - max_sessions;
    let to_delete: Vec<_> = session_dirs.into_iter().take(excess_count).collect();

    log::info!("Cleaning up {} old log session(s)", to_delete.len());

    for session_name in to_delete {
        let session_path = logs_root.join(&session_name);
        match tokio::fs::remove_dir_all(&session_path).await {
            Ok(_) => {
                log::debug!("Removed old log session: {}", session_name);
            }
            Err(e) => {
                log::warn!("Failed to remove log session {}: {}", session_name, e);
            }
        }
    }

    Ok(())
}

pub fn spawn_log_cleanup_task() {
    tokio::spawn(async {
        cleanup_old_log_sessions().await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn early_file_logger_persists_and_flushes_each_record() {
        let temp_dir = tempfile::tempdir().expect("create temp dir");
        let path = temp_dir.path().join(EARLY_STARTUP_LOG_FILE_NAME);
        let logger = EarlyFileLogger::new(path.clone());
        logger.write_record(
            &log::Record::builder()
                .level(log::Level::Error)
                .target("openbitfun_desktop::startup")
                .args(format_args!("Startup failed: code={}", 7))
                .build(),
        );

        let content = fs::read_to_string(path).expect("read early log");
        assert!(content.contains("[ERROR][openbitfun_desktop::startup]"));
        assert!(content.contains("Startup failed: code=7"));
    }

    #[test]
    fn serializes_flow_chat_diagnostics_as_bounded_json_lines() {
        let entries = vec![
            serde_json::json!({"sequence": 1, "message": "first"}),
            serde_json::json!({"sequence": 2, "message": "second"}),
        ];

        let serialized = serialize_flow_chat_diagnostics(&entries).expect("serialize entries");
        let text = String::from_utf8(serialized).expect("valid UTF-8");

        assert_eq!(text.lines().count(), 2);
        assert!(text.contains("\"sequence\":1"));
        assert!(text.ends_with('\n'));
        assert!(serialize_flow_chat_diagnostics(&[serde_json::json!("invalid")]).is_err());
    }

    #[test]
    fn rotates_flow_chat_log_before_the_next_batch_exceeds_the_limit() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FLOW_CHAT_LOG_FILE_NAME);
        fs::write(&path, b"12345678").unwrap();
        rotate_flow_chat_log_if_needed(&path, 4, 10).unwrap();
        assert!(!path.exists());
        assert_eq!(fs::read(rotated_log_path(&path, 1)).unwrap(), b"12345678");
    }

    #[test]
    fn runtime_log_rotates_complete_records_and_keeps_two_backups() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app.log");
        let mut writer = RuntimeLogWriter::open(path.clone(), 8).unwrap();
        for record in ["one", "two", "three", "four", "five"] {
            writer.write_all(record.as_bytes()).unwrap();
            writer.write_all(b"\n").unwrap();
            writer.flush().unwrap();
        }
        assert_eq!(fs::read_to_string(&path).unwrap(), "five\n");
        assert_eq!(
            fs::read_to_string(rotated_log_path(&path, 1)).unwrap(),
            "four\n"
        );
        assert_eq!(
            fs::read_to_string(rotated_log_path(&path, 2)).unwrap(),
            "three\n"
        );
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 3);
    }

    #[test]
    fn runtime_log_bounds_oversized_multibyte_records() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ai.log");
        let writer = RuntimeLogWriter::open(path.clone(), LOG_MAX_FILE_SIZE).unwrap();
        let (_, logger) = fern::Dispatch::new()
            .chain(Box::new(writer) as Box<dyn Write + Send>)
            .into_log();
        logger.log(
            &log::Record::builder()
                .args(format_args!("{}", "测".repeat(100_000)))
                .build(),
        );
        let text = fs::read_to_string(path).unwrap();
        assert!(text.len() <= MAX_RECORD_BYTES);
        assert!(text.ends_with(" [truncated]\n"));
    }

    #[test]
    fn runtime_log_stops_formatting_oversized_records() {
        use std::cell::Cell;

        struct ChunkedMessage(Cell<usize>);

        impl fmt::Display for ChunkedMessage {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                for _ in 0..100_000 {
                    self.0.set(self.0.get() + 1);
                    f.write_str("測")?;
                }
                Ok(())
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app.log");
        let writer = RuntimeLogWriter::open(path.clone(), LOG_MAX_FILE_SIZE).unwrap();
        let (_, logger) = fern::Dispatch::new()
            .format(format_log_plain)
            .chain(Box::new(writer) as Box<dyn Write + Send>)
            .into_log();
        let message = ChunkedMessage(Cell::new(0));
        logger.log(
            &log::Record::builder()
                .args(format_args!("{message}"))
                .build(),
        );

        assert!(message.0.get() <= MAX_RECORD_BYTES / "測".len() + 1);
        let text = fs::read_to_string(path).unwrap();
        assert!(text.contains("測"));
        assert!(text.len() <= MAX_RECORD_BYTES);
        assert!(text.ends_with(" [truncated]\n"));
    }

    #[test]
    fn runtime_log_formats_records_before_locking_writer() {
        use std::fmt;
        use std::sync::{mpsc, Arc};
        use std::time::Duration;

        struct ReentrantDisplay(Arc<Box<dyn log::Log>>);

        impl fmt::Display for ReentrantDisplay {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                self.0.log(
                    &log::Record::builder()
                        .level(log::Level::Info)
                        .target("openbitfun_desktop::logging_test")
                        .args(format_args!("inner reentrant record"))
                        .build(),
                );
                f.write_str("outer formatted record")
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("app.log");
        let writer = RuntimeLogWriter::open(path.clone(), LOG_MAX_FILE_SIZE).unwrap();
        let (_, logger) = fern::Dispatch::new()
            .format(format_log_plain)
            .chain(Box::new(writer) as Box<dyn Write + Send>)
            .into_log();
        let logger = Arc::new(logger);

        let (tx, rx) = mpsc::channel();
        let worker_logger = logger.clone();
        thread::spawn(move || {
            let value = ReentrantDisplay(worker_logger.clone());
            worker_logger.log(
                &log::Record::builder()
                    .level(log::Level::Info)
                    .target("openbitfun_desktop::logging_test")
                    .args(format_args!("{value}"))
                    .build(),
            );
            let _ = tx.send(());
        });

        rx.recv_timeout(Duration::from_secs(2))
            .expect("formatting a record must not hold the fern writer lock");

        let text = fs::read_to_string(path).unwrap();
        assert!(text.contains("inner reentrant record"));
        assert!(text.contains("outer formatted record"));
    }
}

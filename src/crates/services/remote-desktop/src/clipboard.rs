//! Host-side bidirectional OS clipboard manager for Remote Desktop sessions.
//!
//! Uses `arboard::Clipboard` (native `NSPasteboard` on macOS, Win32 `CF_UNICODETEXT` on
//! Windows, X11/Wayland on Linux) on blocking worker threads so full UTF-8 / CJK / multiline
//! clipboard text syncs cleanly between controller and controlled host without blocking Tokio.

use std::sync::{Arc, Mutex};

/// Hard cap on synced clipboard text (1 MiB) to protect memory and EasyTier Link bandwidth.
pub const MAX_CLIPBOARD_TEXT_BYTES: usize = 1024 * 1024;

#[derive(Default)]
struct ClipboardInner {
    seq: u64,
    last_observed: String,
    initialized: bool,
}

/// Thread-safe host clipboard tracker with monotonic sequence numbers and echo suppression.
#[derive(Clone, Default)]
pub struct HostClipboardManager {
    inner: Arc<Mutex<ClipboardInner>>,
}

/// Result of checking the controlled host's OS clipboard against a controller watermark.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClipboardPollResult {
    pub seq: u64,
    pub changed: bool,
    pub text: Option<String>,
}

impl HostClipboardManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Reads the host OS clipboard and returns `(seq, changed, text)` when its content is newer
    /// than `since_seq`. Returns `changed = false` with `text = None` when unchanged.
    pub async fn read_if_changed(&self, since_seq: u64) -> Result<ClipboardPollResult, String> {
        let current_text = tokio::task::spawn_blocking(read_os_clipboard_text)
            .await
            .map_err(|e| format!("clipboard read task failed: {e}"))??;
        let Some(text) = current_text else {
            let seq = self.inner.lock().map(|g| g.seq).unwrap_or(0);
            return Ok(ClipboardPollResult {
                seq,
                changed: false,
                text: None,
            });
        };
        let bounded = truncate_utf8(&text, MAX_CLIPBOARD_TEXT_BYTES).to_string();
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "clipboard state lock poisoned".to_string())?;
        if !guard.initialized || guard.last_observed != bounded {
            guard.initialized = true;
            guard.last_observed = bounded.clone();
            guard.seq = guard.seq.saturating_add(1);
        }
        if guard.seq > since_seq {
            Ok(ClipboardPollResult {
                seq: guard.seq,
                changed: true,
                text: Some(guard.last_observed.clone()),
            })
        } else {
            Ok(ClipboardPollResult {
                seq: guard.seq,
                changed: false,
                text: None,
            })
        }
    }

    /// Writes UTF-8 text received from the controller into the host's native OS clipboard
    /// and advances the local watermark so subsequent polls never echo the same text back.
    pub async fn write_from_controller(&self, text: String) -> Result<u64, String> {
        let bounded = truncate_utf8(&text, MAX_CLIPBOARD_TEXT_BYTES).to_string();
        let to_write = bounded.clone();
        tokio::task::spawn_blocking(move || write_os_clipboard_text(&to_write))
            .await
            .map_err(|e| format!("clipboard write task failed: {e}"))??;

        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "clipboard state lock poisoned".to_string())?;
        guard.initialized = true;
        guard.last_observed = bounded;
        guard.seq = guard.seq.saturating_add(1);
        Ok(guard.seq)
    }

    #[cfg(test)]
    fn apply_observed_for_test(&self, text: &str, since_seq: u64) -> ClipboardPollResult {
        let bounded = truncate_utf8(text, MAX_CLIPBOARD_TEXT_BYTES).to_string();
        let mut guard = self.inner.lock().unwrap();
        if !guard.initialized || guard.last_observed != bounded {
            guard.initialized = true;
            guard.last_observed = bounded;
            guard.seq = guard.seq.saturating_add(1);
        }
        if guard.seq > since_seq {
            ClipboardPollResult {
                seq: guard.seq,
                changed: true,
                text: Some(guard.last_observed.clone()),
            }
        } else {
            ClipboardPollResult {
                seq: guard.seq,
                changed: false,
                text: None,
            }
        }
    }
}

fn read_os_clipboard_text() -> Result<Option<String>, String> {
    let mut cb = arboard::Clipboard::new()
        .map_err(|e| format!("clipboard_unavailable: failed to open OS clipboard ({e})"))?;
    match cb.get_text() {
        Ok(text) => Ok(Some(text)),
        Err(arboard::Error::ContentNotAvailable) => Ok(None),
        Err(e) => Err(format!("clipboard_read_failed: {e}")),
    }
}

fn write_os_clipboard_text(text: &str) -> Result<(), String> {
    let mut cb = arboard::Clipboard::new()
        .map_err(|e| format!("clipboard_unavailable: failed to open OS clipboard ({e})"))?;
    cb.set_text(text.to_string())
        .map_err(|e| format!("clipboard_write_failed: {e}"))
}

fn truncate_utf8(input: &str, max_bytes: usize) -> &str {
    if input.len() <= max_bytes {
        return input;
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    &input[..end]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncate_utf8_preserves_multibyte_boundaries() {
        let s = "你好世界abc";
        // Each Chinese char is 3 bytes; 7 bytes truncates cleanly to 6 ("你好").
        assert_eq!(truncate_utf8(s, 7), "你好");
        assert_eq!(truncate_utf8(s, 100), s);
    }

    #[test]
    fn clipboard_watermark_deduplicates_unchanged_polls() {
        let mgr = HostClipboardManager::new();
        let first = mgr.apply_observed_for_test("hello 中文", 0);
        assert!(first.changed);
        assert_eq!(first.seq, 1);
        assert_eq!(first.text.as_deref(), Some("hello 中文"));

        let same = mgr.apply_observed_for_test("hello 中文", first.seq);
        assert!(!same.changed);
        assert_eq!(same.seq, 1);
        assert_eq!(same.text, None);

        let next = mgr.apply_observed_for_test("updated text", first.seq);
        assert!(next.changed);
        assert_eq!(next.seq, 2);
        assert_eq!(next.text.as_deref(), Some("updated text"));
    }
}

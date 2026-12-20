//! One exchange per interactive session. Dropping the session cancels active IO
//! and deletes any unpublished file. Completed receipts survive lost replies.
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Weak};
use std::time::Duration;

use openbitfun_product_domains::remote_desktop::{
    RemoteDesktopFileAction as Action, RemoteDesktopFileReceipt as Receipt,
};
use tokio::sync::{watch, Mutex};
use tokio::time::{timeout, timeout_at, Instant};

use crate::clipboard::{FileSelection, OsClipboard};
use crate::transfer::{downloads, Incoming, Outgoing, IDLE_TIMEOUT, MAX_DATA, WINDOW};

enum Baseline {
    #[cfg(target_os = "linux")]
    X11(crate::clipboard::FileBoundary),
    #[cfg(not(target_os = "linux"))]
    Token(i64),
    Paths(Vec<PathBuf>),
    Pending(FileSelection),
    Unknown,
}

impl Baseline {
    fn capture(os: &OsClipboard) -> Self {
        #[cfg(target_os = "linux")]
        if let Some(boundary) = os.file_boundary() {
            return Self::X11(boundary);
        }
        #[cfg(not(target_os = "linux"))]
        if let Some(token) = os.change_token() {
            return Self::Token(token);
        }
        // Queue a file-only read now, without waiting on another application's
        // selection owner in the media watcher or while holding the session map.
        Self::Pending(os.queue_file_paths())
    }

    async fn token(&self, os: &OsClipboard) -> Result<Option<i64>, String> {
        #[cfg(target_os = "linux")]
        if let Self::X11(boundary) = self {
            return os.confirm_selection(Some(boundary)).await;
        }
        Ok(os.change_token())
    }

    async fn selection(&mut self, os: &OsClipboard) -> Result<Vec<PathBuf>, String> {
        // Never fall back to the contents present before connection.
        if let Self::Pending(rx) = self {
            *self = match timeout(Duration::from_millis(250), rx).await {
                Ok(Ok(Ok(paths))) => Self::Paths(paths),
                _ => Self::Unknown,
            };
        }
        let before = self.token(os).await?;
        #[cfg(target_os = "linux")]
        if matches!(self, Self::X11(_)) && before.is_none() {
            return Err("transfer_copy_first".into());
        }
        #[cfg(not(target_os = "linux"))]
        if matches!(self,Self::Token(t) if before.is_none() || before==Some(*t)) {
            return Err("transfer_copy_first".into());
        }
        let paths = timeout(Duration::from_secs(3), os.file_paths())
            .await
            .map_err(|_| "clipboard_unavailable")??;
        if before != self.token(os).await? {
            return Err("transfer_selection_changed".into());
        }
        if matches!(self, Self::Unknown) || matches!(self, Self::Paths(old) if *old==paths) {
            // A newly established X11 observer can distinguish a second copy
            // of the same file even when the first snapshot had no token.
            #[cfg(target_os = "linux")]
            let current = os
                .file_boundary()
                .map_or_else(|| Self::Paths(paths), Self::X11);
            #[cfg(not(target_os = "linux"))]
            let current = before.map_or_else(|| Self::Paths(paths), Self::Token);
            *self = current;
            return Err("transfer_copy_first".into());
        }
        if paths.is_empty() {
            return Err("transfer_copy_first".into());
        }
        Ok(paths)
    }
}

enum Exchange {
    Upload(Incoming),
    Download(Outgoing),
    Published(Receipt),
    LastRead { offset: u64, receipt: Receipt },
}

impl Exchange {
    fn receipt(&self) -> &Receipt {
        match self {
            Self::Upload(s) => &s.receipt,
            Self::Download(s) => &s.receipt,
            Self::Published(receipt) | Self::LastRead { receipt, .. } => receipt,
        }
    }
}

type Selection = Option<Arc<Mutex<Baseline>>>;

struct State {
    clipboard: OsClipboard,
    selection: watch::Receiver<Selection>,
    pending: Option<Exchange>,
    // Only exact non-final requests in the active window can replay. Keep
    // the returned cursor, not the current (possibly further ahead) cursor.
    recent: VecDeque<(Action, Receipt)>,
    progress: watch::Sender<()>,
    // Calls on the same OBP connection may complete out of order. Keep
    // recently closed IDs so a delayed Begin/Offer cannot reopen them.
    released: VecDeque<uuid::Uuid>,
    last: Instant,
}

pub(crate) struct SessionFiles {
    state: Arc<Mutex<State>>,
    stop: watch::Sender<()>,
    clipboard: OsClipboard,
    selection: watch::Sender<Selection>,
}

pub(crate) struct FileRequest {
    state: Weak<Mutex<State>>,
    stop: watch::Receiver<()>,
    selection: watch::Receiver<Selection>,
}

impl SessionFiles {
    pub(crate) async fn new(clipboard: OsClipboard) -> Self {
        // Subscribe before the first attachment can race the file-only
        // snapshot. No clipboard content is read on the XFIXES path.
        #[cfg(target_os = "linux")]
        let clipboard = clipboard.observing().await;
        let (selection, selected) = watch::channel(None);
        let state = Arc::new(Mutex::new(State {
            clipboard: clipboard.clone(),
            selection: selected,
            pending: None,
            recent: VecDeque::new(),
            progress: watch::channel(()).0,
            released: VecDeque::new(),
            last: Instant::now(),
        }));
        let (stop, mut rx) = watch::channel(());
        let weak = Arc::downgrade(&state);
        tokio::spawn(async move {
            let mut deadline = Instant::now() + IDLE_TIMEOUT;
            loop {
                tokio::select! {
                    _=rx.changed()=>break,
                    _=tokio::time::sleep_until(deadline)=>{}
                }
                let Some(state) = weak.upgrade() else { break };
                let mut state = state.lock().await;
                if state.last.elapsed() >= IDLE_TIMEOUT {
                    state.retire_pending();
                    state.last = Instant::now();
                }
                deadline = state.last + IDLE_TIMEOUT;
            }
        });
        Self {
            state,
            stop,
            clipboard,
            selection,
        }
    }

    /// An explicit upload or a previously accepted download can resume.
    /// A new download must start with a copy made on this attachment.
    pub(crate) fn attachment_changed(&self, attached: bool) {
        self.selection.send_replace(
            attached.then(|| Arc::new(Mutex::new(Baseline::capture(&self.clipboard)))),
        );
    }

    pub(crate) fn request(&self) -> FileRequest {
        FileRequest {
            state: Arc::downgrade(&self.state),
            stop: self.stop.subscribe(),
            selection: self.selection.subscribe(),
        }
    }
}

impl FileRequest {
    pub(crate) async fn run(mut self, id: String, action: Action) -> Result<Receipt, String> {
        let shared = self.state.upgrade().ok_or("transfer_cancelled")?;
        let offer = matches!(action, Action::Offer);
        tokio::select! {
            biased;
            _ = self.stop.changed() => Err("transfer_cancelled".into()),
            _ = self.selection.changed(), if offer => Err("transfer_cancelled".into()),
            result = Self::dispatch(&shared, id, action) => result,
        }
    }

    async fn dispatch(
        shared: &Mutex<State>,
        id: String,
        action: Action,
    ) -> Result<Receipt, String> {
        let mut state = shared.lock().await;
        // OBP dispatch may schedule neighboring requests out of order.
        // Drop the mutex so an earlier chunk can advance the cursor.
        // A gap outside this exchange or window never waits.
        if state.ahead(&id, &action) {
            let deadline = Instant::now() + Duration::from_millis(40);
            while state.progress.receiver_count() < WINDOW - 1 && state.ahead(&id, &action) {
                let mut wake = state.progress.subscribe();
                drop(state);
                let ready = timeout_at(deadline, wake.changed()).await.is_ok();
                drop(wake);
                state = shared.lock().await;
                if !ready {
                    break;
                }
            }
        }
        let receipt = state.handle(id, action).await?;
        if state.progress.receiver_count() > 0 {
            let _ = state.progress.send(());
        }
        // Unrelated or malformed requests cannot renew the active
        // exchange's idle timeout indefinitely.
        if state
            .pending
            .as_ref()
            .is_some_and(|s| s.receipt().transfer_id == receipt.transfer_id)
        {
            state.last = Instant::now();
        }
        Ok(receipt)
    }
}

impl State {
    fn ahead(&self, id: &str, action: &Action) -> bool {
        let (cursor, offset) = match (&self.pending, action) {
            (
                Some(Exchange::Upload(file)),
                Action::Append {
                    offset,
                    content_base64,
                },
            ) if content_base64.len() <= MAX_DATA / 3 * 4 => (&file.receipt, *offset),
            (Some(Exchange::Download(file)), Action::Read { offset, max_bytes })
                if (1..=MAX_DATA).contains(&(*max_bytes as usize)) =>
            {
                (&file.receipt, *offset)
            }
            _ => return false,
        };
        cursor.transfer_id == id
            && offset < cursor.total_bytes
            && offset > cursor.next_offset
            && offset - cursor.next_offset <= (MAX_DATA * (WINDOW - 1)) as u64
    }

    fn remember_release(&mut self, key: uuid::Uuid) {
        // Bound per-session memory to one window of outstanding calls.
        if !self.released.contains(&key) {
            if self.released.len() >= 64 {
                self.released.pop_front();
            }
            self.released.push_back(key);
        }
    }

    fn retire_pending(&mut self) {
        self.recent.clear();
        if let Some(previous) = self.pending.take() {
            if let Ok(key) = uuid::Uuid::parse_str(&previous.receipt().transfer_id) {
                self.remember_release(key);
            }
        }
    }

    async fn handle(&mut self, id: String, action: Action) -> Result<Receipt, String> {
        let opening = matches!(action, Action::Begin { .. } | Action::Offer);
        let small = match &action {
            Action::Append { content_base64, .. } => content_base64.len() <= MAX_DATA / 3 * 4,
            Action::Read { max_bytes, .. } => (1..=MAX_DATA).contains(&(*max_bytes as usize)),
            _ => false,
        };
        if small {
            if let Some((_, reply)) = self
                .recent
                .iter()
                .find(|(op, receipt)| receipt.transfer_id == id && *op == action)
            {
                return Ok(reply.clone());
            }
        }
        let save = small.then(|| action.clone());
        let mut receipt = self.ordered(id, action).await?;
        if opening && receipt.next_offset == 0 && !receipt.complete {
            receipt.max_in_flight = Some(WINDOW as u8);
        } else if let Some(op) = save.filter(|_| !receipt.complete) {
            if self.recent.len() >= WINDOW {
                self.recent.pop_front();
            }
            self.recent.push_back((op, receipt.clone()));
        }
        Ok(receipt)
    }

    async fn ordered(&mut self, id: String, action: Action) -> Result<Receipt, String> {
        let key = uuid::Uuid::parse_str(&id).map_err(|_| "transfer_invalid_id")?;
        let current = self
            .pending
            .as_ref()
            .map(|s| s.receipt().transfer_id.as_str());
        if matches!(action, Action::Release) {
            if current.and_then(|id| uuid::Uuid::parse_str(id).ok()) == Some(key) {
                self.retire_pending();
            }
            self.remember_release(key);
            return Ok(Receipt {
                transfer_id: id,
                ..Default::default()
            });
        }
        if self.released.contains(&key) {
            return Err("transfer_cancelled".into());
        }
        if current != Some(&id) {
            // A lost Release after the last read must not block a new transfer.
            // Keep the terminal receipt replayable until a new exchange starts.
            if self.pending.as_ref().is_some_and(|s| !s.receipt().complete) {
                return Err("transfer_busy".into());
            }
            let exchange = match action {
                Action::Begin { name, total_bytes } => {
                    Exchange::Upload(Incoming::start(&downloads()?, id, name, total_bytes).await?)
                }
                Action::Offer => {
                    let selection = self
                        .selection
                        .borrow()
                        .clone()
                        .ok_or("waiting_for_viewer")?;
                    let paths = selection.lock().await.selection(&self.clipboard).await?;
                    Exchange::Download(Outgoing::prepare(id, paths).await?)
                }
                _ => return Err("transfer_unknown".into()),
            };
            let receipt = exchange.receipt().clone();
            self.retire_pending();
            self.pending = Some(exchange);
            return Ok(receipt);
        }

        match (self.pending.as_mut(), action) {
            (Some(Exchange::Upload(s)), Action::Begin { name, total_bytes })
                if s.receipt.name == name && s.receipt.total_bytes == total_bytes =>
            {
                Ok(s.receipt.clone())
            }
            (
                Some(Exchange::Upload(s)),
                Action::Append {
                    offset,
                    content_base64,
                },
            ) => s.append(offset, &content_base64).await,
            (Some(Exchange::Upload(upload)), Action::Publish { sha256 }) => {
                let digest = match upload.verify_and_sync(&sha256).await {
                    Ok(verified) => verified,
                    Err(error) => {
                        self.retire_pending();
                        return Err(error);
                    }
                };
                // Permission or the viewer can change while fsync is in
                // progress. No await between this check and no-clobber save.
                if self.selection.has_changed().is_err() || !self.clipboard.writes_allowed() {
                    self.retire_pending();
                    return Err("transfer_locked".into());
                }
                if self.selection.borrow().is_none() {
                    return Err("waiting_for_viewer".into());
                }
                self.recent.clear();
                let Some(Exchange::Upload(item)) = self.pending.take() else {
                    return Err("transfer_unknown".into());
                };
                let (result, _) = item.publish_verified(digest)?;
                self.pending = Some(Exchange::Published(result.clone()));
                Ok(result)
            }
            (Some(Exchange::Published(done)), Action::Publish { sha256 })
                if done.sha256.as_deref() == Some(sha256.as_str()) =>
            {
                Ok(done.clone())
            }
            (Some(Exchange::Download(s)), Action::Offer) => Ok(s.receipt.clone()),
            (Some(Exchange::Download(s)), Action::Read { offset, max_bytes }) => {
                let receipt = s.read(offset, max_bytes as usize).await?;
                if receipt.complete {
                    self.recent.clear();
                    // Release the source handle (possibly a large temporary
                    // ZIP) while keeping the exact last reply for retries.
                    self.pending = Some(Exchange::LastRead {
                        offset,
                        receipt: receipt.clone(),
                    });
                }
                Ok(receipt)
            }
            (
                Some(Exchange::LastRead {
                    offset: previous,
                    receipt,
                }),
                Action::Read { offset, .. },
            ) => {
                if *previous != offset {
                    return Err("transfer_offset_mismatch".into());
                }
                Ok(receipt.clone())
            }
            _ => Err("transfer_operation_mismatch".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};
    use std::fs;

    fn session(exchange: Exchange) -> SessionFiles {
        let (stop, _) = watch::channel(());
        let (selection, selected) = watch::channel(Some(Arc::new(Mutex::new(Baseline::Unknown))));
        let clipboard = OsClipboard::new();
        let state = State {
            recent: VecDeque::new(),
            progress: watch::channel(()).0,
            clipboard: clipboard.clone(),
            selection: selected,
            pending: Some(exchange),
            released: VecDeque::new(),
            last: Instant::now(),
        };
        SessionFiles {
            stop,
            clipboard,
            selection,
            state: Arc::new(Mutex::new(state)),
        }
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    #[ignore = "run under a private xvfb-run display with XFIXES"]
    async fn file_observer_is_ready_on_first_attach_and_closed_on_drop() {
        let os = OsClipboard::new();
        let files = SessionFiles::new(os.clone()).await;
        assert!(os.change_token().is_some());
        files.attachment_changed(true);
        let baseline = files.selection.borrow().clone().unwrap();
        assert!(matches!(*baseline.lock().await, Baseline::X11(_)));
        drop(files);
        assert!(os.change_token().is_none());
    }

    #[tokio::test]
    async fn only_new_offers_follow_the_current_viewers_file_selection() {
        let (os, next_files) = OsClipboard::test_files();
        let files = SessionFiles::new(os).await;
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("copied-while-detached");
        let fresh = dir.path().join("just-copied");
        fs::write(&old, b"old").unwrap();
        fs::write(&fresh, b"fresh").unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let offer = || files.request().run(id.clone(), Action::Offer);
        assert_eq!(offer().await.unwrap_err(), "waiting_for_viewer");
        files.attachment_changed(true);
        let stalled = next_files();
        let queued = offer();
        files.attachment_changed(false);
        files.attachment_changed(true);
        assert_eq!(queued.await.unwrap_err(), "transfer_cancelled");
        assert!(stalled.is_closed());
        next_files().send(Ok(vec![old.clone()])).unwrap();
        let (refusal, _) = tokio::join!(biased; offer(), async {
            next_files().send(Ok(vec![old])).unwrap();
        });
        assert_eq!(refusal.unwrap_err(), "transfer_copy_first");
        let (accepted, _) = tokio::join!(biased; offer(), async {
            next_files().send(Ok(vec![fresh])).unwrap();
        });
        assert_eq!(accepted.unwrap().total_bytes, 5);
        files.attachment_changed(false);
        files.attachment_changed(true);
        let _pending_probe = next_files();
        let read = Action::Read {
            offset: 0,
            max_bytes: 5,
        };
        let receipt = files.request().run(id, read).await.unwrap();
        assert!(receipt.complete);
        assert_eq!(receipt.next_offset, 5);
    }

    #[tokio::test]
    async fn failed_attachment_probe_never_exports_the_first_selection() {
        let (os, next_files) = OsClipboard::test_files();
        let files = SessionFiles::new(os).await;
        files.attachment_changed(true);
        next_files()
            .send(Err("clipboard_unavailable".into()))
            .unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let (refusal, _) = tokio::join!(biased; files.request().run(id, Action::Offer), async {
            next_files().send(Ok(vec![PathBuf::from("old")])).unwrap();
        });
        assert_eq!(refusal.unwrap_err(), "transfer_copy_first");
    }

    #[tokio::test]
    async fn stale_requests_cannot_extend_or_keep_a_session_alive() {
        let dir = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let file = Incoming::start(dir.path(), id.clone(), "upload".into(), 3)
            .await
            .unwrap();
        let files = session(Exchange::Upload(file));
        let last = files.state.lock().await.last;
        let foreign = uuid::Uuid::new_v4().to_string();
        files
            .request()
            .run(foreign.clone(), Action::Release)
            .await
            .unwrap();
        assert_eq!(
            files
                .request()
                .run(uuid::Uuid::new_v4().to_string(), Action::Offer)
                .await
                .unwrap_err(),
            "transfer_busy"
        );
        assert_eq!(files.state.lock().await.last, last);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        let queued = files.request();
        drop(files);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
        assert_eq!(
            queued.run(id, Action::Offer).await.unwrap_err(),
            "transfer_cancelled"
        );
    }

    #[tokio::test]
    async fn release_overtaking_a_start_does_not_resurrect_the_exchange() {
        let dir = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let file = Incoming::start(dir.path(), id.clone(), "upload".into(), 3)
            .await
            .unwrap();
        let files = session(Exchange::Upload(file));
        let late = uuid::Uuid::new_v4().to_string();
        for key in [&late, &late, &id] {
            files
                .request()
                .run(key.clone(), Action::Release)
                .await
                .unwrap();
        }
        for key in [late, id] {
            for action in [
                Action::Offer,
                Action::Begin {
                    name: "../invalid".into(),
                    total_bytes: 3,
                },
            ] {
                assert_eq!(
                    files.request().run(key.clone(), action).await.unwrap_err(),
                    "transfer_cancelled"
                );
            }
        }
        let state = files.state.lock().await;
        assert_eq!(state.released.len(), 2);
        assert!(state.pending.is_none());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn retiring_an_expired_exchange_rejects_replays_and_bounds_session_history() {
        let dir = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let file = Incoming::start(dir.path(), id.clone(), "upload".into(), 3)
            .await
            .unwrap();
        let files = session(Exchange::Upload(file));
        files.state.lock().await.retire_pending();
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
        assert_eq!(
            files.request().run(id, Action::Offer).await.unwrap_err(),
            "transfer_cancelled"
        );
        for _ in 0..100 {
            files
                .request()
                .run(uuid::Uuid::new_v4().to_string(), Action::Release)
                .await
                .unwrap();
        }
        assert_eq!(files.state.lock().await.released.len(), 64);
    }

    #[tokio::test]
    async fn publish_checks_permission_and_attachment_after_the_disk_flush() {
        use std::sync::atomic::{AtomicBool, Ordering};

        for revoke in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let original = dir.path().join("record");
            let saved = dir.path().join("record (2)");
            fs::write(&original, b"existing").unwrap();
            let id = uuid::Uuid::new_v4().to_string();
            let mut file = Incoming::start(dir.path(), id.clone(), "record".into(), 3)
                .await
                .unwrap();
            file.append_bytes(0, b"new").await.unwrap();
            let files = session(Exchange::Upload(file));
            let permitted = Arc::new(AtomicBool::new(true));
            let check = permitted.clone();
            let guarded = files
                .clipboard
                .guard_writes(move || check.load(Ordering::Acquire));
            files.state.lock().await.clipboard = guarded;
            let publish = || {
                files.request().run(
                    id.clone(),
                    Action::Publish {
                        sha256: format!("{:x}", Sha256::digest(b"new")),
                    },
                )
            };
            files.attachment_changed(false);
            assert_eq!(publish().await.unwrap_err(), "waiting_for_viewer");
            assert!(!saved.exists());
            permitted.store(!revoke, Ordering::Release);
            files
                .selection
                .send_replace(Some(Arc::new(Mutex::new(Baseline::Unknown))));
            if revoke {
                assert_eq!(publish().await.unwrap_err(), "transfer_locked");
                permitted.store(true, Ordering::Release);
                assert_eq!(publish().await.unwrap_err(), "transfer_cancelled");
                assert!(!saved.exists());
                assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
            } else {
                assert_eq!(publish().await.unwrap(), publish().await.unwrap());
                assert_eq!(fs::read(saved).unwrap(), b"new");
                assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
            }
            assert_eq!(fs::read(original).unwrap(), b"existing");
        }
    }

    #[tokio::test]
    async fn lost_publish_ack_reuses_receipt_without_a_second_copy() {
        let dir = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let name = "opaque.bin";
        let file = Incoming::start(dir.path(), id.clone(), name.into(), 3)
            .await
            .unwrap();
        let files = session(Exchange::Upload(file));
        let append = Action::Append {
            offset: 0,
            content_base64: "YWJj".into(),
        };
        let publish = Action::Publish {
            sha256: format!("{:x}", Sha256::digest(b"abc")),
        };
        for action in [append, publish, Action::Release] {
            let first = files
                .request()
                .run(id.clone(), action.clone())
                .await
                .unwrap();
            let again = files.request().run(id.clone(), action).await.unwrap();
            assert_eq!(first, again);
        }
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        assert_eq!(fs::read(dir.path().join(name)).unwrap(), b"abc");
    }

    #[tokio::test]
    async fn only_the_last_exact_nonfinal_window_is_replayable_until_release() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("chunks");
        fs::write(&path, b"abcdefghijklmnopqr").unwrap();
        for upload in [true, false] {
            let id = uuid::Uuid::new_v4().to_string();
            let files = if upload {
                session(Exchange::Upload(
                    Incoming::start(dir.path(), id.clone(), "copy".into(), 18)
                        .await
                        .unwrap(),
                ))
            } else {
                session(Exchange::Download(
                    Outgoing::prepare(id.clone(), vec![path.clone()])
                        .await
                        .unwrap(),
                ))
            };
            let call = |op| files.request().run(id.clone(), op);
            let opening = if upload {
                Action::Begin {
                    name: "copy".into(),
                    total_bytes: 18,
                }
            } else {
                Action::Offer
            };
            assert_eq!(
                call(opening).await.unwrap().max_in_flight,
                Some(WINDOW as u8)
            );
            let part = |offset| {
                if upload {
                    Action::Append {
                        offset,
                        content_base64: "YWJj".into(),
                    }
                } else {
                    Action::Read {
                        offset,
                        max_bytes: 3,
                    }
                }
            };
            assert_eq!(call(part(3)).await.unwrap_err(), "transfer_offset_mismatch");
            // Force OBP's last two jobs to run before the first one. Neither
            // may write/read ahead of the missing prefix or block its mutex.
            let (last, middle, first) = tokio::join!(
                biased;
                call(part(6)), call(part(3)), call(part(0))
            );
            let replies = [first.unwrap(), middle.unwrap(), last.unwrap()];
            for (i, reply) in replies.iter().enumerate() {
                assert_eq!(reply.next_offset, (i as u64 + 1) * 3);
                assert!(reply.max_in_flight.is_none());
            }
            for i in [2, 0, 1] {
                assert_eq!(call(part(i * 3)).await.unwrap(), replies[i as usize]);
            }
            let changed = if upload {
                Action::Append {
                    offset: 0,
                    content_base64: "Zm9v".into(),
                }
            } else {
                Action::Read {
                    offset: 0,
                    max_bytes: 4,
                }
            };
            assert_eq!(call(changed).await.unwrap_err(), "transfer_offset_mismatch");
            call(part(9)).await.unwrap();
            assert_eq!(call(part(0)).await.unwrap_err(), "transfer_offset_mismatch");
            assert_eq!(files.state.lock().await.recent.len(), WINDOW);
            let (late, release) = tokio::join!(biased; call(part(15)), call(Action::Release));
            release.unwrap();
            assert_eq!(late.unwrap_err(), "transfer_cancelled");
            assert!(files.state.lock().await.recent.is_empty());
            assert_eq!(call(part(3)).await.unwrap_err(), "transfer_cancelled");
        }
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[tokio::test]
    async fn legacy_read_without_budget_keeps_the_old_chunk_size_and_retry_offset() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("legacy.bin");
        let id = uuid::Uuid::new_v4().to_string();
        let chunk = crate::transfer::CHUNK;
        fs::write(&path, vec![0x66; chunk + 1]).unwrap();
        let source = Outgoing::prepare(id.clone(), vec![path]).await.unwrap();
        let files = session(Exchange::Download(source));
        let legacy: Action = serde_json::from_str(r#"{"op":"read","offset":0}"#).unwrap();
        let retry: Action = serde_json::from_value(serde_json::to_value(&legacy).unwrap()).unwrap();
        let reply = files.request().run(id.clone(), legacy).await.unwrap();
        assert_eq!(reply.next_offset, chunk as u64);
        assert!(!reply.complete);
        assert_eq!(files.request().run(id, retry).await.unwrap(), reply);
    }

    #[tokio::test]
    async fn lost_final_release_keeps_only_last_read_replayable_without_busy_session() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("small");
        fs::write(&path, b"abc").unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let source = Outgoing::prepare(id.clone(), vec![path.clone()])
            .await
            .unwrap();
        let files = session(Exchange::Download(source));
        let read = Action::Read {
            offset: 0,
            max_bytes: 3,
        };
        let original = files.request().run(id.clone(), read.clone()).await.unwrap();
        assert!(original.complete);
        assert!(matches!(
            files.state.lock().await.pending,
            Some(Exchange::LastRead { .. })
        ));
        fs::write(&path, b"new").unwrap();
        assert_eq!(
            files.request().run(id, read.clone()).await.unwrap(),
            original
        );
        let next = uuid::Uuid::new_v4().to_string();
        assert_eq!(
            files.request().run(next, read).await.unwrap_err(),
            "transfer_unknown"
        );
    }
}

//! Native transfer pump. NSH hands us controller-local picker paths and displays
//! progress only. The peer is pinned to the viewer that opened the session.
use std::future::Future;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use openbitfun_product_domains::remote_desktop::{
    RemoteDesktopControlAction, RemoteDesktopControlRequest, RemoteDesktopFileAction as Action,
    RemoteDesktopFileReceipt as Receipt, RemoteDesktopLocalTransferAction as Operation,
    RemoteDesktopTransferPhase as Phase, RemoteDesktopTransferStatus as Status,
};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tokio::time::{timeout, Instant};

use crate::transfer::{downloads, Incoming, Outgoing, IDLE_TIMEOUT, MAX_DATA, WINDOW};
use crate::transfer_files::validate_component;

/// Limit the amount queued ahead of the next mouse event on a shared Link
/// relay. A small first data request measures serialization and network cost.
/// Grow on fast links and reduce the burst on late receipts. The receiver's
/// byte cursor, not the previous chunk size, determines the next read.
struct Budget {
    bytes: usize,
    floor_ms: u64,
    stable: u8,
    failed_windows: u8,
    fast_samples: u8,
}

// At 21 KiB the base64 data occupies 28 KiB. Leave headroom below the
// tested 32 KiB burst target for command and encryption envelopes. CHUNK stays
// larger on the receiver for compatibility with existing peers.
const MIN_DATA: usize = 6 * 1024;
// Glass can redial the same viewer for 24 seconds. Allow that full window,
// another retry interval and time for the resumed request to reach the host.
const RECOVERY_WINDOW: Duration = Duration::from_secs(28);

impl Budget {
    fn new(initial: Duration) -> Self {
        Self {
            bytes: 18 * 1024,
            stable: 0,
            failed_windows: 0,
            fast_samples: 0,
            floor_ms: initial.as_millis().min(2000) as u64,
        }
    }
    /// A low ping alone does not mean the link can absorb several chunks.
    /// Only pipeline short local routes after sustained full-size receipts.
    /// Old peers, finalization and congestion recovery stay serial.
    /// A final read releases the source and therefore cannot be speculative.
    fn count(&self, window: Option<u8>, remaining: u64) -> usize {
        if self.failed_windows < 2
            && usize::from(window.unwrap_or(1)) >= WINDOW
            && (self.floor_ms >= 12 || self.fast_samples >= 6)
            && self.stable >= 2
            && self.bytes >= 15 * 1024
            && remaining > (self.bytes * WINDOW) as u64
        {
            WINDOW
        } else {
            1
        }
    }

    fn window_result(&mut self, elapsed: Duration, recovered: bool) {
        if recovered {
            // Re-establish the cursor with single requests. Two unsuccessful
            // probes in succession keep this exchange serial.
            self.observed(elapsed);
            self.failed_windows = self.failed_windows.saturating_add(1);
            self.stable = 0;
            self.fast_samples = 0;
        } else {
            self.failed_windows = 0;
            // The three replies share one base round trip. Charge the extra
            // time for moving their bytes once per chunk, not three times.
            let floor = Duration::from_millis(self.floor_ms);
            self.observed(floor + elapsed.saturating_sub(floor) / WINDOW as u32);
        }
    }

    fn observed(&mut self, elapsed: Duration) {
        // Six consecutive 18–21 KiB receipts under 3.75 ms showed headroom
        // without queueing clicks behind a longer burst. Cancel on one stall.
        self.fast_samples = if elapsed < Duration::from_micros(3750) && self.bytes >= 18 * 1024 {
            self.fast_samples.saturating_add(1)
        } else {
            0
        };
        let ms = elapsed.as_millis().min(2000) as u64;
        self.floor_ms = self.floor_ms.min(ms);
        self.stable = if ms <= self.floor_ms + 30 {
            self.stable.saturating_add(1)
        } else {
            0
        };
        if ms < 32 {
            self.bytes = (self.bytes * 3 / 2).min(MAX_DATA);
        } else if ms > self.floor_ms + 35 {
            // A route change can raise base RTT for the rest of the transfer.
            // Only relearn it with the smallest probe, never on a retry spike.
            if self.bytes == MIN_DATA && ms < 500 {
                self.floor_ms = ms.saturating_sub(10);
            }
            self.bytes = (self.bytes / 2).max(MIN_DATA);
        } else if ms <= self.floor_ms + 10 || (self.stable >= 3 && self.bytes < 15 * 1024) {
            self.bytes = (self.bytes + 3072).min(MAX_DATA);
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Intent {
    Run,
    Pause,
    Cancel,
}

/// Keep at most one missed cleanup and only on the viewer that owns it.
/// A viewer can reconnect to the same session while an incomplete upload
/// still occupies the host's slot.
struct PendingRelease {
    target: String,
    session_id: String,
    transfer_id: String,
}

async fn release<F, Fut>(rpc: &F, id: &str) -> bool
where
    F: Fn(&str, Action) -> Fut,
    Fut: Future<Output = Result<Receipt, String>>,
{
    matches!(timeout(Duration::from_secs(1),rpc(id,Action::Release)).await,
        Ok(Ok(receipt)) if receipt.transfer_id==id)
}

pub(crate) struct Transfer {
    intent: watch::Sender<Intent>,
    status: Arc<Mutex<Status>>,
    task: JoinHandle<()>,
    pending_release: Arc<Mutex<Option<PendingRelease>>>,
    #[cfg(feature = "sandbox-viewer")]
    share: crate::transfer::PendingShare,
}

impl Drop for Transfer {
    fn drop(&mut self) {
        // Let the worker release its snapshot on the original session.
        self.intent.send_replace(Intent::Cancel);
    }
}

impl Transfer {
    pub(crate) fn dispatch<F, Fut>(
        current: &mut Option<Self>,
        target: String,
        session_id: String,
        operation: Operation,
        destination: Option<PathBuf>,
        call: F,
    ) -> Result<Status, String>
    where
        F: Fn(String, RemoteDesktopControlRequest) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Receipt, String>> + Send + 'static,
    {
        if matches!(operation, Operation::Send { .. } | Operation::Receive) {
            if current.as_ref().is_some_and(|t| !t.task.is_finished()) {
                return Err("transfer_busy".into());
            }
            let mut pending = current
                .as_ref()
                .and_then(|t| t.pending_release.lock().ok()?.take())
                .filter(|r| r.target == target && r.session_id == session_id);
            let pending_release = Arc::new(Mutex::new(None));
            let outstanding = pending_release.clone();
            let (intent, rx) = watch::channel(Intent::Run);
            let status = Arc::new(Mutex::new(Status::default()));
            let id = uuid::Uuid::new_v4().to_string();
            #[cfg(feature = "sandbox-viewer")]
            let share = crate::transfer::PendingShare::default();
            let mut worker = Worker {
                intent: rx,
                status: status.clone(),
                id: id.clone(),
                contacted: false,
                destination_path: None,
                #[cfg(feature = "sandbox-viewer")]
                share: share.clone(),
            };
            let task = tokio::spawn(async move {
                let rpc = |transfer_id: &str, action: Action| {
                    call(
                        target.clone(),
                        RemoteDesktopControlRequest {
                            session_id: session_id.clone(),
                            control: RemoteDesktopControlAction::FileTransfer {
                                transfer_id: transfer_id.to_owned(),
                                request: action,
                            },
                        },
                    )
                };
                let result = async {
                    if let Some(previous) = &pending {
                        // Keep the old id until the host confirms cleanup.
                        // Starting a second transfer offline could otherwise
                        // replace our only reference to a live partial upload.
                        let old = previous.transfer_id.as_str();
                        worker
                            .request(Action::Release, Some(old), &|action| rpc(old, action))
                            .await?;
                        pending = None;
                    }
                    worker
                        .run(operation, destination, &|action| rpc(&id, action))
                        .await
                }
                .await;
                // A busy response did not reserve this id.
                if worker.contacted && !matches!(&result,Err(e) if e=="transfer_busy") {
                    if release(&rpc, &id).await || release(&rpc, &id).await {
                        pending = None;
                    } else {
                        pending = Some(PendingRelease {
                            target,
                            session_id,
                            transfer_id: id,
                        });
                    }
                }
                *outstanding.lock().unwrap_or_else(|e| e.into_inner()) = pending;
                if let Ok(mut view) = worker.status.lock() {
                    view.notice = None;
                    match result {
                        Ok(receipt) => {
                            view.phase = Phase::Completed;
                            view.name = receipt.name;
                            view.transferred_bytes = receipt.total_bytes;
                            view.total_bytes = receipt.total_bytes;
                            view.destination_path = worker.destination_path;
                        }
                        Err(e) if e == "transfer_cancelled" => view.phase = Phase::Cancelled,
                        Err(e) => {
                            view.phase = Phase::Failed;
                            view.notice = Some(e);
                        }
                    }
                }
            });
            *current = Some(Self {
                intent,
                status,
                task,
                pending_release,
                #[cfg(feature = "sandbox-viewer")]
                share,
            });
            return Ok(Status::default());
        }
        let task = current.as_ref().ok_or("transfer_unknown")?;
        let mut status = task.status.lock().map_err(|_| "transfer_state_failed")?;
        if !matches!(
            status.phase,
            Phase::Completed | Phase::Cancelled | Phase::Failed
        ) && *task.intent.borrow() != Intent::Cancel
        {
            let intent = match operation {
                Operation::Pause => Some(Intent::Pause),
                Operation::Resume => Some(Intent::Run),
                Operation::Cancel => Some(Intent::Cancel),
                _ => None,
            };
            if let Some(intent) = intent.filter(|v| *v != *task.intent.borrow()) {
                task.intent.send_replace(intent);
                // Only the worker can confirm a pause. A read or write may
                // still be awaiting the receipt for the last in-flight chunk.
                if intent == Intent::Run && status.phase == Phase::Paused {
                    status.phase = if status.name.is_empty() {
                        Phase::Preparing
                    } else {
                        Phase::Transferring
                    };
                }
            }
        }
        #[cfg(feature = "sandbox-viewer")]
        if status.phase == Phase::Completed {
            task.share.claim();
        }
        Ok(status.clone())
    }
}

struct Worker {
    intent: watch::Receiver<Intent>,
    status: Arc<Mutex<Status>>,
    id: String,
    contacted: bool,
    destination_path: Option<String>,
    #[cfg(feature = "sandbox-viewer")]
    share: crate::transfer::PendingShare,
}

impl Worker {
    async fn checkpoint(&mut self, receipt: Option<&Receipt>) -> Result<(), String> {
        loop {
            {
                let mut view = self.status.lock().map_err(|_| "transfer_state_failed")?;
                if let Some(receipt) = receipt {
                    view.name.clone_from(&receipt.name);
                    view.total_bytes = receipt.total_bytes;
                    view.transferred_bytes = receipt.next_offset;
                }
                match *self.intent.borrow_and_update() {
                    Intent::Cancel => return Err("transfer_cancelled".into()),
                    Intent::Run => {
                        if receipt.is_some() {
                            view.phase = Phase::Transferring;
                        }
                        return Ok(());
                    }
                    Intent::Pause => {
                        view.phase = Phase::Paused;
                        view.notice = None;
                    }
                }
            }
            timeout(IDLE_TIMEOUT, self.intent.changed())
                .await
                .map_err(|_| "transfer_expired")?
                .map_err(|_| "transfer_cancelled")?;
        }
    }

    // A missing transport reply can be retried. A permission failure, invalid
    // receipt, or a denial by the session owner must stop all further calls.
    fn inspect(id: &str, result: Result<Receipt, String>) -> Result<Option<Receipt>, String> {
        match result {
            Ok(r) if r.transfer_id == id && r.next_offset <= r.total_bytes => {
                validate_component(&r.name).map_err(|_| "transfer_invalid_receipt")?;
                Ok(Some(r))
            }
            Ok(_) => Err("transfer_invalid_receipt".into()),
            Err(e) if e == "forbidden_for_scope" || e.starts_with("forbidden_for_scope:") => {
                Err("permission_denied".into())
            }
            Err(e) if e == "unlock_not_confirmed" || e.starts_with("unlock_not_confirmed:") => {
                Err("transfer_locked".into())
            }
            Err(e)
                if e.starts_with("transfer_")
                    || e.starts_with("clipboard_")
                    || matches!(
                        e.split(':').next().unwrap_or_default(),
                        "view_only"
                            | "unknown_session"
                            | "session_closed"
                            | "permission_denied"
                            | "remote_control_disabled"
                    ) =>
            {
                Err(e)
            }
            Err(_) => Ok(None),
        }
    }

    /// Space the requests out on the shared stream. OBP dispatch may complete
    /// out of order, so the host always enforces its sequential byte cursor.
    /// Reconcile missing or reordered replies in order before advancing.
    async fn data<F, Fut>(
        &mut self,
        requests: Vec<Action>,
        call: &F,
        budget: &mut Budget,
    ) -> Result<Vec<Receipt>, String>
    where
        F: Fn(Action) -> Fut,
        Fut: Future<Output = Result<Receipt, String>>,
    {
        let sent = Instant::now();
        let actions: [Action; WINDOW] = match requests.try_into() {
            Ok(all) => all,
            Err(mut single) if single.len() == 1 => {
                let reply = self
                    .exchange(single.pop().ok_or("transfer_invalid_size")?, call)
                    .await?;
                budget.observed(sent.elapsed());
                return Ok(vec![reply]);
            }
            Err(_) => return Err("transfer_invalid_size".into()),
        };
        let intent = self.intent.clone();
        let id = &self.id;
        // Across a relay the same bytes use both legs of the route. Allow
        // time to drain one chunk before admitting another on that path.
        let spacing = if budget.floor_ms < 12 {
            Duration::from_micros(900)
        } else {
            Duration::from_millis((budget.floor_ms / WINDOW as u64).clamp(7, 15))
        };
        let attempt = async |index: usize| {
            if index > 0 {
                tokio::time::sleep(spacing * index as u32).await;
            }
            if *intent.borrow() != Intent::Run {
                return Ok(None);
            }
            match timeout(Duration::from_secs(2), call(actions[index].clone())).await {
                Err(_) => Ok(None),
                Ok(Err(error)) if error == "transfer_offset_mismatch" => Ok(None),
                Ok(reply) => Self::inspect(id, reply),
            }
        };
        let (first, second, third) = tokio::select! {
            biased;
            _=self.intent.wait_for(|v| *v == Intent::Cancel)=>return Err("transfer_cancelled".into()),
            batch=async { tokio::try_join!(biased; attempt(0),attempt(1),attempt(2)) }=>batch?,
        };
        let mut replies = Vec::with_capacity(WINDOW);
        let recovered = first.is_none() || second.is_none() || third.is_none();
        for (action, reply) in actions.into_iter().zip([first, second, third]) {
            replies.push(match reply {
                Some(done) => done,
                None => self.exchange(action, call).await?,
            });
        }
        budget.window_result(sent.elapsed(), recovered);
        Ok(replies)
    }

    async fn exchange<F, Fut>(&mut self, action: Action, call: &F) -> Result<Receipt, String>
    where
        F: Fn(Action) -> Fut,
        Fut: Future<Output = Result<Receipt, String>>,
    {
        self.request(action, None, call).await
    }

    async fn request<F, Fut>(
        &mut self,
        action: Action,
        cleanup_id: Option<&str>,
        call: &F,
    ) -> Result<Receipt, String>
    where
        F: Fn(Action) -> Fut,
        Fut: Future<Output = Result<Receipt, String>>,
    {
        // Every action is replayable. The caller has pinned the original
        // device and session. Stop retries as soon as the session closes.
        let publishing = matches!(&action, Action::Publish { .. });
        let limit = match action {
            Action::Release => Duration::from_secs(2),
            Action::Append { .. } | Action::Read { .. } => Duration::from_secs(6),
            _ => Duration::from_secs(30),
        };
        let mut deadline: Option<Instant> = None;
        let mut delays = [200, 500, 1000].into_iter();
        let mut show_recovery = false;
        loop {
            let retrying = deadline.is_some();
            // After a lost Publish reply, later permission changes or a
            // closed session cannot establish whether the first save ran.
            let failure = |reason: &str| -> String {
                if publishing && retrying {
                    "transfer_publish_unconfirmed".into()
                } else {
                    reason.into()
                }
            };
            if let Some(until) = deadline {
                let delay = Duration::from_millis(delays.next().unwrap_or(2000));
                if Instant::now() + delay >= until {
                    break;
                }
                tokio::select! {
                    changed=self.intent.wait_for(|v| *v != Intent::Run)=>{
                        if changed.is_err() {return Err(failure("transfer_cancelled"))}
                    }
                    _=tokio::time::sleep(delay)=>{}
                }
                // Avoid flashing a reconnect label for a single missed
                // reply. Keep the last confirmed progress and all controls.
                show_recovery |= delay >= Duration::from_millis(500);
            }
            if *self.intent.borrow() != Intent::Run {
                let paused = Instant::now();
                self.checkpoint(None).await.map_err(|e| failure(&e))?;
                if let Some(until) = &mut deadline {
                    *until += paused.elapsed();
                }
            }
            if show_recovery {
                let mut view = self.status.lock().map_err(|_| "transfer_state_failed")?;
                view.notice = Some("waiting_for_viewer".into());
            }
            self.contacted |= cleanup_id.is_none();
            let wait = deadline.map_or(limit, |end| {
                limit.min(end.saturating_duration_since(Instant::now()))
            });
            // Once the peer may have published the final file, wait for its
            // acknowledgement to avoid falsely claiming that it was cancelled.
            let result = tokio::select! {
                biased;
                _=self.intent.wait_for(|v|*v==Intent::Cancel),if !publishing=>return Err("transfer_cancelled".into()),
                result=timeout(wait,call(action.clone()))=>result
            };
            if let Ok(reply) = result {
                if matches!(action, Action::Offer)
                    && matches!(&reply, Err(e) if e == "waiting_for_viewer")
                {
                    // A later attachment can have an entirely new selection.
                    return Err("transfer_copy_first".into());
                }
                let receipt = match (cleanup_id, reply) {
                    (Some(id), Ok(receipt)) if receipt.transfer_id == id => Some(receipt),
                    (Some(_), Ok(_)) => return Err("transfer_invalid_receipt".into()),
                    (_, reply) => Self::inspect(&self.id, reply).map_err(|e| failure(&e))?,
                };
                if let Some(receipt) = receipt {
                    if show_recovery {
                        self.status
                            .lock()
                            .map_err(|_| "transfer_state_failed")?
                            .notice = None;
                    }
                    return Ok(receipt);
                }
            } else {
                show_recovery = true;
            }
            // An Offer without a returned snapshot has no confirmed source
            // yet. Keep its short retry interval to avoid a delayed new copy.
            deadline.get_or_insert_with(|| {
                Instant::now()
                    + if matches!(action, Action::Offer) {
                        Duration::from_secs(4)
                    } else {
                        RECOVERY_WINDOW
                    }
            });
        }
        Err(if publishing {
            "transfer_publish_unconfirmed"
        } else {
            "transfer_interrupted"
        }
        .into())
    }

    async fn run<F, Fut>(
        &mut self,
        op: Operation,
        destination: Option<PathBuf>,
        call: &F,
    ) -> Result<Receipt, String>
    where
        F: Fn(Action) -> Fut,
        Fut: Future<Output = Result<Receipt, String>>,
    {
        match op {
            Operation::Send { paths } => {
                let prepare = async {
                    match destination {
                        #[cfg(feature = "sandbox-viewer")]
                        Some(path) => {
                            let [name]: [String; 1] =
                                paths.try_into().map_err(|_| "transfer_invalid_name")?;
                            Outgoing::prepare_selection(self.id.clone(), path, name).await
                        }
                        #[cfg(not(feature = "sandbox-viewer"))]
                        Some(_) => Err("transfer_unavailable".into()),
                        None => {
                            Outgoing::prepare(
                                self.id.clone(),
                                paths.into_iter().map(Into::into).collect(),
                            )
                            .await
                        }
                    }
                };
                let mut source = tokio::select! {
                    result=prepare=>result?,
                    _=self.intent.wait_for(|v|*v==Intent::Cancel)=>return Err("transfer_cancelled".into()),
                };
                let total_bytes = source.receipt.total_bytes;
                self.checkpoint(Some(&source.receipt)).await?;
                let begin = Instant::now();
                let mut remote = self
                    .exchange(
                        Action::Begin {
                            name: source.receipt.name.clone(),
                            total_bytes,
                        },
                        call,
                    )
                    .await?;
                let mut budget = Budget::new(begin.elapsed());
                if remote.next_offset != 0
                    || remote.total_bytes != total_bytes
                    || remote.complete
                    || remote.name != source.receipt.name
                {
                    return Err("transfer_invalid_receipt".into());
                }
                let window = remote.max_in_flight;
                while !source.receipt.complete {
                    self.checkpoint(Some(&remote)).await?;
                    let count = budget.count(window, total_bytes - remote.next_offset);
                    let mut actions = Vec::with_capacity(count);
                    let mut offsets = Vec::with_capacity(count);
                    for _ in 0..count {
                        let offset = source.receipt.next_offset;
                        let part = source.read(offset, budget.bytes).await?;
                        offsets.push(part.next_offset);
                        actions.push(Action::Append {
                            offset,
                            content_base64: part.content_base64.ok_or("transfer_invalid_data")?,
                        });
                    }
                    let replies = self.data(actions, call, &mut budget).await?;
                    for (reply, expected) in replies.into_iter().zip(offsets) {
                        if reply.next_offset != expected
                            || reply.total_bytes != total_bytes
                            || reply.complete
                            || reply.name != source.receipt.name
                        {
                            return Err("transfer_invalid_receipt".into());
                        }
                        remote = reply;
                    }
                }
                self.checkpoint(Some(&remote)).await?;
                let sha256 = source.receipt.sha256.ok_or("transfer_incomplete")?;
                let saved = self
                    .exchange(
                        Action::Publish {
                            sha256: sha256.clone(),
                        },
                        call,
                    )
                    .await?;
                if !saved.complete
                    || saved.next_offset != total_bytes
                    || saved.total_bytes != total_bytes
                    || saved.sha256 != Some(sha256)
                {
                    return Err("transfer_checksum_mismatch".into());
                }
                Ok(saved)
            }
            Operation::Receive => {
                let begin = Instant::now();
                let offer = self.exchange(Action::Offer, call).await?;
                let mut budget = Budget::new(begin.elapsed());
                if offer.next_offset != 0 || offer.complete {
                    return Err("transfer_invalid_receipt".into());
                }
                self.checkpoint(Some(&offer)).await?;
                let mut file = match destination {
                    #[cfg(feature = "sandbox-viewer")]
                    Some(path) => {
                        Incoming::start_selection(
                            path,
                            self.id.clone(),
                            offer.name,
                            offer.total_bytes,
                            Some(self.share.clone()),
                        )
                        .await?
                    }
                    #[cfg(not(feature = "sandbox-viewer"))]
                    Some(_) => return Err("transfer_unavailable".into()),
                    None => {
                        Incoming::start(
                            &downloads()?,
                            self.id.clone(),
                            offer.name,
                            offer.total_bytes,
                        )
                        .await?
                    }
                };
                loop {
                    let offset = file.receipt.next_offset;
                    let count = budget.count(offer.max_in_flight, offer.total_bytes - offset);
                    let size = budget.bytes;
                    let actions = (0..count)
                        .map(|i| Action::Read {
                            offset: offset + (i * size) as u64,
                            max_bytes: size as u32,
                        })
                        .collect();
                    let replies = self.data(actions, call, &mut budget).await?;
                    let mut digest = None;
                    for part in replies {
                        let cursor = file.receipt.next_offset;
                        if part.name != file.receipt.name
                            || part.total_bytes != offer.total_bytes
                            || part.complete != (part.next_offset == offer.total_bytes)
                            || (count > 1 && part.next_offset != cursor + size as u64)
                        {
                            return Err("transfer_invalid_receipt".into());
                        }
                        let progress = file
                            .append(
                                cursor,
                                part.content_base64
                                    .as_deref()
                                    .ok_or("transfer_invalid_data")?,
                            )
                            .await?;
                        if progress.next_offset != part.next_offset {
                            return Err("transfer_invalid_receipt".into());
                        }
                        if part.complete {
                            digest = Some(part.sha256.ok_or("transfer_incomplete")?);
                        }
                    }
                    self.checkpoint(Some(&file.receipt)).await?;
                    if let Some(sha256) = digest {
                        let verified = file.verify_and_sync(&sha256).await?;
                        // A pause or cancellation can arrive during a slow
                        // disk flush. Honour it before publishing the file.
                        self.checkpoint(None).await?;
                        let (saved, path) = file.publish_verified(verified)?;
                        self.destination_path =
                            path.and_then(|p| p.into_os_string().into_string().ok());
                        return Ok(saved);
                    }
                }
            }
            _ => Err("transfer_unavailable".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::Notify;
    use uuid::Uuid;

    #[test]
    fn budget_bounds_both_encoded_payloads_and_recovers_after_route_change() {
        let mut budget = Budget::new(Duration::from_millis(4));
        for _ in 0..12 {
            budget.observed(Duration::from_millis(5));
        }
        assert_eq!(budget.bytes, MAX_DATA);
        let data = STANDARD.encode(vec![0xFF; budget.bytes]);
        let id = Uuid::new_v4().to_string();
        let request = RemoteDesktopControlRequest {
            session_id: id.clone(),
            control: RemoteDesktopControlAction::FileTransfer {
                transfer_id: id.clone(),
                request: Action::Append {
                    offset: u64::MAX,
                    content_base64: data.clone(),
                },
            },
        };
        let reply = Receipt {
            transfer_id: id,
            name: "z".repeat(255),
            max_in_flight: Some(WINDOW as u8),
            total_bytes: u64::MAX,
            next_offset: u64::MAX,
            content_base64: Some(data),
            complete: true,
            sha256: Some("f".repeat(64)),
        };
        for wire in [
            serde_json::to_vec(&request).unwrap(),
            serde_json::to_vec(&reply).unwrap(),
        ] {
            assert!(wire.len() < 30 * 1024);
        }
        for _ in 0..8 {
            budget.observed(Duration::from_secs(3));
        }
        assert_eq!(budget.bytes, MIN_DATA);
        for _ in 0..12 {
            budget.observed(Duration::from_millis(110));
        }
        assert!(budget.bytes > MIN_DATA);
        assert!(budget.bytes <= MAX_DATA);
        assert_eq!(budget.bytes % 3, 0);
        let high = budget.bytes;
        budget.observed(Duration::from_millis(190));
        assert!(budget.bytes < high);
    }

    #[tokio::test]
    async fn close_interrupts_inflight_request_and_retries_release_only_on_the_pinned_target() {
        let mut current = None;
        let started = Arc::new(Notify::new());
        let releases = Arc::new(AtomicUsize::new(0));
        let done = Arc::new(Notify::new());
        let rpc = {
            let (started, releases, done) = (started.clone(), releases.clone(), done.clone());
            move |peer: String, call: RemoteDesktopControlRequest| {
                let (started, releases, done) = (started.clone(), releases.clone(), done.clone());
                async move {
                    assert_eq!(peer, "original");
                    assert_eq!(call.session_id, "pinned");
                    match call.control {
                        RemoteDesktopControlAction::FileTransfer {
                            request: Action::Offer,
                            ..
                        } => {
                            started.notify_one();
                            std::future::pending().await
                        }
                        RemoteDesktopControlAction::FileTransfer {
                            request: Action::Release,
                            transfer_id,
                        } => {
                            if releases.fetch_add(1, Ordering::SeqCst) == 0 {
                                return Err("connection reset".into());
                            }
                            done.notify_one();
                            Ok(Receipt {
                                transfer_id,
                                ..Default::default()
                            })
                        }
                        _ => panic!("unexpected request"),
                    }
                }
            }
        };
        Transfer::dispatch(
            &mut current,
            "original".into(),
            "pinned".into(),
            Operation::Receive,
            None,
            rpc,
        )
        .unwrap();
        timeout(Duration::from_secs(2), started.notified())
            .await
            .unwrap();
        drop(current);
        timeout(Duration::from_secs(2), done.notified())
            .await
            .unwrap();
        assert_eq!(releases.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn another_cancel_while_offline_preserves_the_first_unreleased_transfer() {
        let mut current = None;
        Transfer::dispatch(
            &mut current,
            "device".into(),
            "session".into(),
            Operation::Receive,
            None,
            |_: String, _: RemoteDesktopControlRequest| async { Err("transfer_locked".into()) },
        )
        .unwrap();
        let first = current.as_mut().unwrap();
        (&mut first.task).await.unwrap();
        let pending_id = |task: &Transfer| {
            task.pending_release
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .transfer_id
                .clone()
        };
        let old = pending_id(first);
        let called = Arc::new(Notify::new());
        let signal = called.clone();
        let expected = old.clone();
        Transfer::dispatch(
            &mut current,
            "device".into(),
            "session".into(),
            Operation::Receive,
            None,
            move |_, request| {
                assert!(matches!(
                    request.control,
                    RemoteDesktopControlAction::FileTransfer {
                        transfer_id, request: Action::Release
                    } if transfer_id == expected
                ));
                signal.notify_one();
                std::future::ready(Err("mesh_unreachable: offline".into()))
            },
        )
        .unwrap();
        timeout(Duration::from_secs(1), called.notified())
            .await
            .unwrap();
        let second = current.as_mut().unwrap();
        second.intent.send_replace(Intent::Cancel);
        timeout(Duration::from_secs(1), &mut second.task)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(second.status.lock().unwrap().phase, Phase::Cancelled);
        assert_eq!(pending_id(second), old);
    }

    #[tokio::test]
    async fn missed_cleanup_is_retried_only_on_the_same_device_and_session() {
        for (target, session, expected) in [
            ("device", "session", 1),
            ("other", "session", 0),
            ("device", "other", 0),
        ] {
            let mut current = None;
            let initial = |_: String, call: RemoteDesktopControlRequest| async move {
                match call.control {
                    RemoteDesktopControlAction::FileTransfer {
                        request: Action::Offer,
                        ..
                    } => Err("transfer_locked".into()),
                    RemoteDesktopControlAction::FileTransfer {
                        request: Action::Release,
                        ..
                    } => Err("dropped".into()),
                    _ => panic!("unexpected request"),
                }
            };
            Transfer::dispatch(
                &mut current,
                "device".into(),
                "session".into(),
                Operation::Receive,
                None,
                initial,
            )
            .unwrap();
            let first = current.as_mut().unwrap();
            (&mut first.task).await.unwrap();
            let old_id = first
                .pending_release
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .transfer_id
                .clone();
            let attempts = Arc::new(AtomicUsize::new(0));
            let retry = {
                let attempts = attempts.clone();
                move |peer: String, call: RemoteDesktopControlRequest| {
                    assert_eq!(peer, target);
                    assert_eq!(call.session_id, session);
                    let RemoteDesktopControlAction::FileTransfer {
                        transfer_id,
                        request,
                    } = call.control
                    else {
                        panic!("expected file call")
                    };
                    let result = match request {
                        Action::Release if transfer_id == old_id => {
                            attempts.fetch_add(1, Ordering::SeqCst);
                            Ok(Receipt {
                                transfer_id,
                                ..Default::default()
                            })
                        }
                        Action::Offer => {
                            assert_eq!(attempts.load(Ordering::SeqCst), expected);
                            Err("transfer_copy_first".into())
                        }
                        Action::Release => Ok(Receipt {
                            transfer_id,
                            ..Default::default()
                        }),
                        _ => panic!("unexpected request"),
                    };
                    std::future::ready(result)
                }
            };
            Transfer::dispatch(
                &mut current,
                target.into(),
                session.into(),
                Operation::Receive,
                None,
                retry,
            )
            .unwrap();
            let next = current.as_mut().unwrap();
            (&mut next.task).await.unwrap();
            assert_eq!(attempts.load(Ordering::SeqCst), expected);
            assert!(next.pending_release.lock().unwrap().is_none());
        }
    }

    fn test_worker() -> (watch::Sender<Intent>, Worker) {
        let (tx, rx) = watch::channel(Intent::Run);
        let worker = Worker {
            intent: rx,
            status: Arc::new(Mutex::new(Status::default())),
            id: "same".into(),
            destination_path: None,
            contacted: false,
            #[cfg(feature = "sandbox-viewer")]
            share: Default::default(),
        };
        (tx, worker)
    }

    #[test]
    fn a_window_needs_a_negotiated_peer_steady_latency_and_a_nonfinal_range() {
        let mut budget = Budget::new(Duration::from_millis(30));
        let advertised = Some(WINDOW as u8);
        let size = (MAX_DATA * WINDOW) as u64;
        assert_eq!(budget.count(advertised, size + 1), 1);
        for _ in 0..3 {
            budget.observed(Duration::from_millis(31));
        }
        assert_eq!(budget.count(None, size + 1), 1);
        assert_eq!(budget.count(Some(1), size + 1), 1);
        assert_eq!(budget.count(advertised, size), 1);
        assert_eq!(budget.count(Some(u8::MAX), size + 1), WINDOW);
        budget.observed(Duration::from_secs(2));
        assert_eq!(budget.count(advertised, size + 1), 1);
        for _ in 0..3 {
            budget.observed(Duration::from_millis(1));
        }
        assert_eq!(budget.count(advertised, size + 1), 1);
    }

    #[test]
    fn low_latency_window_requires_sustained_data_rate_and_falls_back_on_a_stall() {
        let mut budget = Budget::new(Duration::from_millis(1));
        let available = Some(WINDOW as u8);
        let remaining = (MAX_DATA * WINDOW) as u64 + 1;
        for _ in 0..5 {
            budget.observed(Duration::from_millis(2));
            assert_eq!(budget.count(available, remaining), 1);
        }
        budget.observed(Duration::from_millis(3));
        assert_eq!(budget.count(None, remaining), 1);
        assert_eq!(budget.count(available, remaining - 1), 1);
        assert_eq!(budget.count(available, remaining), WINDOW);
        budget.window_result(Duration::from_millis(13), false);
        assert_eq!(budget.count(available, remaining), 1);
        for _ in 0..6 {
            budget.observed(Duration::from_millis(1));
        }
        assert_eq!(budget.count(available, remaining), WINDOW);
        budget.window_result(Duration::from_millis(2), true);
        assert_eq!(budget.count(available, remaining), 1);
        for _ in 0..5 {
            budget.observed(Duration::from_millis(2));
        }
        assert_eq!(budget.count(available, remaining), 1);
        budget.observed(Duration::from_micros(3750));
        assert_eq!(budget.fast_samples, 0);
    }

    fn parts() -> Vec<Action> {
        [0, 3, 6]
            .map(|offset| Action::Read {
                offset,
                max_bytes: 3,
            })
            .into()
    }

    #[tokio::test]
    async fn reordered_calls_and_lost_first_ack_fall_back_to_serial_in_byte_order() {
        let (_tx, mut worker) = test_worker();
        let mut budget = Budget::new(Duration::from_millis(30));
        let calls = &Mutex::new(Vec::new());
        let call = |action: Action| async move {
            let Action::Read { offset, .. } = action else {
                panic!("expected Read")
            };
            let first = {
                let mut seen = calls.lock().unwrap();
                let first = !seen.contains(&offset);
                seen.push(offset);
                first
            };
            if first {
                if offset == 0 {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    return Err("connection dropped after the read".into());
                }
                return Err("transfer_offset_mismatch".into());
            }
            Ok(Receipt {
                transfer_id: "same".into(),
                name: "file".into(),
                total_bytes: 20,
                next_offset: offset + 3,
                ..Default::default()
            })
        };
        let replies = worker.data(parts(), &call, &mut budget).await.unwrap();
        assert_eq!(
            replies.iter().map(|r| r.next_offset).collect::<Vec<_>>(),
            [3, 6, 9]
        );
        assert_eq!(*calls.lock().unwrap(), [0, 3, 6, 0, 3, 6]);
        let room = (MAX_DATA * WINDOW + 1) as u64;
        assert_eq!(budget.count(Some(3), room), 1);
        for _ in 0..3 {
            budget.observed(Duration::from_millis(31));
        }
        assert_eq!(budget.count(Some(3), room), WINDOW);
        budget.window_result(Duration::from_millis(60), true);
        for _ in 0..3 {
            budget.observed(Duration::from_millis(31));
        }
        assert_eq!(budget.count(Some(3), room), 1);
    }

    #[tokio::test]
    async fn a_window_stops_on_denial_or_cancellation_without_a_retry() {
        for cancel in [false, true] {
            let (tx, mut worker) = test_worker();
            let mut budget = Budget::new(Duration::from_millis(30));
            let calls = AtomicUsize::new(0);
            let call = |_: Action| async {
                calls.fetch_add(1, Ordering::SeqCst);
                if cancel {
                    tx.send_replace(Intent::Cancel);
                    return std::future::pending().await;
                }
                Err("forbidden_for_scope: denied".into())
            };
            let error = timeout(
                Duration::from_secs(1),
                worker.data(parts(), &call, &mut budget),
            )
            .await
            .unwrap()
            .unwrap_err();
            assert_eq!(
                error,
                if cancel {
                    "transfer_cancelled"
                } else {
                    "permission_denied"
                }
            );
            assert_eq!(calls.load(Ordering::SeqCst), 1);
        }
    }

    #[tokio::test]
    async fn recovery_notice_keeps_the_cursor_and_clears_on_pause_and_receipt() {
        let (tx, mut worker) = test_worker();
        let status = worker.status.clone();
        let mut receipt = Receipt {
            transfer_id: "same".into(),
            name: "file".into(),
            total_bytes: 33,
            next_offset: 27,
            ..Default::default()
        };
        worker.checkpoint(Some(&receipt)).await.unwrap();
        receipt.next_offset = 30;
        let calls = AtomicUsize::new(0);
        let call = |_: Action| {
            let attempt = calls.fetch_add(1, Ordering::SeqCst);
            let view = status.lock().unwrap();
            assert_eq!(view.transferred_bytes, 27);
            assert_eq!(
                view.notice.as_deref(),
                (attempt >= 2).then_some("waiting_for_viewer")
            );
            if attempt == 2 {
                tx.send_replace(Intent::Pause);
            }
            std::future::ready(if attempt < 3 {
                Err("link unavailable".into())
            } else {
                Ok(receipt.clone())
            })
        };
        let resume = async {
            loop {
                {
                    let mut view = status.lock().unwrap();
                    if view.phase == Phase::Paused {
                        assert_eq!(view.notice, None);
                        assert_eq!(view.transferred_bytes, 27);
                        view.phase = Phase::Transferring;
                        tx.send_replace(Intent::Run);
                        return;
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        let result = timeout(Duration::from_secs(4), async {
            let read = Action::Read {
                offset: 27,
                max_bytes: 3,
            };
            tokio::join!(worker.exchange(read, &call), resume).0
        })
        .await
        .unwrap()
        .unwrap();
        assert_eq!(result, receipt);
        assert_eq!(status.lock().unwrap().notice, None);
    }

    #[tokio::test]
    async fn an_existing_snapshot_retries_the_exact_cursor_but_never_selects_after_detach() {
        let (_tx, mut worker) = test_worker();
        let calls = AtomicUsize::new(0);
        let read = Action::Read {
            offset: 27,
            max_bytes: 3,
        };
        let result = worker
            .exchange(read.clone(), &|action| {
                assert_eq!(action, read);
                std::future::ready(if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    Err("waiting_for_viewer".into())
                } else {
                    Ok(Receipt {
                        transfer_id: "same".into(),
                        name: "file".into(),
                        total_bytes: 33,
                        next_offset: 30,
                        ..Default::default()
                    })
                })
            })
            .await
            .unwrap();
        assert_eq!(result.next_offset, 30);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        let error = worker
            .exchange(Action::Offer, &|_| {
                assert_eq!(calls.fetch_add(1, Ordering::SeqCst), 2);
                std::future::ready(Err("waiting_for_viewer".into()))
            })
            .await
            .unwrap_err();
        assert_eq!(error, "transfer_copy_first");
    }

    #[tokio::test]
    async fn denied_file_actions_are_never_retried_or_reported_as_link_failures() {
        let (_tx, mut worker) = test_worker();
        for (error, expected) in [
            ("forbidden_for_scope", "permission_denied"),
            (
                "forbidden_for_scope: same-account device required",
                "permission_denied",
            ),
            ("permission_denied", "permission_denied"),
            ("view_only", "view_only"),
            ("transfer_locked", "transfer_locked"),
            ("unknown_session", "unknown_session"),
            ("session_closed", "session_closed"),
            ("remote_control_disabled", "remote_control_disabled"),
            (
                "remote_control_disabled: disabled",
                "remote_control_disabled: disabled",
            ),
            ("unlock_not_confirmed: reconnect", "transfer_locked"),
        ] {
            let calls = AtomicUsize::new(0);
            let result = worker
                .exchange(Action::Offer, &|_| {
                    assert_eq!(calls.fetch_add(1, Ordering::SeqCst), 0);
                    std::future::ready(Err(error.to_owned()))
                })
                .await;
            assert_eq!(result.unwrap_err(), expected);
            assert_eq!(calls.load(Ordering::SeqCst), 1);
        }
    }

    #[tokio::test]
    async fn a_lost_save_reply_stays_ambiguous_if_a_retry_is_denied() {
        let (_tx, mut worker) = test_worker();
        let publish = Action::Publish {
            sha256: "a".repeat(64),
        };
        for error in [
            "forbidden_for_scope: device unpaired",
            "transfer_locked",
            "unknown_session",
        ] {
            let calls = AtomicUsize::new(0);
            let result = worker
                .exchange(publish.clone(), &|_| {
                    let reason = match calls.fetch_add(1, Ordering::SeqCst) {
                        0 => "connection reset after write",
                        1 => error,
                        _ => panic!("must stop at the denial"),
                    };
                    std::future::ready(Err(reason.to_owned()))
                })
                .await;
            assert_eq!(result.unwrap_err(), "transfer_publish_unconfirmed");
            assert_eq!(calls.load(Ordering::SeqCst), 2);
        }
        let denied = worker
            .exchange(publish, &|_| {
                std::future::ready(Err("transfer_locked".into()))
            })
            .await;
        assert_eq!(denied.unwrap_err(), "transfer_locked");
    }

    #[tokio::test]
    async fn receipt_cannot_change_identity_or_reveal_a_host_path_in_progress() {
        let (_tx, mut worker) = test_worker();
        for (id, name) in [
            ("wrong", "ok"),
            ("same", "../secret"),
            ("same", "C:\\Windows\\user"),
            ("same", "data:stream"),
        ] {
            let reply = Receipt {
                transfer_id: id.into(),
                name: name.into(),
                ..Default::default()
            };
            let error = worker
                .run(Operation::Receive, None, &|_| {
                    std::future::ready(Ok(reply.clone()))
                })
                .await
                .unwrap_err();
            assert_eq!(error, "transfer_invalid_receipt");
            assert!(worker.status.lock().unwrap().name.is_empty());
        }
    }
}

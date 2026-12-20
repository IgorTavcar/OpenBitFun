//! Correlate a local paste intent with an OS write on the *current* Link
//! connection. No data is ever returned to the viewer, including on failure.
use std::sync::{Arc, Mutex};
#[cfg(feature = "viewer")]
use std::time::Duration;
use tokio::sync::{mpsc, oneshot, watch};

type Request = oneshot::Sender<Ticket>;

#[derive(Default)]
struct Session {
    requests: Option<mpsc::Sender<Request>>,
    // A redial establishes a new baseline, but must not turn a cleared
    // selection back into permission to paste the host's previous value.
    blocked: bool,
}

/// A fresh receiver per socket prevents a delayed request from crossing a
/// reconnect. A paste may wait for a large image but never indefinitely.
#[derive(Clone, Default)]
pub(crate) struct PasteGate(Arc<Mutex<Session>>);

impl PasteGate {
    pub(super) fn attach(&self) -> mpsc::Receiver<Request> {
        let (tx, rx) = mpsc::channel(4);
        if let Ok(mut slot) = self.0.lock() {
            slot.requests = Some(tx);
        }
        rx
    }

    pub(super) fn set_blocked(&self, blocked: bool) {
        if let Ok(mut session) = self.0.lock() {
            session.blocked = blocked;
        }
    }

    pub(super) fn can_paste(&self) -> bool {
        self.0.lock().is_ok_and(|session| !session.blocked)
    }

    #[cfg(feature = "viewer")]
    pub(crate) async fn prepare(&self) -> Result<(), String> {
        let requests = self
            .0
            .lock()
            .map_err(|_| "clipboard_unavailable")?
            .requests
            .clone()
            .ok_or("clipboard_disconnected")?;

        tokio::time::timeout(Duration::from_secs(6), async move {
            let poll = || async {
                let (reply, ticket) = oneshot::channel();
                requests
                    .try_send(reply)
                    .map_err(|_| "clipboard_unavailable")?;
                ticket.await.map_err(|_| "clipboard_unavailable")
            };
            let ticket = poll().await?;
            let expected = ticket.expected;
            let pending = ticket.pending;
            ticket.wait().await?;
            if pending {
                // A delayed ACK can beat the next OS poll. Recheck on the
                // very same socket, never silently paste a replacement.
                let current = poll().await?;
                if current.expected != expected {
                    return Err("clipboard_changed".into());
                }
                current.wait().await?;
            }
            Ok(())
        })
        .await
        .map_err(|_| "clipboard_in_progress")?
    }
}

/// An already delivered copy costs no extra network round trip. When a copy
/// is in flight, wait for the host's receipt, not a successful socket write.
#[cfg_attr(not(feature = "viewer"), allow(dead_code))]
pub(super) struct Ticket {
    pub revision: watch::Receiver<u64>,
    pub applied: watch::Receiver<u64>,
    pub expected: u64,
    pub pending: bool,
}

#[cfg(any(feature = "viewer", test))]
impl Ticket {
    async fn wait(mut self) -> Result<(), String> {
        loop {
            if self.revision.has_changed().is_err() || self.applied.has_changed().is_err() {
                return Err("clipboard_disconnected".into());
            }
            if *self.revision.borrow_and_update() != self.expected {
                return Err("clipboard_changed".into());
            }
            if *self.applied.borrow_and_update() == self.expected {
                return Ok(());
            }
            tokio::select! {
                _ = self.applied.changed() => {},
                _ = self.revision.changed() => {},
            }
        }
    }
}

#[cfg(all(test, feature = "viewer"))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn paste_requires_the_matching_os_write_and_rejects_replaced_content() {
        let gate = PasteGate::default();
        let mut requests = gate.attach();
        let (copy, revision) = watch::channel(42u64);
        let (ack, applied) = watch::channel(40u64);
        let submit = || {
            let gate = gate.clone();
            tokio::spawn(async move { gate.prepare().await })
        };
        let ticket = || Ticket {
            revision: revision.clone(),
            applied: applied.clone(),
            expected: 42,
            pending: *applied.borrow() != 42,
        };
        let first = submit();
        assert!(requests.recv().await.unwrap().send(ticket()).is_ok());
        ack.send_replace(41);
        tokio::task::yield_now().await;
        assert!(!first.is_finished());
        ack.send_replace(42);
        assert!(requests.recv().await.unwrap().send(ticket()).is_ok());
        first.await.unwrap().unwrap();

        copy.send_replace(43);
        let stale = submit();
        assert!(requests.recv().await.unwrap().send(ticket()).is_ok());
        assert_eq!(stale.await.unwrap().unwrap_err(), "clipboard_changed");
        drop(ack);
        assert_eq!(ticket().wait().await.unwrap_err(), "clipboard_disconnected");
    }

    #[tokio::test]
    async fn queued_paste_never_moves_to_another_connection() {
        let gate = PasteGate::default();
        let mut old = gate.attach();
        let worker = gate.clone();
        let task = tokio::spawn(async move { worker.prepare().await });
        let request = old.recv().await.unwrap();
        let mut new = gate.attach();
        drop(request);
        assert!(task.await.unwrap().is_err());
        assert!(new.try_recv().is_err());
    }

    #[tokio::test]
    async fn a_delayed_receipt_cannot_claim_the_next_selection_or_socket() {
        let gate = PasteGate::default();
        let mut old = gate.attach();
        let worker = gate.clone();
        let pending = tokio::spawn(async move { worker.prepare().await });
        let (_revision, revision) = watch::channel(3u64);
        let (ack, applied) = watch::channel(2u64);
        assert!(old
            .recv()
            .await
            .unwrap()
            .send(Ticket {
                revision,
                applied,
                expected: 3,
                pending: true,
            })
            .is_ok());
        gate.set_blocked(true);
        let mut fresh = gate.attach();
        assert!(!gate.can_paste());
        ack.send_replace(3);
        // Even the second poll following a late receipt belongs to the old socket.
        let old_poll = old.recv().await.unwrap();
        assert!(fresh.try_recv().is_err());
        drop(old_poll);
        assert!(pending.await.unwrap().is_err());
        gate.set_blocked(false);
        assert!(gate.can_paste());
    }
}

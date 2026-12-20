//! Ordered backend event stream with sequence numbers, a bounded replay ring
//! and any number of independent subscribers.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::Value;
use tokio::sync::watch;

/// Default number of events kept for replay.
pub const DEFAULT_EVENT_REPLAY_CAPACITY: usize = 2_000;

/// Default approximate byte budget for the replay ring.
/// Matches `PeerLinks` (16 MiB) so large tool outputs / diffs cannot pin
/// hundreds of megabytes even when fewer than `DEFAULT_EVENT_REPLAY_CAPACITY`
/// events have been published.
pub const DEFAULT_EVENT_REPLAY_MAX_BYTES: usize = 16 * 1024 * 1024;

/// Default approximate byte budget for a single delivered event batch so a burst
/// of large tool outputs or diffs cannot force a multi-megabyte synchronous
/// `JSON.parse` stall on the frontend's single JS thread. Always admits at least
/// one event so a single oversized payload still makes progress.
pub const DEFAULT_EVENT_BATCH_MAX_BYTES: usize = 256 * 1024;

/// Synthetic event delivered to a subscriber whose cursor fell out of the
/// replay ring. Its payload names the first sequence number that is still
/// available; the client must re-hydrate the state it derives from events.
pub const EVENTS_DROPPED_EVENT: &str = "backend://events-dropped";

/// One backend event. `event` and `payload` are byte-identical to what the
/// Tauri host emitted; `seq` increases by one per published event.
#[derive(Debug, Clone, Serialize)]
pub struct BackendEvent {
    pub seq: u64,
    pub event: String,
    pub payload: Value,
}

/// Events after a cursor.
#[derive(Debug, Default)]
pub struct EventBatch {
    pub events: Vec<Arc<BackendEvent>>,
    /// The cursor to continue from (last sequence number in this batch, or
    /// the cursor passed in when the batch is empty).
    pub last_seq: u64,
    /// The hub was closed; no further events will arrive.
    pub closed: bool,
}

struct RingEntry {
    event: Arc<BackendEvent>,
    approx_bytes: usize,
}

struct HubInner {
    ring: VecDeque<RingEntry>,
    ring_bytes: usize,
    last_seq: u64,
    capacity: usize,
    max_bytes: usize,
    closed: bool,
}

fn estimate_json_value_bytes(value: &Value) -> usize {
    match value {
        Value::Null | Value::Bool(_) => 8,
        Value::Number(_) => 16,
        Value::String(s) => 24 + s.len(),
        Value::Array(items) => 24 + items.iter().map(estimate_json_value_bytes).sum::<usize>(),
        Value::Object(map) => {
            48 + map
                .iter()
                .map(|(k, v)| 24 + k.len() + estimate_json_value_bytes(v))
                .sum::<usize>()
        }
    }
}

fn estimate_event_bytes(event: &str, payload: &Value) -> usize {
    64 + event.len() + estimate_json_value_bytes(payload)
}

/// The ordered event stream of one backend.
pub struct EventHub {
    inner: Mutex<HubInner>,
    latest: watch::Sender<u64>,
}

impl EventHub {
    pub fn new(capacity: usize) -> Arc<Self> {
        Self::with_limits(capacity, DEFAULT_EVENT_REPLAY_MAX_BYTES)
    }

    pub fn with_limits(capacity: usize, max_bytes: usize) -> Arc<Self> {
        let (latest, _) = watch::channel(0);
        Arc::new(Self {
            inner: Mutex::new(HubInner {
                ring: VecDeque::with_capacity(capacity.min(4_096)),
                ring_bytes: 0,
                last_seq: 0,
                capacity: capacity.max(1),
                max_bytes: max_bytes.max(1),
                closed: false,
            }),
            latest,
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HubInner> {
        match self.inner.lock() {
            Ok(inner) => inner,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    /// Appends one event and wakes every subscriber. Returns its sequence
    /// number (the first event is 1).
    pub fn publish(&self, event: &str, payload: Value) -> u64 {
        let approx_bytes = estimate_event_bytes(event, &payload);
        let seq = {
            let mut inner = self.lock();
            if inner.closed {
                return inner.last_seq;
            }
            inner.last_seq += 1;
            let seq = inner.last_seq;
            inner.ring_bytes = inner.ring_bytes.saturating_add(approx_bytes);
            inner.ring.push_back(RingEntry {
                event: Arc::new(BackendEvent {
                    seq,
                    event: event.to_owned(),
                    payload,
                }),
                approx_bytes,
            });
            while inner.ring.len() > inner.capacity
                || (inner.ring.len() > 1 && inner.ring_bytes > inner.max_bytes)
            {
                if let Some(evicted) = inner.ring.pop_front() {
                    inner.ring_bytes = inner.ring_bytes.saturating_sub(evicted.approx_bytes);
                } else {
                    break;
                }
            }
            seq
        };
        self.latest.send_replace(seq);
        seq
    }

    /// The sequence number of the newest event (0 before the first one).
    pub fn last_seq(&self) -> u64 {
        self.lock().last_seq
    }

    /// Stops the stream; waiting subscribers get a closed, empty batch.
    pub fn close(&self) {
        let seq = {
            let mut inner = self.lock();
            inner.closed = true;
            inner.last_seq
        };
        // Wake waiters even when no new event was published.
        self.latest.send_modify(|value| *value = seq);
    }

    /// Up to `max` events with `seq > after`, without waiting. When the
    /// cursor fell out of the replay ring, the batch starts with a synthetic
    /// [`EVENTS_DROPPED_EVENT`].
    pub fn events_after(&self, after: u64, max: usize) -> EventBatch {
        let inner = self.lock();
        let mut batch = EventBatch {
            events: Vec::new(),
            last_seq: after,
            closed: inner.closed,
        };
        if inner.last_seq <= after {
            if inner.last_seq < after {
                // A cursor from a previous process (or a future one): restart.
                batch.last_seq = inner.last_seq;
            }
            return batch;
        }
        let max = max.max(1);
        let oldest = inner.ring.front().map(|entry| entry.event.seq).unwrap_or(1);
        if after + 1 < oldest {
            batch.events.push(Arc::new(BackendEvent {
                seq: oldest - 1,
                event: EVENTS_DROPPED_EVENT.to_owned(),
                payload: serde_json::json!({
                    "afterSeq": after,
                    "resumeSeq": oldest,
                }),
            }));
        }
        let start = (after + 1).max(oldest);
        let skip = (start - oldest) as usize;
        let mut batch_bytes = 0usize;
        for entry in inner.ring.iter().skip(skip) {
            if batch.events.len() >= max {
                break;
            }
            if !batch.events.is_empty()
                && batch_bytes.saturating_add(entry.approx_bytes) > DEFAULT_EVENT_BATCH_MAX_BYTES
            {
                break;
            }
            batch.last_seq = entry.event.seq;
            batch_bytes = batch_bytes.saturating_add(entry.approx_bytes);
            batch.events.push(Arc::clone(&entry.event));
        }
        if batch.last_seq == after {
            batch.last_seq = oldest - 1;
        }
        batch
    }

    /// Waits until at least one event with `seq > after` exists (or the hub
    /// closes), then returns up to `max` of them.
    pub async fn wait_events_after(&self, after: u64, max: usize) -> EventBatch {
        let mut latest = self.latest.subscribe();
        loop {
            let batch = self.events_after(after, max);
            if !batch.events.is_empty() || batch.closed {
                return batch;
            }
            // A stale cursor beyond the current stream restarts from the
            // newest event instead of waiting forever.
            if batch.last_seq < after {
                return batch;
            }
            if latest.changed().await.is_err() {
                return EventBatch {
                    events: Vec::new(),
                    last_seq: after,
                    closed: true,
                };
            }
        }
    }

    /// A subscriber with its own cursor. `after: None` starts after the
    /// newest event (only new events); `Some(n)` replays events after `n`.
    pub fn subscribe(self: &Arc<Self>, after: Option<u64>) -> EventSubscription {
        let cursor = after.unwrap_or_else(|| self.last_seq());
        EventSubscription {
            hub: Arc::clone(self),
            cursor,
        }
    }
}

/// One subscriber's cursor over an [`EventHub`].
pub struct EventSubscription {
    hub: Arc<EventHub>,
    cursor: u64,
}

impl EventSubscription {
    /// The sequence number of the last delivered event.
    pub fn cursor(&self) -> u64 {
        self.cursor
    }

    /// Waits for the next batch and advances the cursor.
    pub async fn next_batch(&mut self, max: usize) -> EventBatch {
        let batch = self.hub.wait_events_after(self.cursor, max).await;
        self.cursor = batch.last_seq;
        batch
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn subscribers_keep_independent_cursors_and_replay() {
        let hub = EventHub::new(4);
        let mut early = hub.subscribe(Some(0));
        hub.publish("a", Value::from(1));
        hub.publish("b", Value::from(2));
        let mut late = hub.subscribe(None);
        hub.publish("c", Value::from(3));

        let batch = early.next_batch(10).await;
        let names: Vec<_> = batch.events.iter().map(|e| e.event.as_str()).collect();
        assert_eq!(names, ["a", "b", "c"]);
        assert_eq!(early.cursor(), 3);

        let batch = late.next_batch(10).await;
        assert_eq!(batch.events.len(), 1);
        assert_eq!(batch.events[0].seq, 3);
    }

    #[test]
    fn a_cursor_outside_the_ring_reports_dropped_events() {
        let hub = EventHub::new(2);
        for index in 0..5 {
            hub.publish("e", Value::from(index));
        }
        let batch = hub.events_after(1, 10);
        assert_eq!(batch.events[0].event, EVENTS_DROPPED_EVENT);
        assert_eq!(batch.events[0].payload["resumeSeq"], 4);
        let seqs: Vec<_> = batch.events[1..].iter().map(|e| e.seq).collect();
        assert_eq!(seqs, [4, 5]);
        assert_eq!(batch.last_seq, 5);
    }

    #[test]
    fn batches_are_capped_and_resume_from_the_cursor() {
        let hub = EventHub::new(10);
        for index in 0..5 {
            hub.publish("e", Value::from(index));
        }
        let first = hub.events_after(0, 2);
        assert_eq!(first.last_seq, 2);
        let second = hub.events_after(first.last_seq, 10);
        let seqs: Vec<_> = second.events.iter().map(|e| e.seq).collect();
        assert_eq!(seqs, [3, 4, 5]);
    }

    #[tokio::test]
    async fn close_wakes_waiting_subscribers() {
        let hub = EventHub::new(4);
        let mut subscription = hub.subscribe(None);
        let waiter = tokio::spawn(async move { subscription.next_batch(10).await });
        tokio::task::yield_now().await;
        hub.close();
        let batch = waiter.await.expect("waiter");
        assert!(batch.closed);
        assert!(batch.events.is_empty());
    }

    #[test]
    fn byte_budget_evicts_old_events_and_reports_dropped() {
        let hub = EventHub::with_limits(100, 1_400);
        for index in 0..5 {
            hub.publish(
                "chunk",
                serde_json::json!({ "index": index, "body": "x".repeat(400) }),
            );
        }
        let batch = hub.events_after(0, 10);
        assert_eq!(batch.events[0].event, EVENTS_DROPPED_EVENT);
        let kept_seqs: Vec<_> = batch.events[1..].iter().map(|e| e.seq).collect();
        assert_eq!(kept_seqs, [4, 5]);
        assert_eq!(batch.last_seq, 5);
    }

    #[test]
    fn single_oversized_event_is_still_retained_as_latest() {
        let hub = EventHub::with_limits(10, 256);
        hub.publish("small", Value::from("a"));
        hub.publish("huge", Value::from("y".repeat(2_048)));
        let batch = hub.events_after(0, 10);
        assert_eq!(batch.events[0].event, EVENTS_DROPPED_EVENT);
        assert_eq!(batch.events.len(), 2);
        assert_eq!(batch.events[1].seq, 2);
        assert_eq!(batch.events[1].event, "huge");
    }

    #[test]
    fn events_after_splits_large_payload_bursts_by_byte_budget() {
        let hub = EventHub::with_limits(32, 4 * 1024 * 1024);
        let chunk = "z".repeat(160 * 1024);
        hub.publish("big", Value::from(chunk.clone()));
        hub.publish("big", Value::from(chunk.clone()));
        hub.publish("big", Value::from(chunk));

        let first = hub.events_after(0, 32);
        assert_eq!(first.events.len(), 1);
        assert_eq!(first.last_seq, 1);

        let second = hub.events_after(first.last_seq, 32);
        assert_eq!(second.events.len(), 1);
        assert_eq!(second.last_seq, 2);

        let third = hub.events_after(second.last_seq, 32);
        assert_eq!(third.events.len(), 1);
        assert_eq!(third.last_seq, 3);
    }

    #[test]
    fn events_after_still_admits_single_event_exceeding_batch_budget() {
        let hub = EventHub::with_limits(8, 2 * 1024 * 1024);
        hub.publish(
            "giant",
            Value::from("g".repeat(DEFAULT_EVENT_BATCH_MAX_BYTES + 4096)),
        );

        let batch = hub.events_after(0, 8);
        assert_eq!(batch.events.len(), 1);
        assert_eq!(batch.events[0].event, "giant");
        assert_eq!(batch.last_seq, 1);
    }
}

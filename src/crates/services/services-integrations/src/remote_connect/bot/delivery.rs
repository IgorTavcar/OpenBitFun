//! Bounded, resumable text delivery shared by the IM provider clients.
//!
//! A long reply is split into provider-sized chunks. Each chunk is retried a
//! bounded number of times with exponential backoff, honouring a provider
//! `retry_after` hint. When a chunk still cannot be sent, the error carries the
//! unsent remainder ([`UndeliveredText`]) so the caller can keep it and resume
//! from the failed chunk instead of resending (or losing) the whole reply.

use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::hash::Hash;
use std::sync::Mutex as StdMutex;
use std::time::{Duration, Instant};

/// A provider send failure with its retry classification.
#[derive(Debug, Clone)]
pub struct SendFailure {
    pub retryable: bool,
    pub retry_after: Option<Duration>,
    pub message: String,
}

impl SendFailure {
    pub fn permanent(message: impl Into<String>) -> Self {
        Self {
            retryable: false,
            retry_after: None,
            message: message.into(),
        }
    }

    pub fn transient(message: impl Into<String>) -> Self {
        Self {
            retryable: true,
            retry_after: None,
            message: message.into(),
        }
    }

    /// Classify an HTTP status: 429 and 5xx are worth retrying.
    pub fn from_status(
        status: u16,
        retry_after: Option<Duration>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            retryable: status == 429 || (500..600).contains(&status),
            retry_after,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for SendFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for SendFailure {}

/// Retry classification of an arbitrary send error. Only explicit provider
/// classifications and connection failures are retried: a timed-out request
/// may already have been delivered, so it is not resent blindly.
pub fn classify_send_error(error: &anyhow::Error) -> (bool, Option<Duration>) {
    if let Some(failure) = error.downcast_ref::<SendFailure>() {
        return (failure.retryable, failure.retry_after);
    }
    if let Some(error) = error.downcast_ref::<reqwest::Error>() {
        return (error.is_connect(), None);
    }
    (false, None)
}

/// The part of a reply that was not delivered.
#[derive(Debug, Clone)]
pub struct UndeliveredText {
    pub delivered_chunks: usize,
    pub remaining: Vec<String>,
    pub cause: String,
    /// Whether a later attempt may deliver the remainder. False only when the
    /// provider classified the failure as permanent (content rejected,
    /// forbidden); an unclassified error such as a stale WeChat context token
    /// can succeed with the chat's next message.
    pub retryable: bool,
}

impl UndeliveredText {
    pub fn remaining_text(&self) -> String {
        self.remaining.concat()
    }
}

impl std::fmt::Display for UndeliveredText {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{} of {} message part(s) undelivered after retries: {}",
            self.remaining.len(),
            self.delivered_chunks + self.remaining.len(),
            self.cause
        )
    }
}

impl std::error::Error for UndeliveredText {}

/// The text still owed to the user after `error`: the undelivered chunks when
/// the error came from [`send_chunks`], otherwise the whole `original` text.
pub fn undelivered_remainder(error: &anyhow::Error, original: &str) -> String {
    error
        .downcast_ref::<UndeliveredText>()
        .map(UndeliveredText::remaining_text)
        .unwrap_or_else(|| original.to_string())
}

/// Whether a later attempt may deliver what `error` failed to send, so the
/// text is worth holding for the chat's next message. Only a failure the
/// provider classified as permanent rules that out.
pub fn may_deliver_later(error: &anyhow::Error) -> bool {
    if let Some(undelivered) = error.downcast_ref::<UndeliveredText>() {
        return undelivered.retryable;
    }
    error
        .downcast_ref::<SendFailure>()
        .is_none_or(|failure| failure.retryable)
}

#[derive(Debug, Clone, Copy)]
pub struct RetryPolicy {
    /// Total attempts per chunk, including the first.
    pub attempts: u32,
    pub base_delay: Duration,
    pub max_delay: Duration,
    /// A provider asking to wait longer than this ends the attempt: the reply
    /// is kept for later instead of blocking the chat's delivery task.
    pub max_retry_after: Duration,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self {
            attempts: 4,
            base_delay: Duration::from_secs(1),
            max_delay: Duration::from_secs(8),
            max_retry_after: Duration::from_secs(60),
        }
    }
}

impl RetryPolicy {
    fn backoff(&self, failed_attempts: u32) -> Duration {
        let factor = 1u32
            .checked_shl(failed_attempts.saturating_sub(1))
            .unwrap_or(u32::MAX);
        self.base_delay.saturating_mul(factor).min(self.max_delay)
    }
}

/// Send `chunks` in order. A chunk that fails is retried per `policy`; once it
/// cannot be delivered, later chunks are not attempted (they would arrive out
/// of order) and the error is an [`UndeliveredText`] starting at that chunk.
pub async fn send_chunks<F, Fut>(
    chunks: Vec<String>,
    policy: &RetryPolicy,
    mut send: F,
) -> anyhow::Result<()>
where
    F: FnMut(String) -> Fut,
    Fut: Future<Output = anyhow::Result<()>>,
{
    for (index, chunk) in chunks.iter().enumerate() {
        let mut failed_attempts = 0u32;
        loop {
            let error = match send(chunk.clone()).await {
                Ok(()) => break,
                Err(error) => error,
            };
            failed_attempts += 1;
            let (retryable, retry_after) = classify_send_error(&error);
            let delay = retry_after.unwrap_or_else(|| policy.backoff(failed_attempts));
            if !retryable || failed_attempts >= policy.attempts || delay > policy.max_retry_after {
                return Err(anyhow::Error::new(UndeliveredText {
                    delivered_chunks: index,
                    remaining: chunks[index..].to_vec(),
                    cause: error.to_string(),
                    retryable: may_deliver_later(&error),
                }));
            }
            log::warn!(
                "Bot message part {} of {} failed, retrying in {}ms: {error}",
                index + 1,
                chunks.len(),
                delay.as_millis()
            );
            tokio::time::sleep(delay).await;
        }
    }
    Ok(())
}

/// Split `text` into parts of at most `max_bytes`, preferring a line break in
/// the last quarter of each window. Splitting is lossless: the parts
/// concatenate back to `text`.
pub fn chunk_text(text: &str, max_bytes: usize) -> Vec<String> {
    let max_bytes = max_bytes.max(4);
    let mut out = Vec::new();
    let mut rest = text;
    while rest.len() > max_bytes {
        let mut cut = max_bytes;
        while !rest.is_char_boundary(cut) {
            cut -= 1;
        }
        if let Some(newline) = rest[..cut].rfind('\n') {
            if newline + 1 >= cut - cut / 4 {
                cut = newline + 1;
            }
        }
        out.push(rest[..cut].to_string());
        rest = &rest[cut..];
    }
    if !rest.is_empty() || out.is_empty() {
        out.push(rest.to_string());
    }
    out
}

/// Replies kept per chat after delivery failed, oldest first.
const MAX_HELD_REPLIES_PER_CHAT: usize = 8;
/// Bytes kept per chat; older replies are dropped first.
const MAX_HELD_BYTES_PER_CHAT: usize = 256 * 1024;
/// A held reply older than this is no longer worth resending.
const HELD_REPLY_TTL: Duration = Duration::from_secs(24 * 60 * 60);

/// Final replies that could not be delivered, resent with the chat's next
/// inbound message.
///
/// Kept in memory only: the answer itself is persisted in the session history
/// (and reachable with `/resume`), and bot persistence holds credentials and
/// chat selection, not conversation content.
pub struct HeldReplies<K> {
    chats: StdMutex<HashMap<K, VecDeque<HeldReply>>>,
    resending: StdMutex<HashSet<K>>,
}

/// One reply held for a chat. It keeps the time it was first held across
/// failed resends, so the TTL bounds how long it is retried.
#[derive(Debug, Clone)]
pub struct HeldReply {
    held_at: Instant,
    pub text: String,
}

impl HeldReply {
    /// The part of this reply still owed after a partial resend; it ages from
    /// the original reply.
    pub fn with_text(&self, text: String) -> Self {
        Self {
            held_at: self.held_at,
            text,
        }
    }
}

/// Claims the resend of one chat's held replies; released on drop.
pub struct ResendGuard<'a, K: Eq + Hash + Clone> {
    held: &'a HeldReplies<K>,
    chat: K,
}

impl<K: Eq + Hash + Clone> Drop for ResendGuard<'_, K> {
    fn drop(&mut self) {
        self.held
            .resending
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&self.chat);
    }
}

impl<K: Eq + Hash + Clone> Default for HeldReplies<K> {
    fn default() -> Self {
        Self {
            chats: StdMutex::new(HashMap::new()),
            resending: StdMutex::new(HashSet::new()),
        }
    }
}

/// Drop the oldest replies until `queue` fits its bounds. A single reply
/// larger than the byte budget is still kept. Returns how many were dropped.
fn enforce_held_bounds(queue: &mut VecDeque<HeldReply>) -> usize {
    let mut dropped = 0;
    while queue.len() > MAX_HELD_REPLIES_PER_CHAT
        || (queue.len() > 1
            && queue.iter().map(|reply| reply.text.len()).sum::<usize>() > MAX_HELD_BYTES_PER_CHAT)
    {
        queue.pop_front();
        dropped += 1;
    }
    dropped
}

impl<K: Eq + Hash + Clone> HeldReplies<K> {
    /// Keep `text` for `chat`. Returns how many older replies were dropped.
    pub fn hold(&self, chat: &K, text: String) -> usize {
        if text.trim().is_empty() {
            return 0;
        }
        let mut chats = self.chats.lock().unwrap_or_else(|p| p.into_inner());
        let queue = chats.entry(chat.clone()).or_default();
        queue.push_back(HeldReply {
            held_at: Instant::now(),
            text,
        });
        enforce_held_bounds(queue)
    }

    /// Take every unexpired reply held for `chat`, oldest first.
    pub fn take(&self, chat: &K) -> Vec<HeldReply> {
        let mut chats = self.chats.lock().unwrap_or_else(|p| p.into_inner());
        chats
            .remove(chat)
            .into_iter()
            .flatten()
            .filter(|reply| reply.held_at.elapsed() <= HELD_REPLY_TTL)
            .collect()
    }

    /// Put replies that still could not be delivered back in front of anything
    /// held meanwhile, preserving order and their original hold time. Returns
    /// how many replies the bounds dropped.
    pub fn restore(&self, chat: &K, replies: Vec<HeldReply>) -> usize {
        if replies.is_empty() {
            return 0;
        }
        let mut chats = self.chats.lock().unwrap_or_else(|p| p.into_inner());
        let queue = chats.entry(chat.clone()).or_default();
        for reply in replies.into_iter().rev() {
            if !reply.text.trim().is_empty() {
                queue.push_front(reply);
            }
        }
        enforce_held_bounds(queue)
    }

    /// Claim the resend of `chat`'s held replies, so resends started by
    /// messages in quick succession cannot interleave or reorder them. `None`
    /// while another resend of the chat is running.
    pub fn begin_resend(&self, chat: &K) -> Option<ResendGuard<'_, K>> {
        self.resending
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(chat.clone())
            .then(|| ResendGuard {
                held: self,
                chat: chat.clone(),
            })
    }

    pub fn is_empty(&self, chat: &K) -> bool {
        self.chats
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(chat)
            .is_none_or(VecDeque::is_empty)
    }

    /// Forget every held reply, e.g. when the account identity changes.
    pub fn clear(&self) {
        self.chats.lock().unwrap_or_else(|p| p.into_inner()).clear();
    }
}

/// Output of finalizing a turn after any completed mid-turn plain-text segments
/// have already been delivered live.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FinalizedTurnText {
    /// Full plain-text output across the entire turn (used for file-link
    /// detection and fallback reporting).
    pub full_text: String,
    /// Only the trailing plain-text output that was NOT already sent live
    /// during the turn. Empty when every segment was already delivered live.
    pub unsent_tail: String,
    /// How many complete plain-text segments were already flushed live during
    /// the turn.
    pub sent_live_count: usize,
}

/// Accumulates streamed plain-text chunks across model rounds of one turn,
/// flushing each complete plain-text segment as soon as its round finishes
/// (or a tool call / next round begins), and deduplicating the remaining tail
/// at turn completion.
#[derive(Debug, Default)]
pub struct TurnSegmentAccumulator {
    current_segment: String,
    sent_segments: Vec<String>,
    all_segments: Vec<String>,
}

impl TurnSegmentAccumulator {
    pub fn push_chunk(&mut self, chunk: &str) {
        self.current_segment.push_str(chunk);
    }

    pub fn has_pending_text(&self) -> bool {
        !self.current_segment.trim().is_empty()
    }

    /// Discard an incomplete attempt superseded by an automatic retry so
    /// half-streamed text is never delivered.
    pub fn discard_current_attempt(&mut self) {
        self.current_segment.clear();
    }

    /// Flush the current plain-text buffer as one complete in-progress segment
    /// when a round completes with tool calls (or a tool / new round begins).
    pub fn finish_in_progress_segment(&mut self) -> Option<String> {
        let raw = std::mem::take(&mut self.current_segment);
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return None;
        }
        let segment = trimmed.to_string();
        self.sent_segments.push(segment.clone());
        self.all_segments.push(segment.clone());
        Some(segment)
    }

    pub fn sent_count(&self) -> usize {
        self.sent_segments.len()
    }

    /// Reconcile live-streamed segments with the authoritative turn projection
    /// read at settlement, returning the full text plus only the unsent tail.
    pub fn finalize(
        &mut self,
        authoritative_segments: Option<&[String]>,
        authoritative_full_text: Option<&str>,
    ) -> FinalizedTurnText {
        let trailing_raw = std::mem::take(&mut self.current_segment);
        let trailing_trimmed = trailing_raw.trim();
        if !trailing_trimmed.is_empty() {
            self.all_segments.push(trailing_trimmed.to_string());
        }

        let streamed_full = self.all_segments.join("\n\n");
        let full_text = authoritative_full_text
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_string)
            .unwrap_or(streamed_full);

        let sent_live_count = self.sent_segments.len();
        let unsent_tail = if sent_live_count == 0 {
            full_text.clone()
        } else if let Some(auth_segments) = authoritative_segments.filter(|segs| !segs.is_empty()) {
            let trimmed_auth: Vec<&str> = auth_segments
                .iter()
                .map(|seg| seg.trim())
                .filter(|seg| !seg.is_empty())
                .collect();
            if trimmed_auth.len() >= sent_live_count
                && trimmed_auth
                    .iter()
                    .take(sent_live_count)
                    .zip(self.sent_segments.iter())
                    .all(|(a, b)| *a == b.as_str())
            {
                trimmed_auth[sent_live_count..].join("\n\n")
            } else if let Some(stripped) = strip_sent_prefix(&full_text, &self.sent_segments) {
                stripped
            } else {
                self.all_segments[sent_live_count..].join("\n\n")
            }
        } else if let Some(stripped) = strip_sent_prefix(&full_text, &self.sent_segments) {
            stripped
        } else {
            self.all_segments[sent_live_count..].join("\n\n")
        };

        FinalizedTurnText {
            full_text,
            unsent_tail,
            sent_live_count,
        }
    }
}

fn strip_sent_prefix(full_text: &str, sent_segments: &[String]) -> Option<String> {
    let mut rest = full_text.trim_start();
    for segment in sent_segments {
        rest = rest.strip_prefix(segment.as_str())?;
        rest = rest.trim_start();
    }
    Some(rest.trim_end().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    fn fast_policy() -> RetryPolicy {
        RetryPolicy {
            attempts: 3,
            base_delay: Duration::from_millis(1),
            max_delay: Duration::from_millis(2),
            max_retry_after: Duration::from_millis(50),
        }
    }

    #[tokio::test]
    async fn transient_failure_is_retried_and_chunks_stay_in_order() {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let failures = Arc::new(Mutex::new(1));
        let chunks = vec!["a".to_string(), "b".to_string(), "c".to_string()];
        let result = send_chunks(chunks, &fast_policy(), |chunk| {
            let sent = sent.clone();
            let failures = failures.clone();
            async move {
                if chunk == "b" {
                    let mut left = failures.lock().unwrap();
                    if *left > 0 {
                        *left -= 1;
                        return Err(anyhow::Error::new(SendFailure::from_status(
                            429,
                            Some(Duration::from_millis(1)),
                            "rate limited",
                        )));
                    }
                }
                sent.lock().unwrap().push(chunk);
                Ok(())
            }
        })
        .await;
        assert!(result.is_ok());
        assert_eq!(*sent.lock().unwrap(), vec!["a", "b", "c"]);
    }

    #[tokio::test]
    async fn exhausted_chunk_reports_the_unsent_remainder_for_resume() {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let attempts = Arc::new(Mutex::new(0));
        let chunks = vec!["one ".to_string(), "two ".to_string(), "three".to_string()];
        let error = send_chunks(chunks, &fast_policy(), |chunk| {
            let sent = sent.clone();
            let attempts = attempts.clone();
            async move {
                if chunk == "two " {
                    *attempts.lock().unwrap() += 1;
                    return Err(anyhow::Error::new(SendFailure::transient("HTTP 502")));
                }
                sent.lock().unwrap().push(chunk);
                Ok(())
            }
        })
        .await
        .unwrap_err();
        assert_eq!(*attempts.lock().unwrap(), 3);
        assert_eq!(*sent.lock().unwrap(), vec!["one "]);
        let undelivered = error.downcast_ref::<UndeliveredText>().unwrap();
        assert_eq!(undelivered.delivered_chunks, 1);
        assert_eq!(undelivered_remainder(&error, "ignored"), "two three");
    }

    #[tokio::test]
    async fn permanent_failure_and_long_retry_after_are_not_retried() {
        for (failure, deliverable_later) in [
            (SendFailure::permanent("bad request"), false),
            (SendFailure::from_status(403, None, "forbidden"), false),
            (
                SendFailure::from_status(429, Some(Duration::from_secs(3600)), "flood"),
                true,
            ),
        ] {
            let attempts = Arc::new(Mutex::new(0));
            let error = send_chunks(vec!["x".into()], &fast_policy(), |_| {
                let attempts = attempts.clone();
                let failure = failure.clone();
                async move {
                    *attempts.lock().unwrap() += 1;
                    Err(anyhow::Error::new(failure))
                }
            })
            .await
            .unwrap_err();
            assert_eq!(*attempts.lock().unwrap(), 1);
            assert_eq!(undelivered_remainder(&error, "x"), "x");
            assert_eq!(
                error.downcast_ref::<UndeliveredText>().unwrap().retryable,
                deliverable_later
            );
            assert_eq!(may_deliver_later(&error), deliverable_later);
        }
        assert_eq!(
            undelivered_remainder(&anyhow::anyhow!("plain"), "whole"),
            "whole"
        );
    }

    #[tokio::test]
    async fn exhausted_and_unclassified_failures_may_be_delivered_later() {
        let exhausted = send_chunks(vec!["x".into()], &fast_policy(), |_| async {
            Err(anyhow::Error::new(SendFailure::transient("HTTP 502")))
        })
        .await
        .unwrap_err();
        // A stale WeChat context token is an unclassified error; the next
        // inbound message brings a new token, so the reply is worth holding.
        let unclassified = send_chunks(vec!["x".into()], &fast_policy(), |_| async {
            Err(anyhow::anyhow!("ilink errmsg=context_token expired"))
        })
        .await
        .unwrap_err();
        for error in [exhausted, unclassified] {
            assert!(error.downcast_ref::<UndeliveredText>().unwrap().retryable);
            assert!(may_deliver_later(&error));
        }
        assert!(may_deliver_later(&anyhow::anyhow!("offline")));
        assert!(!may_deliver_later(&anyhow::Error::new(
            SendFailure::permanent("content rejected")
        )));
    }

    #[test]
    fn chunking_is_lossless_and_prefers_line_breaks() {
        let text = format!("{}\n{}", "a".repeat(90), "b".repeat(50));
        let chunks = chunk_text(&text, 100);
        assert_eq!(chunks[0], format!("{}\n", "a".repeat(90)));
        assert_eq!(chunks.concat(), text);
        let cjk = "图".repeat(50);
        let chunks = chunk_text(&cjk, 10);
        assert!(chunks.iter().all(|chunk| chunk.len() <= 10));
        assert_eq!(chunks.concat(), cjk);
        assert_eq!(chunk_text("", 10), vec![String::new()]);
    }

    #[test]
    fn held_replies_are_bounded_and_restored_in_order() {
        let held = HeldReplies::<String>::default();
        let chat = "chat".to_string();
        for index in 0..(MAX_HELD_REPLIES_PER_CHAT + 2) {
            held.hold(&chat, format!("reply {index}"));
        }
        let taken = held.take(&chat);
        assert_eq!(taken.len(), MAX_HELD_REPLIES_PER_CHAT);
        assert_eq!(taken[0].text, "reply 2");
        assert!(held.is_empty(&chat));
        held.hold(&chat, "older".into());
        let older = held.take(&chat);
        held.hold(&chat, "newer".into());
        assert_eq!(held.restore(&chat, older), 0);
        let texts = |replies: Vec<HeldReply>| -> Vec<String> {
            replies.into_iter().map(|reply| reply.text).collect()
        };
        assert_eq!(texts(held.take(&chat)), vec!["older", "newer"]);
        assert_eq!(held.hold(&chat, "   ".into()), 0);
        assert!(held.is_empty(&chat));
    }

    #[test]
    fn one_resend_per_chat_at_a_time() {
        let held = HeldReplies::<String>::default();
        let chat = "chat".to_string();
        let other = "other".to_string();
        let first = held.begin_resend(&chat).unwrap();
        assert!(held.begin_resend(&chat).is_none());
        assert!(held.begin_resend(&other).is_some());
        drop(first);
        assert!(held.begin_resend(&chat).is_some());
    }

    #[test]
    fn restored_replies_keep_their_age_and_the_byte_budget() {
        let held = HeldReplies::<String>::default();
        let chat = "chat".to_string();
        // A reply that failed every resend still expires with its first hold.
        let expired = HeldReply {
            held_at: Instant::now() - HELD_REPLY_TTL - Duration::from_secs(1),
            text: "stale".into(),
        };
        held.restore(&chat, vec![expired.with_text("stale remainder".into())]);
        assert!(held.take(&chat).is_empty());

        // Restoring cannot grow a chat past its byte budget: older replies go.
        let large = "x".repeat(MAX_HELD_BYTES_PER_CHAT / 2 + 1);
        held.hold(&chat, large.clone());
        let restored = held.take(&chat);
        held.hold(&chat, "newer".into());
        held.hold(&chat, large.clone());
        assert_eq!(held.restore(&chat, restored), 1);
        let kept = held.take(&chat);
        assert_eq!(kept.len(), 2);
        assert_eq!(kept[0].text, "newer");
        assert!(
            kept.iter().map(|reply| reply.text.len()).sum::<usize>() <= MAX_HELD_BYTES_PER_CHAT
        );
    }

    #[test]
    fn segment_accumulator_flushes_complete_segments_and_dedups_final_tail() {
        let mut acc = TurnSegmentAccumulator::default();
        acc.push_chunk("Step 1: ");
        acc.push_chunk("inspect files.");
        assert_eq!(
            acc.finish_in_progress_segment().as_deref(),
            Some("Step 1: inspect files.")
        );
        // Empty flush produces nothing.
        assert!(acc.finish_in_progress_segment().is_none());

        // Retried attempt is discarded before flushing.
        acc.push_chunk("corrupted partial");
        acc.discard_current_attempt();
        acc.push_chunk("Step 2: applying fix.");
        assert_eq!(
            acc.finish_in_progress_segment().as_deref(),
            Some("Step 2: applying fix.")
        );

        // Final round stays buffered for end-of-turn delivery.
        acc.push_chunk("All tests pass.");
        let auth_segments = vec![
            "Step 1: inspect files.".to_string(),
            "Step 2: applying fix.".to_string(),
            "All tests pass.".to_string(),
        ];
        let auth_full = auth_segments.join("\n\n");
        let finalized = acc.finalize(Some(&auth_segments), Some(&auth_full));
        assert_eq!(finalized.sent_live_count, 2);
        assert_eq!(finalized.unsent_tail, "All tests pass.");
        assert_eq!(finalized.full_text, auth_full);
    }

    #[test]
    fn segment_accumulator_returns_empty_tail_when_all_text_was_streamed_live() {
        let mut acc = TurnSegmentAccumulator::default();
        acc.push_chunk("Done cleaning up.");
        assert_eq!(
            acc.finish_in_progress_segment().as_deref(),
            Some("Done cleaning up.")
        );
        let finalized = acc.finalize(None, Some("Done cleaning up."));
        assert_eq!(finalized.sent_live_count, 1);
        assert_eq!(finalized.unsent_tail, "");
        assert_eq!(finalized.full_text, "Done cleaning up.");
    }
}

//! Host-owned execution facts for ACP prompts. Independent of the protocol
//! session mutex, which is held for the complete streaming request.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use openbitfun_core::service::session::DialogTurnData;
use openbitfun_events::AgenticEvent;
use serde_json::{json, Value};

/// Host-injected observation port. The ACP client does not select a Runtime
/// implementation; hosts adapt their existing ordered journal to these facts.
pub trait AcpProjectionJournal: Send + Sync {
    fn record(&self, event: &AgenticEvent) -> Option<AcpEventCursor>;
    fn snapshot(&self, session: &str) -> AcpEventProjectionSnapshot;
    fn pending_checkpoint(&self, session: &str) -> Vec<AgenticEvent>;
    fn checkpoint_saved(&self, session: &str);
}

#[derive(Debug, Clone)]
pub struct AcpEventCursor {
    pub stream_id: String,
    pub cursor: u64,
}

#[derive(Debug, Clone)]
pub struct AcpEventProjectionSnapshot {
    pub session_id: String,
    pub stream_id: String,
    pub cursor: u64,
    pub active_turn_id: Option<String>,
    pub events: Vec<AgenticEvent>,
}

fn attach_cursor(payload: &mut Value, cursor: AcpEventCursor) {
    payload["__openbitfunRuntimeStreamId"] = cursor.stream_id.into();
    payload["__openbitfunRuntimeEventCursor"] = cursor.cursor.into();
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SubmissionReceipt {
    steered_turn: Option<String>,
    client: String,
    input_hash: [u8; 32],
    original_input_hash: [u8; 32],
}

pub(super) fn hash_receipt_text(value: &str) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let bytes = value.as_bytes();
    let bit_len = (bytes.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity((bytes.len() + 9).div_ceil(64) * 64);
    padded.extend_from_slice(bytes);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (i, word) in chunk.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..(i + 1) * 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

pub(super) struct SteeringCheckpoint {
    pub path: std::path::PathBuf,
    pub receipts: [(String, SubmissionReceipt); 2],
}

impl SubmissionReceipt {
    fn new(client: &str, input: &str, original_input: &str) -> Self {
        Self {
            client: client.into(),
            steered_turn: None,
            input_hash: hash_receipt_text(input),
            original_input_hash: hash_receipt_text(original_input),
        }
    }

    fn matches(&self, client: &str, input: &str, original_input: &str) -> Result<bool, String> {
        if self.client == client
            && self.input_hash == hash_receipt_text(input)
            && self.original_input_hash == hash_receipt_text(original_input)
        {
            Ok(true)
        } else {
            Err("ACP turn id was already accepted with different input".into())
        }
    }
}

#[derive(Debug, Clone)]
pub struct AcpExecutionSnapshot {
    pub running: bool,
    pub cancelling: bool,
    pub projection: AcpEventProjectionSnapshot,
}

struct Execution {
    storage: Option<std::path::PathBuf>,
    transcript: Option<DialogTurnData>,
    awaiting_history: bool,
    prompt_submitted: bool,
    steering_target: Option<String>,
    turn_id: String,
    running: bool,
    cancelling: bool,
    // Wakes a prompt that is still waiting for its session before submission.
    pending_cancel: tokio::sync::watch::Sender<bool>,
    // Keep admission receipts for the lifetime of the ACP session, like its
    // remote session handle. Explicit session release drops both. A frontend
    // reload/retry must not submit an accepted prompt a second time.
    receipts: HashMap<String, SubmissionReceipt>,
}

impl Execution {
    fn idle() -> Self {
        Self {
            storage: None,
            transcript: None,
            awaiting_history: false,
            prompt_submitted: false,
            steering_target: None,
            turn_id: String::new(),
            running: false,
            cancelling: false,
            pending_cancel: tokio::sync::watch::channel(false).0,
            receipts: HashMap::new(),
        }
    }
}

struct State {
    journal: Option<Arc<dyn AcpProjectionJournal>>,
    sessions: HashMap<String, Execution>,
}

pub(super) struct AcpExecutions(Mutex<State>);

impl Default for AcpExecutions {
    fn default() -> Self {
        Self(Mutex::new(State {
            journal: None,
            sessions: HashMap::new(),
        }))
    }
}

impl AcpExecutions {
    pub(super) fn configure_journal(
        &self,
        journal: Arc<dyn AcpProjectionJournal>,
    ) -> Result<(), String> {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if !state.sessions.is_empty() {
            return Err("Cannot replace the ACP journal after prompt admission".into());
        }
        state.journal = Some(journal);
        Ok(())
    }

    pub(super) fn already_admitted(
        &self,
        session: &str,
        turn: &str,
        client: &str,
        input: &str,
        original_input: &str,
    ) -> Result<bool, String> {
        if session.trim().is_empty() || turn.trim().is_empty() || client.trim().is_empty() {
            return Err("ACP session, turn and client ids are required".into());
        }
        let state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        state
            .sessions
            .get(session)
            .and_then(|e| e.receipts.get(turn))
            .map_or(Ok(false), |receipt| {
                receipt.matches(client, input, original_input)
            })
    }

    /// `None` is an identical, already accepted request, not a new prompt.
    pub(super) fn admit(
        &self,
        session: &str,
        turn: &str,
        client: &str,
        input: &str,
        original_input: &str,
        transcript: Option<(DialogTurnData, bool, std::path::PathBuf)>,
    ) -> Result<Option<Value>, String> {
        let fingerprint = SubmissionReceipt::new(client, input, original_input);
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let journal = state
            .journal
            .clone()
            .ok_or("ACP execution projection is unavailable")?;
        let execution = state
            .sessions
            .entry(session.into())
            .or_insert_with(Execution::idle);
        if let Some(accepted) = execution.receipts.get(turn) {
            return accepted
                .matches(client, input, original_input)
                .map(|_| None);
        }
        if execution.running {
            return Err("ACP session is still executing its previous turn".into());
        }
        let (transcript, pending, storage) = match transcript {
            Some((data, pending, path)) => (Some(data), pending, Some(path)),
            None => (None, false, None),
        };
        execution.awaiting_history = pending;
        execution.storage = storage;
        let turn_index = transcript
            .as_ref()
            .filter(|_| !execution.awaiting_history)
            .map(|data| data.turn_index);
        let metadata = transcript.as_ref().map(|data| {
            let mut fields = data
                .user_message
                .metadata
                .clone()
                .unwrap_or_else(|| json!({}));
            if let Some(object) = fields.as_object_mut() {
                // Only ACP's persisted transcript needs the expanded wire text.
                object.remove(super::transcript::PROMPT_TEXT_KEY);
                object.insert("acpRuntimeOwnsHistory".into(), true.into());
                object.insert("acpClientId".into(), client.into());
            }
            fields
        });
        execution.transcript = transcript;
        execution.prompt_submitted = false;
        execution.steering_target = None;
        execution.turn_id = turn.into();
        execution.running = true;
        execution.cancelling = false;
        execution.pending_cancel = tokio::sync::watch::channel(false).0;
        execution.receipts.insert(turn.into(), fingerprint);
        let event = AgenticEvent::DialogTurnStarted {
            session_id: session.into(),
            turn_id: turn.into(),
            turn_index: turn_index.unwrap_or(0),
            user_input: input.into(),
            original_user_input: Some(original_input.into()),
            user_message_metadata: metadata,
            session_binding: None,
        };
        let cursor = journal.record(&event).expect("start has a journal cursor");
        let mut projected = openbitfun_events::project_agentic_frontend_event(event)
            .expect("start has a frontend projection")
            .payload;
        projected["turnIndex"] = serde_json::json!(turn_index);
        projected["agentType"] = format!("acp:{client}").into();
        attach_cursor(&mut projected, cursor);
        Ok(Some(projected))
    }

    pub(super) fn cancel(
        &self,
        session: &str,
        client: &str,
        expected_turn: Option<&str>,
        send: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(execution) = state.sessions.get_mut(session) {
            if expected_turn.is_some_and(|turn| turn != execution.turn_id) {
                return Err("ACP cancellation belongs to a retired turn".into());
            }
            if !execution.running {
                return Ok(());
            }
            if execution.receipts[&execution.turn_id].client != client {
                return Err("ACP cancellation belongs to a different agent".into());
            }
            send()?;
            // Notification acceptance is not execution completion.
            execution.cancelling = true;
            Ok(())
        } else if expected_turn.is_some() {
            Err("ACP execution state is unavailable".into())
        } else {
            send()
        }
    }

    /// An accepted turn can still be waiting for its agent or its saved session.
    pub(super) fn cancel_pending(
        &self,
        session: &str,
        client: Option<&str>,
        expected_turn: Option<&str>,
    ) -> bool {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(execution) = state.sessions.get_mut(session) {
            if execution.running
                && !execution.prompt_submitted
                && client.is_none_or(|id| id == execution.receipts[&execution.turn_id].client)
                && expected_turn.is_none_or(|id| id == execution.turn_id)
            {
                execution.cancelling = true;
                execution.pending_cancel.send_replace(true);
                return true;
            }
        }
        false
    }

    /// Subscribe only while this exact turn still owns an unsent prompt.
    pub(super) fn pending_cancellation(
        &self,
        session: &str,
        turn: &str,
        client: &str,
    ) -> Option<tokio::sync::watch::Receiver<bool>> {
        let state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let execution = state.sessions.get(session)?;
        (execution.turn_id == turn
            && execution.running
            && !execution.prompt_submitted
            && execution.receipts[turn].client == client)
            .then(|| execution.pending_cancel.subscribe())
    }

    /// Like turn IDs, agent identity is fixed at admission, even while a view
    /// previews the next agent's configuration.
    pub(super) fn running_turn(&self, session: &str) -> Option<(String, String)> {
        let state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let execution = state.sessions.get(session).filter(|e| e.running)?;
        Some((
            execution.receipts[&execution.turn_id].client.clone(),
            execution.turn_id.clone(),
        ))
    }

    pub(super) fn set_steering_target(&self, session: &str, turn: &str, remote: &str) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(e) = state
            .sessions
            .get_mut(session)
            .filter(|e| e.running && e.turn_id == turn)
        {
            e.steering_target = Some(remote.into());
        }
    }

    pub(super) fn steering_target(&self, session: &str, turn: &str) -> Result<String, String> {
        let state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let e = state
            .sessions
            .get(session)
            .filter(|e| e.running && e.turn_id == turn && !e.cancelling)
            .ok_or("The ACP turn is stopping or has already ended.")?;
        e.steering_target.clone().ok_or_else(|| {
            "The ACP agent is still starting. Wait for it to begin before steering.".into()
        })
    }

    pub(super) fn restore_receipts(
        &self,
        session: &str,
        receipts: HashMap<String, SubmissionReceipt>,
    ) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if !receipts.is_empty() {
            state
                .sessions
                .entry(session.into())
                .or_insert_with(Execution::idle)
                .receipts
                .extend(receipts);
        }
    }

    pub(super) fn prior_steer(&self, session: &str, id: &str) -> Option<String> {
        let state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        state
            .sessions
            .get(session)?
            .receipts
            .get(id)?
            .steered_turn
            .clone()
    }

    pub(super) fn record_steer(
        &self,
        session: &str,
        turn: &str,
        id: &str,
        content: &str,
        display: &str,
    ) -> Result<
        (
            openbitfun_events::AgenticFrontendEvent,
            Option<SteeringCheckpoint>,
        ),
        String,
    > {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let journal = state
            .journal
            .clone()
            .ok_or("ACP execution journal unavailable")?;
        let e = state
            .sessions
            .get_mut(session)
            .filter(|e| e.running && e.turn_id == turn)
            .ok_or("The steered ACP turn has been released.")?;
        let mut receipt = SubmissionReceipt::new(&e.receipts[turn].client, content, display);
        receipt.steered_turn = Some(turn.into());
        e.receipts.insert(id.into(), receipt);
        let event = AgenticEvent::UserSteeringInjected {
            session_id: session.into(),
            turn_id: turn.into(),
            steering_id: id.into(),
            round_index: e
                .transcript
                .as_ref()
                .and_then(|d| d.model_rounds.last())
                .map_or(0, |r| r.round_index),
            content: content.into(),
            display_content: display.into(),
        };
        let cursor = journal.record(&event);
        if let Some(data) = e.transcript.as_mut() {
            super::transcript::apply_event(data, &event, super::transcript::now_ms());
        }
        let mut projected = openbitfun_events::project_agentic_frontend_event(event)
            .ok_or("Missing steering projection")?;
        if let Some(cursor) = cursor {
            attach_cursor(&mut projected.payload, cursor);
        }
        // Snapshot both fingerprints before releasing the table. The displayed
        // transcript now includes the follow-up and cannot validate the parent.
        let checkpoint = e.storage.as_ref().map(|path| SteeringCheckpoint {
            path: path.clone(),
            receipts: [
                (turn.into(), e.receipts[turn].clone()),
                (id.into(), e.receipts[id].clone()),
            ],
        });
        Ok((projected, checkpoint))
    }

    pub(super) fn is_cancelling(&self, session: &str) -> bool {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .sessions
            .get(session)
            .is_some_and(|execution| execution.cancelling)
    }

    /// Record before publishing, under the same lock as execution facts.
    /// The live envelope and recovery snapshot therefore describe one order.
    pub(super) fn record(&self, name: &str, payload: &mut Value) -> Result<(), String> {
        let Some(event) = projected_event(name, payload)? else {
            return Ok(());
        };
        let session = event.session_id().ok_or("ACP event has no session")?;
        let turn = payload["turnId"].as_str().ok_or("ACP event has no turn")?;
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let execution = state
            .sessions
            .get(session)
            .ok_or("ACP turn was not admitted")?;
        if execution.turn_id != turn || !execution.running {
            return Err("ACP event belongs to a retired turn".into());
        }
        if let Some(cursor) = state
            .journal
            .as_ref()
            .ok_or("ACP execution projection is unavailable")?
            .record(&event)
        {
            attach_cursor(payload, cursor);
        }
        let execution = state.sessions.get_mut(session).expect("checked execution");
        if let Some(data) = execution.transcript.as_mut() {
            super::transcript::apply_event(data, &event, super::transcript::now_ms());
            if !execution.prompt_submitted
                && matches!(
                    event,
                    AgenticEvent::DialogTurnCancelled { .. }
                        | AgenticEvent::DialogTurnFailed { .. }
                )
            {
                data.finish_reason = Some(super::session_persistence::UNSENT_FINISH_REASON.into());
            }
        } else if matches!(
            event,
            AgenticEvent::DialogTurnCompleted { .. }
                | AgenticEvent::DialogTurnCancelled { .. }
                | AgenticEvent::DialogTurnFailed { .. }
        ) {
            execution.running = false;
            execution.cancelling = false;
        }
        Ok(())
    }

    pub(super) fn journal(&self) -> Result<Arc<dyn AcpProjectionJournal>, String> {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .journal
            .clone()
            .ok_or_else(|| "ACP execution journal unavailable".into())
    }

    pub(super) fn has_session(&self, session: &str) -> bool {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .sessions
            .contains_key(session)
    }

    pub(super) fn is_running(&self, session: &str) -> bool {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .sessions
            .get(session)
            .is_some_and(|x| x.running)
    }

    /// Queue the wire request before cancellation can switch to the remote handle.
    /// `admitted` is the turn this request was accepted for. A request whose turn
    /// was released or replaced while its agent started is never sent.
    pub(super) fn submit_prompt<T>(
        &self,
        session: &str,
        admitted: Option<&str>,
        send: impl FnOnce(Option<String>, Option<&str>) -> T,
    ) -> Option<T> {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let execution = state.sessions.get_mut(session).filter(|e| e.running);
        if let Some(turn) = admitted {
            if execution
                .as_ref()
                .is_none_or(|e| e.turn_id != turn || e.prompt_submitted)
            {
                return None;
            }
        }
        if let Some(execution) = execution {
            if execution.cancelling {
                return None;
            }
            execution.prompt_submitted = true;
            let message_id = execution
                .transcript
                .as_ref()
                .map(|data| data.user_message.id.clone());
            // Only the execution host expands the selected excerpts. The
            // controller sends the current input and a list of turn IDs.
            let handoff = execution
                .transcript
                .as_ref()
                .filter(|turn| {
                    turn.user_message
                        .metadata
                        .as_ref()
                        .is_some_and(|v| v.get("acpHandoff").is_some())
                })
                .map(super::transcript::prompt_text);
            return Some(send(message_id, handoff));
        }
        Some(send(None, None))
    }

    pub(super) fn completed_transcript(&self, session: &str) -> Option<(DialogTurnData, bool)> {
        let state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let execution = state.sessions.get(session)?;
        let data = execution.transcript.as_ref()?;
        (data.status != openbitfun_core::service::session::TurnStatus::InProgress)
            .then(|| (data.clone(), execution.awaiting_history))
    }

    pub(super) fn pending_turn(&self, session: &str) -> Option<DialogTurnData> {
        let state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let execution = state.sessions.get(session)?;
        execution
            .transcript
            .as_ref()
            .filter(|_| execution.awaiting_history)
            .cloned()
    }

    pub(super) fn placed_pending_turn(&self, session: &str, index: usize) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(execution) = state.sessions.get_mut(session) {
            if let Some(data) = execution.transcript.as_mut() {
                data.turn_index = index;
            }
            execution.awaiting_history = false;
        }
    }

    pub(super) fn finish_turn(&self, session: &str, checkpoint_saved: bool) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(execution) = state.sessions.get_mut(session) {
            execution.running = false;
            execution.cancelling = false;
            if checkpoint_saved {
                execution.transcript = None;
            }
        }
        if checkpoint_saved {
            if let Some(journal) = &state.journal {
                journal.checkpoint_saved(session);
            }
        }
    }

    pub(super) fn running_turn_id(&self, session: &str) -> Option<String> {
        let state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let execution = state.sessions.get(session)?;
        execution.running.then(|| execution.turn_id.clone())
    }

    pub(super) fn snapshot(&self, session: &str) -> Option<AcpExecutionSnapshot> {
        let state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let execution = state.sessions.get(session)?;
        let mut projection = state.journal.as_ref()?.snapshot(session);
        if execution.running
            && projection.events.last().is_some_and(|event| {
                matches!(
                    event,
                    AgenticEvent::DialogTurnCompleted { .. }
                        | AgenticEvent::DialogTurnFailed { .. }
                        | AgenticEvent::DialogTurnCancelled { .. }
                )
            })
        {
            projection.events.pop();
            projection.cursor = projection.cursor.saturating_sub(1);
        }
        Some(AcpExecutionSnapshot {
            running: execution.running,
            cancelling: execution.cancelling,
            projection,
        })
    }

    pub(super) fn release(&self, session: &str) {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .sessions
            .remove(session);
    }
}

// ACP's existing frontend projection is preserved for live consumers. Translate
// its portable lifecycle/content facts into the existing journal contract; no
// Tauri, window, transport or filesystem dependency enters this owner.
fn projected_event(name: &str, payload: &Value) -> Result<Option<AgenticEvent>, String> {
    let (kind, defaults) = match name {
        "agentic://dialog-turn-started" => (
            "DialogTurnStarted",
            json!({"turn_index":0,"user_message_metadata":null}),
        ),
        "agentic://model-round-started" => (
            "ModelRoundStarted",
            json!({"model_config_id":"","effective_model_name":""}),
        ),
        "agentic://model-round-completed" => (
            "ModelRoundCompleted",
            json!({"model_config_id":"","effective_model_name":""}),
        ),
        "agentic://text-chunk" if payload["contentType"] == "thinking" => (
            "ThinkingChunk",
            json!({"content":payload["text"],"is_end":payload["isThinkingEnd"].as_bool().unwrap_or(false)}),
        ),
        "agentic://text-chunk" => ("TextChunk", json!({})),
        "agentic://tool-event" => ("ToolEvent", json!({})),
        "agentic://dialog-turn-completed" => (
            "DialogTurnCompleted",
            json!({"total_rounds":0,"total_tools":0,"duration_ms":0}),
        ),
        "agentic://dialog-turn-cancelled" => ("DialogTurnCancelled", json!({})),
        "agentic://dialog-turn-failed" => ("DialogTurnFailed", json!({})),
        _ => return Ok(None),
    };
    let mut event = defaults;
    event["type"] = kind.into();
    for (source, target) in [
        ("sessionId", "session_id"),
        ("turnId", "turn_id"),
        ("roundId", "round_id"),
        ("roundIndex", "round_index"),
        ("userInput", "user_input"),
        ("originalUserInput", "original_user_input"),
        ("hasToolCalls", "has_tool_calls"),
        ("toolEvent", "tool_event"),
        ("text", "text"),
        ("error", "error"),
        ("errorCategory", "error_category"),
        ("errorDetail", "error_detail"),
    ] {
        if let Some(value) = payload.get(source) {
            event[target] = value.clone();
        }
    }
    serde_json::from_value(event)
        .map(Some)
        .map_err(|e| format!("Invalid ACP projection: {e}"))
}

#[cfg(test)]
pub(in crate::client) mod tests {
    use super::*;
    #[derive(Default)]
    pub(in crate::client) struct Journal {
        events: Mutex<Vec<AgenticEvent>>,
        pending: Mutex<Vec<AgenticEvent>>,
    }
    impl AcpProjectionJournal for Journal {
        fn pending_checkpoint(&self, _: &str) -> Vec<AgenticEvent> {
            self.pending.lock().unwrap().clone()
        }
        fn checkpoint_saved(&self, _: &str) {
            self.pending.lock().unwrap().clear();
        }
        fn record(&self, event: &AgenticEvent) -> Option<AcpEventCursor> {
            self.pending.lock().unwrap().push(event.clone());
            let mut events = self.events.lock().unwrap();
            events.push(event.clone());
            Some(AcpEventCursor {
                stream_id: "host".into(),
                cursor: events.len() as u64,
            })
        }
        fn snapshot(&self, session: &str) -> AcpEventProjectionSnapshot {
            let events = self.events.lock().unwrap().clone();
            AcpEventProjectionSnapshot {
                session_id: session.into(),
                stream_id: "host".into(),
                cursor: events.len() as u64,
                active_turn_id: events.iter().rev().find_map(|e| {
                    if let AgenticEvent::DialogTurnStarted { turn_id, .. } = e {
                        Some(turn_id.clone())
                    } else {
                        None
                    }
                }),
                events,
            }
        }
    }
    fn store() -> AcpExecutions {
        let store = AcpExecutions::default();
        store
            .configure_journal(Arc::new(Journal::default()))
            .unwrap();
        store
    }
    fn emit(store: &AcpExecutions, name: &str, extra: Value) -> Value {
        let mut payload = json!({"sessionId":"s","turnId":"t"});
        payload
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        store.record(name, &mut payload).unwrap();
        payload
    }

    #[test]
    fn admission_is_idempotent_and_does_not_replace_running_or_cancelling_work() {
        let store = store();
        assert!(store
            .admit("s", "t", "client", "hello", "hello", None)
            .unwrap()
            .is_some());
        assert_eq!(
            store.admit("s", "t", "client", "hello", "hello", None),
            Ok(None)
        );
        assert!(store
            .admit("s", "t", "client", "different", "different", None)
            .is_err());
        assert!(!store.cancel_pending("s", Some("other"), Some("t")));
        assert!(store.pending_cancellation("s", "t", "other").is_none());
        assert!(store
            .cancel("s", "other", Some("t"), || panic!("wrong agent"))
            .is_err());
        store.cancel("s", "client", Some("t"), || Ok(())).unwrap();
        assert!(store.snapshot("s").unwrap().running);
        assert!(store
            .admit("s", "next", "client", "next", "next", None)
            .is_err());
        emit(&store, "agentic://dialog-turn-cancelled", json!({}));
        assert!(!store.snapshot("s").unwrap().running);
        assert!(store
            .admit("s", "next", "client", "next", "next", None)
            .unwrap()
            .is_some());
        let mut sent = false;
        assert!(store
            .cancel("s", "client", Some("t"), || {
                sent = true;
                Ok(())
            })
            .is_err());
        assert!(!sent);
        assert!(store
            .record(
                "agentic://dialog-turn-failed",
                &mut json!({"sessionId":"s","turnId":"t","error":"late"})
            )
            .is_err());
        assert!(store.snapshot("s").unwrap().running);

        // A delayed worker reaches the send boundary after another turn takes over.
        assert!(store
            .submit_prompt("s", Some("t"), |_, _| panic!("retired prompt sent"))
            .is_none());
        assert!(store.submit_prompt("s", Some("next"), |_, _| ()).is_some());

        let mut failed = json!({
            "sessionId": "s", "turnId": "next", "error": "Stop was not confirmed",
            "errorCategory": "unknown",
            "errorDetail": {"category": "unknown", "recoveryConstraint": "acp_stop_unconfirmed", "retryable": false}
        });
        store
            .record("agentic://dialog-turn-failed", &mut failed)
            .unwrap();
        let snapshot = store.snapshot("s").unwrap();
        assert!(!snapshot.running);
        let replay = serde_json::to_value(snapshot.projection.events.last().unwrap()).unwrap();
        assert_eq!(replay["error_category"], failed["errorCategory"]);
        assert_eq!(replay["error_detail"], failed["errorDetail"]);
        store.release("s");
        assert!(store
            .submit_prompt("s", Some("next"), |_, _| panic!("released prompt sent"))
            .is_none());
    }

    #[test]
    fn reload_snapshot_has_start_text_and_terminal_with_the_same_live_cursors() {
        let store = store();
        store
            .admit("s", "t", "client", "hello", "hello", None)
            .unwrap();
        emit(
            &store,
            "agentic://model-round-started",
            json!({"roundId":"r","roundIndex":0}),
        );
        for text in ["one", "two"] {
            emit(
                &store,
                "agentic://text-chunk",
                json!({"roundId":"r","text":text}),
            );
        }
        let active = store.snapshot("s").unwrap();
        assert!(active.running);
        assert_eq!(active.projection.cursor, 4);
        assert!(active
            .projection
            .events
            .iter()
            .any(|e| matches!(e,AgenticEvent::TextChunk{text,..} if text=="two")));
        let live = emit(&store, "agentic://dialog-turn-completed", json!({}));
        let terminal = store.snapshot("s").unwrap();
        assert!(!terminal.running);
        assert_eq!(
            terminal.projection.cursor,
            live["__openbitfunRuntimeEventCursor"].as_u64().unwrap()
        );
        assert!(matches!(
            terminal.projection.events.last(),
            Some(AgenticEvent::DialogTurnCompleted { .. })
        ));
        assert_eq!(
            store.admit("s", "t", "client", "hello", "hello", None),
            Ok(None)
        );
    }
}

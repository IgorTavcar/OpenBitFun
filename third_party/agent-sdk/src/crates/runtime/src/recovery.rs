//! Shared write-ahead evidence for a serial tool batch. The session writer
//! lease spans every transition, including a caller-supplied reconciliation.
use crate::engine::message::{
    snapshot::sanitize_message_for_persistence, Message, MessageContent, MessageRole, ToolCall,
    ToolResult,
};
use crate::local::json_store::JsonFileStore;
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};
use tokio::sync::Mutex;

use crate::engine::dialog_turn::TurnTokenUsage;
pub use obf_agent_core::ports::{InterruptedCall, ToolRecovery};
#[derive(Debug, Serialize, Deserialize)]
pub struct RoundRecord {
    version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    output_schema: Option<Value>,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub(crate) max_output_retries: u32,
    #[serde(default)]
    pub usage: Option<TurnTokenUsage>,
    pub session_id: String,
    pub turn_id: String,
    pub round_id: String,
    pub calls: Vec<ToolCall>,
    results: Vec<Message>,
    dispatching: Option<String>,
}

fn is_zero(value: &u32) -> bool {
    *value == 0
}

impl RoundRecord {
    pub fn new(
        session: &str,
        turn: &str,
        round: &str,
        calls: &[ToolCall],
        usage: Option<TurnTokenUsage>,
    ) -> Self {
        Self {
            version: 1,
            output_schema: None,
            max_output_retries: 0,
            usage,
            session_id: session.into(),
            turn_id: turn.into(),
            round_id: round.into(),
            calls: calls.to_vec(),
            results: Vec::new(),
            dispatching: None,
        }
    }

    pub fn with_output_schema(mut self, schema: Option<&Value>, max_output_retries: u32) -> Self {
        if let Some(schema) = schema {
            self.max_output_retries = max_output_retries;
            self.version = 2;
            self.output_schema = Some(schema.clone());
        }
        self
    }

    pub fn output_schema(&self) -> Option<&Value> {
        self.output_schema.as_ref()
    }

    pub fn max_output_retries(&self) -> u32 {
        self.max_output_retries
    }

    pub async fn load(path: &Path) -> Result<Option<Self>> {
        let Some(record) = JsonFileStore.read_optional::<Self>(path).await? else {
            return Ok(None);
        };
        ensure!(
            match (record.version, &record.output_schema) {
                (1, None) => record.max_output_retries == 0,
                (2, Some(schema)) => schema.is_object() || schema.is_boolean(),
                _ => false,
            },
            "unsupported tool recovery version or output contract"
        );
        let mut ids = std::collections::HashSet::new();
        ensure!(
            !record.calls.is_empty()
                && record
                    .calls
                    .iter()
                    .all(|c| c.is_valid() && ids.insert(&c.tool_id)),
            "invalid recovery call identities"
        );
        ensure!(
            record.results.len() <= record.calls.len(),
            "invalid recovery result count"
        );
        for (result, call) in record.results.iter().zip(&record.calls) {
            ensure!(
                result.role == MessageRole::Tool
                    && result.metadata.turn_id.as_ref() == Some(&record.turn_id)
                    && result.metadata.round_id.as_ref() == Some(&record.round_id)
                    && matches!(&result.content, MessageContent::ToolResult{tool_id,tool_name,..} if *tool_id == call.tool_id && *tool_name == call.tool_name),
                "invalid recovery result identity"
            );
        }
        if let Some(id) = &record.dispatching {
            ensure!(
                record
                    .calls
                    .get(record.results.len())
                    .is_some_and(|c| &c.tool_id == id),
                "invalid recovery dispatch identity"
            );
        }
        Ok(Some(record))
    }

    /// Locate the exact assistant instruction. An older batch or an incompatible
    /// snapshot must never authorize executing an invocation.
    pub fn checkpointed_results(&self, messages: &[Message]) -> Result<usize> {
        let index = messages
            .iter()
            .rposition(|m| m.role == MessageRole::Assistant)
            .context("missing tool recovery context")?;
        let assistant = &messages[index];
        ensure!(
            assistant.metadata.turn_id.as_ref() == Some(&self.turn_id)
                && assistant.metadata.round_id.as_ref() == Some(&self.round_id),
            "tool recovery context has advanced or does not match"
        );
        let MessageContent::Mixed { tool_calls, .. } = &assistant.content else {
            anyhow::bail!("missing tool calls in recovery context")
        };
        ensure!(
            tool_calls.len() == self.calls.len()
                && tool_calls
                    .iter()
                    .zip(&self.calls)
                    .all(|(a, b)| a.tool_id == b.tool_id
                        && a.tool_name == b.tool_name
                        && a.arguments == b.arguments),
            "tool recovery arguments do not match"
        );
        let mut saved = 0;
        for message in &messages[index + 1..] {
            ensure!(
                message.metadata.turn_id.as_ref() == Some(&self.turn_id),
                "unexpected turn in recovery context"
            );
            if message.metadata.internal_reminder_kind.is_some() {
                continue;
            }
            let expected = self
                .results
                .get(saved)
                .context("unrecognized message after interrupted batch")?;
            ensure!(
                message.id == expected.id
                    && message.role == MessageRole::Tool
                    && message.metadata.round_id == expected.metadata.round_id
                    && serde_json::to_value(&message.content)?
                        == serde_json::to_value(&expected.content)?,
                "checkpoint disagrees with tool recovery result"
            );
            saved += 1;
        }
        Ok(saved)
    }

    fn identity(&self, call: &ToolCall) -> InterruptedCall {
        InterruptedCall {
            session_id: self.session_id.clone(),
            turn_id: self.turn_id.clone(),
            round_id: self.round_id.clone(),
            tool_call_id: call.tool_id.clone(),
            tool_name: call.tool_name.clone(),
            arguments: call.arguments.clone(),
        }
    }

    pub fn status(&self) -> ToolRecovery {
        let mut pending = self.calls[self.results.len()..]
            .iter()
            .map(|c| self.identity(c));
        let reconciliation_required = self.dispatching.as_ref().and_then(|_| pending.next());
        ToolRecovery {
            session_id: self.session_id.clone(),
            turn_id: self.turn_id.clone(),
            round_id: self.round_id.clone(),
            reconciliation_required,
            awaiting_approval: pending.collect(),
        }
    }

    pub async fn reconcile(
        &mut self,
        path: &Path,
        call: &InterruptedCall,
        result: Value,
        is_error: bool,
    ) -> Result<()> {
        let text = serde_json::to_string(&result)?;
        let message = Message::tool_result(ToolResult {
            tool_id: call.tool_call_id.clone(),
            tool_name: call.tool_name.clone(),
            effective_tool_name: None,
            result,
            result_for_assistant: Some(text),
            is_error,
            duration_ms: None,
            image_attachments: None,
        })
        .with_turn_id(self.turn_id.clone())
        .with_round_id(self.round_id.clone());
        let message = sanitize_message_for_persistence(&message).into_owned();
        if let Some(index) = self.calls.iter().position(|c| self.identity(c) == *call) {
            if let Some(previous) = self.results.get(index) {
                ensure!(
                    serde_json::to_value(&previous.content)?
                        == serde_json::to_value(&message.content)?,
                    "conflicting tool result"
                );
                return Ok(());
            }
        }
        ensure!(
            self.status().reconciliation_required.as_ref() == Some(call),
            "reconciliation does not match the outstanding invocation"
        );
        self.results.push(message);
        self.dispatching = None;
        JsonFileStore.write_atomic_strict(path, self).await?;
        Ok(())
    }
}

#[derive(Debug)]
pub struct BatchJournal {
    path: PathBuf,
    state: Mutex<RoundRecord>,
    failed: AtomicBool,
}

impl BatchJournal {
    pub fn new(path: PathBuf, record: RoundRecord) -> Self {
        Self {
            path,
            state: Mutex::new(record),
            failed: AtomicBool::new(false),
        }
    }

    async fn save(&self, record: &RoundRecord) -> Result<()> {
        if let Err(error) = JsonFileStore.write_atomic_strict(&self.path, record).await {
            self.failed.store(true, Ordering::Release);
            return Err(error.into());
        }
        Ok(())
    }

    pub fn failed(&self) -> bool {
        self.failed.load(Ordering::Acquire)
    }

    pub async fn begin(&self) -> Result<Vec<Message>> {
        let record = self.state.lock().await;
        ensure!(
            record.dispatching.is_none(),
            "tool outcome requires reconciliation"
        );
        self.save(&record).await?;
        Ok(record.results.clone())
    }

    pub async fn dispatch(&self, id: &str) -> Result<()> {
        let mut record = self.state.lock().await;
        ensure!(
            record.dispatching.is_none()
                && record
                    .calls
                    .get(record.results.len())
                    .is_some_and(|c| c.tool_id == id),
            "out of order tool dispatch"
        );
        record.dispatching = Some(id.into());
        self.save(&record).await
    }

    pub async fn finish(&self, message: &Message) -> Result<()> {
        ensure!(!self.failed(), "tool recovery checkpoint failed");
        let mut record = self.state.lock().await;
        record
            .results
            .push(sanitize_message_for_persistence(message).into_owned());
        record.dispatching = None;
        self.save(&record).await
    }

    pub async fn unsettled(&self) -> bool {
        self.failed() || self.state.lock().await.dispatching.is_some()
    }
}

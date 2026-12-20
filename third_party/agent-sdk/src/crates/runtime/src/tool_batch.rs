//! Execute a batch of model-requested tools through the shared permission mailbox.
use crate::engine::{
    message::{Message, MessageContent, ToolCall, ToolResult},
    permission::{PermissionRequestManager, PermissionWaitOutcome},
};
use crate::{
    pipeline::{
        execution::{execute_segments, ToolAdmission, ToolBatchOperations},
        SubagentBatchExecutionPolicy,
    },
    read_file::{
        build_read_file_presentation, read_file_from_reader, DEFAULT_READ_MAX_LINES,
        DEFAULT_READ_MAX_TOTAL_CHARS,
    },
};
use crate::{
    recovery::BatchJournal, turn_handle::TurnPublisher, Tool, ToolContext, ToolInvocation,
    ToolOutcome,
};
use anyhow::{anyhow, bail, ensure, Context, Result};
use obf_agent_core::ports::{
    PermissionReply, PermissionRequest, PermissionRequestSource, PermissionRequestSourceKind,
};
use obf_agent_core::types::ToolDefinition;
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::Path, sync::Arc};
use tokio_util::sync::CancellationToken;

pub(crate) fn read_definition() -> ToolDefinition {
    ToolDefinition {
        name: "Read".into(),
        description: "Read lines from a text file in the bound workspace.".into(),
        parameters: json!({
            "type": "object",
            "required": ["file_path"],
            "properties": {
                "file_path": { "type": "string" },
                "offset": { "type": "integer", "minimum": 1 },
                "limit": { "type": "integer", "minimum": 1 }
            },
            "additionalProperties": false
        }),
    }
}

pub(crate) struct ToolBatch<'a> {
    pub observer: Option<&'a Arc<TurnPublisher>>,
    pub journal: &'a BatchJournal,
    pub tools: &'a BTreeMap<String, Tool>,
    pub calls: &'a [ToolCall],
    pub reader: &'a crate::local::workspace_reader::WorkspaceReader,
    pub workspace: &'a Path,
    pub project: &'a str,
    pub agent_id: &'a str,
    pub session: &'a str,
    pub turn: &'a str,
    pub round: &'a str,
    pub permissions: &'a PermissionRequestManager,
    pub cancel: &'a CancellationToken,
}

#[derive(Debug)]
struct Rejected(String);
impl std::fmt::Display for Rejected {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for Rejected {}

impl ToolBatch<'_> {
    fn invocation(&self, call: &ToolCall) -> ToolInvocation {
        ToolInvocation {
            round_id: self.round.to_owned(),
            tool_call_id: call.tool_id.clone(),
            tool_name: call.tool_name.clone(),
        }
    }

    async fn dispatch(&self, call: &ToolCall) -> Result<()> {
        self.journal.dispatch(&call.tool_id).await?;
        if let Some(observer) = self.observer {
            observer.start(self.invocation(call));
        }
        Ok(())
    }

    fn finished(&self, id: &str, outcome: ToolOutcome) {
        if let Some(observer) = self.observer {
            if let Ok((_, call)) = self.find_call(id) {
                observer.finish(self.invocation(call), outcome);
            }
        }
    }

    pub(crate) async fn execute(&self) -> Result<Vec<Message>> {
        let ids: Vec<_> = self.calls.iter().map(|c| c.tool_id.clone()).collect();
        let mut seen = std::collections::HashSet::new();
        ensure!(
            ids.iter().all(|id| !id.is_empty() && seen.insert(id)),
            "duplicate or missing tool call ID"
        );
        let mut results = self.journal.begin().await?;
        if let Some(observer) = self.observer {
            for (call, result) in self.calls.iter().zip(&results) {
                if let MessageContent::ToolResult { is_error, .. } = &result.content {
                    observer.finish(
                        self.invocation(call),
                        ToolOutcome::Recorded {
                            is_error: *is_error,
                        },
                    );
                }
            }
        }
        let ids = &ids[results.len()..];
        results.extend(
            execute_segments(
                self,
                ids,
                vec![ids.to_vec()],
                false,
                0,
                SubagentBatchExecutionPolicy::Serial,
                || self.cancel.is_cancelled(),
            )
            .await?,
        );
        ensure!(
            !self.journal.unsettled().await,
            "tool dispatch outcome is unknown; reopen the session for recovery"
        );
        Ok(results)
    }

    async fn invoke(&self, id: String) -> Result<Message> {
        let (order, c) = self.find_call(&id)?;
        if c.tool_name == "Read" {
            return self.read(order, c).await;
        }
        ensure!(c.is_valid(), "invalid tool call");
        let tool = self
            .tools
            .get(&c.tool_name)
            .with_context(|| format!("unknown tool: {}", c.tool_name))?;
        let invoke = (tool.prepare)(c.arguments.clone())?;
        let metadata = serde_json::Map::from_iter([("arguments".into(), c.arguments.clone())]);
        self.approve(order, c, &c.tool_name, Vec::new(), metadata)
            .await?;
        let context = ToolContext {
            workspace: self.workspace.to_owned(),
            session_id: self.session.into(),
            turn_id: self.turn.into(),
            round_id: self.round.into(),
            tool_call_id: id.clone(),
            cancellation: self.cancel.child_token(),
            progress: self
                .observer
                .map(|o| (Arc::downgrade(o), self.invocation(c))),
        };
        self.dispatch(c).await?;
        let result = tokio::select! {
            biased;
            _ = self.cancel.cancelled() => bail!("turn cancelled"),
            result = invoke(context) => result?,
        };
        let text = serde_json::to_string(&result)?;
        Ok(self.result(&id, result, text, false))
    }

    fn find_call(&self, id: &str) -> Result<(usize, &ToolCall)> {
        self.calls
            .iter()
            .enumerate()
            .find(|(_, c)| c.tool_id == id)
            .context("unknown tool call")
    }

    fn result(&self, id: &str, value: Value, text: String, failed: bool) -> Message {
        let name = self
            .find_call(id)
            .map(|(_, c)| c.tool_name.clone())
            .unwrap_or_default();
        Message::tool_result(ToolResult {
            tool_id: id.into(),
            tool_name: name,
            effective_tool_name: None,
            result: value,
            result_for_assistant: Some(text),
            is_error: failed,
            duration_ms: None,
            image_attachments: None,
        })
        .with_turn_id(self.turn.to_owned())
        .with_round_id(self.round.to_owned())
    }

    async fn approve(
        &self,
        order: usize,
        call: &ToolCall,
        action: &str,
        resources: Vec<String>,
        display_metadata: serde_json::Map<String, Value>,
    ) -> Result<()> {
        let request_id = uuid::Uuid::new_v4().to_string();
        let req = PermissionRequest {
            request_id: request_id.clone(),
            round_id: self.round.into(),
            order: order.try_into()?,
            tool_call_id: Some(call.tool_id.clone()),
            project_path: Some(self.workspace.display().to_string()),
            project_id: self.project.into(),
            session_id: self.session.into(),
            agent_id: self.agent_id.into(),
            action: action.into(),
            resources,
            save_resources: Vec::new(),
            source: PermissionRequestSource {
                kind: PermissionRequestSourceKind::ToolCall,
                identity: call.tool_name.clone(),
            },
            delegation: None,
            display_metadata,
        };
        let observed = self.observer.map(|_| req.clone());
        let wait = self
            .permissions
            .register_batch_for_turn(vec![req], self.turn)
            .await?
            .pop()
            .context("missing approval receiver")?;
        if let (Some(observer), Some(request)) = (self.observer, observed) {
            observer.request(request);
        }
        let waiting = wait.wait();
        tokio::pin!(waiting);
        let outcome = tokio::select! { biased;
            _ = self.cancel.cancelled() => {
                self.permissions.cancel_request(&request_id, "turn cancelled").await?;
                waiting.await
            }
            result = &mut waiting => result,
        };
        if let Some(observer) = self.observer {
            observer.resolve(request_id, outcome.clone());
        }
        match outcome {
            PermissionWaitOutcome::Replied(PermissionReply::Once) => (),
            PermissionWaitOutcome::Replied(PermissionReply::Reject { feedback }) => {
                return Err(Rejected(format!(
                    "{} rejected: {}",
                    call.tool_name,
                    feedback.unwrap_or_default()
                ))
                .into());
            }
            PermissionWaitOutcome::Cancelled { reason } => {
                bail!("{} cancelled: {reason}", call.tool_name)
            }
            _ => bail!("unsupported approval for the local tool provider"),
        }
        ensure!(!self.cancel.is_cancelled(), "turn cancelled");
        Ok(())
    }

    async fn read(&self, order: usize, call: &ToolCall) -> Result<Message> {
        ensure!(
            call.is_valid() && call.tool_name == "Read",
            "unsupported or invalid tool: {}",
            call.tool_name
        );
        let args = call
            .arguments
            .as_object()
            .context("Read requires an object")?;
        ensure!(
            args.keys()
                .all(|k| matches!(k.as_str(), "file_path" | "offset" | "limit")),
            "unsupported Read argument"
        );
        let file = args
            .get("file_path")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .context("missing file_path")?;
        let number = |key: &str, default: usize| -> Result<usize> {
            match args.get(key) {
                None => Ok(default),
                Some(n) => n
                    .as_u64()
                    .and_then(|n| usize::try_from(n).ok())
                    .filter(|n| *n > 0)
                    .context("expected a positive line number"),
            }
        };
        let start = number("offset", 1)?;
        let limit = number("limit", DEFAULT_READ_MAX_LINES)?.min(DEFAULT_READ_MAX_LINES);
        self.approve(order, call, "read", vec![file.into()], Default::default())
            .await?;
        self.dispatch(call).await?;
        let path = Path::new(file);
        let relative = if path.is_absolute() {
            path.strip_prefix(self.workspace)
                .context("Read path is outside the workspace")?
        } else {
            path
        };
        let handle = self.reader.open_file(relative).await?;
        let result = read_file_from_reader(
            handle,
            file,
            start,
            limit,
            2000,
            DEFAULT_READ_MAX_TOTAL_CHARS,
        )
        .await
        .map_err(anyhow::Error::msg)?;
        let view = build_read_file_presentation(file, &result);
        Ok(self.result(
            &call.tool_id,
            json!({"file_path":file,"content":result.content}),
            view.result_for_assistant,
            false,
        ))
    }
}

impl ToolBatchOperations for ToolBatch<'_> {
    type Error = anyhow::Error;
    type Output = Message;
    async fn pre_tool_hooks(&self, _: &[String]) {}
    async fn concurrency_after_hooks(
        &self,
        ids: &[String],
        _: usize,
        _: SubagentBatchExecutionPolicy,
    ) -> Vec<bool> {
        vec![false; ids.len()]
    }
    async fn prepare_permissions(&self, _: &[String]) -> Result<()> {
        Ok(())
    }
    async fn cleanup_permissions(&self, _: &[String], _: &str) {}
    fn batch_interrupted(&self, _: &str) -> bool {
        self.cancel.is_cancelled()
    }
    async fn interrupted_results(&self, ids: Vec<String>) -> Vec<Message> {
        let (outcome, reason) = if self.journal.failed() {
            (ToolOutcome::Skipped, "previous tool checkpoint failed")
        } else {
            (ToolOutcome::Cancelled, "turn cancelled")
        };
        ids.iter()
            .map(|id| {
                self.finished(id, outcome);
                self.failed_result(id, anyhow!(reason))
            })
            .collect()
    }
    fn start_unit(&self, _: &[String], _: bool) -> ToolAdmission {
        if self.cancel.is_cancelled() || self.journal.failed() {
            ToolAdmission::Interrupted
        } else {
            ToolAdmission::Run(None)
        }
    }
    async fn execute_task(&self, id: String) -> Result<Message> {
        let result = self.invoke(id.clone()).await;
        // Cancellation can drop a callback after it made an external change.
        if self.journal.failed() || (self.cancel.is_cancelled() && self.journal.unsettled().await) {
            self.finished(&id, ToolOutcome::OutcomeUnknown);
            bail!("tool outcome requires reconciliation");
        }
        let (message, outcome) = match result {
            Ok(message) => (message, ToolOutcome::Completed),
            Err(error) => {
                let outcome = if error.is::<Rejected>() {
                    ToolOutcome::Rejected
                } else if self.cancel.is_cancelled() {
                    ToolOutcome::Cancelled
                } else {
                    ToolOutcome::Failed
                };
                (self.failed_result(&id, error), outcome)
            }
        };
        if let Err(error) = self.journal.finish(&message).await {
            self.finished(&id, ToolOutcome::OutcomeUnknown);
            return Err(error);
        }
        self.finished(&id, outcome);
        Ok(message)
    }
    fn failed_result(&self, id: &str, error: anyhow::Error) -> Message {
        self.result(
            id,
            json!({"error":error.to_string()}),
            error.to_string(),
            true,
        )
    }
}

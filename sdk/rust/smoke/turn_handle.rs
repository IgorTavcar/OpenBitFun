//! Exercise handle ownership and backpressure from an independently installed application.
use super::TicketArgs;
use anyhow::{ensure, Context, Result};
use obf_agent_runtime::{
    Agent, AgentBuilder, CancellationToken, ModelMessage, ModelProvider, ModelStream,
    PermissionReply, PermissionRequest, ReasoningContentKind, Session, SessionWriteLockError,
    StructuredOutputProvider, Tool, ToolDefinition, TurnEvent, TurnHandle, TurnOutcome,
    UnifiedResponse,
};
use std::{
    path::Path,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
};

struct Model;

#[async_trait::async_trait]
impl StructuredOutputProvider for Model {
    async fn stream_structured(
        &self,
        messages: Vec<ModelMessage>,
        tools: Vec<ToolDefinition>,
        schema: &serde_json::Value,
    ) -> Result<ModelStream> {
        ensure!(schema["type"] == "string");
        if messages.last().is_some_and(|m| m.tool_call_id.is_some()) {
            return Ok(ModelStream::new(futures::stream::iter([Ok(
                UnifiedResponse {
                    text: Some(r#""done""#.into()),
                    finish_reason: Some("stop".into()),
                    ..Default::default()
                },
            )])));
        }
        self.stream(messages, tools).await
    }
}

#[async_trait::async_trait]
impl ModelProvider for Model {
    fn structured_output_with_tools(&self) -> Option<&dyn StructuredOutputProvider> {
        Some(self)
    }
    fn model_id(&self) -> &str {
        "handle-fixture"
    }
    async fn stream(
        &self,
        messages: Vec<ModelMessage>,
        _: Vec<ToolDefinition>,
    ) -> Result<ModelStream> {
        let mut chunks = Vec::new();
        if messages.last().is_some_and(|m| m.tool_call_id.is_some()) {
            chunks.push(UnifiedResponse {
                text: Some("done".into()),
                finish_reason: Some("stop".into()),
                ..Default::default()
            });
        } else {
            chunks.push(UnifiedResponse {
                reasoning_content: Some("fixture summary".into()),
                reasoning_content_kind: Some(ReasoningContentKind::Summary),
                ..Default::default()
            });
            if messages
                .last()
                .is_some_and(|m| m.content.as_deref() == Some("burst"))
            {
                for _ in 0..1024 {
                    chunks.push(UnifiedResponse {
                        text: Some("a".into()),
                        ..Default::default()
                    });
                }
            }
            for (args, replace) in [("{", false), (r#"{"ticket":"ok"}"#, true)] {
                chunks.push(serde_json::from_value(serde_json::json!({
                    "tool_call": { "tool_call_index": 0, "id": "same-call", "name": "ticket",
                                   "arguments": args, "arguments_is_snapshot": replace }
                }))?);
            }
            chunks.push(UnifiedResponse {
                finish_reason: Some("tool_calls".into()),
                ..Default::default()
            });
        }
        Ok(ModelStream::new(futures::stream::iter(
            chunks.into_iter().map(Ok),
        )))
    }
}

async fn request(handle: &mut TurnHandle) -> Result<PermissionRequest> {
    let mut summary = false;
    let mut args = String::new();
    while let Some(event) = handle.next_event().await {
        match event {
            TurnEvent::ThinkingDelta { kind, text, .. } => {
                ensure!(kind == Some(ReasoningContentKind::Summary) && text == "fixture summary");
                summary = true;
            }
            TurnEvent::ToolArgumentsDelta {
                text, is_snapshot, ..
            } => {
                if is_snapshot {
                    args.clear();
                }
                args.push_str(&text);
            }
            TurnEvent::PermissionRequested(request) => {
                ensure!(summary && args == r#"{"ticket":"ok"}"#);
                ensure!(request.tool_call_id.as_deref() == Some("same-call"));
                return Ok(request);
            }
            _ => {}
        }
    }
    anyhow::bail!("turn ended before approval")
}

pub async fn exercise(workspace: &Path, data: &Path) -> Result<()> {
    let writes = Arc::new(AtomicUsize::new(0));
    let counter = writes.clone();
    let tool = Tool::new("ticket", "Write a ticket", move |args: TicketArgs, ctx| {
        let counter = counter.clone();
        async move {
            counter.fetch_add(1, Ordering::SeqCst);
            ctx.report_progress("stored");
            Ok(args.ticket)
        }
    })?;
    let agent = AgentBuilder::from_provider(Model)
        .tool(tool)?
        .open(workspace, data)?;
    let first = agent.create_session("first").await?;
    let second = agent.create_session("second").await?;
    let mut session_events = first.subscribe_events();
    let mut a = first.start_turn("a", CancellationToken::new()).await;
    let mut b = second.start_turn("b", CancellationToken::new()).await;
    let (ra, rb) = tokio::try_join!(request(&mut a), request(&mut b))?;
    let first_event = session_events.recv().await?;
    ensure!(first_event.event.turn_id() == Some(a.id()));
    ensure!(a.id() != b.id() && ra.request_id != rb.request_id);
    ensure!(a
        .reply(&rb.request_id, PermissionReply::Once)
        .await
        .is_err());
    ensure!(b
        .reply(&ra.request_id, PermissionReply::Once)
        .await
        .is_err());
    // The queued turn must not cancel the active turn or acquire its approval.
    let queued = first.start_turn("queued", CancellationToken::new()).await;
    queued.cancel();
    ensure!(matches!(
        queued.wait().await.outcome,
        TurnOutcome::Cancelled
    ));
    ensure!(a.pending_permissions().await == [ra.clone()]);
    a.reply(&ra.request_id, PermissionReply::Once).await?;
    ensure!(agent
        .reply(&ra.request_id, PermissionReply::Once)
        .await
        .is_err());
    drop(b);
    let second_id = second.id().to_owned();
    drop(second);
    let restored = reopen(&agent, &second_id).await?;
    ensure!(restored.tool_recovery().await?.is_none());
    ensure!(agent
        .reply(&rb.request_id, PermissionReply::Once)
        .await
        .is_err());
    ensure!(matches!(a.wait().await.outcome, TurnOutcome::Completed(_)));

    // Dropping the waiting future also requests cancellation and permits reopening.
    let mut handle = restored
        .start_turn("drop wait", CancellationToken::new())
        .await;
    let abandoned = request(&mut handle).await?;
    let mut waiting = Box::pin(handle.wait());
    ensure!(futures::poll!(&mut waiting).is_pending());
    drop(waiting);
    drop(restored);
    let reopened = reopen(&agent, &second_id).await?;
    ensure!(reopened.tool_recovery().await?.is_none());
    ensure!(agent
        .reply(&abandoned.request_id, PermissionReply::Once)
        .await
        .is_err());

    // Do not consume model events until the whole burst and approval are buffered.
    let mut burst = first
        .start_typed_turn::<String>("burst", CancellationToken::new())
        .await;
    let pending = loop {
        if let Some(request) = burst.pending_permissions().await.pop() {
            break request;
        }
        tokio::task::yield_now().await;
    };
    ensure!(matches!(burst.next_event().await, Some(TurnEvent::Lagged { missed }) if missed > 0));
    burst
        .reply(&pending.request_id, PermissionReply::Once)
        .await?;
    ensure!(matches!(
        burst.wait().await.outcome,
        TurnOutcome::Completed(answer) if answer == "done"
    ));
    ensure!(writes.load(Ordering::SeqCst) == 2);
    Ok(())
}

async fn reopen(agent: &Agent, id: &str) -> Result<Session> {
    loop {
        match agent.restore_session(id).await {
            Ok(session) => return Ok(session),
            Err(error)
                if matches!(
                    error.downcast_ref::<SessionWriteLockError>(),
                    Some(SessionWriteLockError::InUse)
                ) =>
            {
                tokio::task::yield_now().await;
            }
            Err(error) => return Err(error).context("reopen after cancelling a handle"),
        }
    }
}

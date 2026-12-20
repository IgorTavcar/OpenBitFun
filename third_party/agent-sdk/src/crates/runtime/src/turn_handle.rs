//! Observation and control for one execution of an embedded turn.
use crate::engine::{event_queue::EventQueue, permission::PermissionRequestManager};
use crate::stream::{StreamEventSink, StreamProcessor};
use crate::{
    CancellationToken, PermissionReply, PermissionRequest, PermissionWaitOutcome,
    ReasoningContentKind, TurnOutcome, TurnResult, TurnTokenUsage,
};
use anyhow::{ensure, Result};
use obf_agent_core::events::{AgenticEvent, AgenticEventPriority, ToolEventData};
use std::sync::{Arc, Mutex, Weak};
use tokio::{sync::broadcast, task::JoinHandle};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ModelAttemptId {
    pub round_id: String,
    pub attempt_index: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ToolInvocation {
    pub round_id: String,
    pub tool_call_id: String,
    pub tool_name: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum ToolOutcome {
    Completed,
    Failed,
    Rejected,
    Cancelled,
    /// A previous journal failure stopped the batch before this call.
    Skipped,
    OutcomeUnknown,
    /// The saved result was reused, including externally reconciled results.
    Recorded {
        is_error: bool,
    },
}

#[derive(Clone, Debug)]
#[non_exhaustive]
pub enum TurnEvent {
    TextDelta {
        attempt: ModelAttemptId,
        text: String,
    },
    ThinkingDelta {
        attempt: ModelAttemptId,
        kind: Option<ReasoningContentKind>,
        text: String,
    },
    ThinkingEnded {
        attempt: ModelAttemptId,
        kind: Option<ReasoningContentKind>,
    },
    ToolCallDetected {
        call: ToolInvocation,
        attempt_index: Option<u32>,
    },
    /// Replace the displayed buffer for a snapshot, append otherwise.
    ToolArgumentsDelta {
        call: ToolInvocation,
        attempt_index: Option<u32>,
        text: String,
        is_snapshot: bool,
    },
    /// The model stream abandoned this call before execution.
    ToolCallInterrupted {
        call: ToolInvocation,
        attempt_index: Option<u32>,
        reason: String,
    },
    ToolStarted {
        call: ToolInvocation,
    },
    ToolProgress {
        call: ToolInvocation,
        message: String,
    },
    ToolFinished {
        call: ToolInvocation,
        outcome: ToolOutcome,
    },
    PermissionRequested(PermissionRequest),
    PermissionResolved {
        request_id: String,
        outcome: PermissionWaitOutcome,
    },
    Lagged {
        missed: u64,
    },
}

/// One process-local execution. A recovery creates a new handle even for the same turn ID.
#[must_use = "dropping the handle requests cancellation"]
pub struct TurnHandle<T = String> {
    pub(crate) id: String,
    pub(crate) session_id: String,
    pub(crate) cancel: CancellationToken,
    pub(crate) task: JoinHandle<Result<(TurnOutcome<T>, Option<TurnTokenUsage>)>>,
    pub(crate) receiver: Option<broadcast::Receiver<TurnEvent>>,
    pub(crate) publisher: Weak<TurnPublisher>,
    pub(crate) permissions: Arc<PermissionRequestManager>,
}

impl<T> TurnHandle<T> {
    pub fn id(&self) -> &str {
        &self.id
    }
    pub fn session_id(&self) -> &str {
        &self.session_id
    }
    /// Signal this execution. Call wait to observe durable settlement.
    pub fn cancel(&self) {
        self.cancel.cancel();
    }
    /// Cancel-safe. Buffered events drain before the stream ends.
    pub async fn next_event(&mut self) -> Option<TurnEvent> {
        match self.receiver.as_mut()?.recv().await {
            Ok(event) => Some(event),
            Err(broadcast::error::RecvError::Lagged(missed)) => Some(TurnEvent::Lagged { missed }),
            Err(broadcast::error::RecvError::Closed) => None,
        }
    }
    /// Recover the currently answerable requests even after receiver lag.
    pub async fn pending_permissions(&self) -> Vec<PermissionRequest> {
        let current = self
            .publisher
            .upgrade()
            .and_then(|p| p.pending.lock().unwrap().clone());
        let Some(id) = current else { return vec![] };
        self.permissions
            .pending_request_for_turn(&self.session_id, &self.id, &id)
            .await
            .into_iter()
            .collect()
    }
    pub async fn reply(&self, request_id: &str, reply: PermissionReply) -> Result<()> {
        crate::agent::validate_reply(&reply)?;
        ensure!(
            self.publisher
                .upgrade()
                .is_some_and(|p| p.pending.lock().unwrap().as_deref() == Some(request_id)),
            "permission request is not pending on this turn handle"
        );
        self.permissions
            .reply_for_turn(&self.session_id, &self.id, request_id, reply)
            .await?;
        Ok(())
    }
    /// Wait for settlement. A separate approval handler is needed if this
    /// execution may still request permission. Dropping this future cancels it.
    pub async fn wait(mut self) -> TurnResult<T> {
        self.receiver.take();
        let (outcome, usage) = match (&mut self.task).await {
            Ok(Ok(settled)) => settled,
            Ok(Err(error)) => (TurnOutcome::Failed(error), None),
            Err(error) => (TurnOutcome::OutcomeUnknown(error.into()), None),
        };
        TurnResult {
            session_id: self.session_id.clone(),
            turn_id: self.id.clone(),
            outcome,
            usage,
        }
    }
}

impl<T> Drop for TurnHandle<T> {
    fn drop(&mut self) {
        self.cancel();
    }
}

// Each execution owns its sender. A retained handle or tool context cannot
// keep the stream open, or observe a later recovery of the same turn.
pub(crate) struct TurnPublisher {
    sender: broadcast::Sender<TurnEvent>,
    // Embedded batches run serially; only one request and callback can be active.
    pending: Mutex<Option<String>>,
    active: Mutex<Option<ToolInvocation>>,
}

impl TurnPublisher {
    pub(crate) fn channel() -> (Arc<Self>, broadcast::Receiver<TurnEvent>) {
        let (sender, receiver) = broadcast::channel(256);
        (
            Arc::new(Self {
                sender,
                pending: Mutex::default(),
                active: Mutex::default(),
            }),
            receiver,
        )
    }
    pub(crate) fn emit(&self, event: TurnEvent) {
        let _ = self.sender.send(event);
    }
    pub(crate) fn request(&self, request: PermissionRequest) {
        *self.pending.lock().unwrap() = Some(request.request_id.clone());
        self.emit(TurnEvent::PermissionRequested(request));
    }
    pub(crate) fn resolve(&self, request_id: String, outcome: PermissionWaitOutcome) {
        self.pending.lock().unwrap().take();
        self.emit(TurnEvent::PermissionResolved {
            request_id,
            outcome,
        });
    }
    pub(crate) fn start(&self, call: ToolInvocation) {
        *self.active.lock().unwrap() = Some(call.clone());
        self.emit(TurnEvent::ToolStarted { call });
    }
    pub(crate) fn progress(&self, call: &ToolInvocation, message: String) {
        let active = self.active.lock().unwrap();
        if active.as_ref() == Some(call) {
            self.emit(TurnEvent::ToolProgress {
                call: call.clone(),
                message,
            });
        }
    }
    pub(crate) fn finish(&self, call: ToolInvocation, outcome: ToolOutcome) {
        self.active.lock().unwrap().take();
        self.emit(TurnEvent::ToolFinished { call, outcome });
    }
}

pub(crate) struct TurnOutput {
    pub stream: StreamProcessor,
    pub observer: Option<Arc<TurnPublisher>>,
}

impl TurnOutput {
    pub(crate) fn new(queue: Arc<EventQueue>, observer: Option<Arc<TurnPublisher>>) -> Self {
        let stream = match &observer {
            Some(events) => StreamProcessor::new(Arc::new(ObservedStream {
                events: events.clone(),
                queue,
            })),
            None => StreamProcessor::new(queue),
        };
        Self { stream, observer }
    }
}
struct ObservedStream {
    events: Arc<TurnPublisher>,
    queue: Arc<EventQueue>,
}

#[async_trait::async_trait]
impl StreamEventSink for ObservedStream {
    async fn enqueue(&self, event: AgenticEvent, priority: Option<AgenticEventPriority>) {
        self.project(&event, false);
        StreamEventSink::enqueue(self.queue.as_ref(), event, priority).await;
    }
    async fn enqueue_tool_arguments(&self, event: AgenticEvent, is_snapshot: bool) {
        self.project(&event, is_snapshot);
        StreamEventSink::enqueue(self.queue.as_ref(), event, None).await;
    }
}

impl ObservedStream {
    fn project(&self, event: &AgenticEvent, is_snapshot: bool) {
        let projected = match event {
            AgenticEvent::TextChunk {
                round_id,
                attempt_index,
                text,
                ..
            } => TurnEvent::TextDelta {
                attempt: ModelAttemptId {
                    round_id: round_id.clone(),
                    attempt_index: *attempt_index,
                },
                text: text.clone(),
            },
            AgenticEvent::ThinkingChunk {
                round_id,
                attempt_index,
                content,
                reasoning_kind,
                is_end,
                ..
            } => {
                let attempt = ModelAttemptId {
                    round_id: round_id.clone(),
                    attempt_index: *attempt_index,
                };
                if *is_end {
                    TurnEvent::ThinkingEnded {
                        attempt,
                        kind: *reasoning_kind,
                    }
                } else {
                    TurnEvent::ThinkingDelta {
                        attempt,
                        kind: *reasoning_kind,
                        text: content.clone(),
                    }
                }
            }
            AgenticEvent::ToolEvent {
                round_id,
                attempt_index,
                tool_event,
                ..
            } => {
                let identity = tool_event.identity();
                let call = ToolInvocation {
                    round_id: round_id.clone(),
                    tool_call_id: identity.tool_id.clone(),
                    tool_name: identity.tool_name.clone(),
                };
                match tool_event {
                    ToolEventData::EarlyDetected { .. } => TurnEvent::ToolCallDetected {
                        call,
                        attempt_index: *attempt_index,
                    },
                    ToolEventData::ParamsPartial { params, .. } => TurnEvent::ToolArgumentsDelta {
                        call,
                        attempt_index: *attempt_index,
                        text: params.clone(),
                        is_snapshot,
                    },
                    ToolEventData::Failed { error, .. }
                    | ToolEventData::Cancelled { reason: error, .. } => {
                        TurnEvent::ToolCallInterrupted {
                            call,
                            attempt_index: *attempt_index,
                            reason: error.clone(),
                        }
                    }
                    _ => return,
                }
            }
            _ => return,
        };
        self.events.emit(projected);
    }
}

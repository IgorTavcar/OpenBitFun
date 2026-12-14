//! Stream Processor
//!
//! Processes AI streaming responses, supports tool pre-detection and parameter streaming

mod hidden_text;
pub use obf_agent_core::stream::{retry, tool_call_accumulator};

pub use tool_call_accumulator::{ToolArgumentRepairKind, ToolCallCompletion};

use crate::stream::tool_call_accumulator::{
    FinalizedToolCall, PendingToolCalls, ToolCallBoundary, ToolCallFinalizeOptions,
    ToolCallParamsChunk, ToolCallStreamKey,
};
use futures::{Stream, StreamExt};
pub use hidden_text::{HiddenTextBlock, HiddenTextStreamParser, HiddenTextTag};
use log::{debug, error, trace};
use obf_agent_core::events::{
    AgenticEvent, AgenticEventPriority as EventPriority, ToolEventData, ToolEventIdentity,
};
pub use obf_agent_core::stream::{
    ModelResponseReplayCapture, UnifiedResponse, UnifiedTokenUsage, UnifiedToolCall,
};
use obf_agent_core::types::{errors::AiProviderError, ReasoningContentKind};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashSet, VecDeque};
use std::fmt;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio::time::Instant as TokioInstant;

/// Minimal tool-call value emitted by the stream processor.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolCall {
    pub tool_id: String,
    pub tool_name: String,
    pub arguments: serde_json::Value,
    /// Original provider-emitted argument JSON, preserved for replay stability when available.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_arguments: Option<String>,
    /// Record whether tool parameters are valid.
    pub is_error: bool,
    /// Original JSON parser error when the provider emitted invalid arguments.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parse_error: Option<String>,
    /// True when truncated raw JSON arguments were repaired into a partial tool call.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub recovered_from_truncation: bool,
    /// How malformed raw JSON was repaired before ordinary tool validation.
    #[serde(default, skip_serializing_if = "ToolArgumentRepairKind::is_none")]
    pub repair_kind: ToolArgumentRepairKind,
}

impl ToolCall {
    pub fn is_valid(&self) -> bool {
        !self.tool_id.is_empty() && !self.tool_name.is_empty() && !self.is_error
    }
}

/// Stream-processor specific error that avoids depending on core runtime errors.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StreamProcessorError {
    AiClient(String),
    AiProvider(AiProviderError),
    Cancelled(String),
}

impl fmt::Display for StreamProcessorError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::AiClient(msg) => write!(f, "AI client error: {}", msg),
            Self::AiProvider(error) => write!(f, "AI provider error: {}", error),
            Self::Cancelled(msg) => write!(f, "Operation cancelled: {}", msg),
        }
    }
}

impl std::error::Error for StreamProcessorError {}

/// Event sink abstraction used by stream processing. Product crates can adapt
/// their own queue implementation without making this crate depend on core.
#[async_trait::async_trait]
pub trait StreamEventSink: Send + Sync {
    async fn enqueue(&self, event: AgenticEvent, priority: Option<EventPriority>);

    /// Some providers replace the argument buffer with a snapshot. Legacy sinks
    /// receive the original ParamsPartial event in either case.
    async fn enqueue_tool_arguments(&self, event: AgenticEvent, _is_snapshot: bool) {
        self.enqueue(event, None).await;
    }
}

/// Whether a provider finish_reason means the response was cut by the model's
/// output token limit rather than completed naturally.
/// Covers OpenAI-compatible "length", Anthropic "max_tokens", Gemini
/// "MAX_TOKENS", and the Responses API's `incomplete:max_output_tokens`.
pub fn is_token_limit_finish_reason(reason: &str) -> bool {
    let normalized = reason.trim().to_ascii_lowercase();
    matches!(
        normalized.as_str(),
        "length"
            | "max_tokens"
            | "max_output_tokens"
            | "incomplete:max_tokens"
            | "incomplete:max_output_tokens"
    )
}

/// True when the provider terminated the stream at the output token limit
/// after producing only internal reasoning (no visible assistant text and
/// no tool calls).
#[allow(clippy::too_many_arguments)]
pub fn is_reasoning_only_token_limit_truncation(
    partial_recovery_reason: Option<&str>,
    has_tool_calls: bool,
    full_text: &str,
    finish_reason: Option<&str>,
    full_thinking: &str,
    thinking_signature: Option<&str>,
    model_response_replay: Option<&ModelResponseReplayCapture>,
    reasoning_token_count: Option<u32>,
) -> bool {
    let has_reasoning_output = !full_thinking.trim().is_empty()
        || thinking_signature.is_some_and(|sig| !sig.trim().is_empty())
        || model_response_replay.is_some_and(|replay| {
            replay.items.iter().any(|item| {
                matches!(
                    item,
                    obf_agent_core::types::ModelResponseReplayItem::OpaqueReasoning { .. }
                )
            })
        })
        || reasoning_token_count.is_some_and(|tokens| tokens > 0);
    partial_recovery_reason.is_none()
        && !has_tool_calls
        && full_text.trim().is_empty()
        && finish_reason.is_some_and(is_token_limit_finish_reason)
        && has_reasoning_output
}

fn elapsed_ms_u64(started_at: Instant) -> u64 {
    started_at
        .elapsed()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

//==============================================================================
// SSE Log Collector - Outputs raw SSE data on error
//==============================================================================

/// SSE log collector configuration
#[derive(Debug, Clone)]
pub struct SseLogConfig {
    /// Maximum number of retained SSE data entries to output on error, None means unlimited.
    pub max_output: Option<usize>,
    /// Maximum retained raw SSE bytes for diagnostics.
    pub max_retained_bytes: usize,
}

impl Default for SseLogConfig {
    fn default() -> Self {
        Self {
            max_output: Some(256),
            max_retained_bytes: 1024 * 1024,
        }
    }
}

/// SSE log collector - Collects raw SSE data, outputs only on error
pub struct SseLogCollector {
    buffer: VecDeque<String>,
    retained_bytes: usize,
    dropped_events: usize,
    dropped_bytes: usize,
    config: SseLogConfig,
}

impl SseLogCollector {
    pub fn new(config: SseLogConfig) -> Self {
        Self {
            buffer: VecDeque::new(),
            retained_bytes: 0,
            dropped_events: 0,
            dropped_bytes: 0,
            config,
        }
    }

    /// Push one SSE data entry
    pub fn push(&mut self, data: String) {
        self.retained_bytes = self.retained_bytes.saturating_add(data.len());
        self.buffer.push_back(data);

        while self.retained_bytes > self.config.max_retained_bytes {
            let Some(dropped) = self.buffer.pop_front() else {
                self.retained_bytes = 0;
                break;
            };
            self.retained_bytes = self.retained_bytes.saturating_sub(dropped.len());
            self.dropped_events = self.dropped_events.saturating_add(1);
            self.dropped_bytes = self.dropped_bytes.saturating_add(dropped.len());
        }
    }

    /// Get number of collected data entries
    pub fn len(&self) -> usize {
        self.buffer.len()
    }

    /// Check if empty
    pub fn is_empty(&self) -> bool {
        self.buffer.is_empty()
    }

    /// Flush all SSE data to log on error
    pub fn flush_on_error(&self, error_context: &str) {
        let Some(sse_msg) = self.format_history_message() else {
            error!("SSE Error: {} (no SSE data collected)", error_context);
            return;
        };

        error!("SSE Error: {}", error_context);
        error!("{}", sse_msg);
    }

    fn format_history_message(&self) -> Option<String> {
        if self.buffer.is_empty() && self.dropped_events == 0 {
            return None;
        }

        let total_events = self.dropped_events + self.buffer.len();
        let mut sse_msg = if self.dropped_events == 0 {
            format!("SSE history ({} events):\n", self.buffer.len())
        } else {
            format!(
                "SSE history ({} retained of {} events, {} bytes omitted):\n",
                self.buffer.len(),
                total_events,
                self.dropped_bytes
            )
        };
        let retained_start_index = self.dropped_events;

        match self.config.max_output {
            None => {
                // No limit, output all
                for (i, data) in self.buffer.iter().enumerate() {
                    sse_msg.push_str(&format!("{:>6}: {}\n", retained_start_index + i, data));
                }
            }
            Some(max) if self.buffer.len() <= max => {
                // Within limit, output all
                for (i, data) in self.buffer.iter().enumerate() {
                    sse_msg.push_str(&format!("{:>6}: {}\n", retained_start_index + i, data));
                }
            }
            Some(max) => {
                // Exceeds limit, smart truncation: output beginning + end
                let head = 50.min(max / 2);
                let tail = max - head;
                let total = self.buffer.len();

                for (i, data) in self.buffer.iter().take(head).enumerate() {
                    sse_msg.push_str(&format!("{:>6}: {}\n", retained_start_index + i, data));
                }
                sse_msg.push_str(&format!("... ({} events omitted) ...\n", total - max));
                for (i, data) in self.buffer.iter().skip(total - tail).enumerate() {
                    sse_msg.push_str(&format!(
                        "{:>6}: {}\n",
                        retained_start_index + total - tail + i,
                        data
                    ));
                }
            }
        }

        Some(sse_msg)
    }
}

/// Placeholder name for tool calls whose name was not received before the stream terminated.
const UNKNOWN_TOOL_PLACEHOLDER: &str = "unknown_tool";

/// Stream processing result
#[derive(Debug, Clone)]
pub struct StreamResult {
    pub full_thinking: String,
    /// Source semantics of `full_thinking`; summaries are preferred when both
    /// provider reasoning text and a displayable summary were emitted.
    pub reasoning_content_kind: Option<ReasoningContentKind>,
    /// Whether the provider emitted a reasoning/thinking field even if its content was empty.
    pub reasoning_content_present: bool,
    /// Signature of Anthropic extended thinking (passed back in multi-turn conversations)
    pub thinking_signature: Option<String>,
    /// User-visible assistant text after stream-only hidden markup has been removed.
    pub full_text: String,
    /// Hidden text blocks extracted from assistant text while streaming.
    pub hidden_text_blocks: Vec<HiddenTextBlock>,
    pub tool_calls: Vec<ToolCall>,
    /// Token usage statistics (from model response)
    pub usage: Option<UnifiedTokenUsage>,
    pub response_model: Option<String>,
    /// Provider-specific metadata captured from the stream tail.
    pub provider_metadata: Option<Value>,
    /// Complete provider response layout and opaque state eligible for replay.
    pub model_response_replay: Option<ModelResponseReplayCapture>,
    /// Whether this stream produced any user-visible output (text/thinking/tool events)
    pub has_effective_output: bool,
    /// Milliseconds from stream processing start to the first upstream response item.
    pub first_chunk_ms: Option<u64>,
    /// Milliseconds from stream processing start to the first event visible to the UI.
    pub first_visible_output_ms: Option<u64>,
    /// When set, the stream terminated abnormally but was recovered with partial output.
    /// Contains a human-readable reason (e.g. "Stream processing error: ..." or
    /// "Stream processor watchdog timeout ...").
    pub partial_recovery_reason: Option<String>,
    /// Final provider finish_reason observed on the stream (e.g. "stop", "length",
    /// "max_tokens", "MAX_TOKENS", "tool_calls").
    pub finish_reason: Option<String>,
}

impl StreamResult {
    /// True when the provider terminated the stream at the output token limit
    /// after producing only internal reasoning (no visible assistant text and
    /// no tool calls).
    pub fn is_reasoning_only_token_limit_truncation(&self) -> bool {
        is_reasoning_only_token_limit_truncation(
            self.partial_recovery_reason.as_deref(),
            !self.tool_calls.is_empty(),
            &self.full_text,
            self.finish_reason.as_deref(),
            &self.full_thinking,
            self.thinking_signature.as_deref(),
            self.model_response_replay.as_ref(),
            self.usage
                .as_ref()
                .and_then(|usage| usage.reasoning_token_count),
        )
    }
}

/// Stream processing error with output diagnostics.
#[derive(Debug)]
pub struct StreamProcessError {
    pub error: StreamProcessorError,
    pub has_effective_output: bool,
    /// Preserve provider-reported usage even when no recoverable output exists.
    pub usage: Option<UnifiedTokenUsage>,
    pub response_model: Option<String>,
}

impl StreamProcessError {
    fn new(
        error: StreamProcessorError,
        has_effective_output: bool,
        usage: Option<UnifiedTokenUsage>,
        response_model: Option<String>,
    ) -> Self {
        Self {
            error,
            has_effective_output,
            usage,
            response_model,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct StreamProcessOptions {
    pub recover_partial_on_cancel: bool,
    /// Suppress the stream-owned terminal cancellation event when a higher
    /// layer owns the authoritative cancellation lifecycle.
    pub suppress_cancel_lifecycle_event: bool,
    /// Suppress the stream-owned terminal failure event when a higher layer
    /// owns retries and authoritative turn failure settlement.
    pub suppress_failure_lifecycle_event: bool,
    /// Allow broad JSON repair for non-Write tools, but only after a provider
    /// confirms a normal tool-use completion.
    pub allow_normal_tool_json_repair: bool,
    pub hidden_text_tags: Vec<HiddenTextTag>,
}

const TOOL_PARAMS_WINDOW: Duration = Duration::from_millis(16);
const TOOL_PARAMS_MAX_BYTES: usize = 4 * 1024;

/// A contiguous run within one stream attempt. The first fragment is sent
/// immediately, and a flush within the run keeps that first-fragment state.
struct ToolParamsRun {
    key: ToolCallStreamKey,
    identity: ToolEventIdentity,
    pending: Option<(String, TokioInstant)>,
}

/// Stream processing context, encapsulates state during stream processing
struct StreamContext {
    session_id: String,
    dialog_turn_id: String,
    round_id: String,
    attempt_id: String,
    attempt_index: u32,

    // Accumulated results
    full_thinking: String,
    full_reasoning_text: String,
    full_reasoning_summary: String,
    reasoning_content_present: bool,
    /// Signature of Anthropic extended thinking (passed back in multi-turn conversations)
    thinking_signature: Option<String>,
    /// True once a tool call part (e.g. Gemini `functionCall`) has locked its
    /// `thoughtSignature`, preventing trailing non-tool parts from overwriting it.
    tool_call_thinking_signature_locked: bool,
    full_text: String,
    hidden_text_blocks: Vec<HiddenTextBlock>,
    hidden_text_parser: HiddenTextStreamParser,
    tool_calls: Vec<ToolCall>,
    usage: Option<UnifiedTokenUsage>,
    response_model: Option<String>,
    provider_metadata: Option<Value>,
    model_response_replay: Option<ModelResponseReplayCapture>,

    // Current tool call state
    pending_tool_calls: PendingToolCalls,
    finalized_tool_call_ids: HashSet<String>,
    tool_params_run: Option<ToolParamsRun>,

    // Counters and flags
    stream_started_at: Instant,
    first_chunk_ms: Option<u64>,
    first_visible_output_ms: Option<u64>,
    text_chunks_count: usize,
    thinking_chunks_count: usize,
    thinking_streams: Vec<Option<ReasoningContentKind>>,
    completed_thinking_streams: HashSet<Option<ReasoningContentKind>>,
    has_effective_output: bool,
    partial_recovery_reason: Option<String>,
    /// Final non-empty provider finish_reason observed on the stream.
    finish_reason: Option<String>,
    /// Provider finish_reason indicating the response was cut by the model's
    /// output token limit (e.g. "length", "max_tokens", "MAX_TOKENS").
    token_limit_finish_reason: Option<String>,
    allow_normal_tool_json_repair: bool,
    suppress_cancel_lifecycle_event: bool,
    suppress_failure_lifecycle_event: bool,
}

impl StreamContext {
    fn new(
        session_id: String,
        dialog_turn_id: String,
        round_id: String,
        attempt_id: String,
        attempt_index: u32,
        options: &StreamProcessOptions,
    ) -> Self {
        Self {
            session_id,
            dialog_turn_id,
            round_id,
            attempt_id,
            attempt_index,
            full_thinking: String::new(),
            full_reasoning_text: String::new(),
            full_reasoning_summary: String::new(),
            reasoning_content_present: false,
            thinking_signature: None,
            tool_call_thinking_signature_locked: false,
            full_text: String::new(),
            hidden_text_blocks: Vec::new(),
            hidden_text_parser: HiddenTextStreamParser::new(options.hidden_text_tags.clone()),
            tool_calls: Vec::new(),
            usage: None,
            response_model: None,
            provider_metadata: None,
            model_response_replay: None,
            pending_tool_calls: PendingToolCalls::new(),
            finalized_tool_call_ids: HashSet::new(),
            tool_params_run: None,
            stream_started_at: Instant::now(),
            first_chunk_ms: None,
            first_visible_output_ms: None,
            text_chunks_count: 0,
            thinking_chunks_count: 0,
            thinking_streams: Vec::new(),
            completed_thinking_streams: HashSet::new(),
            has_effective_output: false,
            partial_recovery_reason: None,
            finish_reason: None,
            token_limit_finish_reason: None,
            allow_normal_tool_json_repair: options.allow_normal_tool_json_repair,
            suppress_cancel_lifecycle_event: options.suppress_cancel_lifecycle_event,
            suppress_failure_lifecycle_event: options.suppress_failure_lifecycle_event,
        }
    }

    fn into_result(self) -> StreamResult {
        let (full_thinking, reasoning_content_kind) = if !self.full_reasoning_summary.is_empty() {
            (
                self.full_reasoning_summary,
                Some(ReasoningContentKind::Summary),
            )
        } else if !self.full_reasoning_text.is_empty() {
            (
                self.full_reasoning_text,
                Some(ReasoningContentKind::Reasoning),
            )
        } else {
            (self.full_thinking, None)
        };
        StreamResult {
            full_thinking,
            reasoning_content_kind,
            reasoning_content_present: self.reasoning_content_present,
            thinking_signature: self.thinking_signature,
            full_text: self.full_text,
            hidden_text_blocks: self.hidden_text_blocks,
            tool_calls: self.tool_calls,
            usage: self.usage,
            response_model: self.response_model,
            provider_metadata: self.provider_metadata,
            model_response_replay: self.model_response_replay,
            has_effective_output: self.has_effective_output,
            first_chunk_ms: self.first_chunk_ms,
            first_visible_output_ms: self.first_visible_output_ms,
            partial_recovery_reason: self.partial_recovery_reason,
            finish_reason: self.finish_reason,
        }
    }

    fn mark_first_stream_chunk(&mut self) {
        if self.first_chunk_ms.is_none() {
            self.first_chunk_ms = Some(elapsed_ms_u64(self.stream_started_at));
        }
    }

    fn mark_first_visible_output(&mut self) {
        if self.first_visible_output_ms.is_none() {
            self.first_visible_output_ms = Some(elapsed_ms_u64(self.stream_started_at));
        }
    }

    fn can_recover_as_partial_result(&self) -> bool {
        self.has_effective_output
    }

    fn record_finalized_tool_call(&mut self, finalized: &FinalizedToolCall) {
        let tool_name = if finalized.tool_name.is_empty() {
            UNKNOWN_TOOL_PLACEHOLDER.to_string()
        } else {
            finalized.tool_name.clone()
        };
        let tool_id = if finalized.tool_id.is_empty() {
            uuid::Uuid::new_v4().to_string()
        } else {
            finalized.tool_id.clone()
        };
        if !self.finalized_tool_call_ids.insert(tool_id.clone()) {
            debug!(
                "Skipping duplicate finalized tool call in stream: tool_id={}, tool_name={}",
                tool_id, tool_name
            );
            return;
        }
        self.tool_calls.push(ToolCall {
            tool_id,
            tool_name,
            arguments: finalized.arguments.clone(),
            raw_arguments: (!finalized.raw_arguments.is_empty())
                .then_some(finalized.raw_arguments.clone()),
            is_error: finalized.is_error,
            parse_error: finalized.parse_error.clone(),
            recovered_from_truncation: finalized.recovered_from_truncation,
            repair_kind: finalized.repair_kind,
        });
    }

    fn finalize_all_pending_tool_calls(
        &mut self,
        boundary: ToolCallBoundary,
        completion: ToolCallCompletion,
    ) -> Vec<FinalizedToolCall> {
        let finalized = self.pending_tool_calls.finalize_all_with_options(
            boundary,
            ToolCallFinalizeOptions {
                completion,
                allow_normal_tool_json_repair: self.allow_normal_tool_json_repair,
            },
        );
        for tool_call in &finalized {
            self.record_finalized_tool_call(tool_call);
        }
        finalized
    }

    /// Force finish pending tool calls, used when the stream is shutting down before a natural tool boundary.
    fn force_finish_pending_tool_calls(&mut self) {
        for finalized in self.finalize_all_pending_tool_calls(
            ToolCallBoundary::GracefulShutdown,
            ToolCallCompletion::Interrupted,
        ) {
            error!(
                "force finish pending tool call: tool_id={}, tool_name={}, raw_len={}, is_error={}",
                finalized.tool_id,
                finalized.tool_name,
                finalized.raw_arguments.len(),
                finalized.is_error
            );
        }
    }
}

enum TimedStreamItem<T> {
    Item(T),
    End,
    TimedOut,
}

async fn next_stream_item<S>(
    stream: &mut S,
    watchdog_deadline: Option<TokioInstant>,
) -> TimedStreamItem<S::Item>
where
    S: Stream + Unpin,
{
    match watchdog_deadline {
        Some(deadline) if deadline <= TokioInstant::now() => TimedStreamItem::TimedOut,
        Some(deadline) => match tokio::time::timeout_at(deadline, stream.next()).await {
            Ok(Some(item)) => TimedStreamItem::Item(item),
            Ok(None) => TimedStreamItem::End,
            Err(_) => TimedStreamItem::TimedOut,
        },
        None => match stream.next().await {
            Some(item) => TimedStreamItem::Item(item),
            None => TimedStreamItem::End,
        },
    }
}

/// Stream processor
pub struct StreamProcessor {
    event_sink: Arc<dyn StreamEventSink>,
}

struct GracefulShutdownInput {
    session_id: String,
    turn_id: String,
    round_id: String,
    attempt_id: String,
    attempt_index: u32,
    tool_calls: Vec<ToolCall>,
    reason: String,
    suppress_cancel_lifecycle_event: bool,
    suppress_failure_lifecycle_event: bool,
}

impl StreamProcessor {
    const WATCHDOG_GRACE_SECS: u64 = 2;

    pub fn new<E>(event_sink: Arc<E>) -> Self
    where
        E: StreamEventSink + 'static,
    {
        Self { event_sink }
    }

    pub fn derive_watchdog_timeout(
        stream_idle_timeout: Option<std::time::Duration>,
    ) -> Option<std::time::Duration> {
        stream_idle_timeout.map(|timeout| {
            timeout
                .checked_add(std::time::Duration::from_secs(Self::WATCHDOG_GRACE_SECS))
                .unwrap_or(std::time::Duration::MAX)
        })
    }

    fn merge_json_value(target: &mut Value, overlay: Value) {
        match (target, overlay) {
            (Value::Object(target_map), Value::Object(overlay_map)) => {
                for (key, value) in overlay_map {
                    let entry = target_map.entry(key).or_insert(Value::Null);
                    Self::merge_json_value(entry, value);
                }
            }
            (target_slot, overlay_value) => {
                *target_slot = overlay_value;
            }
        }
    }

    // ==================== Helper Methods ====================

    /// Send thinking end event (if needed)
    async fn send_thinking_end_if_needed(&self, ctx: &mut StreamContext) {
        for reasoning_kind in ctx.thinking_streams.clone() {
            if !ctx.completed_thinking_streams.insert(reasoning_kind) {
                continue;
            }
            debug!("Thinking process ended, sending ThinkingChunk end event");
            let _ = self
                .event_sink
                .enqueue(
                    AgenticEvent::ThinkingChunk {
                        session_id: ctx.session_id.clone(),
                        turn_id: ctx.dialog_turn_id.clone(),
                        round_id: ctx.round_id.clone(),
                        attempt_id: Some(ctx.attempt_id.clone()),
                        attempt_index: Some(ctx.attempt_index),
                        content: String::new(),
                        reasoning_kind,
                        is_end: true,
                    },
                    Some(EventPriority::Normal),
                )
                .await;
        }
    }

    /// Check cancellation and execute graceful shutdown, returns Some(Err) if processing needs to be interrupted
    async fn check_cancellation(
        &self,
        ctx: &mut StreamContext,
        cancellation_token: &tokio_util::sync::CancellationToken,
        location: &str,
    ) -> Option<Result<StreamResult, StreamProcessError>> {
        if cancellation_token.is_cancelled() {
            debug!(
                "Cancellation detected at {}: location={}",
                location, location
            );
            self.graceful_shutdown_from_ctx(ctx, "User cancelled stream processing".to_string())
                .await;
            Some(Err(StreamProcessError::new(
                StreamProcessorError::Cancelled("Stream processing cancelled".to_string()),
                ctx.has_effective_output,
                ctx.usage.clone(),
                ctx.response_model.clone(),
            )))
        } else {
            None
        }
    }

    /// Execute graceful shutdown from context
    async fn graceful_shutdown_from_ctx(&self, ctx: &mut StreamContext, reason: String) {
        self.finish_tool_params_run(ctx).await;
        ctx.force_finish_pending_tool_calls();
        self.graceful_shutdown(GracefulShutdownInput {
            session_id: ctx.session_id.clone(),
            turn_id: ctx.dialog_turn_id.clone(),
            round_id: ctx.round_id.clone(),
            attempt_id: ctx.attempt_id.clone(),
            attempt_index: ctx.attempt_index,
            tool_calls: ctx.tool_calls.clone(),
            reason,
            suppress_cancel_lifecycle_event: ctx.suppress_cancel_lifecycle_event,
            suppress_failure_lifecycle_event: ctx.suppress_failure_lifecycle_event,
        })
        .await;
    }

    /// Graceful shutdown: cleanup all unfinished tool states and notify frontend
    async fn graceful_shutdown(&self, input: GracefulShutdownInput) {
        let GracefulShutdownInput {
            session_id,
            turn_id,
            round_id,
            attempt_id,
            attempt_index,
            tool_calls,
            reason,
            suppress_cancel_lifecycle_event,
            suppress_failure_lifecycle_event,
        } = input;
        debug!(
            "Starting graceful shutdown: session_id={}, reason={}",
            session_id, reason
        );

        let is_user_cancellation = reason.contains("cancelled") || reason.contains("cancelled");
        let tool_call_count = tool_calls.len();

        // 1. Cleanup all tool calls
        for tool_call in tool_calls {
            trace!(
                "Cleaning up tool: {} ({})",
                tool_call.tool_name,
                tool_call.tool_id
            );

            let identity = obf_agent_core::events::ToolEventIdentity::direct(
                tool_call.tool_id,
                tool_call.tool_name,
            );
            let tool_event = if is_user_cancellation {
                ToolEventData::Cancelled {
                    identity,
                    reason: reason.clone(),
                    duration_ms: None,
                    queue_wait_ms: None,
                    preflight_ms: None,
                    confirmation_wait_ms: None,
                    execution_ms: None,
                }
            } else {
                ToolEventData::Failed {
                    identity,
                    error_detail: None,
                    error: reason.clone(),
                    duration_ms: None,
                    queue_wait_ms: None,
                    preflight_ms: None,
                    confirmation_wait_ms: None,
                    execution_ms: None,
                }
            };

            let _ = self
                .event_sink
                .enqueue(
                    AgenticEvent::ToolEvent {
                        session_id: session_id.clone(),
                        turn_id: turn_id.clone(),
                        round_id: round_id.clone(),
                        attempt_id: Some(attempt_id.clone()),
                        attempt_index: Some(attempt_index),
                        tool_event,
                    },
                    Some(EventPriority::High),
                )
                .await;
        }

        // 2. Send dialog turn status update (if tools were cleaned up)
        let suppress_lifecycle = if is_user_cancellation {
            suppress_cancel_lifecycle_event
        } else {
            suppress_failure_lifecycle_event
        };
        if tool_call_count > 0 && !suppress_lifecycle {
            let event = if is_user_cancellation {
                AgenticEvent::DialogTurnCancelled {
                    session_id: session_id.clone(),
                    turn_id: turn_id.clone(),
                }
            } else {
                AgenticEvent::DialogTurnFailed {
                    session_id: session_id.clone(),
                    turn_id: turn_id.clone(),
                    error: reason,
                    error_category: None,
                    error_detail: None,
                }
            };
            let _ = self
                .event_sink
                .enqueue(event, Some(EventPriority::Critical))
                .await;
        }

        debug!(
            "Graceful shutdown completed: cleaned up {} tools",
            tool_call_count
        );
    }

    /// Handle usage statistics
    fn handle_usage(&self, ctx: &mut StreamContext, response_usage: &UnifiedTokenUsage) {
        ctx.usage = Some(response_usage.clone());
        debug!(
            "Received token usage stats: input={}, output={}, total={}",
            response_usage.prompt_token_count,
            response_usage.candidates_token_count,
            response_usage.total_token_count
        );
    }

    async fn emit_tool_params(
        &self,
        ctx: &StreamContext,
        identity: ToolEventIdentity,
        params: String,
        is_snapshot: bool,
    ) {
        self.event_sink
            .enqueue_tool_arguments(
                AgenticEvent::ToolEvent {
                    session_id: ctx.session_id.clone(),
                    turn_id: ctx.dialog_turn_id.clone(),
                    round_id: ctx.round_id.clone(),
                    attempt_id: Some(ctx.attempt_id.clone()),
                    attempt_index: Some(ctx.attempt_index),
                    tool_event: ToolEventData::ParamsPartial { identity, params },
                },
                is_snapshot,
            )
            .await;
    }

    async fn flush_tool_params(&self, ctx: &mut StreamContext) {
        if let Some(run) = &mut ctx.tool_params_run {
            if let Some((params, _)) = run.pending.take() {
                let identity = run.identity.clone();
                self.emit_tool_params(ctx, identity, params, false).await;
            }
        }
    }

    async fn finish_tool_params_run(&self, ctx: &mut StreamContext) {
        self.flush_tool_params(ctx).await;
        ctx.tool_params_run = None;
    }

    async fn handle_tool_params(
        &self,
        ctx: &mut StreamContext,
        key: ToolCallStreamKey,
        chunk: ToolCallParamsChunk,
        is_snapshot: bool,
    ) {
        let identity = ToolEventIdentity::direct(chunk.tool_id, chunk.tool_name);
        let params = chunk.params_chunk;
        if is_snapshot {
            self.emit_tool_params(ctx, identity, params, true).await;
            return;
        }
        let Some(run) = ctx
            .tool_params_run
            .as_mut()
            .filter(|run| run.key == key && run.identity == identity)
        else {
            self.finish_tool_params_run(ctx).await;
            ctx.tool_params_run = Some(ToolParamsRun {
                key,
                identity: identity.clone(),
                pending: None,
            });
            self.emit_tool_params(ctx, identity, params, false).await;
            return;
        };

        let pending_bytes = run.pending.as_ref().map_or(0, |(text, _)| text.len());
        if pending_bytes + params.len() > TOOL_PARAMS_MAX_BYTES {
            self.flush_tool_params(ctx).await;
        }
        if params.len() >= TOOL_PARAMS_MAX_BYTES {
            self.emit_tool_params(ctx, identity, params, false).await;
            return;
        }

        let run = ctx
            .tool_params_run
            .as_mut()
            .expect("same tool parameter run");
        let (buffer, _) = run
            .pending
            .get_or_insert_with(|| (String::new(), TokioInstant::now() + TOOL_PARAMS_WINDOW));
        buffer.push_str(&params);
        if buffer.len() == TOOL_PARAMS_MAX_BYTES {
            self.flush_tool_params(ctx).await;
        }
    }

    /// Handle tool call chunk
    async fn handle_tool_call_chunk(&self, ctx: &mut StreamContext, tool_call: UnifiedToolCall) {
        let UnifiedToolCall {
            tool_call_index,
            id,
            name,
            arguments,
            arguments_is_snapshot,
        } = tool_call;
        let key = ToolCallStreamKey::from(tool_call_index);
        let outcome = ctx.pending_tool_calls.apply_delta(
            key.clone(),
            id,
            name,
            arguments,
            arguments_is_snapshot,
        );

        if arguments_is_snapshot
            || outcome.finalized_previous.is_some()
            || outcome.early_detected.is_some()
            || ctx
                .tool_params_run
                .as_ref()
                .is_some_and(|run| run.key != key)
        {
            self.finish_tool_params_run(ctx).await;
        }

        if let Some(finalized) = outcome.finalized_previous {
            ctx.record_finalized_tool_call(&finalized);
        }

        if let Some(early_detected) = outcome.early_detected {
            ctx.has_effective_output = true;
            ctx.mark_first_visible_output();
            debug!("Tool detected: {}", early_detected.tool_name);
            let _ = self
                .event_sink
                .enqueue(
                    AgenticEvent::ToolEvent {
                        session_id: ctx.session_id.clone(),
                        turn_id: ctx.dialog_turn_id.clone(),
                        round_id: ctx.round_id.clone(),
                        attempt_id: Some(ctx.attempt_id.clone()),
                        attempt_index: Some(ctx.attempt_index),
                        tool_event: ToolEventData::EarlyDetected {
                            identity: obf_agent_core::events::ToolEventIdentity::direct(
                                early_detected.tool_id,
                                early_detected.tool_name,
                            ),
                        },
                    },
                    None,
                )
                .await;
        }

        if let Some(params_partial) = outcome.params_partial {
            ctx.has_effective_output = true;
            ctx.mark_first_visible_output();
            self.handle_tool_params(ctx, key, params_partial, arguments_is_snapshot)
                .await;
        }
    }

    /// Handle text chunk
    async fn handle_text_chunk(&self, ctx: &mut StreamContext, text: String) {
        let parsed = ctx.hidden_text_parser.push_str(&text);
        ctx.hidden_text_blocks.extend(parsed.hidden_blocks);
        let text = parsed.visible_text;
        if text.is_empty() {
            return;
        }

        if !text.trim().is_empty() {
            ctx.has_effective_output = true;
            ctx.mark_first_visible_output();
        }
        ctx.full_text.push_str(&text);
        ctx.text_chunks_count += 1;

        // Send streaming text event
        let _ = self
            .event_sink
            .enqueue(
                AgenticEvent::TextChunk {
                    session_id: ctx.session_id.clone(),
                    turn_id: ctx.dialog_turn_id.clone(),
                    round_id: ctx.round_id.clone(),
                    attempt_id: Some(ctx.attempt_id.clone()),
                    attempt_index: Some(ctx.attempt_index),
                    text,
                },
                None,
            )
            .await;
    }

    async fn flush_hidden_text_tail(&self, ctx: &mut StreamContext) {
        let parsed = ctx.hidden_text_parser.finish();
        ctx.hidden_text_blocks.extend(parsed.hidden_blocks);
        let text = parsed.visible_text;
        if text.is_empty() {
            return;
        }

        if !text.trim().is_empty() {
            ctx.has_effective_output = true;
            ctx.mark_first_visible_output();
        }
        ctx.full_text.push_str(&text);
        ctx.text_chunks_count += 1;

        let _ = self
            .event_sink
            .enqueue(
                AgenticEvent::TextChunk {
                    session_id: ctx.session_id.clone(),
                    turn_id: ctx.dialog_turn_id.clone(),
                    round_id: ctx.round_id.clone(),
                    attempt_id: Some(ctx.attempt_id.clone()),
                    attempt_index: Some(ctx.attempt_index),
                    text,
                },
                None,
            )
            .await;
    }

    /// Handle thinking chunk
    async fn handle_thinking_chunk(
        &self,
        ctx: &mut StreamContext,
        thinking_content: String,
        reasoning_kind: Option<ReasoningContentKind>,
    ) {
        // Thinking-only output does NOT count as "effective" for retry purposes:
        // if the stream fails after producing only thinking (no text/tool calls),
        // it is safe to retry because the model will re-think from scratch.
        match reasoning_kind {
            Some(ReasoningContentKind::Reasoning) => {
                ctx.full_reasoning_text.push_str(&thinking_content)
            }
            Some(ReasoningContentKind::Summary) => {
                ctx.full_reasoning_summary.push_str(&thinking_content)
            }
            None => ctx.full_thinking.push_str(&thinking_content),
        }
        if !ctx.thinking_streams.contains(&reasoning_kind) {
            ctx.thinking_streams.push(reasoning_kind);
        }
        ctx.mark_first_visible_output();
        ctx.thinking_chunks_count += 1;

        // Send thinking chunk event
        let _ = self
            .event_sink
            .enqueue(
                AgenticEvent::ThinkingChunk {
                    session_id: ctx.session_id.clone(),
                    turn_id: ctx.dialog_turn_id.clone(),
                    round_id: ctx.round_id.clone(),
                    attempt_id: Some(ctx.attempt_id.clone()),
                    attempt_index: Some(ctx.attempt_index),
                    content: thinking_content,
                    reasoning_kind,
                    is_end: false,
                },
                None,
            )
            .await;
    }

    /// Print stream processing end log
    fn log_stream_result(&self, ctx: &StreamContext) {
        debug!(
            "Stream loop ended: text_chunks={}, thinking_chunks={}, tool_calls={}, first_chunk_ms={:?}, first_visible_output_ms={:?}",
            ctx.text_chunks_count,
            ctx.thinking_chunks_count,
            ctx.tool_calls.len(),
            ctx.first_chunk_ms,
            ctx.first_visible_output_ms
        );
    }

    // ==================== Main Processing Methods ====================

    /// Process AI streaming response
    ///
    /// # Arguments
    /// * `stream` - Parsed response stream
    /// * `raw_sse_rx` - Optional raw SSE data receiver (for collecting raw data during error diagnosis)
    /// * `session_id` - Session ID
    /// * `dialog_turn_id` - Dialog turn ID
    /// * `round_id` - Model round ID
    /// * `cancellation_token` - Cancellation token
    #[allow(clippy::too_many_arguments)]
    pub async fn process_stream(
        &self,
        stream: futures::stream::BoxStream<'static, Result<UnifiedResponse, anyhow::Error>>,
        watchdog_timeout: Option<std::time::Duration>,
        raw_sse_rx: Option<mpsc::UnboundedReceiver<String>>,
        session_id: String,
        dialog_turn_id: String,
        round_id: String,
        attempt_id: String,
        attempt_index: u32,
        cancellation_token: &tokio_util::sync::CancellationToken,
    ) -> Result<StreamResult, StreamProcessError> {
        self.process_stream_with_options(
            stream,
            watchdog_timeout,
            raw_sse_rx,
            session_id,
            dialog_turn_id,
            round_id,
            attempt_id,
            attempt_index,
            cancellation_token,
            StreamProcessOptions::default(),
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn process_stream_with_options(
        &self,
        mut stream: futures::stream::BoxStream<'static, Result<UnifiedResponse, anyhow::Error>>,
        watchdog_timeout: Option<std::time::Duration>,
        raw_sse_rx: Option<mpsc::UnboundedReceiver<String>>,
        session_id: String,
        dialog_turn_id: String,
        round_id: String,
        attempt_id: String,
        attempt_index: u32,
        cancellation_token: &tokio_util::sync::CancellationToken,
        options: StreamProcessOptions,
    ) -> Result<StreamResult, StreamProcessError> {
        let mut ctx = StreamContext::new(
            session_id,
            dialog_turn_id,
            round_id,
            attempt_id,
            attempt_index,
            &options,
        );
        // Start SSE log collector (if raw_sse_rx is provided)
        let sse_collector = if let Some(mut rx) = raw_sse_rx {
            let collector = Arc::new(tokio::sync::Mutex::new(SseLogCollector::new(
                SseLogConfig::default(),
            )));
            let collector_clone = collector.clone();

            // Start background task to collect SSE data
            tokio::spawn(async move {
                while let Some(data) = rx.recv().await {
                    collector_clone.lock().await.push(data);
                }
            });

            Some(collector)
        } else {
            None
        };

        // Define a helper closure to flush SSE logs on error
        let flush_sse_on_error = |collector: &Option<Arc<tokio::sync::Mutex<SseLogCollector>>>,
                                  error_context: &str| {
            let collector = collector.clone();
            let error_context = error_context.to_string();
            async move {
                if let Some(c) = collector {
                    // Wait a short time for background task to finish collecting data
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                    c.lock().await.flush_on_error(&error_context);
                }
            }
        };

        // A parameter flush does not reset the provider idle watchdog.
        let next_watchdog_deadline =
            || watchdog_timeout.and_then(|timeout| TokioInstant::now().checked_add(timeout));
        let mut watchdog_deadline = next_watchdog_deadline();
        loop {
            let params_deadline = ctx
                .tool_params_run
                .as_ref()
                .and_then(|run| run.pending.as_ref())
                .map(|(_, deadline)| *deadline);
            tokio::select! {
                // Check cancellation token
                _ = cancellation_token.cancelled() => {
                    debug!("Cancel token detected, stopping stream processing: session_id={}", ctx.session_id);
                    if options.recover_partial_on_cancel && ctx.can_recover_as_partial_result() {
                        self.finish_tool_params_run(&mut ctx).await;
                        self.send_thinking_end_if_needed(&mut ctx).await;
                        ctx.force_finish_pending_tool_calls();
                        ctx.partial_recovery_reason =
                            Some("Stream processing cancelled after partial output".to_string());
                        self.log_stream_result(&ctx);
                        break;
                    }
                    self.graceful_shutdown_from_ctx(&mut ctx, "User cancelled stream processing".to_string()).await;
                    return Err(StreamProcessError::new(
                        StreamProcessorError::Cancelled("Stream processing cancelled".to_string()),
                        ctx.has_effective_output,
                        ctx.usage.clone(),
                        ctx.response_model.clone(),
                    ));
                }

                _ = async {
                    if let Some(deadline) = params_deadline {
                        tokio::time::sleep_until(deadline).await;
                    }
                }, if params_deadline.is_some() => {
                    self.flush_tool_params(&mut ctx).await;
                }

                // Watch the adapter -> processor stream only when the upstream stream idle timeout is configured.
                next_result = next_stream_item(&mut stream, watchdog_deadline) => {
                    if !matches!(next_result, TimedStreamItem::Item(Ok(_))) {
                        self.finish_tool_params_run(&mut ctx).await;
                    }
                    let response = match next_result {
                        TimedStreamItem::Item(Ok(response)) => response,
                        TimedStreamItem::End => {
                            debug!("Stream ended normally (no more data)");
                            break;
                        }
                        TimedStreamItem::Item(Err(e)) => {
                            let provider_error = e.downcast_ref::<AiProviderError>().cloned();
                            let error_msg = format!("Stream processing error: {}", e);
                            error!("{}", error_msg);
                            // Partial assembly must not erase a deterministic
                            // provider rejection and turn it into a generic
                            // retryable result at the caller.
                            let non_recoverable_stream_error =
                                error_msg.contains("SSE Parsing Error")
                                    || provider_error.as_ref().is_some_and(|error| !retry::should_retry_error(error));
                            if !non_recoverable_stream_error && ctx.can_recover_as_partial_result()
                            {
                                flush_sse_on_error(&sse_collector, &error_msg).await;
                                self.send_thinking_end_if_needed(&mut ctx).await;
                                ctx.force_finish_pending_tool_calls();
                                ctx.partial_recovery_reason = Some(error_msg.clone());
                                self.log_stream_result(&ctx);
                                break;
                            }
                            // log SSE for network errors
                            flush_sse_on_error(&sse_collector, &error_msg).await;
                            self.graceful_shutdown_from_ctx(&mut ctx, error_msg.clone()).await;
                            return Err(StreamProcessError::new(
                                provider_error
                                    .map(StreamProcessorError::AiProvider)
                                    .unwrap_or(StreamProcessorError::AiClient(error_msg)),
                                ctx.has_effective_output,
                                ctx.usage.clone(),
                                ctx.response_model.clone(),
                            ));
                        }
                        TimedStreamItem::TimedOut => {
                            let timeout_secs =
                                watchdog_timeout.map(|timeout| timeout.as_secs()).unwrap_or(0);
                            let error_msg = format!(
                                "Stream processor watchdog timeout (no data received for {} seconds)",
                                timeout_secs
                            );
                            error!(
                                "Stream processor watchdog timeout ({} seconds), forcing termination",
                                timeout_secs
                            );
                            // log SSE for timeout errors
                            flush_sse_on_error(&sse_collector, &error_msg).await;
                            if ctx.can_recover_as_partial_result() {
                                self.send_thinking_end_if_needed(&mut ctx).await;
                                ctx.force_finish_pending_tool_calls();
                                ctx.partial_recovery_reason = Some(error_msg.clone());
                                self.log_stream_result(&ctx);
                                break;
                            }
                            self.graceful_shutdown_from_ctx(&mut ctx, error_msg.clone()).await;
                            return Err(StreamProcessError::new(
                                StreamProcessorError::AiClient(error_msg),
                                ctx.has_effective_output,
                                ctx.usage.clone(),
                                ctx.response_model.clone(),
                            ));
                        }
                    };

                    let has_stream_progress = response
                        .text
                        .as_deref()
                        .is_some_and(|t| !t.is_empty())
                        || response
                            .reasoning_content
                            .as_deref()
                            .is_some_and(|r| !r.is_empty())
                        || response
                            .thinking_signature
                            .as_deref()
                            .is_some_and(|s| !s.is_empty())
                        || response.tool_call.is_some()
                        || response.finish_reason.is_some();

                    let UnifiedResponse {
                        response_model,
                        text,
                        reasoning_content,
                        reasoning_content_kind,
                        thinking_signature,
                        tool_call,
                        usage,
                        tool_call_completion,
                        finish_reason,
                        provider_metadata,
                        model_response_replay,
                    } = response;
                    ctx.mark_first_stream_chunk();
                    if let Some(model) = response_model.filter(|model| !model.trim().is_empty()) {
                        ctx.response_model = Some(model);
                    }

                    // Handle thinking_signature: preserve the first tool-call-bound signature
                    // (e.g. Gemini 3 `functionCall.thoughtSignature`) so trailing text/empty
                    // parts carrying a separate signature cannot overwrite it.
                    if let Some(signature) = thinking_signature {
                        if !signature.is_empty() {
                            ctx.reasoning_content_present = true;
                            if tool_call.is_some() {
                                if !ctx.tool_call_thinking_signature_locked {
                                    ctx.thinking_signature = Some(signature);
                                    ctx.tool_call_thinking_signature_locked = true;
                                }
                            } else if !ctx.tool_call_thinking_signature_locked {
                                ctx.thinking_signature = Some(signature);
                            }
                            trace!("Received thinking_signature");
                        }
                    }

                    // Handle different types of response content
                    // Normalize empty strings to None
                    //  (some models send empty text alongside reasoning content)
                    let text = text.filter(|t| !t.is_empty());

                    if let Some(thinking_content) = reasoning_content {
                        ctx.reasoning_content_present = true;
                        if !thinking_content.is_empty() {
                            self.finish_tool_params_run(&mut ctx).await;
                            self.handle_thinking_chunk(
                                &mut ctx,
                                thinking_content,
                                reasoning_content_kind,
                            )
                            .await;
                            if let Some(err) = self.check_cancellation(&mut ctx, cancellation_token, "processing thinking chunk").await {
                                return err;
                            }
                        }
                    }

                    if let Some(text) = text {
                        self.finish_tool_params_run(&mut ctx).await;
                        self.send_thinking_end_if_needed(&mut ctx).await;
                        self.handle_text_chunk(&mut ctx, text).await;
                        if let Some(err) = self.check_cancellation(&mut ctx, cancellation_token, "processing text chunk").await {
                            return err;
                        }
                    }

                    if let Some(tool_call) = tool_call {
                        self.send_thinking_end_if_needed(&mut ctx).await;
                        self.handle_tool_call_chunk(&mut ctx, tool_call).await;
                        if let Some(err) = self.check_cancellation(&mut ctx, cancellation_token, "processing tool call").await {
                            return err;
                        }
                    }

                    if let Some(ref response_usage) = usage {
                        self.handle_usage(&mut ctx, response_usage);
                    }

                    if let Some(provider_metadata) = provider_metadata {
                        match ctx.provider_metadata.as_mut() {
                            Some(existing) => Self::merge_json_value(existing, provider_metadata),
                            None => ctx.provider_metadata = Some(provider_metadata),
                        }
                    }

                    if let Some(model_response_replay) = model_response_replay {
                        ctx.model_response_replay = Some(model_response_replay);
                    }

                    if let Some(reason) = finish_reason {
                        self.finish_tool_params_run(&mut ctx).await;
                        let completion = tool_call_completion.unwrap_or(ToolCallCompletion::Unknown);
                        let _ = ctx.finalize_all_pending_tool_calls(
                            ToolCallBoundary::FinishReason,
                            completion,
                        );
                        if !reason.trim().is_empty() {
                            if is_token_limit_finish_reason(&reason) {
                                ctx.token_limit_finish_reason = Some(reason.clone());
                            }
                            ctx.finish_reason = Some(reason);
                        }
                    }
                    if has_stream_progress {
                        watchdog_deadline = next_watchdog_deadline();
                    }
                }
            }
        }

        // Ensure thinking end marker is sent
        self.send_thinking_end_if_needed(&mut ctx).await;
        self.flush_hidden_text_tail(&mut ctx).await;

        let _ = ctx.finalize_all_pending_tool_calls(
            ToolCallBoundary::StreamEnd,
            ToolCallCompletion::Unknown,
        );

        // A token-limit finish_reason means the provider ended the stream
        // gracefully but the answer is silently truncated. Surface it as a
        // partial recovery so downstream execution can continue the answer in
        // a follow-up round instead of accepting cut-off output as final.
        // Tool-call rounds are excluded: they already continue via the normal
        // round loop, and truncated tool arguments have their own repair path.
        if ctx.partial_recovery_reason.is_none()
            && ctx.tool_calls.is_empty()
            && !ctx.full_text.trim().is_empty()
        {
            if let Some(reason) = ctx.token_limit_finish_reason.take() {
                ctx.partial_recovery_reason = Some(format!(
                    "response truncated by model output token limit (finish_reason={})",
                    reason
                ));
            }
        }

        // Invalid tool payloads that survive to finalization still need detailed SSE logs for diagnosis.
        if ctx.tool_calls.iter().any(|tc| !tc.is_valid()) {
            flush_sse_on_error(&sse_collector, "Has invalid tool calls").await;
        }

        self.log_stream_result(&ctx);

        Ok(ctx.into_result())
    }
}

#[cfg(test)]
mod tests {
    use super::{
        is_token_limit_finish_reason, GracefulShutdownInput, HiddenTextTag,
        ModelResponseReplayCapture, SseLogCollector, SseLogConfig, StreamEventSink,
        StreamProcessOptions, StreamProcessor, StreamProcessorError, ToolArgumentRepairKind,
        ToolCall, ToolCallCompletion, TOOL_PARAMS_MAX_BYTES,
    };
    use super::{UnifiedResponse, UnifiedTokenUsage, UnifiedToolCall};
    use futures::StreamExt;
    use obf_agent_core::events::{
        AgenticEvent, AgenticEventPriority as EventPriority, ToolEventData,
    };
    use obf_agent_core::types::errors::{AiProviderError, ErrorCategory};
    use obf_agent_core::types::{ModelResponseReplayItem, ReasoningContentKind};
    use serde_json::json;
    use std::sync::Arc;
    use std::time::Duration;
    use tokio_stream::iter;
    use tokio_util::sync::CancellationToken;

    struct NoopEventSink;

    #[async_trait::async_trait]
    impl StreamEventSink for NoopEventSink {
        async fn enqueue(&self, _event: AgenticEvent, _priority: Option<EventPriority>) {}
    }

    #[derive(Default)]
    struct RecordingEventSink {
        events: tokio::sync::Mutex<Vec<AgenticEvent>>,
    }

    #[async_trait::async_trait]
    impl StreamEventSink for RecordingEventSink {
        async fn enqueue(&self, event: AgenticEvent, _priority: Option<EventPriority>) {
            self.events.lock().await.push(event);
        }
    }

    fn build_processor() -> StreamProcessor {
        StreamProcessor::new(Arc::new(NoopEventSink))
    }

    fn tool_params(index: usize, id: Option<&str>, params: &str) -> UnifiedResponse {
        UnifiedResponse {
            tool_call: Some(UnifiedToolCall {
                tool_call_index: Some(index),
                id: id.map(str::to_owned),
                name: id.map(|_| "ExecCommand".to_string()),
                arguments: Some(params.to_string()),
                arguments_is_snapshot: false,
            }),
            ..Default::default()
        }
    }

    async fn process_params_stream(
        processor: &StreamProcessor,
        stream: impl futures::Stream<Item = Result<UnifiedResponse, anyhow::Error>> + Send + 'static,
        cancellation: &CancellationToken,
    ) -> Result<super::StreamResult, super::StreamProcessError> {
        processor
            .process_stream(
                stream.boxed(),
                None,
                None,
                "session".into(),
                "turn".into(),
                "round".into(),
                "attempt".into(),
                1,
                cancellation,
            )
            .await
    }

    #[tokio::test]
    async fn batches_only_contiguous_params_for_the_same_tool() {
        let sink = Arc::new(RecordingEventSink::default());
        let processor = StreamProcessor::new(sink.clone());
        let mut snapshot = tool_params(0, None, r#"{"cmd":"actual"}"#);
        snapshot.tool_call.as_mut().unwrap().arguments_is_snapshot = true;
        let stream = iter(
            [
                tool_params(0, Some("a"), r#"{"cmd":""#),
                tool_params(0, None, "日"),
                tool_params(0, None, "志"),
                tool_params(1, Some("b"), r#"{"cmd":"pwd"}"#),
                tool_params(0, None, " recovered"),
                UnifiedResponse {
                    text: Some("intervening text".into()),
                    ..Default::default()
                },
                tool_params(0, None, r#""}"#),
                snapshot,
            ]
            .map(Ok),
        );
        let result = process_params_stream(&processor, stream, &CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(result.tool_calls[0].arguments, json!({"cmd": "actual"}));
        assert_eq!(result.tool_calls[1].arguments, json!({"cmd": "pwd"}));

        let events = sink.events.lock().await;
        let order = events
            .iter()
            .map(|event| match event {
                AgenticEvent::ToolEvent {
                    tool_event: ToolEventData::EarlyDetected { identity },
                    ..
                } => (identity.tool_id.as_str(), "detected"),
                AgenticEvent::ToolEvent {
                    tool_event: ToolEventData::ParamsPartial { identity, params },
                    ..
                } => (identity.tool_id.as_str(), params.as_str()),
                AgenticEvent::TextChunk { text, .. } => ("text", text.as_str()),
                event => panic!("unexpected event: {event:?}"),
            })
            .collect::<Vec<_>>();
        assert_eq!(
            order,
            [
                ("a", "detected"),
                ("a", r#"{"cmd":""#),
                ("a", "日志"),
                ("b", "detected"),
                ("b", r#"{"cmd":"pwd"}"#),
                ("a", " recovered"),
                ("text", "intervening text"),
                ("a", r#""}"#),
                ("a", r#"{"cmd":"actual"}"#),
            ]
        );
    }

    #[tokio::test]
    async fn flushes_params_at_byte_limit_and_while_provider_is_idle() {
        let sink = Arc::new(RecordingEventSink::default());
        let processor = StreamProcessor::new(sink.clone());
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let cancellation = CancellationToken::new();
        let stream = tokio_stream::wrappers::UnboundedReceiverStream::new(rx);
        let streaming = process_params_stream(&processor, stream, &cancellation);
        let inspect = async {
            let large = "x".repeat(TOOL_PARAMS_MAX_BYTES - 1);
            for response in [
                tool_params(0, Some("a"), r#"{"cmd":""#),
                tool_params(0, None, &large),
                tool_params(0, None, "y"),
                tool_params(0, None, r#""}"#),
            ] {
                tx.send(Ok(response)).unwrap();
            }
            tokio::time::timeout(Duration::from_secs(1), async {
                loop {
                    let events = sink.events.lock().await;
                    let params: Vec<_> = events
                        .iter()
                        .filter_map(|event| match event {
                            AgenticEvent::ToolEvent {
                                tool_event: ToolEventData::ParamsPartial { params, .. },
                                ..
                            } => Some(params.as_str()),
                            _ => None,
                        })
                        .collect();
                    if params.len() >= 3 {
                        assert_eq!(params, [r#"{"cmd":""#, &format!("{large}y"), r#""}"#]);
                        break;
                    }
                    drop(events);
                    tokio::time::sleep(Duration::from_millis(2)).await;
                }
            })
            .await
            .expect("pending params must flush with the provider stream still open");
            drop(tx);
        };
        let (result, ()) = tokio::join!(streaming, inspect);
        assert!(!result.unwrap().tool_calls[0].is_error);
    }

    #[tokio::test]
    async fn flushes_pending_params_before_cancelling_the_tool_and_turn() {
        let sink = Arc::new(RecordingEventSink::default());
        let processor = StreamProcessor::new(sink.clone());
        let cancellation = CancellationToken::new();
        let cancel_on_next_poll = cancellation.clone();
        let stream = iter(
            [
                tool_params(0, Some("a"), r#"{"cmd":""#),
                tool_params(0, None, "pwd"),
                tool_params(0, None, r#""}"#),
            ]
            .map(Ok),
        )
        .chain(futures::stream::poll_fn(move |_| {
            cancel_on_next_poll.cancel();
            std::task::Poll::Pending
        }));
        let result = process_params_stream(&processor, stream, &cancellation).await;
        assert!(matches!(
            result.unwrap_err().error,
            StreamProcessorError::Cancelled(_)
        ));
        let events = sink.events.lock().await;
        assert!(matches!(events.as_slice(),
            [AgenticEvent::ToolEvent { tool_event: ToolEventData::EarlyDetected { .. }, .. },
             AgenticEvent::ToolEvent { tool_event: ToolEventData::ParamsPartial { params: first, .. }, .. },
             AgenticEvent::ToolEvent { tool_event: ToolEventData::ParamsPartial { params: last, .. }, .. },
             AgenticEvent::ToolEvent { tool_event: ToolEventData::Cancelled { .. }, .. },
             AgenticEvent::DialogTurnCancelled { .. }] if format!("{first}{last}") == r#"{"cmd":"pwd"}"#
        ));
    }

    #[test]
    fn legacy_stream_observation_defaults_model_to_unknown() {
        let legacy = json!({"text":"answer", "usage":null});
        let response: UnifiedResponse = serde_json::from_value(legacy).unwrap();
        assert!(response.response_model.is_none());
        assert!(serde_json::to_value(&response)
            .unwrap()
            .get("response_model")
            .is_none());
        let reported = UnifiedResponse {
            response_model: Some("reported-snapshot".into()),
            ..Default::default()
        };
        let restored: UnifiedResponse =
            serde_json::from_value(serde_json::to_value(reported).unwrap()).unwrap();
        assert_eq!(
            restored.response_model.as_deref(),
            Some("reported-snapshot")
        );
    }

    #[tokio::test]
    async fn observed_model_survives_failure_without_becoming_effective_output_or_usage() {
        let processor = build_processor();
        let stream = iter(vec![
            Ok(UnifiedResponse {
                response_model: Some("reported-failed-model".into()),
                ..Default::default()
            }),
            Err(anyhow::Error::new(AiProviderError::classified(
                "Quota exhausted".into(),
                ErrorCategory::ProviderQuota,
            ))),
        ])
        .boxed();
        let failed = processor
            .process_stream(
                stream,
                None,
                None,
                "session".into(),
                "turn".into(),
                "round".into(),
                "attempt".into(),
                1,
                &CancellationToken::new(),
            )
            .await
            .unwrap_err();
        assert!(!failed.has_effective_output);
        assert!(failed.usage.is_none());
        assert_eq!(
            failed.response_model.as_deref(),
            Some("reported-failed-model")
        );
        let next = processor
            .process_stream(
                iter(vec![Ok(UnifiedResponse {
                    text: Some("Recovered".into()),
                    ..Default::default()
                })])
                .boxed(),
                None,
                None,
                "session".into(),
                "turn".into(),
                "next-round".into(),
                "next-attempt".into(),
                2,
                &CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(
            next.response_model, None,
            "a later attempt must not inherit an earlier response model"
        );
    }

    #[tokio::test]
    async fn observed_model_is_preserved_on_cancel_before_visible_output() {
        let processor = build_processor();
        let ready = Arc::new(tokio::sync::Notify::new());
        let observed = ready.clone();
        let stream = iter(vec![Ok(UnifiedResponse {
            response_model: Some("reported-before-cancel".into()),
            ..Default::default()
        })])
        .chain(futures::stream::once(async move {
            observed.notify_one();
            futures::future::pending::<anyhow::Result<UnifiedResponse>>().await
        }))
        .boxed();
        let cancellation = CancellationToken::new();
        let processing = processor.process_stream(
            stream,
            None,
            None,
            "session".into(),
            "turn".into(),
            "round".into(),
            "attempt".into(),
            1,
            &cancellation,
        );
        let cancel = async {
            ready.notified().await;
            cancellation.cancel();
        };
        let (result, ()) = tokio::time::timeout(Duration::from_secs(2), async {
            tokio::join!(processing, cancel)
        })
        .await
        .unwrap();
        let cancelled = result.unwrap_err();
        assert!(!cancelled.has_effective_output);
        assert!(cancelled.usage.is_none());
        assert_eq!(
            cancelled.response_model.as_deref(),
            Some("reported-before-cancel")
        );
    }

    #[tokio::test]
    async fn partial_output_does_not_hide_nonretryable_provider_rejections() {
        for category in [
            ErrorCategory::Auth,
            ErrorCategory::Permission,
            ErrorCategory::ProviderQuota,
            ErrorCategory::ProviderBilling,
            ErrorCategory::InvalidRequest,
            ErrorCategory::ContentPolicy,
            ErrorCategory::ContextOverflow,
            ErrorCategory::Network,
        ] {
            let mut provider_error =
                AiProviderError::classified("Rejected after partial text".into(), category);
            provider_error.delivery_uncertain = provider_error.category == ErrorCategory::Network;
            provider_error.provider_code = Some("fixture-rejection".into());
            let expected = provider_error.clone();
            let error = build_processor()
                .process_stream(
                    iter(vec![
                        Ok(UnifiedResponse {
                            text: Some("Partial text".into()),
                            response_model: Some("reported-snapshot".into()),
                            usage: Some(sample_usage(9)),
                            ..Default::default()
                        }),
                        Err(anyhow::Error::new(provider_error)),
                    ])
                    .boxed(),
                    None,
                    None,
                    "session".into(),
                    "turn".into(),
                    "round".into(),
                    "attempt".into(),
                    1,
                    &CancellationToken::new(),
                )
                .await
                .expect_err("deterministic rejection must remain a typed error after output");
            assert!(error.has_effective_output);
            assert_eq!(error.usage.unwrap().total_token_count, 9);
            assert_eq!(error.response_model.as_deref(), Some("reported-snapshot"));
            assert_eq!(error.error, StreamProcessorError::AiProvider(expected));
        }
    }

    #[tokio::test]
    async fn preserves_structured_provider_error_from_adapter_stream() {
        let processor = build_processor();
        let provider_error = AiProviderError::from_parts(
            "Request failed".to_string(),
            Some("openai".to_string()),
            Some("context_length_exceeded".to_string()),
            None,
        );
        let stream = iter(vec![Err::<UnifiedResponse, _>(anyhow::Error::new(
            provider_error,
        ))])
        .boxed();

        let result = processor
            .process_stream(
                stream,
                None,
                None,
                "session_1".to_string(),
                "turn_1".to_string(),
                "round_1".to_string(),
                "round_1:attempt:1".to_string(),
                1,
                &CancellationToken::new(),
            )
            .await
            .expect_err("provider error should fail the stream");

        match result.error {
            StreamProcessorError::AiProvider(error) => {
                assert_eq!(error.category, ErrorCategory::ContextOverflow);
                assert_eq!(
                    error.provider_code.as_deref(),
                    Some("context_length_exceeded")
                );
            }
            error => panic!("unexpected stream error: {error:?}"),
        }
    }

    #[tokio::test]
    async fn graceful_shutdown_emits_tool_cleanup_before_turn_cancellation() {
        let sink = Arc::new(RecordingEventSink::default());
        let processor = StreamProcessor::new(sink.clone());

        processor
            .graceful_shutdown(GracefulShutdownInput {
                session_id: "session_1".to_string(),
                turn_id: "turn_1".to_string(),
                round_id: "round_1".to_string(),
                attempt_id: "attempt_1".to_string(),
                attempt_index: 1,
                tool_calls: vec![ToolCall {
                    tool_id: "tool_1".to_string(),
                    tool_name: "Read".to_string(),
                    arguments: json!({}),
                    raw_arguments: None,
                    is_error: false,
                    parse_error: None,
                    recovered_from_truncation: false,
                    repair_kind: Default::default(),
                }],
                reason: "User cancelled stream processing".to_string(),
                suppress_cancel_lifecycle_event: false,
                suppress_failure_lifecycle_event: false,
            })
            .await;

        let events = sink.events.lock().await;
        assert_eq!(events.len(), 2);
        assert!(matches!(
            &events[0],
            AgenticEvent::ToolEvent {
                tool_event: ToolEventData::Cancelled { identity, .. },
                ..
            } if identity.tool_id == "tool_1"
        ));
        assert!(matches!(
            &events[1],
            AgenticEvent::DialogTurnCancelled { session_id, turn_id }
                if session_id == "session_1" && turn_id == "turn_1"
        ));
    }

    #[tokio::test]
    async fn graceful_shutdown_suppresses_turn_cancellation_for_coordinator_owned_lifecycle() {
        let sink = Arc::new(RecordingEventSink::default());
        let processor = StreamProcessor::new(sink.clone());

        processor
            .graceful_shutdown(GracefulShutdownInput {
                session_id: "session_1".to_string(),
                turn_id: "turn_1".to_string(),
                round_id: "round_1".to_string(),
                attempt_id: "attempt_1".to_string(),
                attempt_index: 1,
                tool_calls: vec![ToolCall {
                    tool_id: "tool_1".to_string(),
                    tool_name: "Read".to_string(),
                    arguments: json!({}),
                    raw_arguments: None,
                    is_error: false,
                    parse_error: None,
                    recovered_from_truncation: false,
                    repair_kind: Default::default(),
                }],
                reason: "User cancelled stream processing".to_string(),
                suppress_cancel_lifecycle_event: true,
                suppress_failure_lifecycle_event: false,
            })
            .await;

        let events = sink.events.lock().await;
        assert_eq!(events.len(), 1);
        assert!(matches!(
            &events[0],
            AgenticEvent::ToolEvent {
                tool_event: ToolEventData::Cancelled { identity, .. },
                ..
            } if identity.tool_id == "tool_1"
        ));
    }

    #[tokio::test]
    async fn graceful_shutdown_suppresses_turn_failure_when_caller_owns_retries() {
        let sink = Arc::new(RecordingEventSink::default());
        let processor = StreamProcessor::new(sink.clone());

        processor
            .graceful_shutdown(GracefulShutdownInput {
                session_id: "session_1".to_string(),
                turn_id: "turn_1".to_string(),
                round_id: "round_1".to_string(),
                attempt_id: "attempt_1".to_string(),
                attempt_index: 1,
                tool_calls: vec![ToolCall {
                    tool_id: "tool_1".to_string(),
                    tool_name: "Read".to_string(),
                    arguments: json!({}),
                    raw_arguments: None,
                    is_error: false,
                    parse_error: None,
                    recovered_from_truncation: false,
                    repair_kind: Default::default(),
                }],
                reason: "SSE Parsing Error: truncated".to_string(),
                suppress_cancel_lifecycle_event: true,
                suppress_failure_lifecycle_event: true,
            })
            .await;

        let events = sink.events.lock().await;
        assert_eq!(events.len(), 1);
        assert!(matches!(
            &events[0],
            AgenticEvent::ToolEvent {
                tool_event: ToolEventData::Failed { identity, .. },
                ..
            } if identity.tool_id == "tool_1"
        ));
    }

    #[tokio::test]
    async fn watchdog_times_out_when_stream_only_emits_empty_metadata_chunks() {
        let processor = build_processor();
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let producer = tokio::spawn(async move {
            loop {
                if tx
                    .send(Ok(UnifiedResponse {
                        response_model: Some("model-keepalive".to_string()),
                        ..Default::default()
                    }))
                    .is_err()
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        });
        let stream = tokio_stream::wrappers::UnboundedReceiverStream::new(rx);
        let result = tokio::time::timeout(
            Duration::from_millis(500),
            processor.process_stream(
                stream.boxed(),
                Some(Duration::from_millis(40)),
                None,
                "session".into(),
                "turn".into(),
                "round".into(),
                "attempt".into(),
                1,
                &CancellationToken::new(),
            ),
        )
        .await
        .expect("watchdog must fire even while empty metadata chunks keep arriving");
        producer.abort();

        let err = result.expect_err("stream with only metadata chunks must time out");
        assert!(matches!(
            err.error,
            StreamProcessorError::AiClient(ref msg) if msg.contains("watchdog timeout")
        ));
    }

    #[test]
    fn derives_watchdog_timeout_from_stream_idle_timeout() {
        assert_eq!(StreamProcessor::derive_watchdog_timeout(None), None);
        assert_eq!(
            StreamProcessor::derive_watchdog_timeout(Some(Duration::from_secs(10))),
            Some(Duration::from_secs(12))
        );
    }

    #[test]
    fn recognizes_responses_api_output_limit_finish_reasons() {
        assert!(is_token_limit_finish_reason("incomplete:max_output_tokens"));
        assert!(is_token_limit_finish_reason("incomplete:max_tokens"));
        assert!(!is_token_limit_finish_reason("incomplete:content_filter"));
    }

    #[test]
    fn sse_log_collector_retains_tail_with_byte_limit() {
        let mut collector = SseLogCollector::new(SseLogConfig {
            max_output: None,
            max_retained_bytes: 6,
        });

        collector.push("abcd".to_string());
        collector.push("ef".to_string());
        collector.push("ghi".to_string());

        assert_eq!(collector.len(), 2);
        assert_eq!(collector.dropped_events, 1);
        assert_eq!(collector.dropped_bytes, 4);
        assert_eq!(
            collector.buffer.iter().cloned().collect::<Vec<_>>(),
            vec!["ef".to_string(), "ghi".to_string()]
        );
    }

    #[test]
    fn sse_log_collector_tracks_fully_omitted_events() {
        let mut collector = SseLogCollector::new(SseLogConfig {
            max_output: None,
            max_retained_bytes: 3,
        });

        collector.push("abcd".to_string());

        assert!(collector.is_empty());
        assert_eq!(collector.dropped_events, 1);
        assert_eq!(collector.dropped_bytes, 4);
        assert_eq!(
            collector.format_history_message().as_deref(),
            Some("SSE history (0 retained of 1 events, 4 bytes omitted):\n")
        );
    }

    fn sample_usage(total_tokens: u32) -> UnifiedTokenUsage {
        UnifiedTokenUsage {
            prompt_token_count: 1,
            candidates_token_count: total_tokens.saturating_sub(1),
            total_token_count: total_tokens,
            reasoning_token_count: None,
            cached_content_token_count: None,
            cache_creation_token_count: None,
        }
    }

    fn memory_hidden_tag() -> HiddenTextTag {
        HiddenTextTag::new(
            "memory_citation",
            "<openbitfun-mem-citation>",
            "</openbitfun-mem-citation>",
        )
    }

    #[tokio::test]
    async fn strips_hidden_text_tags_across_stream_chunks() {
        let sink = Arc::new(RecordingEventSink::default());
        let processor = StreamProcessor::new(sink.clone());
        let stream = iter(vec![
            Ok(UnifiedResponse {
                text: Some("hello <openbitfun-mem-".to_string()),
                ..Default::default()
            }),
            Ok(UnifiedResponse {
                text: Some(
                    "citation><citation_entries>\nMEMORY.md:1-2|note=[x]\n</citation_entries></openbitfun-mem-citation> world"
                        .to_string(),
                ),
                ..Default::default()
            }),
        ])
        .boxed();

        let result = processor
            .process_stream_with_options(
                stream,
                None,
                None,
                "session_1".to_string(),
                "turn_1".to_string(),
                "round_1".to_string(),
                "round_1:attempt:1".to_string(),
                1,
                &CancellationToken::new(),
                StreamProcessOptions {
                    hidden_text_tags: vec![memory_hidden_tag()],
                    ..Default::default()
                },
            )
            .await
            .expect("stream result");

        assert_eq!(result.full_text, "hello  world");
        assert_eq!(result.hidden_text_blocks.len(), 1);
        assert_eq!(result.hidden_text_blocks[0].name, "memory_citation");
        assert!(result.hidden_text_blocks[0]
            .payload
            .contains("MEMORY.md:1-2"));

        let events = sink.events.lock().await;
        let text_chunks = events
            .iter()
            .filter_map(|event| match event {
                AgenticEvent::TextChunk { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(text_chunks, vec!["hello ", " world"]);
        assert!(!text_chunks
            .iter()
            .any(|text| text.contains("<openbitfun-mem-citation>")));
    }

    #[tokio::test]
    async fn auto_closes_unterminated_hidden_text_tag_on_stream_end() {
        let processor = build_processor();
        let stream = iter(vec![Ok(UnifiedResponse {
            text: Some("hello<openbitfun-mem-citation>payload".to_string()),
            ..Default::default()
        })])
        .boxed();

        let result = processor
            .process_stream_with_options(
                stream,
                None,
                None,
                "session_1".to_string(),
                "turn_1".to_string(),
                "round_1".to_string(),
                "round_1:attempt:1".to_string(),
                1,
                &CancellationToken::new(),
                StreamProcessOptions {
                    hidden_text_tags: vec![memory_hidden_tag()],
                    ..Default::default()
                },
            )
            .await
            .expect("stream result");

        assert_eq!(result.full_text, "hello");
        assert_eq!(result.hidden_text_blocks[0].payload, "payload");
    }

    #[tokio::test]
    async fn recovers_partial_text_when_cancellation_allows_partial_recovery() {
        let processor = build_processor();
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        tx.send(Ok(UnifiedResponse {
            text: Some("Partial reviewer evidence.".to_string()),
            ..Default::default()
        }))
        .expect("send partial chunk");
        let _keep_stream_open = tx;
        let cancellation_token = CancellationToken::new();
        let cancel_clone = cancellation_token.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            cancel_clone.cancel();
        });

        let result = processor
            .process_stream_with_options(
                tokio_stream::wrappers::UnboundedReceiverStream::new(rx).boxed(),
                None,
                None,
                "session_1".to_string(),
                "turn_1".to_string(),
                "round_1".to_string(),
                "round_1:attempt:1".to_string(),
                1,
                &cancellation_token,
                StreamProcessOptions {
                    recover_partial_on_cancel: true,
                    ..Default::default()
                },
            )
            .await
            .expect("partial stream result");

        assert_eq!(result.full_text, "Partial reviewer evidence.");
        assert!(result
            .partial_recovery_reason
            .as_deref()
            .is_some_and(|reason| reason.contains("cancelled")));
    }

    #[tokio::test]
    async fn keeps_collecting_tool_args_across_usage_chunks() {
        let processor = build_processor();
        let stream = iter(vec![
            Ok(UnifiedResponse {
                tool_call: Some(UnifiedToolCall {
                    tool_call_index: None,
                    id: Some("call_1".to_string()),
                    name: Some("tool_a".to_string()),
                    arguments: Some("{\"a\":".to_string()),
                    arguments_is_snapshot: false,
                }),
                usage: Some(sample_usage(5)),
                ..Default::default()
            }),
            Ok(UnifiedResponse {
                tool_call: Some(UnifiedToolCall {
                    tool_call_index: None,
                    id: None,
                    name: None,
                    arguments: Some("1}".to_string()),
                    arguments_is_snapshot: false,
                }),
                usage: Some(sample_usage(7)),
                ..Default::default()
            }),
        ])
        .boxed();

        let result = processor
            .process_stream(
                stream,
                None,
                None,
                "session_1".to_string(),
                "turn_1".to_string(),
                "round_1".to_string(),
                "round_1:attempt:1".to_string(),
                1,
                &CancellationToken::new(),
            )
            .await
            .expect("stream result");

        assert_eq!(result.tool_calls.len(), 1);
        assert_eq!(result.tool_calls[0].tool_id, "call_1");
        assert_eq!(result.tool_calls[0].tool_name, "tool_a");
        assert_eq!(result.tool_calls[0].arguments, json!({"a": 1}));
        assert_eq!(
            result.tool_calls[0].raw_arguments.as_deref(),
            Some("{\"a\":1}")
        );
        assert!(!result.tool_calls[0].is_error);
        assert_eq!(result.usage.as_ref().map(|u| u.total_token_count), Some(7));
    }

    #[tokio::test]
    async fn an_unavailable_legacy_tool_name_only_emits_generic_argument_events() {
        let sink = Arc::new(RecordingEventSink::default());
        let processor = StreamProcessor::new(sink.clone());
        let stream = iter(vec![
            Ok(UnifiedResponse {
                tool_call: Some(UnifiedToolCall {
                    tool_call_index: None,
                    id: Some("call_genui".to_string()),
                    name: Some("GenerativeUI".to_string()),
                    arguments: Some(
                        r#"{"messages":[{"createSurface":{"id":"app","source":{"kind":"openui-lang","content":"root = Text("#.to_string(),
                    ),
                    arguments_is_snapshot: false,
                }),
                ..Default::default()
            }),
            Ok(UnifiedResponse {
                tool_call: Some(UnifiedToolCall {
                    tool_call_index: None,
                    id: None,
                    name: None,
                    arguments: Some(r#"hello)"}}}]}"#.to_string()),
                    arguments_is_snapshot: false,
                }),
                ..Default::default()
            }),
        ])
        .boxed();

        let result = processor
            .process_stream(
                stream,
                None,
                None,
                "session_1".to_string(),
                "turn_1".to_string(),
                "round_1".to_string(),
                "round_1:attempt:1".to_string(),
                1,
                &CancellationToken::new(),
            )
            .await
            .expect("stream result");

        assert!(result.has_effective_output);
        assert!(result.first_visible_output_ms.is_some());
        let events = sink.events.lock().await;
        assert_eq!(
            result.tool_calls[0].arguments["messages"][0]["createSurface"]["source"]["content"],
            "root = Text(hello)"
        );
        assert!(events.iter().any(|event| matches!(
            event,
            AgenticEvent::ToolEvent {
                tool_event: ToolEventData::ParamsPartial { .. },
                ..
            }
        )));
        assert!(!events.iter().any(|event| matches!(
            event,
            AgenticEvent::ToolEvent {
                tool_event: ToolEventData::GenUIStream { .. },
                ..
            }
        )));
    }

    #[tokio::test]
    async fn marks_token_limit_truncated_text_as_partial_recovery() {
        let processor = build_processor();
        let stream = iter(vec![
            Ok(UnifiedResponse {
                text: Some("{\"slides\": [{\"title\": \"cut off".to_string()),
                ..Default::default()
            }),
            Ok(UnifiedResponse {
                finish_reason: Some("length".to_string()),
                ..Default::default()
            }),
        ])
        .boxed();

        let result = processor
            .process_stream(
                stream,
                None,
                None,
                "session_1".to_string(),
                "turn_1".to_string(),
                "round_1".to_string(),
                "round_1:attempt:1".to_string(),
                1,
                &CancellationToken::new(),
            )
            .await
            .expect("stream result");

        assert!(result
            .partial_recovery_reason
            .as_deref()
            .is_some_and(|reason| reason.contains("output token limit")));
    }

    #[tokio::test]
    async fn natural_stop_finish_reason_is_not_partial_recovery() {
        let processor = build_processor();
        let stream = iter(vec![
            Ok(UnifiedResponse {
                text: Some("complete answer".to_string()),
                ..Default::default()
            }),
            Ok(UnifiedResponse {
                finish_reason: Some("stop".to_string()),
                ..Default::default()
            }),
        ])
        .boxed();

        let result = processor
            .process_stream(
                stream,
                None,
                None,
                "session_1".to_string(),
                "turn_1".to_string(),
                "round_1".to_string(),
                "round_1:attempt:1".to_string(),
                1,
                &CancellationToken::new(),
            )
            .await
            .expect("stream result");

        assert!(result.partial_recovery_reason.is_none());
    }

    #[tokio::test]
    async fn token_limit_with_tool_calls_is_not_partial_recovery() {
        let processor = build_processor();
        let stream = iter(vec![
            Ok(UnifiedResponse {
                tool_call: Some(UnifiedToolCall {
                    tool_call_index: None,
                    id: Some("call_1".to_string()),
                    name: Some("tool_a".to_string()),
                    arguments: Some("{\"a\":1}".to_string()),
                    arguments_is_snapshot: false,
                }),
                ..Default::default()
            }),
            Ok(UnifiedResponse {
                finish_reason: Some("MAX_TOKENS".to_string()),
                ..Default::default()
            }),
        ])
        .boxed();

        let result = processor
            .process_stream(
                stream,
                None,
                None,
                "session_1".to_string(),
                "turn_1".to_string(),
                "round_1".to_string(),
                "round_1:attempt:1".to_string(),
                1,
                &CancellationToken::new(),
            )
            .await
            .expect("stream result");

        // Tool-call rounds continue through the normal round loop.
        assert!(result.partial_recovery_reason.is_none());
    }

    #[tokio::test]
    async fn whitespace_only_text_is_not_effective_output() {
        let processor = build_processor();
        let stream = iter(vec![Ok(UnifiedResponse {
            text: Some("\n\n ".to_string()),
            ..Default::default()
        })])
        .boxed();

        let result = processor
            .process_stream(
                stream,
                None,
                None,
                "session_1".to_string(),
                "turn_1".to_string(),
                "round_1".to_string(),
                "round_1:attempt:1".to_string(),
                1,
                &CancellationToken::new(),
            )
            .await
            .expect("stream result");

        assert_eq!(result.full_text, "\n\n ");
        assert!(!result.has_effective_output);
        assert_eq!(result.first_visible_output_ms, None);
    }

    #[tokio::test]
    async fn finalizes_tool_after_same_chunk_finish_reason() {
        let processor = build_processor();
        let stream = iter(vec![Ok(UnifiedResponse {
            tool_call: Some(UnifiedToolCall {
                tool_call_index: None,
                id: Some("call_1".to_string()),
                name: Some("tool_a".to_string()),
                arguments: Some("{\"a\":1}".to_string()),
                arguments_is_snapshot: false,
            }),
            usage: Some(sample_usage(9)),
            finish_reason: Some("tool_calls".to_string()),
            ..Default::default()
        })])
        .boxed();

        let result = processor
            .process_stream(
                stream,
                None,
                None,
                "session_1".to_string(),
                "turn_1".to_string(),
                "round_1".to_string(),
                "round_1:attempt:1".to_string(),
                1,
                &CancellationToken::new(),
            )
            .await
            .expect("stream result");

        assert_eq!(result.tool_calls.len(), 1);
        assert_eq!(result.tool_calls[0].arguments, json!({"a": 1}));
        assert_eq!(result.usage.as_ref().map(|u| u.total_token_count), Some(9));
    }

    #[tokio::test]
    async fn skips_duplicate_finalized_tool_call_id_from_tail_chunks() {
        let processor = build_processor();
        let stream = iter(vec![
            Ok(UnifiedResponse {
                tool_call: Some(UnifiedToolCall {
                    tool_call_index: None,
                    id: Some("call_1".to_string()),
                    name: Some("tool_a".to_string()),
                    arguments: Some("{\"a\":1}".to_string()),
                    arguments_is_snapshot: false,
                }),
                finish_reason: Some("tool_calls".to_string()),
                ..Default::default()
            }),
            Ok(UnifiedResponse {
                tool_call: Some(UnifiedToolCall {
                    tool_call_index: None,
                    id: Some("call_1".to_string()),
                    name: Some("tool_a".to_string()),
                    arguments: Some("{\"a\":1}".to_string()),
                    arguments_is_snapshot: false,
                }),
                ..Default::default()
            }),
        ])
        .boxed();

        let result = processor
            .process_stream(
                stream,
                None,
                None,
                "session_1".to_string(),
                "turn_1".to_string(),
                "round_1".to_string(),
                "round_1:attempt:1".to_string(),
                1,
                &CancellationToken::new(),
            )
            .await
            .expect("stream result");

        assert_eq!(result.tool_calls.len(), 1);
        assert_eq!(result.tool_calls[0].tool_id, "call_1");
        assert_eq!(result.tool_calls[0].arguments, json!({"a": 1}));
    }

    #[tokio::test]
    async fn does_not_repair_tool_args_with_one_extra_trailing_right_brace() {
        let processor = build_processor();
        let stream = iter(vec![Ok(UnifiedResponse {
            tool_call: Some(UnifiedToolCall {
                tool_call_index: None,
                id: Some("call_1".to_string()),
                name: Some("tool_a".to_string()),
                arguments: Some("{\"a\":1}}".to_string()),
                arguments_is_snapshot: false,
            }),
            finish_reason: Some("tool_calls".to_string()),
            ..Default::default()
        })])
        .boxed();

        let result = processor
            .process_stream(
                stream,
                None,
                None,
                "session_1".to_string(),
                "turn_1".to_string(),
                "round_1".to_string(),
                "round_1:attempt:1".to_string(),
                1,
                &CancellationToken::new(),
            )
            .await
            .expect("stream result");

        assert_eq!(result.tool_calls.len(), 1);
        assert_eq!(result.tool_calls[0].tool_id, "call_1");
        assert_eq!(result.tool_calls[0].tool_name, "tool_a");
        assert_eq!(result.tool_calls[0].arguments, json!({}));
        assert_eq!(
            result.tool_calls[0].raw_arguments.as_deref(),
            Some("{\"a\":1}}")
        );
        assert!(result.tool_calls[0].is_error);
    }

    #[tokio::test]
    async fn repairs_non_write_arguments_only_for_typed_normal_tool_use_completion() {
        let processor = build_processor();
        let stream = iter(vec![Ok(UnifiedResponse {
            tool_call: Some(UnifiedToolCall {
                tool_call_index: None,
                id: Some("call_1".to_string()),
                name: Some("Read".to_string()),
                arguments: Some(r#"{"path":"src/main.rs" "line_end":4}"#.to_string()),
                arguments_is_snapshot: false,
            }),
            tool_call_completion: Some(ToolCallCompletion::NormalToolUse),
            finish_reason: Some("tool_calls".to_string()),
            ..Default::default()
        })])
        .boxed();

        let result = processor
            .process_stream_with_options(
                stream,
                None,
                None,
                "session_1".to_string(),
                "turn_1".to_string(),
                "round_1".to_string(),
                "round_1:attempt:1".to_string(),
                1,
                &CancellationToken::new(),
                StreamProcessOptions {
                    allow_normal_tool_json_repair: true,
                    ..Default::default()
                },
            )
            .await
            .expect("stream result");

        assert_eq!(result.tool_calls.len(), 1);
        assert!(!result.tool_calls[0].is_error);
        assert_eq!(
            result.tool_calls[0].repair_kind,
            ToolArgumentRepairKind::PermissiveNormalToolJsonRepair
        );
        assert_eq!(
            result.tool_calls[0].arguments,
            json!({"path": "src/main.rs", "line_end": 4})
        );
    }

    #[tokio::test]
    async fn does_not_repair_non_write_arguments_after_output_limit() {
        let processor = build_processor();
        let stream = iter(vec![Ok(UnifiedResponse {
            tool_call: Some(UnifiedToolCall {
                tool_call_index: None,
                id: Some("call_1".to_string()),
                name: Some("Read".to_string()),
                arguments: Some(r#"{"path":"src/main.rs" "line_end":4}"#.to_string()),
                arguments_is_snapshot: false,
            }),
            tool_call_completion: Some(ToolCallCompletion::OutputLimit),
            finish_reason: Some("length".to_string()),
            ..Default::default()
        })])
        .boxed();

        let result = processor
            .process_stream_with_options(
                stream,
                None,
                None,
                "session_1".to_string(),
                "turn_1".to_string(),
                "round_1".to_string(),
                "round_1:attempt:1".to_string(),
                1,
                &CancellationToken::new(),
                StreamProcessOptions {
                    allow_normal_tool_json_repair: true,
                    ..Default::default()
                },
            )
            .await
            .expect("stream result");

        assert_eq!(result.tool_calls.len(), 1);
        assert!(result.tool_calls[0].is_error);
        assert_eq!(
            result.tool_calls[0].repair_kind,
            ToolArgumentRepairKind::None
        );
    }

    #[tokio::test]
    async fn replaces_tool_args_when_snapshot_chunk_arrives() {
        let processor = build_processor();
        let stream = iter(vec![
            Ok(UnifiedResponse {
                tool_call: Some(UnifiedToolCall {
                    tool_call_index: None,
                    id: Some("call_1".to_string()),
                    name: Some("tool_a".to_string()),
                    arguments: Some("{\"city\":\"Bei".to_string()),
                    arguments_is_snapshot: false,
                }),
                ..Default::default()
            }),
            Ok(UnifiedResponse {
                tool_call: Some(UnifiedToolCall {
                    tool_call_index: None,
                    id: None,
                    name: None,
                    arguments: Some("{\"city\":\"Beijing\"}".to_string()),
                    arguments_is_snapshot: true,
                }),
                finish_reason: Some("tool_calls".to_string()),
                ..Default::default()
            }),
        ])
        .boxed();

        let result = processor
            .process_stream(
                stream,
                None,
                None,
                "session_1".to_string(),
                "turn_1".to_string(),
                "round_1".to_string(),
                "round_1:attempt:1".to_string(),
                1,
                &CancellationToken::new(),
            )
            .await
            .expect("stream result");

        assert_eq!(result.tool_calls.len(), 1);
        assert_eq!(result.tool_calls[0].tool_id, "call_1");
        assert_eq!(result.tool_calls[0].tool_name, "tool_a");
        assert_eq!(result.tool_calls[0].arguments, json!({"city": "Beijing"}));
        assert_eq!(
            result.tool_calls[0].raw_arguments.as_deref(),
            Some("{\"city\":\"Beijing\"}")
        );
        assert!(!result.tool_calls[0].is_error);
    }

    #[tokio::test]
    async fn keeps_interleaved_indexed_tool_calls_separate() {
        let processor = build_processor();
        let stream = iter(vec![
            Ok(UnifiedResponse {
                tool_call: Some(UnifiedToolCall {
                    tool_call_index: Some(0),
                    id: Some("call_0".to_string()),
                    name: Some("tool_a".to_string()),
                    arguments: None,
                    arguments_is_snapshot: false,
                }),
                ..Default::default()
            }),
            Ok(UnifiedResponse {
                tool_call: Some(UnifiedToolCall {
                    tool_call_index: Some(1),
                    id: Some("call_1".to_string()),
                    name: Some("tool_b".to_string()),
                    arguments: None,
                    arguments_is_snapshot: false,
                }),
                ..Default::default()
            }),
            Ok(UnifiedResponse {
                tool_call: Some(UnifiedToolCall {
                    tool_call_index: Some(0),
                    id: None,
                    name: None,
                    arguments: Some("{\"a\":1}".to_string()),
                    arguments_is_snapshot: false,
                }),
                ..Default::default()
            }),
            Ok(UnifiedResponse {
                tool_call: Some(UnifiedToolCall {
                    tool_call_index: Some(1),
                    id: None,
                    name: None,
                    arguments: Some("{\"b\":2}".to_string()),
                    arguments_is_snapshot: false,
                }),
                finish_reason: Some("tool_calls".to_string()),
                ..Default::default()
            }),
        ])
        .boxed();

        let result = processor
            .process_stream(
                stream,
                None,
                None,
                "session_1".to_string(),
                "turn_1".to_string(),
                "round_1".to_string(),
                "round_1:attempt:1".to_string(),
                1,
                &CancellationToken::new(),
            )
            .await
            .expect("stream result");

        assert_eq!(result.tool_calls.len(), 2);
        assert_eq!(result.tool_calls[0].tool_id, "call_0");
        assert_eq!(result.tool_calls[0].tool_name, "tool_a");
        assert_eq!(result.tool_calls[0].arguments, json!({"a": 1}));
        assert_eq!(result.tool_calls[1].tool_id, "call_1");
        assert_eq!(result.tool_calls[1].tool_name, "tool_b");
        assert_eq!(result.tool_calls[1].arguments, json!({"b": 2}));
    }

    #[tokio::test]
    async fn preserves_empty_reasoning_presence_for_replay() {
        let processor = build_processor();
        let stream = iter(vec![Ok(UnifiedResponse {
            reasoning_content: Some(String::new()),
            finish_reason: Some("stop".to_string()),
            ..Default::default()
        })])
        .boxed();

        let result = processor
            .process_stream(
                stream,
                None,
                None,
                "session_1".to_string(),
                "turn_1".to_string(),
                "round_1".to_string(),
                "round_1:attempt:1".to_string(),
                1,
                &CancellationToken::new(),
            )
            .await
            .expect("stream result");

        assert!(result.reasoning_content_present);
        assert!(result.full_thinking.is_empty());
        assert!(!result.has_effective_output);
    }

    #[tokio::test]
    async fn keeps_reasoning_and_summary_streams_separate_and_prefers_summary() {
        let sink = Arc::new(RecordingEventSink::default());
        let processor = StreamProcessor::new(sink.clone());
        let stream = iter(vec![
            Ok(UnifiedResponse {
                reasoning_content: Some("private ".to_string()),
                reasoning_content_kind: Some(ReasoningContentKind::Reasoning),
                ..Default::default()
            }),
            Ok(UnifiedResponse {
                reasoning_content: Some("chain".to_string()),
                reasoning_content_kind: Some(ReasoningContentKind::Reasoning),
                ..Default::default()
            }),
            Ok(UnifiedResponse {
                reasoning_content: Some("display ".to_string()),
                reasoning_content_kind: Some(ReasoningContentKind::Summary),
                ..Default::default()
            }),
            Ok(UnifiedResponse {
                reasoning_content: Some("summary".to_string()),
                reasoning_content_kind: Some(ReasoningContentKind::Summary),
                finish_reason: Some("stop".to_string()),
                ..Default::default()
            }),
        ])
        .boxed();

        let result = processor
            .process_stream(
                stream,
                None,
                None,
                "session_1".to_string(),
                "turn_1".to_string(),
                "round_1".to_string(),
                "round_1:attempt:1".to_string(),
                1,
                &CancellationToken::new(),
            )
            .await
            .expect("stream result");

        assert_eq!(result.full_thinking, "display summary");
        assert_eq!(
            result.reasoning_content_kind,
            Some(ReasoningContentKind::Summary)
        );

        let events = sink.events.lock().await;
        let thinking_events = events
            .iter()
            .filter(|event| matches!(event, AgenticEvent::ThinkingChunk { .. }))
            .collect::<Vec<_>>();
        assert!(thinking_events.iter().any(|event| matches!(
            event,
            AgenticEvent::ThinkingChunk {
                reasoning_kind: Some(ReasoningContentKind::Reasoning),
                ..
            }
        )));
        assert!(thinking_events.iter().any(|event| matches!(
            event,
            AgenticEvent::ThinkingChunk {
                reasoning_kind: Some(ReasoningContentKind::Summary),
                ..
            }
        )));
        assert_eq!(
            thinking_events
                .iter()
                .filter(|event| matches!(event, AgenticEvent::ThinkingChunk { is_end: true, .. }))
                .count(),
            2
        );
    }

    #[tokio::test]
    async fn carries_complete_model_response_replay_to_stream_result() {
        let processor = build_processor();
        let stream = iter(vec![
            Ok(UnifiedResponse {
                text: Some("done".to_string()),
                ..Default::default()
            }),
            Ok(UnifiedResponse {
                model_response_replay: Some(ModelResponseReplayCapture {
                    protocol: "openai_responses".to_string(),
                    items: vec![
                        ModelResponseReplayItem::OpaqueReasoning {
                            item_id: Some("rs_1".to_string()),
                            summary: vec![],
                            content: Some(vec![obf_agent_core::types::ModelReasoningContentPart {
                                text: "provider reasoning".to_string(),
                            }]),
                            opaque_state: "opaque".to_string(),
                        },
                        ModelResponseReplayItem::AssistantMessage {
                            phase: None,
                            text: None,
                        },
                    ],
                }),
                finish_reason: Some("stop".to_string()),
                ..Default::default()
            }),
        ])
        .boxed();

        let result = processor
            .process_stream(
                stream,
                None,
                None,
                "session_1".to_string(),
                "turn_1".to_string(),
                "round_1".to_string(),
                "round_1:attempt:1".to_string(),
                1,
                &CancellationToken::new(),
            )
            .await
            .expect("stream result");

        let replay = result.model_response_replay.expect("replay capture");
        assert_eq!(replay.protocol, "openai_responses");
        assert_eq!(replay.items.len(), 2);
        assert!(matches!(
            &replay.items[0],
            ModelResponseReplayItem::OpaqueReasoning { content: Some(content), .. }
                if content.len() == 1 && content[0].text == "provider reasoning"
        ));
    }

    #[tokio::test]
    async fn reasoning_only_token_limit_truncation_surfaces_finish_reason() {
        for reason in [
            "length",
            "max_tokens",
            "MAX_TOKENS",
            "incomplete:max_output_tokens",
        ] {
            let processor = build_processor();
            let stream = iter(vec![
                Ok(UnifiedResponse {
                    reasoning_content: Some("Deep proof search...".to_string()),
                    ..Default::default()
                }),
                Ok(UnifiedResponse {
                    text: Some("\n\n ".to_string()),
                    ..Default::default()
                }),
                Ok(UnifiedResponse {
                    finish_reason: Some(reason.to_string()),
                    ..Default::default()
                }),
            ])
            .boxed();

            let result = processor
                .process_stream(
                    stream,
                    None,
                    None,
                    "session_1".to_string(),
                    "turn_1".to_string(),
                    "round_1".to_string(),
                    "round_1:attempt:1".to_string(),
                    1,
                    &CancellationToken::new(),
                )
                .await
                .expect("stream result");

            assert_eq!(result.finish_reason.as_deref(), Some(reason));
            assert!(result.partial_recovery_reason.is_none());
            assert!(!result.has_effective_output);
            assert!(
                result.is_reasoning_only_token_limit_truncation(),
                "finish_reason={reason} with reasoning-only output must be classified as reasoning-only token-limit truncation"
            );
        }

        // Opaque reasoning replay with token-limit finish also counts as reasoning-only truncation.
        let processor = build_processor();
        let stream = iter(vec![Ok(UnifiedResponse {
            model_response_replay: Some(ModelResponseReplayCapture {
                protocol: "openai_responses".to_string(),
                items: vec![ModelResponseReplayItem::OpaqueReasoning {
                    item_id: Some("rs_1".to_string()),
                    summary: vec![],
                    content: None,
                    opaque_state: "encrypted".to_string(),
                }],
            }),
            finish_reason: Some("incomplete:max_output_tokens".to_string()),
            ..Default::default()
        })])
        .boxed();
        let result = processor
            .process_stream(
                stream,
                None,
                None,
                "session_1".to_string(),
                "turn_1".to_string(),
                "round_1".to_string(),
                "round_1:attempt:1".to_string(),
                1,
                &CancellationToken::new(),
            )
            .await
            .expect("stream result");
        assert!(result.is_reasoning_only_token_limit_truncation());
    }

    #[tokio::test]
    async fn empty_and_non_length_streams_are_not_reasoning_only_token_limit_truncation() {
        let cases: Vec<(&str, Vec<UnifiedResponse>)> = vec![
            ("empty stream", vec![]),
            (
                "stop with reasoning only",
                vec![
                    UnifiedResponse {
                        reasoning_content: Some("Thinking...".to_string()),
                        ..Default::default()
                    },
                    UnifiedResponse {
                        finish_reason: Some("stop".to_string()),
                        ..Default::default()
                    },
                ],
            ),
            (
                "length with zero reasoning",
                vec![
                    UnifiedResponse {
                        reasoning_content: Some(String::new()),
                        ..Default::default()
                    },
                    UnifiedResponse {
                        finish_reason: Some("length".to_string()),
                        ..Default::default()
                    },
                ],
            ),
            (
                "length with visible text",
                vec![
                    UnifiedResponse {
                        reasoning_content: Some("Thinking...".to_string()),
                        ..Default::default()
                    },
                    UnifiedResponse {
                        text: Some("Partial answer".to_string()),
                        ..Default::default()
                    },
                    UnifiedResponse {
                        finish_reason: Some("length".to_string()),
                        ..Default::default()
                    },
                ],
            ),
            (
                "length with tool call",
                vec![
                    UnifiedResponse {
                        reasoning_content: Some("Thinking...".to_string()),
                        ..Default::default()
                    },
                    UnifiedResponse {
                        tool_call: Some(UnifiedToolCall {
                            tool_call_index: Some(0),
                            id: Some("call_1".to_string()),
                            name: Some("Read".to_string()),
                            arguments: Some(r#"{"path":"a.rs"}"#.to_string()),
                            arguments_is_snapshot: false,
                        }),
                        finish_reason: Some("length".to_string()),
                        ..Default::default()
                    },
                ],
            ),
        ];

        for (label, chunks) in cases {
            let processor = build_processor();
            let stream = iter(chunks.into_iter().map(Ok)).boxed();
            let result = processor
                .process_stream(
                    stream,
                    None,
                    None,
                    "session_1".to_string(),
                    "turn_1".to_string(),
                    "round_1".to_string(),
                    "round_1:attempt:1".to_string(),
                    1,
                    &CancellationToken::new(),
                )
                .await
                .expect("stream result");
            assert!(
                !result.is_reasoning_only_token_limit_truncation(),
                "case `{label}` must not be classified as reasoning-only token-limit truncation"
            );
        }
    }
}

//! Compatibility wrapper for the extracted agent stream processor.

use crate::agentic::core::ToolCall;
use crate::agentic::events::{AgenticEvent, EventPriority, EventQueue};
use crate::util::errors::OpenBitFunError;
use crate::util::types::ai::GeminiUsage;
use futures::stream::BoxStream;
use openbitfun_agent_stream::StreamEventSink;
use openbitfun_core_types::ReasoningContentKind;
use openbitfun_product_domains::research_display::ResearchTextProjection;
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

pub use openbitfun_agent_stream::{
    is_token_limit_finish_reason, HiddenTextBlock, HiddenTextTag, ModelResponseReplayCapture,
    StreamProcessOptions, StreamProcessorError, ToolCall as StreamToolCall,
};

const MEMORY_CITATION_HIDDEN_TEXT_TAG: &str = "memory_citation";

/// Stream processing result exposed through openbitfun-core compatibility types.
#[derive(Debug, Clone)]
pub struct StreamResult {
    pub full_thinking: String,
    pub reasoning_content_kind: Option<ReasoningContentKind>,
    pub reasoning_content_present: bool,
    pub thinking_signature: Option<String>,
    pub full_text: String,
    pub hidden_text_blocks: Vec<HiddenTextBlock>,
    pub tool_calls: Vec<ToolCall>,
    pub usage: Option<GeminiUsage>,
    pub response_model: Option<String>,
    pub provider_metadata: Option<Value>,
    pub model_response_replay: Option<ModelResponseReplayCapture>,
    pub has_effective_output: bool,
    pub first_chunk_ms: Option<u64>,
    pub first_visible_output_ms: Option<u64>,
    pub partial_recovery_reason: Option<String>,
    pub finish_reason: Option<String>,
}

impl StreamResult {
    /// True when the provider terminated the stream at the output token limit
    /// after producing only internal reasoning (no visible assistant text and
    /// no tool calls).
    pub fn is_reasoning_only_token_limit_truncation(&self) -> bool {
        openbitfun_agent_stream::is_reasoning_only_token_limit_truncation(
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

impl From<openbitfun_agent_stream::StreamResult> for StreamResult {
    fn from(result: openbitfun_agent_stream::StreamResult) -> Self {
        Self {
            full_thinking: result.full_thinking,
            reasoning_content_kind: result.reasoning_content_kind,
            reasoning_content_present: result.reasoning_content_present,
            thinking_signature: result.thinking_signature,
            full_text: result.full_text,
            hidden_text_blocks: result.hidden_text_blocks,
            tool_calls: result.tool_calls.into_iter().map(Into::into).collect(),
            usage: result.usage.map(Into::into),
            response_model: result.response_model,
            provider_metadata: result.provider_metadata,
            model_response_replay: result.model_response_replay,
            has_effective_output: result.has_effective_output,
            first_chunk_ms: result.first_chunk_ms,
            first_visible_output_ms: result.first_visible_output_ms,
            partial_recovery_reason: result.partial_recovery_reason,
            finish_reason: result.finish_reason,
        }
    }
}

/// Stream processing error exposed through openbitfun-core compatibility errors.
#[derive(Debug)]
pub struct StreamProcessError {
    pub error: OpenBitFunError,
    pub has_effective_output: bool,
    pub usage: Option<GeminiUsage>,
    pub response_model: Option<String>,
}

impl From<openbitfun_agent_stream::StreamProcessError> for StreamProcessError {
    fn from(error: openbitfun_agent_stream::StreamProcessError) -> Self {
        Self {
            error: error.error.into(),
            has_effective_output: error.has_effective_output,
            usage: error.usage.map(Into::into),
            response_model: error.response_model,
        }
    }
}

/// Core-facing stream processor wrapper.
pub struct StreamProcessor {
    event_queue: Arc<EventQueue>,
}

impl StreamProcessor {
    pub fn new(event_queue: Arc<EventQueue>) -> Self {
        Self { event_queue }
    }

    pub fn derive_watchdog_timeout(stream_idle_timeout: Option<Duration>) -> Option<Duration> {
        openbitfun_agent_stream::StreamProcessor::derive_watchdog_timeout(stream_idle_timeout)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn process_stream(
        &self,
        stream: BoxStream<'static, Result<openbitfun_ai_adapters::UnifiedResponse, anyhow::Error>>,
        watchdog_timeout: Option<Duration>,
        raw_sse_rx: Option<mpsc::UnboundedReceiver<String>>,
        session_id: String,
        dialog_turn_id: String,
        round_id: String,
        attempt_id: String,
        attempt_index: u32,
        cancellation_token: &CancellationToken,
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
        stream: BoxStream<'static, Result<openbitfun_ai_adapters::UnifiedResponse, anyhow::Error>>,
        watchdog_timeout: Option<Duration>,
        raw_sse_rx: Option<mpsc::UnboundedReceiver<String>>,
        session_id: String,
        dialog_turn_id: String,
        round_id: String,
        attempt_id: String,
        attempt_index: u32,
        cancellation_token: &CancellationToken,
        options: StreamProcessOptions,
    ) -> Result<StreamResult, StreamProcessError> {
        self.process_stream_with_projection(
            stream,
            watchdog_timeout,
            raw_sse_rx,
            session_id,
            dialog_turn_id,
            round_id,
            attempt_id,
            attempt_index,
            cancellation_token,
            options,
            false,
        )
        .await
    }

    /// Apply product display policy only at the event sink. The SDK still
    /// captures the unmodified response for model context, replay and storage.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn process_stream_with_projection(
        &self,
        stream: BoxStream<'static, Result<openbitfun_ai_adapters::UnifiedResponse, anyhow::Error>>,
        watchdog_timeout: Option<Duration>,
        raw_sse_rx: Option<mpsc::UnboundedReceiver<String>>,
        session_id: String,
        dialog_turn_id: String,
        round_id: String,
        attempt_id: String,
        attempt_index: u32,
        cancellation_token: &CancellationToken,
        options: StreamProcessOptions,
        research: bool,
    ) -> Result<StreamResult, StreamProcessError> {
        let options = with_default_hidden_text_tags(options);
        let sink = research.then(|| {
            Arc::new(ResearchStreamSink {
                event_queue: self.event_queue.clone(),
                projection: tokio::sync::Mutex::new(ResearchTextProjection::default()),
                identity: AgenticEvent::TextChunk {
                    session_id: session_id.clone(),
                    turn_id: dialog_turn_id.clone(),
                    round_id: round_id.clone(),
                    attempt_id: Some(attempt_id.clone()),
                    attempt_index: Some(attempt_index),
                    text: String::new(),
                },
            })
        });
        let inner = match &sink {
            Some(sink) => openbitfun_agent_stream::StreamProcessor::new(sink.clone()),
            None => openbitfun_agent_stream::StreamProcessor::new(self.event_queue.clone()),
        };
        let result = inner
            .process_stream_with_options(
                stream,
                watchdog_timeout,
                raw_sse_rx,
                session_id,
                dialog_turn_id,
                round_id,
                attempt_id,
                attempt_index,
                cancellation_token,
                options,
            )
            .await;
        if let Some(sink) = sink {
            sink.flush(true).await;
        }
        result.map(Into::into).map_err(Into::into)
    }
}

struct ResearchStreamSink {
    event_queue: Arc<EventQueue>,
    projection: tokio::sync::Mutex<ResearchTextProjection>,
    identity: AgenticEvent,
}

impl ResearchStreamSink {
    async fn flush(&self, terminal: bool) {
        let mut projection = self.projection.lock().await;
        let text = if terminal {
            projection.flush()
        } else {
            projection.flush_boundary()
        };
        drop(projection);
        if !text.is_empty() {
            let mut event = self.identity.clone();
            if let AgenticEvent::TextChunk { text: output, .. } = &mut event {
                *output = text;
            }
            let _ = self.event_queue.enqueue(event, None).await;
        }
    }
}

#[async_trait::async_trait]
impl StreamEventSink for ResearchStreamSink {
    async fn enqueue(&self, mut event: AgenticEvent, priority: Option<EventPriority>) {
        if let AgenticEvent::TextChunk { text, .. } = &mut event {
            *text = self.projection.lock().await.push_str(text);
            if text.is_empty() {
                return;
            }
        } else {
            // Complete any final marker before tool/lifecycle events, keeping
            // the same ordering for local delivery and the resumable journal.
            self.flush(false).await;
        }
        let _ = self.event_queue.enqueue(event, priority).await;
    }

    async fn enqueue_tool_arguments(&self, event: AgenticEvent, is_snapshot: bool) {
        self.flush(false).await;
        StreamEventSink::enqueue_tool_arguments(self.event_queue.as_ref(), event, is_snapshot)
            .await;
    }
}

fn with_default_hidden_text_tags(mut options: StreamProcessOptions) -> StreamProcessOptions {
    if options.hidden_text_tags.is_empty() {
        options.hidden_text_tags.push(HiddenTextTag::new(
            MEMORY_CITATION_HIDDEN_TEXT_TAG,
            "<openbitfun-mem-citation>",
            "</openbitfun-mem-citation>",
        ));
    }
    options
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn research_projection_keeps_raw_model_context_and_replayable_display() {
        use futures::StreamExt;
        let chunks = [
            "正在登记来源\n[[CITA",
            "TION:cit_001|high|false|https://example.org/paper]]\n",
            "[[PHASE:phase-3-debate-r1]]\n正在核查相互冲突的证据",
        ];
        let raw = chunks.concat();
        for research in [false, true] {
            let queue = Arc::new(EventQueue::new(Default::default()));
            let processor = StreamProcessor::new(queue.clone());
            let mut responses = Vec::new();
            for (index, text) in chunks.iter().enumerate() {
                responses.push(Ok(openbitfun_ai_adapters::UnifiedResponse {
                    text: Some((*text).into()),
                    ..Default::default()
                }));
                if index == 0 {
                    responses.push(Ok(openbitfun_ai_adapters::UnifiedResponse {
                        reasoning_content: Some("Check source registry".into()),
                        ..Default::default()
                    }));
                }
            }
            let stream = futures::stream::iter(responses);
            let result = processor
                .process_stream_with_projection(
                    stream.boxed(),
                    None,
                    None,
                    "session".into(),
                    "turn".into(),
                    "round".into(),
                    "attempt".into(),
                    1,
                    &CancellationToken::new(),
                    StreamProcessOptions::default(),
                    research,
                )
                .await
                .unwrap();
            assert_eq!(
                result.full_text, raw,
                "model context retains the original protocol"
            );
            let events = queue.dequeue_batch(128).await;
            let shown: String = events
                .iter()
                .filter_map(|envelope| match &envelope.event {
                    AgenticEvent::TextChunk { text, .. } => Some(text.as_str()),
                    _ => None,
                })
                .collect();
            if research {
                assert_eq!(
                    shown,
                    openbitfun_product_domains::research_display::research_display_markdown(&raw)
                );
                assert!(!shown.contains("[["));
                assert!(shown.contains("正在登记来源"));
                assert!(shown.contains("正在核查相互冲突的证据"));
                assert!(!shown.contains("[1](<https://example.org/paper>)"));
                assert!(events.iter().all(|envelope| match &envelope.event {
                    AgenticEvent::TextChunk {
                        text, attempt_id, ..
                    } => {
                        !text.contains("[[CITA") && attempt_id.as_deref() == Some("attempt")
                    }
                    _ => true,
                }));
            } else {
                assert_eq!(
                    shown, raw,
                    "ordinary agents do not interpret research syntax"
                );
            }
        }
    }

    #[tokio::test]
    async fn research_projection_does_not_flash_truncated_markers_on_failure() {
        use futures::StreamExt;
        let queue = Arc::new(EventQueue::new(Default::default()));
        let processor = StreamProcessor::new(queue.clone());
        let stream = futures::stream::iter(vec![
            Ok(openbitfun_ai_adapters::UnifiedResponse {
                text: Some("正文\n[[CITATION:cit_001|high|".into()),
                ..Default::default()
            }),
            Err(anyhow::anyhow!("stream disconnected")),
        ]);
        let _ = processor
            .process_stream_with_projection(
                stream.boxed(),
                None,
                None,
                "session".into(),
                "turn".into(),
                "round".into(),
                "attempt".into(),
                1,
                &CancellationToken::new(),
                StreamProcessOptions::default(),
                true,
            )
            .await;
        let shown: String = queue
            .dequeue_batch(128)
            .await
            .into_iter()
            .filter_map(|envelope| match envelope.event {
                AgenticEvent::TextChunk { text, .. } => Some(text),
                _ => None,
            })
            .collect();
        assert_eq!(shown, "正文\n");
    }

    #[test]
    fn default_hidden_text_tags_adds_memory_citation_tag() {
        let options = with_default_hidden_text_tags(StreamProcessOptions::default());

        assert_eq!(options.hidden_text_tags.len(), 1);
        assert_eq!(options.hidden_text_tags[0].name, "memory_citation");
        assert_eq!(
            options.hidden_text_tags[0].open,
            "<openbitfun-mem-citation>"
        );
        assert_eq!(
            options.hidden_text_tags[0].close,
            "</openbitfun-mem-citation>"
        );
    }

    #[test]
    fn default_hidden_text_tags_preserves_explicit_tags() {
        let options = with_default_hidden_text_tags(StreamProcessOptions {
            hidden_text_tags: vec![HiddenTextTag::new("custom", "<x>", "</x>")],
            ..Default::default()
        });

        assert_eq!(options.hidden_text_tags.len(), 1);
        assert_eq!(options.hidden_text_tags[0].name, "custom");
    }

    #[tokio::test]
    async fn watchdog_times_out_when_stream_only_emits_empty_metadata_chunks() {
        use futures::StreamExt;

        let event_queue = Arc::new(EventQueue::new(Default::default()));
        let processor = StreamProcessor::new(event_queue);
        let (tx, rx) = mpsc::unbounded_channel();
        let producer = tokio::spawn(async move {
            loop {
                if tx
                    .send(Ok(openbitfun_ai_adapters::UnifiedResponse {
                        response_model: Some("keepalive-model".to_string()),
                        ..Default::default()
                    }))
                    .is_err()
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        });
        let stream = futures::stream::unfold(rx, |mut rx| async move {
            rx.recv().await.map(|item| (item, rx))
        });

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
        .expect("watchdog must fire even while metadata-only chunks arrive");
        producer.abort();

        let err = result.expect_err("metadata-only stream must time out");
        assert!(matches!(
            err.error,
            OpenBitFunError::AIClient(ref msg) if msg.contains("watchdog timeout")
        ));
    }

    #[tokio::test]
    async fn stream_error_with_detected_tool_suppresses_premature_dialog_turn_failed() {
        use futures::StreamExt;

        let event_queue = Arc::new(EventQueue::new(Default::default()));
        let processor = StreamProcessor::new(event_queue.clone());
        let stream = futures::stream::iter(vec![
            Ok(openbitfun_ai_adapters::UnifiedResponse {
                tool_call: Some(openbitfun_ai_adapters::UnifiedToolCall {
                    tool_call_index: Some(0),
                    id: Some("tool_1".into()),
                    name: Some("Read".into()),
                    arguments: Some(r#"{"path":"a.rs""#.into()),
                    arguments_is_snapshot: false,
                }),
                ..Default::default()
            }),
            Err(anyhow::anyhow!("SSE Parsing Error: truncated frame")),
        ]);

        let result = processor
            .process_stream_with_options(
                stream.boxed(),
                None,
                None,
                "session".into(),
                "turn".into(),
                "round".into(),
                "attempt".into(),
                1,
                &CancellationToken::new(),
                StreamProcessOptions {
                    suppress_failure_lifecycle_event: true,
                    ..Default::default()
                },
            )
            .await;

        assert!(result.is_err());
        let events = event_queue.dequeue_batch(16).await;
        assert!(events.iter().any(|env| matches!(
            &env.event,
            crate::agentic::events::AgenticEvent::ToolEvent {
                tool_event: openbitfun_events::ToolEventData::Failed { identity, .. },
                ..
            } if identity.tool_id == "tool_1"
        )));
        assert!(!events.iter().any(|env| matches!(
            &env.event,
            crate::agentic::events::AgenticEvent::DialogTurnFailed { .. }
        )));
    }

    #[tokio::test]
    async fn core_stream_result_preserves_finish_reason_for_reasoning_length_truncation() {
        use futures::StreamExt;

        let event_queue = Arc::new(EventQueue::new(Default::default()));
        let processor = StreamProcessor::new(event_queue);
        let stream = futures::stream::iter(vec![
            Ok(openbitfun_ai_adapters::UnifiedResponse {
                reasoning_content: Some("Exhausting reasoning budget...".into()),
                ..Default::default()
            }),
            Ok(openbitfun_ai_adapters::UnifiedResponse {
                finish_reason: Some("length".into()),
                ..Default::default()
            }),
        ]);

        let result = processor
            .process_stream(
                stream.boxed(),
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
            .expect("stream result");

        assert_eq!(result.finish_reason.as_deref(), Some("length"));
        assert!(result.partial_recovery_reason.is_none());
        assert!(!result.has_effective_output);
        assert!(result.is_reasoning_only_token_limit_truncation());
    }
}

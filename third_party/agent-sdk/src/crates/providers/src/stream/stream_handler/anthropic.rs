use super::inline_think::InlineThinkParser;
use super::stream_stats::StreamStats;
use super::{next_stream_item, StreamTimeoutController, StreamTimeoutStage, TimedStreamItem};
use crate::providers::anthropic::message_converter::ANTHROPIC_MESSAGES_REPLAY_PROTOCOL;
use crate::stream::types::anthropic::{
    AnthropicSSEError, ContentBlock, ContentBlockDelta, ContentBlockStart, ContentBlockStop, Delta,
    MessageDelta, MessageStart, Usage,
};
use crate::stream::types::unified::{UnifiedResponse, UnifiedToolCall};
use anyhow::{anyhow, Result};
use eventsource_stream::Eventsource;
use log::{error, trace};
use obf_agent_core::stream::ModelResponseReplayCapture;
use obf_agent_core::types::{
    errors::AiProviderError, ModelReasoningContentPart, ModelResponseReplayItem,
};
use reqwest::Response;
use std::collections::HashMap;
use std::time::Duration;
use tokio::sync::mpsc;

const AI_STREAM_RESPONSE_TARGET: &str = "ai::anthropic_stream_response";

enum AnthropicThinkingRecord {
    Thinking { text: String, signature: String },
    Redacted { data: String },
}

fn build_anthropic_thinking_replay(
    records: &[AnthropicThinkingRecord],
) -> Option<ModelResponseReplayCapture> {
    let has_redacted = records
        .iter()
        .any(|r| matches!(r, AnthropicThinkingRecord::Redacted { data } if !data.is_empty()));
    let signed_thinking_count = records
        .iter()
        .filter(|r| matches!(r, AnthropicThinkingRecord::Thinking { signature, .. } if !signature.is_empty()))
        .count();
    if !has_redacted && signed_thinking_count <= 1 {
        return None;
    }
    let items: Vec<ModelResponseReplayItem> = records
        .iter()
        .filter_map(|record| match record {
            AnthropicThinkingRecord::Redacted { data } if !data.is_empty() => {
                Some(ModelResponseReplayItem::OpaqueReasoning {
                    item_id: Some("redacted_thinking".to_string()),
                    summary: Vec::new(),
                    content: None,
                    opaque_state: data.clone(),
                })
            }
            AnthropicThinkingRecord::Thinking { text, signature } if !signature.is_empty() => {
                Some(ModelResponseReplayItem::OpaqueReasoning {
                    item_id: Some("thinking".to_string()),
                    summary: Vec::new(),
                    content: Some(vec![ModelReasoningContentPart { text: text.clone() }]),
                    opaque_state: signature.clone(),
                })
            }
            _ => None,
        })
        .collect();
    if items.is_empty() {
        None
    } else {
        Some(ModelResponseReplayCapture {
            protocol: ANTHROPIC_MESSAGES_REPLAY_PROTOCOL.to_string(),
            items,
        })
    }
}

/// Convert a byte stream into a structured response stream
///
/// # Arguments
/// * `response` - HTTP response
/// * `tx_event` - parsed event sender
/// * `tx_raw_sse` - optional raw SSE sender (collect raw data for diagnostics)
pub async fn handle_anthropic_stream(
    response: Response,
    tx_event: mpsc::UnboundedSender<Result<UnifiedResponse>>,
    tx_raw_sse: Option<mpsc::UnboundedSender<String>>,
    inline_think_in_text: bool,
    ttft_timeout: Option<Duration>,
    idle_timeout: Option<Duration>,
) {
    let mut stream = response.bytes_stream().eventsource();
    let mut usage = Usage::default();
    let mut stats = StreamStats::new("Anthropic");
    let mut inline_think_parser = InlineThinkParser::new(inline_think_in_text);
    let mut timeout_controller = StreamTimeoutController::new(ttft_timeout, idle_timeout);
    let mut received_finish_reason = false;
    let mut response_model: Option<String> = None;
    let mut thinking_records: Vec<AnthropicThinkingRecord> = Vec::new();
    let mut thinking_record_by_block: HashMap<usize, usize> = HashMap::new();
    let mut active_tool_saw_args: HashMap<usize, bool> = HashMap::new();

    loop {
        let sse = match next_stream_item(&mut stream, &timeout_controller).await {
            TimedStreamItem::Item(Ok(sse)) => sse,
            TimedStreamItem::End => {
                if received_finish_reason {
                    for unified_response in inline_think_parser.flush() {
                        trace_unified_response_if_useful(&unified_response);
                        stats.record_unified_response(&unified_response);
                        let _ = tx_event.send(Ok(unified_response));
                    }
                    stats.log_summary("stream_closed_after_finish_reason");
                    return;
                }
                let error_msg = "SSE Error: stream closed before response completed";
                stats.log_summary("stream_closed_before_completion");
                error!("{}", error_msg);
                let _ = tx_event.send(Err(anyhow!(error_msg)));
                return;
            }
            TimedStreamItem::Item(Err(e)) => {
                let error_msg = format!("SSE Error: {}", e);
                stats.log_summary("sse_stream_error");
                error!("{}", error_msg);
                let _ = tx_event.send(Err(anyhow!(error_msg)));
                return;
            }
            TimedStreamItem::TimedOut(StreamTimeoutStage::Ttft) => {
                let timeout_secs = ttft_timeout.map(|timeout| timeout.as_secs()).unwrap_or(0);
                let error_msg = format!(
                    "Anthropic stream TTFT timeout after {}s waiting for first effective output",
                    timeout_secs
                );
                stats.log_summary("ttft_timeout");
                error!("{}", error_msg);
                let _ = tx_event.send(Err(anyhow!(error_msg)));
                return;
            }
            TimedStreamItem::TimedOut(StreamTimeoutStage::Idle) => {
                let timeout_secs = idle_timeout.map(|timeout| timeout.as_secs()).unwrap_or(0);
                let error_msg = format!(
                    "SSE Timeout: idle timeout waiting for SSE after {}s",
                    timeout_secs
                );
                stats.log_summary("sse_stream_timeout");
                error!("{}", error_msg);
                let _ = tx_event.send(Err(anyhow!(error_msg)));
                return;
            }
        };

        let event_type = sse.event;
        let data = sse.data;
        trace_anthropic_sse_event_if_useful(&event_type, &data);
        stats.record_sse_event();

        if let Some(ref tx) = tx_raw_sse {
            let _ = tx.send(format!("[{}] {}", event_type, data));
        }

        if let Some(provider_error) = provider_error_from_sse_message(&event_type, &data) {
            stats.increment("error:provider_message");
            stats.log_summary("provider_error_message_received");
            error!("{}", provider_error);
            let _ = tx_event.send(Err(anyhow!(provider_error)));
            return;
        }

        match event_type.as_str() {
            "message_start" => {
                let message_start: MessageStart = match serde_json::from_str(&data) {
                    Ok(message_start) => message_start,
                    Err(e) => {
                        stats.increment("error:sse_parsing");
                        let err_str = format!("SSE Parsing Error: {e}, data: {}", &data);
                        error!("{}", err_str);
                        continue;
                    }
                };
                if let Some(model) = message_start.message.model.filter(|m| !m.trim().is_empty()) {
                    response_model = Some(model);
                }
                if let Some(message_usage) = message_start.message.usage {
                    usage.update(&message_usage);
                }
            }
            "content_block_start" => {
                let content_block_start: ContentBlockStart = match serde_json::from_str(&data) {
                    Ok(content_block_start) => content_block_start,
                    Err(e) => {
                        stats.increment("error:sse_parsing");
                        let err_str = format!("SSE Parsing Error: {e}, data: {}", &data);
                        stats.log_summary("sse_parsing_error");
                        error!("{}", err_str);
                        let _ = tx_event.send(Err(anyhow!(err_str)));
                        return;
                    }
                };
                let block_index = content_block_start.index;
                match &content_block_start.content_block {
                    ContentBlock::Thinking {
                        thinking,
                        signature,
                    } => {
                        let rec_idx = thinking_records.len();
                        thinking_records.push(AnthropicThinkingRecord::Thinking {
                            text: thinking.clone().unwrap_or_default(),
                            signature: signature.clone().unwrap_or_default(),
                        });
                        if let Some(idx) = block_index {
                            thinking_record_by_block.insert(idx, rec_idx);
                        }
                        emit_normalized_response(
                            &mut inline_think_parser,
                            &mut timeout_controller,
                            &tx_event,
                            &mut stats,
                            UnifiedResponse::from(content_block_start),
                        );
                    }
                    ContentBlock::RedactedThinking { data } => {
                        if !data.is_empty() {
                            thinking_records
                                .push(AnthropicThinkingRecord::Redacted { data: data.clone() });
                        }
                    }
                    ContentBlock::ToolUse { input, .. } => {
                        let has_initial_args = input
                            .as_ref()
                            .and_then(|v| v.as_object())
                            .is_some_and(|obj| !obj.is_empty());
                        if let Some(idx) = block_index {
                            active_tool_saw_args.insert(idx, has_initial_args);
                        }
                        emit_normalized_response(
                            &mut inline_think_parser,
                            &mut timeout_controller,
                            &tx_event,
                            &mut stats,
                            UnifiedResponse::from(content_block_start),
                        );
                    }
                    _ => {}
                }
            }
            "content_block_delta" => {
                let content_block_delta: ContentBlockDelta = match serde_json::from_str(&data) {
                    Ok(content_block_delta) => content_block_delta,
                    Err(e) => {
                        stats.increment("error:sse_parsing");
                        let err_str = format!("SSE Parsing Error: {e}, data: {}", &data);
                        stats.log_summary("sse_parsing_error");
                        error!("{}", err_str);
                        let _ = tx_event.send(Err(anyhow!(err_str)));
                        return;
                    }
                };
                let block_index = content_block_delta.index;
                let mut accumulated_signature: Option<String> = None;
                match &content_block_delta.delta {
                    Delta::Thinking { thinking } => {
                        if let Some(rec) = block_index
                            .and_then(|idx| thinking_record_by_block.get(&idx).copied())
                            .and_then(|r| thinking_records.get_mut(r))
                        {
                            if let AnthropicThinkingRecord::Thinking { text, .. } = rec {
                                text.push_str(thinking);
                            }
                        }
                    }
                    Delta::Signature { signature } => {
                        if let Some(rec) = block_index
                            .and_then(|idx| thinking_record_by_block.get(&idx).copied())
                            .and_then(|r| thinking_records.get_mut(r))
                        {
                            if let AnthropicThinkingRecord::Thinking {
                                signature: stored, ..
                            } = rec
                            {
                                stored.push_str(signature);
                                accumulated_signature = Some(stored.clone());
                            }
                        }
                    }
                    Delta::InputJson { partial_json } => {
                        if !partial_json.is_empty() {
                            if let Some(idx) = block_index {
                                active_tool_saw_args.insert(idx, true);
                            }
                        }
                    }
                    _ => {}
                }
                match UnifiedResponse::try_from(content_block_delta) {
                    Ok(mut unified_response) => {
                        if let Some(sig) = accumulated_signature {
                            unified_response.thinking_signature = Some(sig);
                        }
                        emit_normalized_response(
                            &mut inline_think_parser,
                            &mut timeout_controller,
                            &tx_event,
                            &mut stats,
                            unified_response,
                        );
                    }
                    Err(e) => {
                        stats.increment("skip:invalid_content_block_delta");
                        error!("Skipping invalid content_block_delta: {}", e);
                    }
                };
            }
            "content_block_stop" => {
                if let Ok(stop) = serde_json::from_str::<ContentBlockStop>(&data) {
                    if let Some(idx) = stop.index {
                        if active_tool_saw_args.remove(&idx) == Some(false) {
                            // Parameterless tool calls send `input: {}` in content_block_start
                            // with no non-empty input_json_delta chunks. Emit `{}` so the
                            // downstream accumulator never sees an empty JSON buffer.
                            let unified_response = UnifiedResponse {
                                tool_call: Some(UnifiedToolCall {
                                    tool_call_index: Some(idx),
                                    id: None,
                                    name: None,
                                    arguments: Some("{}".to_string()),
                                    arguments_is_snapshot: false,
                                }),
                                ..Default::default()
                            };
                            emit_normalized_response(
                                &mut inline_think_parser,
                                &mut timeout_controller,
                                &tx_event,
                                &mut stats,
                                unified_response,
                            );
                        }
                    }
                }
            }
            "message_delta" => {
                let mut message_delta: MessageDelta = match serde_json::from_str(&data) {
                    Ok(message_delta) => message_delta,
                    Err(e) => {
                        stats.increment("error:sse_parsing");
                        let err_str = format!("SSE Parsing Error: {e}, data: {}", &data);
                        error!("{}", err_str);
                        continue;
                    }
                };
                if let Some(delta_usage) = message_delta.usage.as_ref() {
                    usage.update(delta_usage);
                }
                message_delta.usage = if usage.is_empty() {
                    None
                } else {
                    Some(usage.clone())
                };
                let mut unified_response = UnifiedResponse::from(message_delta);
                if unified_response.response_model.is_none() {
                    unified_response.response_model = response_model.take();
                }
                if unified_response.model_response_replay.is_none() {
                    unified_response.model_response_replay =
                        build_anthropic_thinking_replay(&thinking_records);
                }
                if unified_response.finish_reason.is_some() {
                    received_finish_reason = true;
                }
                emit_normalized_response(
                    &mut inline_think_parser,
                    &mut timeout_controller,
                    &tx_event,
                    &mut stats,
                    unified_response,
                );
            }
            "error" => {
                let sse_error: AnthropicSSEError = match serde_json::from_str(&data) {
                    Ok(message_delta) => message_delta,
                    Err(e) => {
                        stats.increment("error:sse_parsing");
                        let err_str = format!("SSE Parsing Error: {e}, data: {}", &data);
                        stats.log_summary("sse_parsing_error");
                        error!("{}", err_str);
                        let _ = tx_event.send(Err(anyhow!(err_str)));
                        return;
                    }
                };
                stats.increment("error:api");
                stats.log_summary("error_event_received");
                let code = sse_error.error.error_type.clone();
                let provider_error = AiProviderError::from_parts(
                    String::from(sse_error.error),
                    Some("anthropic".to_string()),
                    Some(code),
                    None,
                );
                let _ = tx_event.send(Err(anyhow!(provider_error)));
                return;
            }
            "message_stop" => {
                for unified_response in inline_think_parser.flush() {
                    trace_unified_response_if_useful(&unified_response);
                    stats.record_unified_response(&unified_response);
                    let _ = tx_event.send(Ok(unified_response));
                }
                stats.log_summary("message_stop");
                return;
            }
            _ => {}
        }
    }
}

fn provider_error_from_sse_message(event_type: &str, data: &str) -> Option<AiProviderError> {
    if event_type != "message" {
        return None;
    }

    let value: serde_json::Value = serde_json::from_str(data).ok()?;
    let error = value.get("error")?.as_object()?;
    let code = error
        .get("code")
        .and_then(|value| value.as_str())
        .map(str::to_string)
        .or_else(|| error.get("code").map(|value| value.to_string()))?;
    let message = error
        .get("message")
        .and_then(|value| value.as_str())
        .unwrap_or("Provider returned an error");
    let request_id = value
        .get("request_id")
        .or_else(|| value.get("requestId"))
        .and_then(|value| value.as_str());

    let mut formatted = format!(
        "Provider error: provider=anthropic_compatible, code={}, message={}",
        code, message
    );
    if let Some(request_id) = request_id {
        formatted.push_str(&format!(", request_id={}", request_id));
    }

    Some(AiProviderError::from_parts(
        formatted,
        Some("anthropic_compatible".to_string()),
        Some(code),
        None,
    ))
}

fn should_trace_anthropic_sse_event(event_type: &str, _data: &str) -> bool {
    event_type != "content_block_delta"
}

fn trace_anthropic_sse_event_if_useful(event_type: &str, data: &str) {
    if !should_trace_anthropic_sse_event(event_type, data) {
        return;
    }

    trace!(
        target: AI_STREAM_RESPONSE_TARGET,
        "Anthropic SSE event: event_type={}, data_bytes={}",
        event_type,
        data.len()
    );
}

fn should_trace_unified_response(response: &UnifiedResponse) -> bool {
    response.finish_reason.is_some()
        || response.usage.is_some()
        || response.provider_metadata.is_some()
        || response.thinking_signature.is_some()
        || response
            .tool_call
            .as_ref()
            .is_some_and(|tool_call| tool_call.id.is_some() || tool_call.name.is_some())
}

fn trace_unified_response_if_useful(response: &UnifiedResponse) {
    if !log::log_enabled!(target: AI_STREAM_RESPONSE_TARGET, log::Level::Trace)
        || !should_trace_unified_response(response)
    {
        return;
    }

    let tool_call_summary = response.tool_call.as_ref().map(|tool_call| {
        format!(
            "index={:?}, has_id={}, name={:?}, arguments_bytes={}, snapshot={}",
            tool_call.tool_call_index,
            tool_call.id.is_some(),
            tool_call.name.as_deref(),
            tool_call
                .arguments
                .as_ref()
                .map(|value| value.len())
                .unwrap_or(0),
            tool_call.arguments_is_snapshot
        )
    });

    trace!(
        target: AI_STREAM_RESPONSE_TARGET,
        "Anthropic unified response summary: text_chars={}, reasoning_chars={}, has_signature={}, tool_call={:?}, has_usage={}, finish_reason={:?}, has_provider_metadata={}",
        response
            .text
            .as_ref()
            .map(|value| value.chars().count())
            .unwrap_or(0),
        response
            .reasoning_content
            .as_ref()
            .map(|value| value.chars().count())
            .unwrap_or(0),
        response.thinking_signature.is_some(),
        tool_call_summary,
        response.usage.is_some(),
        response.finish_reason.as_deref(),
        response.provider_metadata.is_some()
    );
}

fn emit_normalized_response(
    inline_think_parser: &mut InlineThinkParser,
    timeout_controller: &mut StreamTimeoutController,
    tx_event: &mpsc::UnboundedSender<Result<UnifiedResponse>>,
    stats: &mut StreamStats,
    unified_response: UnifiedResponse,
) {
    for normalized_response in inline_think_parser.normalize_response(unified_response) {
        timeout_controller.observe_unified_response(&normalized_response);
        trace_unified_response_if_useful(&normalized_response);
        stats.record_unified_response(&normalized_response);
        let _ = tx_event.send(Ok(normalized_response));
    }
}

#[cfg(test)]
mod tests {
    use super::{
        provider_error_from_sse_message, should_trace_anthropic_sse_event,
        should_trace_unified_response,
    };
    use crate::stream::types::unified::{UnifiedResponse, UnifiedToolCall};
    use obf_agent_core::types::errors::ErrorCategory;

    #[test]
    fn extracts_glm_business_error_from_message_event() {
        let raw = r#"{"error":{"code":"1113","message":"余额不足或无可用资源包,请充值。"},"request_id":"20260425142416"}"#;

        let error = provider_error_from_sse_message("message", raw).unwrap();
        let formatted = error.message;

        assert!(formatted.contains("Provider error"));
        assert!(formatted.contains("code=1113"));
        assert!(formatted.contains("余额不足或无可用资源包"));
        assert!(formatted.contains("request_id=20260425142416"));
        assert_eq!(error.category, ErrorCategory::ProviderQuota);
    }

    #[test]
    fn ignores_regular_anthropic_delta_events() {
        let raw = r#"{"type":"message_delta","delta":{"stop_reason":null}}"#;

        assert!(provider_error_from_sse_message("message_delta", raw).is_none());
    }

    #[test]
    fn suppresses_noisy_anthropic_delta_trace_but_keeps_errors() {
        assert!(!should_trace_anthropic_sse_event(
            "content_block_delta",
            r#"{"delta":{"type":"text_delta","text":"hello"}}"#
        ));
        assert!(should_trace_anthropic_sse_event(
            "error",
            r#"{"error":{"message":"bad request"}}"#
        ));
        assert!(should_trace_anthropic_sse_event(
            "message_start",
            r#"{"message":{"model":"kimi-k2.6"}}"#
        ));
    }

    #[test]
    fn suppresses_chunk_unified_trace_but_keeps_boundaries_and_usage() {
        assert!(!should_trace_unified_response(&UnifiedResponse {
            text: Some("hello".to_string()),
            ..UnifiedResponse::default()
        }));

        assert!(!should_trace_unified_response(&UnifiedResponse {
            tool_call: Some(UnifiedToolCall {
                tool_call_index: None,
                id: None,
                name: None,
                arguments: Some("{\"path\"".to_string()),
                arguments_is_snapshot: false,
            }),
            ..UnifiedResponse::default()
        }));

        assert!(should_trace_unified_response(&UnifiedResponse {
            tool_call: Some(UnifiedToolCall {
                tool_call_index: None,
                id: Some("tool-1".to_string()),
                name: Some("Read".to_string()),
                arguments: None,
                arguments_is_snapshot: false,
            }),
            ..UnifiedResponse::default()
        }));

        assert!(should_trace_unified_response(&UnifiedResponse {
            finish_reason: Some("tool_use".to_string()),
            ..UnifiedResponse::default()
        }));
    }
}

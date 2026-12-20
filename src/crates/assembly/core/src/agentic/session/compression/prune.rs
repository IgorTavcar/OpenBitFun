//! Deterministic rewrite of model-visible context. The original transcript and
//! attachment store are independent of this projection.
use super::ContextCompressor;
use crate::agentic::core::{
    InternalReminderKind, Message, MessageContent, MessageRole, MessageSemanticKind,
};
use openbitfun_product_domains::context_prune::ContextPruneResult;
use serde_json::Value;

const IMAGE_NOTE: &str = "[Image omitted by /prune]";

fn text_with_placeholders(text: &str, count: usize) -> String {
    let mut text = text.to_owned();
    for _ in 0..count {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(IMAGE_NOTE);
    }
    text
}

/// Tool results may carry an MCP image block both in JSON and as a native
/// attachment. Older snapshots retain the block with its bytes redacted.
fn omit_tool_pixels(value: &mut Value) -> usize {
    match value {
        Value::Object(map)
            if map.get("type").and_then(Value::as_str) == Some("image")
                && (map.contains_key("data") || map.contains_key("has_media_data")) =>
        {
            *value = Value::String(IMAGE_NOTE.into());
            1
        }
        Value::String(s) if s.starts_with("data:image/") => {
            *s = IMAGE_NOTE.into();
            1
        }
        Value::Object(map) => {
            // Snapshot persistence strips data_url. Use a plain note so the
            // in-memory and restored projections have the same meaning.
            let has_image_url = map
                .get("data_url")
                .and_then(Value::as_str)
                .is_some_and(|url| url.starts_with("data:image/"))
                || (map.get("has_data_url") == Some(&Value::Bool(true))
                    && map
                        .get("mime_type")
                        .or_else(|| map.get("mimeType"))
                        .and_then(Value::as_str)
                        .is_some_and(|mime| mime.starts_with("image/")));
            if has_image_url {
                map.remove("data_url");
                map.remove("has_data_url");
                map.insert("image_note".into(), Value::String(IMAGE_NOTE.into()));
            }
            usize::from(has_image_url) + map.values_mut().map(omit_tool_pixels).sum::<usize>()
        }
        Value::Array(items) => items.iter_mut().map(omit_tool_pixels).sum(),
        _ => 0,
    }
}

fn text_projection(message: &Message) -> (Message, usize) {
    let (content, count) = match &message.content {
        MessageContent::Multimodal { text, images } if !images.is_empty() => (
            MessageContent::Text(text_with_placeholders(text, images.len())),
            images.len(),
        ),
        MessageContent::Mixed {
            reasoning_content,
            text,
            tool_calls,
        } if !tool_calls.is_empty() => {
            let mut calls = tool_calls.clone();
            let mut count = 0;
            for call in &mut calls {
                let images = omit_tool_pixels(&mut call.arguments);
                if images > 0 {
                    // Providers may replay the original argument JSON verbatim.
                    call.raw_arguments = None;
                    count += images;
                }
            }
            (
                MessageContent::Mixed {
                    reasoning_content: reasoning_content.clone(),
                    text: text.clone(),
                    tool_calls: calls,
                },
                count,
            )
        }
        MessageContent::ToolResult {
            tool_id,
            tool_name,
            effective_tool_name,
            result,
            result_for_assistant,
            is_error,
            image_attachments,
        } => {
            let mut data = result.clone();
            let embedded = omit_tool_pixels(&mut data);
            // A tool may return a separate model-facing string, including
            // structured JSON whose image is absent from the display result.
            let sanitized_text = result_for_assistant.as_deref().and_then(|text| {
                if text.starts_with("data:image/") {
                    return Some((IMAGE_NOTE.to_owned(), 1));
                }
                if !text.trim_start().starts_with(['{', '[']) {
                    return None;
                }
                let mut value: Value = serde_json::from_str(text).ok()?;
                let replaced = omit_tool_pixels(&mut value);
                (replaced > 0).then(|| (value.to_string(), replaced))
            });
            let count = embedded
                .max(message.metadata.tool_image_references.len())
                .max(image_attachments.as_ref().map_or(0, Vec::len))
                .max(sanitized_text.as_ref().map_or(0, |(_, n)| *n));
            if count == 0 {
                return (message.clone(), 0);
            }
            let (rendered, placeholders) =
                sanitized_text.unwrap_or_else(|| match result_for_assistant {
                    Some(text) => (text.clone(), 0),
                    None => (
                        data.as_str()
                            .map(str::to_owned)
                            .unwrap_or_else(|| data.to_string()),
                        embedded,
                    ),
                });
            (
                MessageContent::ToolResult {
                    tool_id: tool_id.clone(),
                    tool_name: tool_name.clone(),
                    effective_tool_name: effective_tool_name.clone(),
                    result: data,
                    result_for_assistant: Some(text_with_placeholders(
                        &rendered,
                        count.saturating_sub(placeholders),
                    )),
                    is_error: *is_error,
                    image_attachments: None,
                },
                count,
            )
        }
        _ => return (message.clone(), 0),
    };
    let mut metadata = message.metadata.clone();
    let id = if count == 0 {
        message.id.clone()
    } else {
        metadata.tokens = None;
        metadata.tool_image_references.clear();
        metadata.tool_image_dimensions.clear();
        metadata.model_response_replay = None;
        uuid::Uuid::new_v4().to_string()
    };
    (
        Message {
            id,
            role: message.role.clone(),
            content,
            timestamp: message.timestamp,
            metadata,
        },
        count,
    )
}

fn compression_scaffolding(message: &Message) -> bool {
    matches!(
        message.metadata.semantic_kind,
        Some(
            MessageSemanticKind::CompressionSummary
                | MessageSemanticKind::CompressionBoundaryMarker
        )
    ) || message.internal_reminder_kind() == Some(InternalReminderKind::CompressionContinuation)
}

pub(crate) fn prune_context(
    messages: &[Message],
    keep: usize,
    window: usize,
) -> (Vec<Message>, ContextPruneResult) {
    let mut starts = Vec::new();
    let mut last_turn_id = None;
    for (index, message) in messages.iter().enumerate() {
        if message.role == MessageRole::System || compression_scaffolding(message) {
            continue;
        }
        let id = message.metadata.turn_id.as_deref();
        // Older snapshots can lack turn IDs. A real prompt then opens a
        // dialog turn; model rounds and tool results do not consume slots.
        if message.is_actual_user_message() {
            if id.is_none() || id != last_turn_id {
                starts.push(index);
            }
            last_turn_id = id;
        } else if let Some(turn_id) = id {
            // A previous compaction may leave a partial tool round whose
            // user prompt is gone. Untagged legacy prompts, on the other
            // hand, can be followed by tagged model messages of the same turn.
            if starts.is_empty() || last_turn_id.is_some_and(|last| last != turn_id) {
                starts.push(index);
            }
            last_turn_id = id;
        }
    }
    let recent_turns = keep.min(starts.len());
    let cutoff = starts
        .get(starts.len() - recent_turns)
        .copied()
        .unwrap_or(messages.len());
    let mut output: Vec<_> = messages
        .iter()
        .filter(|m| m.role == MessageRole::System && !compression_scaffolding(m))
        .cloned()
        .collect();
    let older = messages[..cutoff]
        .iter()
        .rev()
        .filter(|m| m.is_actual_user_message() && !compression_scaffolding(m))
        .map(text_projection);
    let (retained, _) = ContextCompressor::retain_user_suffix(
        older,
        ContextCompressor::retained_user_budget(window),
        |(message, _)| message,
    );
    let earlier_user_messages = retained.len();
    let mut images_replaced = 0;
    for (message, count) in retained {
        images_replaced += count;
        output.push(message);
    }
    for message in &messages[cutoff..] {
        if message.role == MessageRole::System || compression_scaffolding(message) {
            continue;
        }
        let (projected, count) = text_projection(message);
        images_replaced += count;
        output.push(projected);
    }
    openbitfun_agent_runtime::message::normalization::normalize_after_interruption(&mut output);
    let tokens: usize = output
        .iter()
        .map(|m| m.estimate_tokens_with_reasoning(true))
        .sum();
    (
        output,
        ContextPruneResult {
            recent_turns,
            earlier_user_messages,
            images_replaced,
            exceeds_window: tokens >= window,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agentic::core::{ToolCall, ToolResult};
    use crate::agentic::image_analysis::ImageContextData;
    use serde_json::json;

    fn upload(text: &str) -> Message {
        Message::user_multimodal(
            text.to_owned(),
            vec![ImageContextData {
                id: "missing-image".into(),
                image_path: Some("/unavailable/screenshot.png".into()),
                data_url: None,
                mime_type: "image/png".into(),
                metadata: None,
            }],
        )
    }

    #[test]
    fn prune_preserves_tool_pairs_and_text_but_removes_all_image_sources() {
        let mut result = Message::tool_result(ToolResult {
            tool_id: "screen".into(),
            tool_name: "mcp__screen".into(),
            effective_tool_name: None,
            result: json!({"content":[{"type":"text","text":"observed"},{"type":"image","mimeType":"image/png","data":"secret-pixels"}]}),
            result_for_assistant: None,
            is_error: false,
            duration_ms: None,
            image_attachments: None,
        });
        result
            .metadata
            .tool_image_references
            .push("/missing/snapshot".into());
        let call = Message::assistant_with_tools(
            "inspecting".into(),
            vec![ToolCall {
                tool_id: "screen".into(),
                tool_name: "mcp__screen".into(),
                arguments: json!({"input":"data:image/png;base64,secret-input-pixels"}),
                raw_arguments: Some(
                    r#"{"input":"data:image/png;base64,secret-input-pixels"}"#.into(),
                ),
                ..Default::default()
            }],
        );
        let messages = vec![
            upload("old prompt"),
            Message::assistant("old reply".into()),
            Message::user("old summary".into())
                .with_semantic_kind(MessageSemanticKind::CompressionSummary),
            upload("new prompt").with_turn_id("latest".into()),
            call.with_turn_id("latest".into()),
            result.with_turn_id("latest".into()),
            Message::internal_reminder(InternalReminderKind::CompressionContinuation, "summarized"),
        ];
        let (kept, stats) = prune_context(&messages, 1, 128_000);
        assert_eq!(
            (
                stats.recent_turns,
                stats.earlier_user_messages,
                stats.images_replaced
            ),
            (1, 1, 4)
        );
        assert_eq!(kept.len(), 4);
        assert!(
            matches!(&kept[2].content, MessageContent::Mixed { tool_calls, .. } if tool_calls[0].tool_id == "screen")
        );
        assert!(
            matches!(&kept[3].content, MessageContent::ToolResult { tool_id, .. } if tool_id == "screen")
        );
        let wire = serde_json::to_string(&kept).unwrap();
        for text in ["old prompt", "new prompt", "observed", IMAGE_NOTE] {
            assert!(wire.contains(text));
        }
        for omitted in [
            "secret-pixels",
            "secret-input-pixels",
            "/missing",
            "/unavailable",
            "old reply",
            "old summary",
            "summarized",
        ] {
            assert!(!wire.contains(omitted));
        }
        let (again, stats) = prune_context(&kept, 1, 128_000);
        assert_eq!(stats.images_replaced, 0);
        assert_eq!(
            serde_json::to_value(kept).unwrap(),
            serde_json::to_value(again).unwrap()
        );
    }

    #[test]
    fn prune_handles_images_only_in_the_rendered_tool_result_and_older_snapshots() {
        let result = Message::tool_result(ToolResult {
            tool_id: "read".into(),
            tool_name: "Read".into(),
            effective_tool_name: None,
            result: json!({"mime_type":"image/png","has_data_url":true}),
            result_for_assistant: Some(
                json!([{"caption":"caption","data_url":"data:image/png;base64,pixels"}])
                    .to_string(),
            ),
            is_error: false,
            duration_ms: None,
            image_attachments: None,
        });
        let (projected, count) = text_projection(&result);
        assert_eq!(count, 1);
        let MessageContent::ToolResult {
            result,
            result_for_assistant,
            ..
        } = projected.content
        else {
            panic!("expected tool result");
        };
        assert_eq!(result["image_note"], IMAGE_NOTE);
        assert_eq!(
            result_for_assistant.unwrap(),
            json!([{"caption":"caption","image_note":IMAGE_NOTE}]).to_string()
        );
        let only_rendered = Message::tool_result(ToolResult {
            tool_id: "read".into(),
            tool_name: "Read".into(),
            effective_tool_name: None,
            result: Value::Null,
            result_for_assistant: Some("data:image/png;base64,pixels".into()),
            is_error: false,
            duration_ms: None,
            image_attachments: None,
        });
        let (projected, count) = text_projection(&only_rendered);
        assert_eq!(count, 1);
        assert!(!serde_json::to_string(&projected)
            .unwrap()
            .contains("pixels"));
    }

    #[test]
    fn prune_zero_uses_the_compaction_budget_after_image_replacement() {
        let messages = vec![
            Message::user("earlier".into()),
            Message::user("x ".repeat(800)),
            upload("keep"),
            Message::assistant("x ".repeat(800)),
        ];
        let (kept, stats) = prune_context(&messages, 0, 500);
        assert_eq!(
            (
                stats.recent_turns,
                stats.earlier_user_messages,
                stats.images_replaced
            ),
            (0, 1, 1)
        );
        assert!(
            matches!(&kept[..], [m] if matches!(&m.content, MessageContent::Text(text) if text.starts_with("keep")))
        );
        let (kept, stats) = prune_context(&messages, usize::MAX, 10);
        assert_eq!(kept.len(), messages.len());
        assert_eq!(stats.recent_turns, 3);
        assert!(stats.exceeds_window);
        assert!(prune_context(&messages, 0, 10).0.is_empty());
    }
}

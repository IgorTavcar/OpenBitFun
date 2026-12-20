//! Durable model context and attachment redaction shared by session providers.
use super::{Message, MessageContent};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredTurnContextSnapshotFile {
    pub schema_version: u32,
    pub session_id: String,
    pub turn_index: usize,
    pub messages: Vec<Message>,
}

/// Borrowed write-side counterpart of [`StoredTurnContextSnapshotFile`]; lets
/// snapshot writes serialize messages without cloning ones that need no
/// sanitization. Field names/order must stay in sync with the stored struct.
#[derive(Debug, Serialize)]
pub struct TurnContextSnapshotWriteFile<'a> {
    pub schema_version: u32,
    pub session_id: &'a str,
    pub turn_index: usize,
    pub messages: Vec<Cow<'a, Message>>,
}

pub fn sanitize_messages_for_persistence(messages: &[Message]) -> Vec<Cow<'_, Message>> {
    messages
        .iter()
        .map(sanitize_message_for_persistence)
        .collect()
}

/// Returns whether a message would be modified by
/// [`sanitize_message_for_persistence`]. Used to avoid deep-cloning
/// messages that need no sanitization (the vast majority).
fn message_needs_persistence_sanitization(message: &Message) -> bool {
    match &message.content {
        MessageContent::Multimodal { images, .. } => images
            .iter()
            .any(|image| image.data_url.as_ref().is_some_and(|v| !v.is_empty())),
        MessageContent::ToolResult {
            result,
            image_attachments,
            ..
        } => image_attachments.is_some() || json_contains_data_url(result),
        _ => false,
    }
}

fn is_mcp_inline_media_object(map: &serde_json::Map<String, serde_json::Value>) -> bool {
    let kind = map.get("type").and_then(serde_json::Value::as_str);
    matches!(kind, Some("image" | "audio"))
        && map
            .get("data")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|d| !d.is_empty())
        && (map.contains_key("mimeType") || map.contains_key("mime_type"))
}

fn json_contains_data_url(value: &serde_json::Value) -> bool {
    match value {
        serde_json::Value::Object(map) => {
            map.contains_key("data_url")
                || is_mcp_inline_media_object(map)
                || map.values().any(json_contains_data_url)
        }
        serde_json::Value::Array(arr) => arr.iter().any(json_contains_data_url),
        _ => false,
    }
}

pub fn sanitize_message_for_persistence(message: &Message) -> Cow<'_, Message> {
    if !message_needs_persistence_sanitization(message) {
        return Cow::Borrowed(message);
    }

    let mut sanitized = message.clone();

    match &mut sanitized.content {
        MessageContent::Multimodal { images, .. } => {
            for image in images.iter_mut() {
                if image.data_url.as_ref().is_some_and(|v| !v.is_empty()) {
                    let dimensions = Message::user_image_dimensions(image);
                    image.data_url = None;

                    let mut metadata = image
                        .metadata
                        .take()
                        .unwrap_or_else(|| serde_json::json!({}));
                    if !metadata.is_object() {
                        metadata = serde_json::json!({ "raw_metadata": metadata });
                    }
                    if let Some(obj) = metadata.as_object_mut() {
                        if let Some((width, height)) = dimensions {
                            obj.insert("width".into(), width.into());
                            obj.insert("height".into(), height.into());
                        }
                        obj.insert("has_data_url".to_string(), serde_json::json!(true));
                    }
                    image.metadata = Some(metadata);
                }
            }
        }
        MessageContent::ToolResult {
            result,
            image_attachments,
            ..
        } => {
            redact_data_url_in_json(result);
            if let Some(images) = image_attachments.take() {
                if !sanitized.metadata.tool_image_references.is_empty() {
                    sanitized.metadata.tool_image_dimensions = images
                        .iter()
                        .map(|image| {
                            super::inline_image_dimensions(&image.mime_type, &image.data_base64)
                        })
                        .collect();
                }
            }
        }
        _ => {}
    }

    Cow::Owned(sanitized)
}

fn redact_data_url_in_json(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(map) => {
            let had_data_url = map.remove("data_url").is_some();
            if had_data_url {
                map.insert("has_data_url".to_string(), serde_json::json!(true));
            }
            if is_mcp_inline_media_object(map) {
                map.remove("data");
                map.insert("has_media_data".to_string(), serde_json::json!(true));
            }
            for child in map.values_mut() {
                redact_data_url_in_json(child);
            }
        }
        serde_json::Value::Array(arr) => {
            for child in arr {
                redact_data_url_in_json(child);
            }
        }
        _ => {}
    }
}

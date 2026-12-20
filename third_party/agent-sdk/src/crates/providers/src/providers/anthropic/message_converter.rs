//! Anthropic message format converter
//!
//! Converts the unified message format to Anthropic Claude API format

use crate::types::{Message, ToolDefinition};
use log::warn;
use obf_agent_core::types::ModelResponseReplayItem;
use serde_json::{json, Value};

pub const ANTHROPIC_MESSAGES_REPLAY_PROTOCOL: &str = "anthropic_messages";

pub struct AnthropicMessageConverter;

impl AnthropicMessageConverter {
    /// Convert unified message format to Anthropic format
    ///
    /// Note: Anthropic requires system messages to be handled separately, not in the messages array
    pub fn convert_messages(messages: Vec<Message>) -> (Option<String>, Vec<Value>) {
        let mut system_parts = Vec::new();
        let mut anthropic_messages = Vec::new();

        for msg in messages {
            match msg.role.as_str() {
                "system" => {
                    if let Some(content) = msg.content.filter(|c| !c.trim().is_empty()) {
                        system_parts.push(content);
                    }
                }
                "user" => {
                    anthropic_messages.push(Self::convert_user_message(msg));
                }
                "assistant" => {
                    if let Some(converted) = Self::convert_assistant_message(msg) {
                        anthropic_messages.push(converted);
                    }
                }
                "tool" => {
                    anthropic_messages.push(Self::convert_tool_result_message(msg));
                }
                _ => {
                    warn!("Unknown message role: {}", msg.role);
                }
            }
        }

        // Canonicalize consecutive turns into a single content-block message.
        let mut merged_messages = Self::merge_consecutive_messages(anthropic_messages);
        Self::trim_final_assistant_trailing_whitespace(&mut merged_messages);

        let system_message = if system_parts.is_empty() {
            None
        } else {
            Some(system_parts.join("\n\n"))
        };

        (system_message, merged_messages)
    }

    /// Merge consecutive same-role turns while preserving their content blocks.
    fn merge_consecutive_messages(messages: Vec<Value>) -> Vec<Value> {
        let mut merged: Vec<Value> = Vec::new();

        for msg in messages {
            let role = msg.get("role").and_then(|r| r.as_str()).unwrap_or("");

            if let Some(last) = merged.last_mut() {
                let last_role = last.get("role").and_then(|r| r.as_str()).unwrap_or("");

                if last_role == role && matches!(role, "user" | "assistant") {
                    if let (Some(last_blocks), Some(current_blocks)) = (
                        last.get_mut("content").and_then(Value::as_array_mut),
                        msg.get("content").and_then(Value::as_array),
                    ) {
                        last_blocks.extend(current_blocks.iter().cloned());
                        continue;
                    }
                }
            }

            merged.push(msg);
        }

        merged
    }

    fn trim_final_assistant_trailing_whitespace(messages: &mut Vec<Value>) {
        // Anthropic allows assistant prefill, but rejects final assistant text that ends in whitespace
        // and rejects empty text blocks.
        let Some(last) = messages.last_mut() else {
            return;
        };
        if last.get("role").and_then(|role| role.as_str()) != Some("assistant") {
            return;
        }

        match last.get_mut("content") {
            Some(Value::String(text)) => {
                let trimmed_len = text.trim_end().len();
                text.truncate(trimmed_len);
            }
            Some(Value::Array(blocks)) => {
                let remove_last = match blocks.last_mut() {
                    Some(Value::Object(block))
                        if block.get("type").and_then(Value::as_str) == Some("text") =>
                    {
                        if let Some(Value::String(text)) = block.get_mut("text") {
                            let trimmed_len = text.trim_end().len();
                            text.truncate(trimmed_len);
                            text.is_empty()
                        } else {
                            false
                        }
                    }
                    _ => false,
                };
                if remove_last {
                    blocks.pop();
                }
                if blocks.is_empty() {
                    messages.pop();
                }
            }
            _ => {}
        }
    }

    pub(crate) fn is_user_content_parts(items: &[Value]) -> bool {
        !items.is_empty()
            && items
                .iter()
                .all(|item| Self::convert_user_content_block(item).is_some())
    }

    fn parse_data_url(url: &str) -> Option<(&str, &str)> {
        let (mime, data) = url.strip_prefix("data:")?.split_once(";base64,")?;
        let mime = mime.split(';').next().unwrap_or(mime).trim();
        (!mime.is_empty() && !data.is_empty()).then_some((mime, data))
    }

    fn is_supported_anthropic_image_mime(mime: &str) -> bool {
        matches!(
            mime.to_ascii_lowercase().as_str(),
            "image/jpeg" | "image/png" | "image/gif" | "image/webp"
        )
    }

    /// Build an Anthropic base64 image block without ever mislabeling non-PNG bytes
    /// (such as `image/bmp`) as `image/png`. When `vision-input` is enabled, unsupported
    /// formats or mismatched magic bytes are transcoded to real PNG bytes; if decoding
    /// fails or transcoding is unavailable, degrades cleanly to a text notice.
    fn build_anthropic_base64_image_block(mime: &str, data: &str) -> Value {
        #[cfg(feature = "vision-input")]
        {
            use base64::Engine;
            if let Ok(raw) = base64::engine::general_purpose::STANDARD.decode(data) {
                let detected_mime = image::guess_format(&raw).ok().and_then(|fmt| match fmt {
                    image::ImageFormat::Jpeg => Some("image/jpeg"),
                    image::ImageFormat::Png => Some("image/png"),
                    image::ImageFormat::Gif => Some("image/gif"),
                    image::ImageFormat::WebP => Some("image/webp"),
                    _ => None,
                });
                if let Some(actual_mime) = detected_mime {
                    return json!({
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": actual_mime,
                            "data": data
                        }
                    });
                }
                // Unsupported format (e.g. BMP) with valid image payload -> transcode to PNG
                if let Ok(decoded) = image::load_from_memory(&raw) {
                    let mut png_bytes = std::io::Cursor::new(Vec::new());
                    if decoded
                        .write_to(&mut png_bytes, image::ImageFormat::Png)
                        .is_ok()
                    {
                        let encoded = base64::engine::general_purpose::STANDARD
                            .encode(png_bytes.into_inner());
                        return json!({
                            "type": "image",
                            "source": {
                                "type": "base64",
                                "media_type": "image/png",
                                "data": encoded
                            }
                        });
                    }
                }
                if !Self::is_supported_anthropic_image_mime(mime) {
                    return json!({
                        "type": "text",
                        "text": format!("[Unsupported image format ({mime}) for Anthropic API]")
                    });
                }
            }
        }
        if Self::is_supported_anthropic_image_mime(mime) {
            json!({
                "type": "image",
                "source": {
                    "type": "base64",
                    "media_type": mime,
                    "data": data
                }
            })
        } else {
            json!({
                "type": "text",
                "text": format!("[Unsupported image format ({mime}) for Anthropic API]")
            })
        }
    }

    fn convert_user_content_block(item: &Value) -> Option<Value> {
        let fields = item.as_object()?;
        let kind = item.get("type").and_then(Value::as_str);

        match kind {
            Some("text" | "input_text" | "output_text") => {
                let text = item.get("text").and_then(Value::as_str)?;
                // Allow optional cache_control on native Anthropic text blocks.
                if !fields
                    .keys()
                    .all(|k| matches!(k.as_str(), "type" | "text" | "cache_control"))
                {
                    return None;
                }
                let mut block = json!({ "type": "text", "text": text });
                if let Some(cc) = item.get("cache_control") {
                    block["cache_control"] = cc.clone();
                }
                Some(block)
            }
            Some("image") => {
                let source = item.get("source")?.as_object()?;
                let src_type = source.get("type").and_then(Value::as_str)?;
                match src_type {
                    "base64" => {
                        let mime = source.get("media_type")?.as_str()?;
                        let data = source.get("data")?.as_str()?;
                        if mime.is_empty() || data.is_empty() {
                            return None;
                        }
                        let mut block = Self::build_anthropic_base64_image_block(mime, data);
                        if block.get("type").and_then(Value::as_str) == Some("image") {
                            if let Some(cc) = item.get("cache_control") {
                                block["cache_control"] = cc.clone();
                            }
                        }
                        Some(block)
                    }
                    "url" => source
                        .get("url")
                        .and_then(Value::as_str)
                        .map(|_| item.clone()),
                    "file" => source
                        .get("file_id")
                        .and_then(Value::as_str)
                        .map(|_| item.clone()),
                    _ => None,
                }
            }
            Some("document") => {
                let source = item.get("source")?.as_object()?;
                let src_type = source.get("type").and_then(Value::as_str)?;
                let valid = match src_type {
                    "base64" | "text" => {
                        source.get("media_type").and_then(Value::as_str).is_some()
                            && source.get("data").and_then(Value::as_str).is_some()
                    }
                    "url" => source.get("url").and_then(Value::as_str).is_some(),
                    "file" => source.get("file_id").and_then(Value::as_str).is_some(),
                    _ => false,
                };
                valid.then(|| item.clone())
            }
            Some("image_url" | "input_image") => {
                if !fields
                    .keys()
                    .all(|k| matches!(k.as_str(), "type" | "image_url" | "detail" | "file_id"))
                {
                    return None;
                }
                if let Some(file_id) = item.get("file_id").and_then(Value::as_str) {
                    return Some(json!({
                        "type": "image",
                        "source": { "type": "file", "file_id": file_id }
                    }));
                }
                let url_val = item.get("image_url")?;
                let url = url_val
                    .as_str()
                    .or_else(|| url_val.get("url").and_then(Value::as_str))?;
                if let Some((mime, data)) = Self::parse_data_url(url) {
                    Some(Self::build_anthropic_base64_image_block(mime, data))
                } else if url.starts_with("http://") || url.starts_with("https://") {
                    Some(json!({
                        "type": "image",
                        "source": { "type": "url", "url": url }
                    }))
                } else {
                    None
                }
            }
            Some("file" | "input_file") => {
                let inner = item
                    .get("file")
                    .and_then(Value::as_object)
                    .unwrap_or(fields);
                if let Some(file_data) = inner.get("file_data").and_then(Value::as_str) {
                    let (mime, data) =
                        Self::parse_data_url(file_data).unwrap_or(("application/pdf", file_data));
                    if mime.eq_ignore_ascii_case("application/pdf") {
                        let mut doc = json!({
                            "type": "document",
                            "source": {
                                "type": "base64",
                                "media_type": "application/pdf",
                                "data": data
                            }
                        });
                        if let Some(name) = inner.get("filename").and_then(Value::as_str) {
                            doc["title"] = json!(name);
                        }
                        return Some(doc);
                    }
                    let label = inner
                        .get("filename")
                        .and_then(Value::as_str)
                        .unwrap_or(mime);
                    return Some(json!({
                        "type": "text",
                        "text": format!("[Unsupported binary file attachment: {label} ({mime})]")
                    }));
                }
                if let Some(file_url) = inner.get("file_url").and_then(Value::as_str) {
                    let mut doc = json!({
                        "type": "document",
                        "source": { "type": "url", "url": file_url }
                    });
                    if let Some(name) = inner.get("filename").and_then(Value::as_str) {
                        doc["title"] = json!(name);
                    }
                    return Some(doc);
                }
                if let Some(file_id) = inner.get("file_id").and_then(Value::as_str) {
                    return Some(json!({
                        "type": "document",
                        "source": { "type": "file", "file_id": file_id }
                    }));
                }
                None
            }
            Some("input_audio" | "audio") => {
                let fmt = item
                    .get("input_audio")
                    .and_then(|a| a.get("format"))
                    .and_then(Value::as_str)
                    .or_else(|| item.get("format").and_then(Value::as_str))
                    .unwrap_or("audio");
                Some(json!({
                    "type": "text",
                    "text": format!("[Unsupported audio attachment ({fmt}) for Anthropic API]")
                }))
            }
            Some("video" | "video_url") => Some(json!({
                "type": "text",
                "text": "[Unsupported video attachment for Anthropic API]"
            })),
            None => {
                // Gemini inline_data / inlineData cross-dialect conversion
                let inline = item.get("inlineData").or_else(|| item.get("inline_data"))?;
                let payload = inline.as_object()?;
                let mime = payload
                    .get("mimeType")
                    .or_else(|| payload.get("mime_type"))?
                    .as_str()?;
                let data = payload.get("data")?.as_str()?;
                if mime.is_empty() || data.is_empty() {
                    return None;
                }
                if mime.to_ascii_lowercase().starts_with("image/") {
                    Some(Self::build_anthropic_base64_image_block(mime, data))
                } else if mime.eq_ignore_ascii_case("application/pdf") {
                    Some(json!({
                        "type": "document",
                        "source": {
                            "type": "base64",
                            "media_type": "application/pdf",
                            "data": data
                        }
                    }))
                } else {
                    Some(json!({
                        "type": "text",
                        "text": format!("[Unsupported {mime} attachment for Anthropic API]")
                    }))
                }
            }
            _ => None,
        }
    }

    fn convert_user_message(msg: Message) -> Value {
        let content = msg.content.unwrap_or_default();

        if let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&content) {
            if !items.is_empty() {
                if let Some(converted) = items
                    .iter()
                    .map(Self::convert_user_content_block)
                    .collect::<Option<Vec<Value>>>()
                {
                    let non_empty: Vec<Value> = converted
                        .into_iter()
                        .filter(|block| {
                            block.get("type").and_then(Value::as_str) != Some("text")
                                || block
                                    .get("text")
                                    .and_then(Value::as_str)
                                    .is_some_and(|t| !t.is_empty())
                        })
                        .collect();
                    if !non_empty.is_empty() {
                        return json!({
                            "role": "user",
                            "content": non_empty
                        });
                    }
                }
            }
        }

        let safe_text = if content.is_empty() {
            " ".to_string()
        } else {
            content
        };
        json!({
            "role": "user",
            "content": [{
                "type": "text",
                "text": safe_text
            }]
        })
    }

    /// Convert assistant messages; return None when empty.
    fn convert_assistant_message(msg: Message) -> Option<Value> {
        let mut content = Vec::new();

        let replayed_thinking = msg
            .model_response_replay
            .as_ref()
            .filter(|replay| {
                replay.protocol == ANTHROPIC_MESSAGES_REPLAY_PROTOCOL && !replay.items.is_empty()
            })
            .map(|replay| {
                let mut blocks = Vec::new();
                for item in &replay.items {
                    if let ModelResponseReplayItem::OpaqueReasoning {
                        item_id,
                        content: parts,
                        opaque_state,
                        ..
                    } = item
                    {
                        if opaque_state.is_empty() {
                            continue;
                        }
                        if item_id.as_deref() == Some("redacted_thinking") {
                            blocks.push(json!({
                                "type": "redacted_thinking",
                                "data": opaque_state,
                            }));
                        } else {
                            let thinking_text = parts
                                .as_ref()
                                .map(|ps| {
                                    ps.iter()
                                        .map(|p| p.text.as_str())
                                        .collect::<Vec<_>>()
                                        .join("")
                                })
                                .unwrap_or_default();
                            blocks.push(json!({
                                "type": "thinking",
                                "thinking": thinking_text,
                                "signature": opaque_state,
                            }));
                        }
                    }
                }
                blocks
            })
            .filter(|blocks| !blocks.is_empty());

        if let Some(blocks) = replayed_thinking {
            content.extend(blocks);
        } else if let Some(signature) = msg
            .thinking_signature
            .as_deref()
            .filter(|sig| !sig.trim().is_empty())
        {
            // Only emit a `thinking` block when a non-empty cryptographic signature
            // exists; unsigned reasoning blocks are rejected by Anthropic with 400.
            content.push(json!({
                "type": "thinking",
                "thinking": msg.reasoning_content.as_deref().unwrap_or(""),
                "signature": signature
            }));
        }

        if let Some(text) = msg.content {
            if !text.is_empty() {
                content.push(json!({
                    "type": "text",
                    "text": text
                }));
            }
        }

        if let Some(tool_calls) = msg.tool_calls {
            for tc in tool_calls {
                let input = if tc.arguments.is_object() {
                    tc.arguments
                } else {
                    json!({})
                };
                content.push(json!({
                    "type": "tool_use",
                    "id": tc.id,
                    "name": tc.name,
                    "input": input
                }));
            }
        }

        if content.is_empty() {
            None
        } else {
            Some(json!({
                "role": "assistant",
                "content": content
            }))
        }
    }

    fn convert_tool_result_message(msg: Message) -> Value {
        let tool_call_id = msg.tool_call_id.unwrap_or_default();
        let text = msg.content.unwrap_or_default();

        let is_error = msg.is_error.unwrap_or(false);
        let tool_content: Value =
            if let Some(attachments) = msg.tool_image_attachments.filter(|a| !a.is_empty()) {
                let mut blocks: Vec<Value> = attachments
                    .into_iter()
                    .map(|att| {
                        Self::build_anthropic_base64_image_block(&att.mime_type, &att.data_base64)
                    })
                    .collect();
                if !text.trim().is_empty() {
                    blocks.push(json!({ "type": "text", "text": text }));
                }
                json!(blocks)
            } else {
                json!(text)
            };

        let mut tool_result = json!({
            "type": "tool_result",
            "tool_use_id": tool_call_id,
            "content": tool_content,
        });
        if is_error {
            tool_result["is_error"] = json!(true);
        }

        json!({
            "role": "user",
            "content": [tool_result]
        })
    }

    /// Convert tool definitions to Anthropic format
    pub fn convert_tools(tools: Option<Vec<ToolDefinition>>) -> Option<Vec<Value>> {
        tools.map(|tool_defs| {
            tool_defs
                .into_iter()
                .map(|tool| {
                    json!({
                        "name": tool.name,
                        "description": tool.description,
                        "input_schema": tool.parameters
                    })
                })
                .collect()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::AnthropicMessageConverter;
    use crate::types::Message;
    use serde_json::json;

    #[test]
    fn preserves_empty_thinking_block_when_signature_exists() {
        let msg = Message {
            role: "assistant".to_string(),
            content: Some("Answer".to_string()),
            reasoning_content: Some(String::new()),
            thinking_signature: Some("sig_1".to_string()),
            tool_calls: None,
            tool_call_id: None,
            name: None,
            is_error: None,
            tool_image_attachments: None,
            model_response_replay: None,
        };

        let (_, messages) = AnthropicMessageConverter::convert_messages(vec![msg]);
        let content = messages[0]["content"]
            .as_array()
            .expect("assistant content");

        assert_eq!(content[0]["type"], json!("thinking"));
        assert_eq!(content[0]["thinking"], json!(""));
        assert_eq!(content[0]["signature"], json!("sig_1"));
    }

    #[test]
    fn trims_trailing_whitespace_from_final_assistant_prefill() {
        let (_, messages) = AnthropicMessageConverter::convert_messages(vec![
            Message::user("Continue the assistant response.".to_string()),
            Message::assistant("<assistant_prefill>\n".to_string()),
        ]);

        let content = messages
            .last()
            .expect("final assistant message")
            .get("content")
            .and_then(|value| value.as_array())
            .expect("assistant content");

        assert_eq!(content[0]["type"], json!("text"));
        assert_eq!(content[0]["text"], json!("<assistant_prefill>"));
    }

    #[test]
    fn uses_content_blocks_and_merges_consecutive_turns() {
        let tool_result = Message {
            role: "tool".to_string(),
            content: Some("tool output".to_string()),
            reasoning_content: None,
            thinking_signature: None,
            tool_calls: None,
            tool_call_id: Some("call_1".to_string()),
            name: None,
            is_error: None,
            tool_image_attachments: None,
            model_response_replay: None,
        };

        let (_, messages) = AnthropicMessageConverter::convert_messages(vec![
            Message::user("first user turn".to_string()),
            Message::user("second user turn".to_string()),
            Message::assistant("first assistant turn".to_string()),
            Message::assistant("second assistant turn".to_string()),
            tool_result,
            Message::user("follow-up".to_string()),
        ]);

        assert_eq!(
            messages,
            vec![
                json!({
                    "role": "user",
                    "content": [
                        { "type": "text", "text": "first user turn" },
                        { "type": "text", "text": "second user turn" }
                    ]
                }),
                json!({
                    "role": "assistant",
                    "content": [
                        { "type": "text", "text": "first assistant turn" },
                        { "type": "text", "text": "second assistant turn" }
                    ]
                }),
                json!({
                    "role": "user",
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": "call_1",
                            "content": "tool output"
                        },
                        { "type": "text", "text": "follow-up" }
                    ]
                })
            ]
        );
    }

    #[test]
    fn preserves_plain_json_array_user_text_and_joins_multiple_system_messages() {
        let (system, messages) = AnthropicMessageConverter::convert_messages(vec![
            Message::system("System part one".to_string()),
            Message::system("System part two".to_string()),
            Message::user("[1, 2, 3]".to_string()),
        ]);

        assert_eq!(
            system.as_deref(),
            Some("System part one\n\nSystem part two")
        );
        assert_eq!(
            messages,
            vec![json!({
                "role": "user",
                "content": [{ "type": "text", "text": "[1, 2, 3]" }]
            })]
        );
    }

    #[test]
    fn converts_cross_dialect_multimodal_inputs_and_omits_unsigned_thinking() {
        let user_parts = json!([
            { "type": "text", "text": "Inspect files" },
            { "type": "image_url", "image_url": { "url": "data:image/png;base64,iVBORw==" } },
            { "type": "file", "file": { "filename": "spec.pdf", "file_data": "data:application/pdf;base64,JVBERi0=" } },
            { "type": "input_audio", "input_audio": { "data": "UklGRg==", "format": "wav" } },
            { "type": "video_url", "video_url": { "url": "https://example.com/demo.mp4" } }
        ]);
        let unsigned_assistant = Message {
            role: "assistant".to_string(),
            content: Some("Done".to_string()),
            reasoning_content: Some("private unsigned draft".to_string()),
            thinking_signature: None,
            tool_calls: None,
            tool_call_id: None,
            name: None,
            is_error: None,
            tool_image_attachments: None,
            model_response_replay: None,
        };

        let (_, messages) = AnthropicMessageConverter::convert_messages(vec![
            Message::user(user_parts.to_string()),
            unsigned_assistant,
        ]);

        let user_blocks = messages[0]["content"].as_array().expect("user blocks");
        assert_eq!(
            user_blocks[0],
            json!({ "type": "text", "text": "Inspect files" })
        );
        assert_eq!(
            user_blocks[1],
            json!({
                "type": "image",
                "source": { "type": "base64", "media_type": "image/png", "data": "iVBORw==" }
            })
        );
        assert_eq!(
            user_blocks[2],
            json!({
                "type": "document",
                "title": "spec.pdf",
                "source": { "type": "base64", "media_type": "application/pdf", "data": "JVBERi0=" }
            })
        );
        assert_eq!(user_blocks[3]["type"], json!("text"));
        assert!(user_blocks[3]["text"].as_str().unwrap().contains("audio"));
        assert_eq!(user_blocks[4]["type"], json!("text"));
        assert!(user_blocks[4]["text"].as_str().unwrap().contains("video"));

        // Unsigned reasoning must never emit `{"type":"thinking","signature":""}`.
        let assistant_blocks = messages[1]["content"].as_array().expect("assistant blocks");
        assert_eq!(
            assistant_blocks,
            &vec![json!({ "type": "text", "text": "Done" })]
        );
    }

    #[test]
    fn replays_anthropic_redacted_thinking_blocks_and_omits_empty_tool_result_text() {
        let assistant = Message {
            role: "assistant".to_string(),
            content: Some("Checking".to_string()),
            reasoning_content: None,
            thinking_signature: None,
            tool_calls: Some(vec![crate::types::ToolCall {
                id: "toolu_1".to_string(),
                name: "Inspect".to_string(),
                arguments: json!("non-object-fallback"),
                raw_arguments: None,
            }]),
            tool_call_id: None,
            name: None,
            is_error: None,
            tool_image_attachments: None,
            model_response_replay: Some(obf_agent_core::types::ModelResponseReplay {
                protocol: "anthropic_messages".to_string(),
                channel_origin: None,
                channel_fingerprint: Some("fp".to_string()),
                account_origin: None,
                items: vec![
                    obf_agent_core::types::ModelResponseReplayItem::OpaqueReasoning {
                        item_id: Some("redacted_thinking".to_string()),
                        summary: Vec::new(),
                        content: None,
                        opaque_state: "opaque-cipher".to_string(),
                    },
                    obf_agent_core::types::ModelResponseReplayItem::OpaqueReasoning {
                        item_id: Some("thinking".to_string()),
                        summary: Vec::new(),
                        content: Some(vec![obf_agent_core::types::ModelReasoningContentPart {
                            text: "step".to_string(),
                        }]),
                        opaque_state: "sig-1".to_string(),
                    },
                ],
            }),
        };
        let tool_with_empty_text_and_image = Message {
            role: "tool".to_string(),
            content: Some(String::new()),
            reasoning_content: None,
            thinking_signature: None,
            tool_calls: None,
            tool_call_id: Some("toolu_1".to_string()),
            name: Some("Inspect".to_string()),
            is_error: None,
            tool_image_attachments: Some(vec![crate::types::ToolImageAttachment {
                mime_type: "image/png".to_string(),
                data_base64: "iVBORw==".to_string(),
            }]),
            model_response_replay: None,
        };

        let (_, messages) = AnthropicMessageConverter::convert_messages(vec![
            Message::user("Go".to_string()),
            assistant,
            tool_with_empty_text_and_image,
        ]);

        let assistant_blocks = messages[1]["content"].as_array().expect("assistant blocks");
        assert_eq!(assistant_blocks[0]["type"], json!("redacted_thinking"));
        assert_eq!(assistant_blocks[0]["data"], json!("opaque-cipher"));
        assert_eq!(assistant_blocks[1]["type"], json!("thinking"));
        assert_eq!(assistant_blocks[1]["signature"], json!("sig-1"));
        let tool_use = assistant_blocks
            .iter()
            .find(|b| b["type"] == "tool_use")
            .expect("tool_use");
        assert!(
            tool_use["input"].is_object(),
            "tool_use.input must always be a JSON object"
        );

        let tool_result_blocks = messages[2]["content"][0]["content"]
            .as_array()
            .expect("multimodal tool_result content");
        assert_eq!(tool_result_blocks.len(), 1);
        assert_eq!(tool_result_blocks[0]["type"], json!("image"));
    }
}

//! OpenAI message format converter

use crate::client::format::ApiFormat;
use crate::stream::types::responses::OPENAI_RESPONSES_REPLAY_PROTOCOL;
use crate::types::{Message, ToolDefinition};
use log::{error, warn};
use obf_agent_core::types::ModelResponseReplayItem;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

pub struct OpenAIMessageConverter;

enum ContentPart<'a> {
    Text(std::borrow::Cow<'a, str>),
    ImageUrl {
        url: std::borrow::Cow<'a, str>,
        detail: Option<&'a str>,
    },
    ImageFile {
        id: &'a str,
        detail: Option<&'a str>,
    },
    FileData {
        file_data: std::borrow::Cow<'a, str>,
        filename: Option<&'a str>,
    },
    FileId {
        id: &'a str,
    },
    FileUrl {
        url: &'a str,
        filename: Option<&'a str>,
    },
    Audio {
        data: &'a str,
        format: &'a str,
    },
}

/// OpenAI Chat Completions `input_audio.format` strictly accepts `"wav"` or `"mp3"`.
fn openai_chat_audio_format_from_mime(mime: &str) -> Option<&'static str> {
    match mime.trim().to_ascii_lowercase().as_str() {
        "audio/wav" | "audio/wave" | "audio/x-wav" | "wav" => Some("wav"),
        "audio/mpeg" | "audio/mp3" | "mp3" => Some("mp3"),
        _ => None,
    }
}

/// Strip `<openbitfun-mem-citation>...</openbitfun-mem-citation>` (or unterminated tail)
/// so Responses replay remains aligned with UI-cleaned assistant text without losing
/// `encrypted_content` or WebSocket incremental prefix matching.
fn strip_memory_citation_blocks(text: &str) -> String {
    const OPEN: &str = "<openbitfun-mem-citation>";
    const CLOSE: &str = "</openbitfun-mem-citation>";
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find(OPEN) {
        out.push_str(&rest[..start]);
        let after_open = &rest[start + OPEN.len()..];
        if let Some(end) = after_open.find(CLOSE) {
            rest = &after_open[end + CLOSE.len()..];
        } else {
            return out;
        }
    }
    out.push_str(rest);
    out
}

impl<'a> ContentPart<'a> {
    fn parse(part: &'a Value, role: &str, format: ApiFormat) -> Option<Self> {
        let fields = part.as_object()?;
        let allow_media =
            role == "user" || (format == ApiFormat::OpenAIResponses && role != "assistant");
        match part.get("type").and_then(Value::as_str) {
            Some("text" | "input_text" | "output_text") => {
                // Reject arbitrary user JSON objects that happen to carry `type: "text"`
                // alongside unrelated fields (matches Anthropic & Gemini guards).
                if !fields
                    .keys()
                    .all(|k| matches!(k.as_str(), "type" | "text" | "cache_control"))
                {
                    return None;
                }
                Some(Self::Text(std::borrow::Cow::Borrowed(
                    part["text"].as_str()?,
                )))
            }
            Some("image_url" | "input_image") if allow_media => {
                let image = &part["image_url"];
                let detail = image["detail"].as_str().or_else(|| part["detail"].as_str());
                if let Some(url) = image["url"].as_str().or_else(|| image.as_str()) {
                    return Some(Self::ImageUrl {
                        url: std::borrow::Cow::Borrowed(url),
                        detail,
                    });
                }
                if part["type"] == "input_image" {
                    if let Some(id) = part["file_id"].as_str().filter(|id| !id.is_empty()) {
                        if format == ApiFormat::OpenAIResponses {
                            return Some(Self::ImageFile { id, detail });
                        }
                        return Some(Self::Text(std::borrow::Cow::Owned(format!(
                            "[Unsupported image file_id ({id}) for OpenAI Chat API]"
                        ))));
                    }
                }
                None
            }
            Some("image") if allow_media => {
                // Cross-dialect Anthropic image block -> OpenAI image_url / input_image
                let source = part.get("source")?.as_object()?;
                match source.get("type").and_then(Value::as_str)? {
                    "base64" => {
                        let mime = source.get("media_type")?.as_str()?;
                        let data = source.get("data")?.as_str()?;
                        if mime.is_empty() || data.is_empty() {
                            return None;
                        }
                        Some(Self::ImageUrl {
                            url: std::borrow::Cow::Owned(format!("data:{mime};base64,{data}")),
                            detail: None,
                        })
                    }
                    "url" => Some(Self::ImageUrl {
                        url: std::borrow::Cow::Borrowed(source.get("url")?.as_str()?),
                        detail: None,
                    }),
                    "file" => {
                        let id = source.get("file_id")?.as_str()?;
                        if format == ApiFormat::OpenAIResponses {
                            Some(Self::ImageFile { id, detail: None })
                        } else {
                            Some(Self::Text(std::borrow::Cow::Owned(format!(
                                "[Unsupported image file_id ({id}) for OpenAI Chat API]"
                            ))))
                        }
                    }
                    _ => None,
                }
            }
            Some("file" | "input_file") if allow_media => {
                let inner = part
                    .get("file")
                    .and_then(Value::as_object)
                    .or_else(|| part.as_object())?;
                let filename = inner.get("filename").and_then(Value::as_str);
                if let Some(file_data) = inner.get("file_data").and_then(Value::as_str) {
                    if file_data.is_empty() {
                        return None;
                    }
                    return Some(Self::FileData {
                        file_data: std::borrow::Cow::Borrowed(file_data),
                        filename,
                    });
                }
                if let Some(file_id) = inner.get("file_id").and_then(Value::as_str) {
                    if file_id.is_empty() {
                        return None;
                    }
                    return Some(Self::FileId { id: file_id });
                }
                if let Some(file_url) = inner.get("file_url").and_then(Value::as_str) {
                    if !file_url.is_empty() {
                        if format == ApiFormat::OpenAIResponses {
                            return Some(Self::FileUrl {
                                url: file_url,
                                filename,
                            });
                        }
                        let label = filename.unwrap_or(file_url);
                        return Some(Self::Text(std::borrow::Cow::Owned(format!(
                            "[Unsupported file URL attachment ({label}: {file_url}) for OpenAI Chat API]"
                        ))));
                    }
                }
                None
            }
            Some("document") if allow_media => {
                // Cross-dialect Anthropic document block -> OpenAI file / input_file
                let source = part.get("source")?.as_object()?;
                let filename = part.get("title").and_then(Value::as_str);
                match source.get("type").and_then(Value::as_str)? {
                    "base64" => {
                        let mime = source.get("media_type")?.as_str()?;
                        let data = source.get("data")?.as_str()?;
                        if mime.is_empty() || data.is_empty() {
                            return None;
                        }
                        Some(Self::FileData {
                            file_data: std::borrow::Cow::Owned(format!(
                                "data:{mime};base64,{data}"
                            )),
                            filename,
                        })
                    }
                    "text" => {
                        let data = source.get("data")?.as_str()?;
                        Some(Self::Text(std::borrow::Cow::Borrowed(data)))
                    }
                    "url" => {
                        let url = source.get("url")?.as_str()?;
                        if format == ApiFormat::OpenAIResponses {
                            Some(Self::FileUrl { url, filename })
                        } else {
                            let label = filename.unwrap_or(url);
                            Some(Self::Text(std::borrow::Cow::Owned(format!(
                                "[Unsupported document URL attachment ({label}: {url}) for OpenAI Chat API]"
                            ))))
                        }
                    }
                    "file" => Some(Self::FileId {
                        id: source.get("file_id")?.as_str()?,
                    }),
                    _ => None,
                }
            }
            Some("input_audio" | "audio") if allow_media => {
                let inner = part
                    .get("input_audio")
                    .and_then(Value::as_object)
                    .or_else(|| part.as_object())?;
                let data = inner.get("data")?.as_str()?;
                let raw_fmt = inner
                    .get("format")
                    .and_then(Value::as_str)
                    .unwrap_or("audio");
                if data.is_empty() {
                    return None;
                }
                if format == ApiFormat::OpenAIResponses {
                    return Some(Self::Text(std::borrow::Cow::Owned(format!(
                        "[Unsupported audio attachment ({raw_fmt}) for OpenAI Responses API]"
                    ))));
                }
                match openai_chat_audio_format_from_mime(raw_fmt) {
                    Some(valid_fmt) => Some(Self::Audio {
                        data,
                        format: valid_fmt,
                    }),
                    None => Some(Self::Text(std::borrow::Cow::Owned(format!(
                        "[Unsupported audio format ({raw_fmt}) for OpenAI Chat API; only wav and mp3 are supported]"
                    )))),
                }
            }
            Some("video" | "video_url") if allow_media => Some(Self::Text(
                std::borrow::Cow::Borrowed("[Unsupported video attachment for OpenAI API]"),
            )),
            None if allow_media => {
                // Cross-dialect Gemini fileData / inlineData block
                if let Some(fd) = part
                    .get("fileData")
                    .or_else(|| part.get("file_data"))
                    .and_then(Value::as_object)
                {
                    let uri = fd.get("fileUri").or_else(|| fd.get("file_uri"))?.as_str()?;
                    if uri.is_empty() {
                        return None;
                    }
                    let mime = fd
                        .get("mimeType")
                        .or_else(|| fd.get("mime_type"))
                        .and_then(Value::as_str)
                        .unwrap_or("file");
                    return Some(Self::Text(std::borrow::Cow::Owned(format!(
                        "[Unsupported remote file reference ({mime}: {uri}) for OpenAI API]"
                    ))));
                }
                let inline = part.get("inlineData").or_else(|| part.get("inline_data"))?;
                let payload = inline.as_object()?;
                let mime = payload
                    .get("mimeType")
                    .or_else(|| payload.get("mime_type"))?
                    .as_str()?;
                let data = payload.get("data")?.as_str()?;
                if mime.is_empty() || data.is_empty() {
                    return None;
                }
                let lower = mime.to_ascii_lowercase();
                if lower.starts_with("image/") {
                    Some(Self::ImageUrl {
                        url: std::borrow::Cow::Owned(format!("data:{mime};base64,{data}")),
                        detail: None,
                    })
                } else if lower == "application/pdf" {
                    Some(Self::FileData {
                        file_data: std::borrow::Cow::Owned(format!("data:{mime};base64,{data}")),
                        filename: Some("document.pdf"),
                    })
                } else if lower.starts_with("audio/") {
                    if format == ApiFormat::OpenAIResponses {
                        return Some(Self::Text(std::borrow::Cow::Owned(format!(
                            "[Unsupported audio attachment ({mime}) for OpenAI Responses API]"
                        ))));
                    }
                    match openai_chat_audio_format_from_mime(mime) {
                        Some(valid_fmt) => Some(Self::Audio {
                            data,
                            format: valid_fmt,
                        }),
                        None => Some(Self::Text(std::borrow::Cow::Owned(format!(
                            "[Unsupported audio format ({mime}) for OpenAI Chat API; only wav and mp3 are supported]"
                        )))),
                    }
                } else if lower.starts_with("video/") {
                    Some(Self::Text(std::borrow::Cow::Owned(format!(
                        "[Unsupported video attachment ({mime}) for OpenAI API]"
                    ))))
                } else {
                    Some(Self::Text(std::borrow::Cow::Owned(format!(
                        "[Unsupported {mime} attachment for OpenAI API]"
                    ))))
                }
            }
            _ => None,
        }
    }

    fn wire(self, role: &str, format: ApiFormat) -> Value {
        let responses = format == ApiFormat::OpenAIResponses;
        let (mut item, detail) = match self {
            Self::Text(text) => {
                let kind = if responses {
                    OpenAIMessageConverter::responses_text_item_type(role)
                } else {
                    "text"
                };
                return json!({"type": kind, "text": text});
            }
            Self::ImageUrl { url, detail } if responses => (
                json!({"type": "input_image", "image_url": url}),
                Some(detail.unwrap_or("auto")),
            ),
            Self::ImageUrl { url, detail } => (
                json!({"type": "image_url", "image_url": {"url": url}}),
                detail,
            ),
            Self::ImageFile { id, detail } => (
                json!({"type": "input_image", "file_id": id}),
                Some(detail.unwrap_or("auto")),
            ),
            Self::FileData {
                file_data,
                filename,
            } => {
                if responses {
                    let mut obj = json!({"type": "input_file", "file_data": file_data});
                    if let Some(name) = filename {
                        obj["filename"] = json!(name);
                    }
                    return obj;
                }
                let mut inner = json!({"file_data": file_data});
                if let Some(name) = filename {
                    inner["filename"] = json!(name);
                }
                return json!({"type": "file", "file": inner});
            }
            Self::FileId { id } => {
                if responses {
                    return json!({"type": "input_file", "file_id": id});
                }
                return json!({"type": "file", "file": {"file_id": id}});
            }
            Self::FileUrl { url, filename } => {
                let mut obj = json!({"type": "input_file", "file_url": url});
                if let Some(name) = filename {
                    obj["filename"] = json!(name);
                }
                return obj;
            }
            Self::Audio { data, format } => {
                return json!({
                    "type": "input_audio",
                    "input_audio": {
                        "data": data,
                        "format": format
                    }
                });
            }
        };
        if let Some(detail) = detail {
            if responses {
                item["detail"] = json!(detail);
            } else {
                item["image_url"]["detail"] = json!(detail);
            }
        }
        item
    }
}

impl OpenAIMessageConverter {
    pub fn convert_messages_to_responses_input(
        messages: Vec<Message>,
    ) -> (Option<String>, Vec<Value>) {
        let mut instructions = Vec::new();
        let mut input = Vec::new();

        for msg in messages {
            match msg.role.as_str() {
                "system" => {
                    if let Some(content) = msg.content.filter(|content| !content.trim().is_empty())
                    {
                        instructions.push(content);
                    }
                }
                "tool" => {
                    if let Some(tool_item) = Self::convert_tool_message_to_responses_item(msg) {
                        input.push(tool_item);
                    }
                }
                "assistant" => {
                    if let Some(replay_items) = Self::convert_assistant_replay_items(&msg) {
                        input.extend(replay_items);
                        continue;
                    }

                    let has_tool_calls = msg.tool_calls.as_ref().is_some_and(|tcs| !tcs.is_empty());
                    let emit_text = msg
                        .content
                        .as_deref()
                        .filter(|content| !has_tool_calls || !content.trim().is_empty());
                    if let Some(content_items) =
                        Self::convert_message_content_to_responses_items(&msg.role, emit_text)
                    {
                        input.push(json!({
                            "type": "message",
                            "role": "assistant",
                            "content": content_items,
                        }));
                    }

                    if let Some(tool_calls) = msg.tool_calls {
                        for tool_call in tool_calls {
                            input.push(json!({
                                "type": "function_call",
                                "call_id": tool_call.id,
                                "name": tool_call.name,
                                "arguments": tool_call.serialized_arguments(),
                            }));
                        }
                    }
                }
                role => {
                    if let Some(content_items) = Self::convert_message_content_to_responses_items(
                        role,
                        msg.content.as_deref(),
                    ) {
                        input.push(json!({
                            "type": "message",
                            "role": role,
                            "content": content_items,
                        }));
                    }
                }
            }
        }
        Self::trim_final_assistant_trailing_whitespace(&mut input);

        let instructions = if instructions.is_empty() {
            None
        } else {
            Some(instructions.join("\n\n"))
        };

        (instructions, input)
    }

    fn convert_assistant_replay_items(msg: &Message) -> Option<Vec<Value>> {
        let replay = msg.model_response_replay.as_ref()?;
        if replay.protocol != OPENAI_RESPONSES_REPLAY_PROTOCOL || replay.items.is_empty() {
            return None;
        }

        let assistant_message =
            Self::convert_message_content_to_responses_items("assistant", msg.content.as_deref())
                .map(|content| {
                    json!({
                        "type": "message",
                        "role": "assistant",
                        "content": content,
                    })
                });

        let tool_calls = msg.tool_calls.as_deref().unwrap_or_default();
        let mut tool_calls_by_id = HashMap::with_capacity(tool_calls.len());
        for tool_call in tool_calls {
            if tool_call.id.is_empty()
                || tool_calls_by_id
                    .insert(tool_call.id.as_str(), tool_call)
                    .is_some()
            {
                return None;
            }
        }

        let mut output = Vec::with_capacity(replay.items.len());
        let mut assistant_message_used = false;
        let mut used_tool_calls = HashSet::with_capacity(tool_calls.len());
        let mut replay_text = String::new();
        let has_text_snapshots = replay.items.iter().any(|item| {
            matches!(
                item,
                ModelResponseReplayItem::AssistantMessage { text: Some(_), .. }
            )
        });

        for replay_item in &replay.items {
            match replay_item {
                ModelResponseReplayItem::OpaqueReasoning {
                    item_id,
                    summary,
                    content,
                    opaque_state,
                } => {
                    if opaque_state.is_empty() {
                        return None;
                    }
                    let mut item = json!({
                        "type": "reasoning",
                        "summary": summary
                            .iter()
                            .map(|part| json!({
                                "type": "summary_text",
                                "text": part.text,
                            }))
                            .collect::<Vec<_>>(),
                        "encrypted_content": opaque_state,
                    });
                    if let Some(item_id) = item_id.as_ref().filter(|value| !value.is_empty()) {
                        item["id"] = Value::String(item_id.clone());
                    }
                    if let Some(content) = content {
                        item["content"] = json!(content
                            .iter()
                            .map(|part| json!({"type": "reasoning_text", "text": part.text}))
                            .collect::<Vec<_>>());
                    }
                    output.push(item);
                }
                ModelResponseReplayItem::AssistantMessage { phase, text } => {
                    let mut item = if let Some(text) = text {
                        replay_text.push_str(text);
                        json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":text}]})
                    } else {
                        if assistant_message_used || has_text_snapshots {
                            return None;
                        }
                        assistant_message.clone()?
                    };
                    if let Some(phase) = phase {
                        item["phase"] = json!(phase);
                    }
                    output.push(item);
                    assistant_message_used = true;
                }
                ModelResponseReplayItem::FunctionCall { call_id } => {
                    if !used_tool_calls.insert(call_id.as_str()) {
                        return None;
                    }
                    let tool_call = tool_calls_by_id.get(call_id.as_str())?;
                    output.push(json!({
                        "type": "function_call",
                        "call_id": tool_call.id,
                        "name": tool_call.name,
                        "arguments": tool_call.serialized_arguments(),
                    }));
                }
            }
        }

        let expected_text = msg.content.as_deref().unwrap_or_default();
        let text_matches = replay_text == expected_text
            || (replay_text.contains("<openbitfun-mem-citation>")
                && strip_memory_citation_blocks(&replay_text) == expected_text);
        if (has_text_snapshots && !text_matches)
            || (assistant_message_used && !has_text_snapshots && assistant_message.is_none())
            || (!assistant_message_used && assistant_message.is_some())
            || used_tool_calls.len() != tool_calls.len()
        {
            return None;
        }

        Some(output)
    }

    pub fn convert_messages(messages: Vec<Message>) -> Vec<Value> {
        let mut converted = Vec::with_capacity(messages.len());
        let mut tool_images = Vec::new();
        for mut msg in messages {
            // Chat Completions tool content supports text only. Defer image context
            // until every result in this contiguous tool batch has been emitted,
            // so a synthetic user message never splits parallel tool responses.
            if msg.role != "tool" && !tool_images.is_empty() {
                converted.push(json!({
                    "role": "user",
                    "content": std::mem::take(&mut tool_images),
                }));
            }
            if msg.role == "tool" {
                if let Some(attachments) =
                    msg.tool_image_attachments.take().filter(|a| !a.is_empty())
                {
                    tool_images.push(json!({
                        "type": "text",
                        "text": format!(
                            "Images returned by tool {} (tool_call_id: {}):",
                            msg.name.as_deref().unwrap_or("unknown"),
                            msg.tool_call_id.as_deref().unwrap_or("unknown"),
                        ),
                    }));
                    tool_images.extend(attachments.into_iter().map(|attachment| json!({
                        "type": "image_url",
                        "image_url": {
                            "url": format!("data:{};base64,{}", attachment.mime_type, attachment.data_base64),
                            "detail": "auto",
                        },
                    })));
                }
            }
            converted.push(Self::convert_single_message(msg));
        }
        if !tool_images.is_empty() {
            converted.push(json!({ "role": "user", "content": tool_images }));
        }
        Self::trim_final_assistant_trailing_whitespace(&mut converted);
        converted
    }

    fn trim_final_assistant_trailing_whitespace(messages: &mut [Value]) {
        let Some(last) = messages.last_mut() else {
            return;
        };
        if last.get("role").and_then(Value::as_str) != Some("assistant") {
            return;
        }

        match last.get_mut("content") {
            Some(Value::String(text)) => {
                let trimmed_len = text.trim_end().len();
                text.truncate(trimmed_len);
            }
            Some(Value::Array(items)) => {
                for item in items.iter_mut().rev() {
                    let Some(Value::String(last_text)) = item.get_mut("text") else {
                        continue;
                    };
                    let trimmed_len = last_text.trim_end().len();
                    last_text.truncate(trimmed_len);
                    break;
                }
            }
            _ => {}
        }
    }

    fn convert_tool_message_to_responses_item(msg: Message) -> Option<Value> {
        let call_id = msg.tool_call_id?;
        let is_error = msg.is_error.unwrap_or(false);
        let text = msg.content.unwrap_or_default();
        let text = if is_error && !text.starts_with("[TOOL ERROR]") {
            format!("[TOOL ERROR] {}", text)
        } else {
            text
        };

        // Responses API: `output` may be a string or a list of input_text / input_image / input_file
        // (see OpenAI FunctionCallOutput schema).
        let output: Value =
            if let Some(attachments) = msg.tool_image_attachments.filter(|a| !a.is_empty()) {
                let mut parts: Vec<Value> = attachments
                    .into_iter()
                    .map(|att| {
                        let data_url = format!("data:{};base64,{}", att.mime_type, att.data_base64);
                        json!({
                            "type": "input_image",
                            "image_url": data_url,
                            "detail": "auto"
                        })
                    })
                    .collect();
                parts.push(json!({
                    "type": "input_text",
                    "text": if text.is_empty() {
                        "Tool execution completed".to_string()
                    } else {
                        text
                    }
                }));
                json!(parts)
            } else {
                json!(if text.is_empty() {
                    "Tool execution completed".to_string()
                } else {
                    text
                })
            };

        Some(json!({
            "type": "function_call_output",
            "call_id": call_id,
            "output": output,
        }))
    }

    fn convert_message_content_to_responses_items(
        role: &str,
        content: Option<&str>,
    ) -> Option<Vec<Value>> {
        let content = content?;
        let text_item_type = Self::responses_text_item_type(role);

        if content.trim().is_empty() {
            return Some(vec![json!({
                "type": text_item_type,
                "text": " ",
            })]);
        }

        Some(
            Self::parse_content_parts(role, content, ApiFormat::OpenAIResponses).unwrap_or_else(
                || {
                    vec![json!({
                        "type": text_item_type,
                        "text": content,
                    })]
                },
            ),
        )
    }

    fn responses_text_item_type(role: &str) -> &'static str {
        if role == "assistant" {
            "output_text"
        } else {
            "input_text"
        }
    }

    pub(crate) fn can_render_user_part(part: &Value, format: ApiFormat) -> bool {
        ContentPart::parse(part, "user", format).is_some()
    }

    fn parse_content_parts(role: &str, content: &str, format: ApiFormat) -> Option<Vec<Value>> {
        // Tool text is opaque, including JSON that happens to resemble content parts.
        if role == "tool" {
            return None;
        }
        let parts: Vec<Value> = serde_json::from_str(content).ok()?;
        if parts.is_empty() {
            return None;
        }
        parts
            .iter()
            .map(|part| Some(ContentPart::parse(part, role, format)?.wire(role, format)))
            .collect()
    }

    fn convert_single_message(mut msg: Message) -> Value {
        let is_tool_error = msg.role == "tool" && msg.is_error.unwrap_or(false);
        // Prefix tool error content so the model can distinguish failures from normal results.
        if is_tool_error {
            let text = msg.content.as_deref().unwrap_or_default();
            if text.trim().is_empty() {
                msg.content = Some("[TOOL ERROR] Tool execution failed".to_string());
            } else if !text.starts_with("[TOOL ERROR]") {
                msg.content = Some(format!("[TOOL ERROR] {}", text));
            }
        }

        let mut openai_msg = json!({
            "role": msg.role,
        });

        let has_tool_calls = msg.tool_calls.as_ref().is_some_and(|tcs| !tcs.is_empty());

        if let Some(content) = msg.content {
            if content.trim().is_empty() {
                if msg.role == "assistant" && has_tool_calls {
                    openai_msg["content"] = Value::String(content);
                } else if msg.role == "tool" {
                    openai_msg["content"] = Value::String("Tool execution completed".to_string());
                    warn!(
                        "[OpenAI] Tool response content is empty: name={:?}",
                        msg.name
                    );
                } else {
                    openai_msg["content"] = Value::String(" ".to_string());
                    warn!("[OpenAI] Message content is empty: role={}", msg.role);
                }
            } else {
                if let Some(content_parts) =
                    Self::parse_content_parts(&msg.role, &content, ApiFormat::OpenAIChat)
                {
                    openai_msg["content"] = Value::Array(content_parts);
                } else {
                    openai_msg["content"] = Value::String(content);
                }
            }
        } else {
            if msg.role == "assistant" && has_tool_calls {
            } else if msg.role == "tool" {
                openai_msg["content"] = Value::String("Tool execution completed".to_string());

                warn!(
                    "[OpenAI] Tool response message content is empty, set to default: name={:?}",
                    msg.name
                );
            } else {
                error!(
                    "[OpenAI] Message content is empty and violates API spec: role={}, has_tool_calls={}", 
                    msg.role,
                    has_tool_calls
                );

                openai_msg["content"] = Value::String(" ".to_string());
            }
        }

        if let Some(reasoning) = msg.reasoning_content {
            // Official OpenAI Chat Completions may ignore replayed reasoning_content, but
            // many OpenAI-compatible providers require it to continue interleaved thinking.
            // Preserve even the empty-string case so providers like DeepSeek can validate the
            // original assistant turn shape on follow-up requests.
            openai_msg["reasoning_content"] = Value::String(reasoning);
        }

        if let Some(tool_calls) = msg.tool_calls.filter(|tcs| !tcs.is_empty()) {
            let openai_tool_calls: Vec<Value> = tool_calls
                .into_iter()
                .map(|tc| {
                    json!({
                        "id": tc.id,
                        "type": "function",
                        "function": {
                            "name": tc.name,
                            "arguments": tc.serialized_arguments()
                        }
                    })
                })
                .collect();
            openai_msg["tool_calls"] = Value::Array(openai_tool_calls);
        }

        if let Some(tool_call_id) = msg.tool_call_id {
            openai_msg["tool_call_id"] = Value::String(tool_call_id);
        }

        if msg.role != "tool" {
            if let Some(name) = msg.name {
                openai_msg["name"] = Value::String(name);
            }
        }

        openai_msg
    }

    pub fn convert_tools(tools: Option<Vec<ToolDefinition>>) -> Option<Vec<Value>> {
        tools.map(|tool_defs| {
            tool_defs
                .into_iter()
                .map(|tool| {
                    json!({
                        "type": "function",
                        "function": {
                            "name": tool.name,
                            "description": tool.description,
                            "parameters": tool.parameters
                        }
                    })
                })
                .collect()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::OpenAIMessageConverter;
    use crate::types::{Message, ToolCall, ToolImageAttachment};
    use obf_agent_core::types::{
        ModelReasoningSummaryPart, ModelResponseReplay, ModelResponseReplayItem,
    };
    use serde_json::json;

    fn assistant_with_replay(
        content: Option<&str>,
        tool_calls: Vec<ToolCall>,
        items: Vec<ModelResponseReplayItem>,
    ) -> Message {
        Message {
            role: "assistant".to_string(),
            content: content.map(ToString::to_string),
            reasoning_content: Some("readable summary".to_string()),
            thinking_signature: None,
            tool_calls: (!tool_calls.is_empty()).then_some(tool_calls),
            tool_call_id: None,
            name: None,
            is_error: None,
            tool_image_attachments: None,
            model_response_replay: Some(ModelResponseReplay {
                protocol: "openai_responses".to_string(),
                channel_origin: None,
                channel_fingerprint: None,
                account_origin: None,
                items,
            }),
        }
    }

    fn opaque_reasoning(id: &str, state: &str) -> ModelResponseReplayItem {
        ModelResponseReplayItem::OpaqueReasoning {
            item_id: Some(id.to_string()),
            summary: vec![ModelReasoningSummaryPart {
                text: format!("summary {id}"),
            }],
            content: None,
            opaque_state: state.to_string(),
        }
    }

    #[test]
    fn preserves_message_phases_and_falls_back_after_history_edits() {
        let message = assistant_with_replay(
            Some("Checking.Done."),
            vec![],
            vec![
                ModelResponseReplayItem::AssistantMessage {
                    phase: Some("commentary".into()),
                    text: Some("Checking.".into()),
                },
                ModelResponseReplayItem::AssistantMessage {
                    phase: Some("final_answer".into()),
                    text: Some("Done.".into()),
                },
            ],
        );
        let (_, input) =
            OpenAIMessageConverter::convert_messages_to_responses_input(vec![message.clone()]);
        assert_eq!(input.len(), 2);
        assert_eq!(input[0]["phase"], "commentary");
        assert_eq!(input[0]["content"][0]["text"], "Checking.");
        assert_eq!(input[1]["phase"], "final_answer");
        let mut edited = message;
        edited.content = Some("Edited by user".into());
        let (_, input) = OpenAIMessageConverter::convert_messages_to_responses_input(vec![edited]);
        assert_eq!(input.len(), 1);
        assert_eq!(input[0]["content"][0]["text"], "Edited by user");
        assert!(input[0].get("phase").is_none());
    }

    #[test]
    fn replays_reasoning_before_final_assistant_message() {
        let message = assistant_with_replay(
            Some("done"),
            vec![],
            vec![
                opaque_reasoning("rs_1", "opaque_1"),
                ModelResponseReplayItem::AssistantMessage {
                    phase: None,
                    text: None,
                },
            ],
        );

        let (_, input) = OpenAIMessageConverter::convert_messages_to_responses_input(vec![message]);

        assert_eq!(input.len(), 2);
        assert_eq!(input[0]["type"], json!("reasoning"));
        assert_eq!(input[0]["id"], json!("rs_1"));
        assert_eq!(input[0]["encrypted_content"], json!("opaque_1"));
        assert_eq!(input[1]["type"], json!("message"));
        assert_eq!(input[1]["content"][0]["text"], json!("done"));
    }

    #[test]
    fn replays_multiple_reasoning_and_function_calls_in_original_order() {
        let message = assistant_with_replay(
            None,
            vec![
                ToolCall {
                    id: "call_1".to_string(),
                    name: "one".to_string(),
                    arguments: json!({"value": 1}),
                    raw_arguments: None,
                },
                ToolCall {
                    id: "call_2".to_string(),
                    name: "two".to_string(),
                    arguments: json!({"value": 2}),
                    raw_arguments: Some("{\"value\":2}".to_string()),
                },
            ],
            vec![
                opaque_reasoning("rs_1", "opaque_1"),
                ModelResponseReplayItem::FunctionCall {
                    call_id: "call_2".to_string(),
                },
                opaque_reasoning("rs_2", "opaque_2"),
                ModelResponseReplayItem::FunctionCall {
                    call_id: "call_1".to_string(),
                },
            ],
        );

        let (_, input) = OpenAIMessageConverter::convert_messages_to_responses_input(vec![message]);

        assert_eq!(
            input
                .iter()
                .map(|item| item["type"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec!["reasoning", "function_call", "reasoning", "function_call"]
        );
        assert_eq!(input[1]["call_id"], json!("call_2"));
        assert_eq!(input[1]["arguments"], json!("{\"value\":2}"));
        assert_eq!(input[3]["call_id"], json!("call_1"));
    }

    #[test]
    fn invalid_replay_layout_falls_back_atomically() {
        let message = assistant_with_replay(
            None,
            vec![
                ToolCall {
                    id: "call_1".to_string(),
                    name: "one".to_string(),
                    arguments: json!({"value": 1}),
                    raw_arguments: None,
                },
                ToolCall {
                    id: "call_2".to_string(),
                    name: "two".to_string(),
                    arguments: json!({"value": 2}),
                    raw_arguments: None,
                },
            ],
            vec![
                opaque_reasoning("rs_1", "opaque_1"),
                ModelResponseReplayItem::FunctionCall {
                    call_id: "call_1".to_string(),
                },
            ],
        );

        let (_, input) = OpenAIMessageConverter::convert_messages_to_responses_input(vec![message]);

        assert_eq!(input.len(), 2);
        assert!(input.iter().all(|item| item["type"] == "function_call"));
        assert!(input
            .iter()
            .all(|item| item.get("encrypted_content").is_none()));
    }

    #[test]
    fn converts_messages_to_responses_input() {
        let messages = vec![
            Message::system("You are helpful".to_string()),
            Message::user("Hello".to_string()),
            Message::assistant_with_tools(vec![ToolCall {
                id: "call_1".to_string(),
                name: "get_weather".to_string(),
                arguments: json!({"city": "Beijing"}),
                raw_arguments: None,
            }]),
            Message {
                role: "tool".to_string(),
                content: Some("Sunny".to_string()),
                reasoning_content: None,
                thinking_signature: None,
                tool_calls: None,
                tool_call_id: Some("call_1".to_string()),
                name: Some("get_weather".to_string()),
                is_error: None,
                tool_image_attachments: None,
                model_response_replay: None,
            },
        ];

        let (instructions, input) =
            OpenAIMessageConverter::convert_messages_to_responses_input(messages);

        assert_eq!(instructions.as_deref(), Some("You are helpful"));
        assert_eq!(input.len(), 3);
        assert_eq!(input[0]["type"], json!("message"));
        assert_eq!(input[1]["type"], json!("function_call"));
        assert_eq!(input[1]["arguments"], json!("{\"city\":\"Beijing\"}"));
        assert_eq!(input[2]["type"], json!("function_call_output"));
    }

    #[test]
    fn preserves_raw_tool_arguments_for_openai_replay() {
        let openai =
            OpenAIMessageConverter::convert_messages(vec![Message::assistant_with_tools(vec![
                ToolCall {
                    id: "call_1".to_string(),
                    name: "get_weather".to_string(),
                    arguments: json!({"city": "Beijing", "unit": "celsius"}),
                    raw_arguments: Some("{\"unit\":\"celsius\",\"city\":\"Beijing\"}".to_string()),
                },
            ])]);

        assert_eq!(
            openai[0]["tool_calls"][0]["function"]["arguments"],
            json!("{\"unit\":\"celsius\",\"city\":\"Beijing\"}")
        );
    }

    #[test]
    fn falls_back_to_stable_serialization_when_raw_arguments_are_invalid() {
        let openai =
            OpenAIMessageConverter::convert_messages(vec![Message::assistant_with_tools(vec![
                ToolCall {
                    id: "call_1".to_string(),
                    name: "get_weather".to_string(),
                    arguments: json!({"city": "Beijing", "unit": "celsius"}),
                    raw_arguments: Some("{\"city\":\"Beijing\"".to_string()),
                },
            ])]);

        assert_eq!(
            openai[0]["tool_calls"][0]["function"]["arguments"],
            json!("{\"city\":\"Beijing\",\"unit\":\"celsius\"}")
        );
    }

    #[test]
    fn converts_openai_style_image_content_to_responses_input() {
        let messages = vec![Message {
            role: "user".to_string(),
            content: Some(
                json!([
                    {
                        "type": "image_url",
                        "image_url": {
                            "url": "data:image/png;base64,abc"
                        }
                    },
                    {
                        "type": "text",
                        "text": "Describe this image"
                    }
                ])
                .to_string(),
            ),
            reasoning_content: None,
            thinking_signature: None,
            tool_calls: None,
            tool_call_id: None,
            name: None,
            is_error: None,
            tool_image_attachments: None,
            model_response_replay: None,
        }];

        let (_, input) = OpenAIMessageConverter::convert_messages_to_responses_input(messages);
        let content = input[0]["content"].as_array().expect("content array");

        assert_eq!(content[0]["type"], json!("input_image"));
        assert_eq!(content[1]["type"], json!("input_text"));
    }

    #[test]
    fn converts_tool_message_with_images_to_responses_function_call_output() {
        let messages = vec![Message {
            role: "tool".to_string(),
            content: Some("Screen captured".to_string()),
            reasoning_content: None,
            thinking_signature: None,
            tool_calls: None,
            tool_call_id: Some("call_cu_1".to_string()),
            name: Some("computer_use".to_string()),
            is_error: None,
            tool_image_attachments: Some(vec![ToolImageAttachment {
                mime_type: "image/jpeg".to_string(),
                data_base64: "AAA".to_string(),
            }]),
            model_response_replay: None,
        }];

        let (_, input) = OpenAIMessageConverter::convert_messages_to_responses_input(messages);
        let out = &input[0];
        assert_eq!(out["type"], json!("function_call_output"));
        assert_eq!(out["call_id"], json!("call_cu_1"));
        let output = out["output"].as_array().expect("multimodal output");
        assert_eq!(output[0]["type"], json!("input_image"));
        assert!(output[0]["image_url"]
            .as_str()
            .unwrap()
            .starts_with("data:image/jpeg;base64,"));
        assert_eq!(output[1]["type"], json!("input_text"));
        assert_eq!(output[1]["text"], json!("Screen captured"));
    }

    #[test]
    fn moves_tool_images_to_user_context_for_chat_completions() {
        let msg = Message {
            role: "tool".to_string(),
            content: Some("ok".to_string()),
            reasoning_content: None,
            thinking_signature: None,
            tool_calls: None,
            tool_call_id: Some("call_1".to_string()),
            name: Some("computer_use".to_string()),
            is_error: None,
            tool_image_attachments: Some(vec![ToolImageAttachment {
                mime_type: "image/jpeg".to_string(),
                data_base64: "YmFi".to_string(),
            }]),
            model_response_replay: None,
        };

        let openai = OpenAIMessageConverter::convert_messages(vec![msg]);
        assert_eq!(openai.len(), 2);
        assert_eq!(
            openai[0],
            json!({
                "role": "tool", "tool_call_id": "call_1", "content": "ok",
            })
        );
        assert_eq!(openai[1]["role"], "user");
        assert_eq!(
            openai[1]["content"],
            json!([
                {"type": "text", "text": "Images returned by tool computer_use (tool_call_id: call_1):"},
                {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,YmFi", "detail": "auto"}},
            ])
        );
    }

    #[test]
    fn replays_legacy_tool_images_after_all_parallel_results() {
        // This is the existing provider-neutral shape, including attachments in
        // old history. Conversion must not require a persisted-data migration.
        let legacy = json!([
            {"role": "assistant", "reasoning_content": "inspect both", "tool_calls": [
                {"id": "a", "name": "view_image", "arguments": {"path": "a.png"}},
                {"id": "b", "name": "view_image", "arguments": {"path": "b.jpg"}},
                {"id": "c", "name": "Read", "arguments": {"path": "notes.txt"}}
            ]},
            {"role": "tool", "tool_call_id": "a", "name": "view_image", "content": "",
             "tool_image_attachments": [
                 {"mime_type": "image/png", "data_base64": "AAA"},
                 {"mime_type": "image/png", "data_base64": "BBB"}
             ]},
            {"role": "tool", "tool_call_id": "b", "content": "partial image", "is_error": true,
             "tool_image_attachments": [{"mime_type": "image/jpeg", "data_base64": "CCC"}]},
            {"role": "tool", "tool_call_id": "c", "content": "notes"},
            {"role": "assistant", "content": "Images inspected."},
            {"role": "user", "content": "Continue."}
        ]);
        let messages: Vec<Message> = serde_json::from_value(legacy).unwrap();
        let round_trip: Vec<Message> =
            serde_json::from_value(serde_json::to_value(&messages).unwrap()).unwrap();
        let converted = OpenAIMessageConverter::convert_messages(messages);
        assert_eq!(
            converted,
            OpenAIMessageConverter::convert_messages(round_trip)
        );
        assert_eq!(
            converted
                .iter()
                .map(|m| m["role"].as_str().unwrap())
                .collect::<Vec<_>>(),
            [
                "assistant",
                "tool",
                "tool",
                "tool",
                "user",
                "assistant",
                "user"
            ]
        );
        assert_eq!(converted[0]["reasoning_content"], "inspect both");
        for (index, id) in [(1, "a"), (2, "b"), (3, "c")] {
            assert_eq!(converted[index]["tool_call_id"], id);
            assert!(converted[index]["content"].is_string());
        }
        assert_eq!(converted[1]["content"], "Tool execution completed");
        assert_eq!(converted[2]["content"], "[TOOL ERROR] partial image");
        let images = converted[4]["content"].as_array().unwrap();
        assert_eq!(images.len(), 5);
        assert!(images[0]["text"]
            .as_str()
            .unwrap()
            .contains("tool_call_id: a"));
        assert_eq!(images[1]["image_url"]["url"], "data:image/png;base64,AAA");
        assert_eq!(images[2]["image_url"]["url"], "data:image/png;base64,BBB");
        assert!(images[3]["text"]
            .as_str()
            .unwrap()
            .contains("tool_call_id: b"));
        assert_eq!(images[4]["image_url"]["url"], "data:image/jpeg;base64,CCC");
        assert_eq!(converted[6]["content"], "Continue.");
    }

    #[test]
    fn keeps_tool_batches_without_images_unchanged() {
        let messages: Vec<Message> = serde_json::from_value(json!([
            {"role": "tool", "tool_call_id": "a", "content": "ok", "tool_image_attachments": []},
            {"role": "user", "content": "Continue."}
        ]))
        .unwrap();
        let converted = OpenAIMessageConverter::convert_messages(messages);
        assert_eq!(
            converted,
            json!([
                {"role": "tool", "tool_call_id": "a", "content": "ok"},
                {"role": "user", "content": "Continue."}
            ])
            .as_array()
            .unwrap()
            .clone()
        );
    }

    #[test]
    fn keeps_tool_text_that_looks_like_content_parts_as_a_string() {
        let text = r#"[{"type":"text","text":"tool data"}]"#;
        let message: Message = serde_json::from_value(json!({
            "role": "tool", "tool_call_id": "a", "content": text,
        }))
        .unwrap();
        let converted = OpenAIMessageConverter::convert_messages(vec![message]);
        assert_eq!(converted[0]["content"], text);
    }

    #[test]
    fn keeps_tool_json_array_result_as_plain_text_for_chat_completions() {
        let raw_json = json!([
            {
                "name": ".github",
                "type": "dir"
            }
        ])
        .to_string();

        let msg = Message {
            role: "tool".to_string(),
            content: Some(raw_json.clone()),
            reasoning_content: None,
            thinking_signature: None,
            tool_calls: None,
            tool_call_id: Some("call_1".to_string()),
            name: Some("WebFetch".to_string()),
            is_error: None,
            tool_image_attachments: None,
            model_response_replay: None,
        };

        let openai = OpenAIMessageConverter::convert_messages(vec![msg]);

        assert_eq!(openai[0]["content"], json!(raw_json));
        assert!(openai[0].get("name").is_none());
    }

    #[test]
    fn keeps_non_content_json_array_as_plain_text_for_chat_completions() {
        let raw_json = json!([
            {
                "name": ".github",
                "type": "dir"
            }
        ])
        .to_string();

        let msg = Message {
            role: "user".to_string(),
            content: Some(raw_json.clone()),
            reasoning_content: None,
            thinking_signature: None,
            tool_calls: None,
            tool_call_id: None,
            name: None,
            is_error: None,
            tool_image_attachments: None,
            model_response_replay: None,
        };

        let openai = OpenAIMessageConverter::convert_messages(vec![msg]);

        assert_eq!(openai[0]["content"], json!(raw_json));
    }

    #[test]
    fn keeps_mixed_valid_and_invalid_json_array_as_plain_text_for_chat_completions() {
        let raw_json = json!([
            {
                "type": "text",
                "text": "hello"
            },
            {
                "type": "dir",
                "name": ".github"
            }
        ])
        .to_string();

        let msg = Message {
            role: "user".to_string(),
            content: Some(raw_json.clone()),
            reasoning_content: None,
            thinking_signature: None,
            tool_calls: None,
            tool_call_id: None,
            name: None,
            is_error: None,
            tool_image_attachments: None,
            model_response_replay: None,
        };

        let openai = OpenAIMessageConverter::convert_messages(vec![msg]);

        assert_eq!(openai[0]["content"], json!(raw_json));
    }

    #[test]
    fn keeps_non_content_json_array_as_plain_text_for_responses_input() {
        let raw_json = json!([
            {
                "name": ".github",
                "type": "dir"
            }
        ])
        .to_string();

        let (_, input) =
            OpenAIMessageConverter::convert_messages_to_responses_input(vec![Message {
                role: "user".to_string(),
                content: Some(raw_json.clone()),
                reasoning_content: None,
                thinking_signature: None,
                tool_calls: None,
                tool_call_id: None,
                name: None,
                is_error: None,
                tool_image_attachments: None,
                model_response_replay: None,
            }]);

        assert_eq!(input[0]["content"][0]["type"], json!("input_text"));
        assert_eq!(input[0]["content"][0]["text"], json!(raw_json));
    }

    #[test]
    fn keeps_mixed_valid_and_invalid_json_array_as_plain_text_for_responses_input() {
        let raw_json = json!([
            {
                "type": "text",
                "text": "hello"
            },
            {
                "type": "dir",
                "name": ".github"
            }
        ])
        .to_string();

        let (_, input) =
            OpenAIMessageConverter::convert_messages_to_responses_input(vec![Message {
                role: "user".to_string(),
                content: Some(raw_json.clone()),
                reasoning_content: None,
                thinking_signature: None,
                tool_calls: None,
                tool_call_id: None,
                name: None,
                is_error: None,
                tool_image_attachments: None,
                model_response_replay: None,
            }]);

        assert_eq!(input[0]["content"][0]["type"], json!("input_text"));
        assert_eq!(input[0]["content"][0]["text"], json!(raw_json));
    }

    #[test]
    fn preserves_empty_reasoning_content_for_chat_completions() {
        let msg = Message {
            role: "assistant".to_string(),
            content: Some("Answer".to_string()),
            reasoning_content: Some(String::new()),
            thinking_signature: None,
            tool_calls: None,
            tool_call_id: None,
            name: None,
            is_error: None,
            tool_image_attachments: None,
            model_response_replay: None,
        };

        let openai = OpenAIMessageConverter::convert_messages(vec![msg]);

        assert_eq!(openai[0]["reasoning_content"], json!(""));
    }

    #[test]
    fn preserves_empty_assistant_content_for_tool_calls() {
        let msg = Message {
            role: "assistant".to_string(),
            content: Some(String::new()),
            reasoning_content: Some("thinking".to_string()),
            thinking_signature: None,
            tool_calls: Some(vec![ToolCall {
                id: "call_1".to_string(),
                name: "get_weather".to_string(),
                arguments: json!({"city": "Beijing"}),
                raw_arguments: None,
            }]),
            tool_call_id: None,
            name: None,
            is_error: None,
            tool_image_attachments: None,
            model_response_replay: None,
        };

        let openai = OpenAIMessageConverter::convert_messages(vec![msg]);

        assert_eq!(openai[0]["content"], json!(""));
        assert_eq!(openai[0]["reasoning_content"], json!("thinking"));
    }

    #[test]
    fn omits_missing_assistant_content_for_tool_calls() {
        let openai =
            OpenAIMessageConverter::convert_messages(vec![Message::assistant_with_tools(vec![
                ToolCall {
                    id: "call_1".to_string(),
                    name: "get_weather".to_string(),
                    arguments: json!({"city": "Beijing"}),
                    raw_arguments: None,
                },
            ])]);

        assert!(openai[0].get("content").is_none());
    }

    #[test]
    fn trims_trailing_whitespace_from_final_assistant_prefill_for_chat_completions() {
        let openai = OpenAIMessageConverter::convert_messages(vec![
            Message::user("Continue the assistant response.".to_string()),
            Message::assistant("<assistant_prefill>\n".to_string()),
        ]);

        assert_eq!(openai[1]["content"], json!("<assistant_prefill>"));
    }

    #[test]
    fn trims_trailing_whitespace_from_final_assistant_prefill_for_responses() {
        let (_, input) = OpenAIMessageConverter::convert_messages_to_responses_input(vec![
            Message::user("Continue the assistant response.".to_string()),
            Message::assistant("<assistant_prefill>\n".to_string()),
        ]);

        assert_eq!(input[1]["content"][0]["text"], json!("<assistant_prefill>"));
    }

    #[test]
    fn converts_multimodal_files_audio_video_and_cross_dialect_parts_for_chat_and_responses() {
        let user_parts = json!([
            { "type": "text", "text": "Review attachments" },
            { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "iVBORw==" } },
            { "type": "document", "title": "report.pdf", "source": { "type": "base64", "media_type": "application/pdf", "data": "JVBERi0=" } },
            { "type": "input_audio", "input_audio": { "data": "UklGRg==", "format": "wav" } },
            { "type": "video_url", "video_url": { "url": "https://example.com/clip.mp4" } },
            { "inlineData": { "mimeType": "audio/mp3", "data": "SUQz" } }
        ]);

        let chat =
            OpenAIMessageConverter::convert_messages(vec![Message::user(user_parts.to_string())]);
        let chat_parts = chat[0]["content"].as_array().expect("chat parts");
        assert_eq!(
            chat_parts[0],
            json!({ "type": "text", "text": "Review attachments" })
        );
        assert_eq!(
            chat_parts[1],
            json!({ "type": "image_url", "image_url": { "url": "data:image/png;base64,iVBORw==" } })
        );
        assert_eq!(
            chat_parts[2],
            json!({
                "type": "file",
                "file": { "filename": "report.pdf", "file_data": "data:application/pdf;base64,JVBERi0=" }
            })
        );
        assert_eq!(
            chat_parts[3],
            json!({ "type": "input_audio", "input_audio": { "data": "UklGRg==", "format": "wav" } })
        );
        assert_eq!(chat_parts[4]["type"], json!("text"));
        assert!(chat_parts[4]["text"].as_str().unwrap().contains("video"));
        assert_eq!(
            chat_parts[5],
            json!({ "type": "input_audio", "input_audio": { "data": "SUQz", "format": "mp3" } })
        );

        let (_, responses_input) = OpenAIMessageConverter::convert_messages_to_responses_input(
            vec![Message::user(user_parts.to_string())],
        );
        let resp_parts = responses_input[0]["content"]
            .as_array()
            .expect("responses parts");
        assert_eq!(
            resp_parts[0],
            json!({ "type": "input_text", "text": "Review attachments" })
        );
        assert_eq!(
            resp_parts[1],
            json!({ "type": "input_image", "image_url": "data:image/png;base64,iVBORw==", "detail": "auto" })
        );
        assert_eq!(
            resp_parts[2],
            json!({
                "type": "input_file",
                "filename": "report.pdf",
                "file_data": "data:application/pdf;base64,JVBERi0="
            })
        );
        assert_eq!(resp_parts[3]["type"], json!("input_text"));
        assert!(resp_parts[3]["text"].as_str().unwrap().contains("audio"));
        assert_eq!(resp_parts[4]["type"], json!("input_text"));
        assert!(resp_parts[4]["text"].as_str().unwrap().contains("video"));
    }

    #[test]
    fn omits_empty_tool_calls_preserves_empty_tool_error_and_avoids_spurious_space_item() {
        let empty_tool_calls_assistant = Message {
            role: "assistant".to_string(),
            content: Some("Hello".to_string()),
            reasoning_content: None,
            thinking_signature: None,
            tool_calls: Some(Vec::new()),
            tool_call_id: None,
            name: None,
            is_error: None,
            tool_image_attachments: None,
            model_response_replay: None,
        };
        let empty_error_tool = Message {
            role: "tool".to_string(),
            content: Some(String::new()),
            reasoning_content: None,
            thinking_signature: None,
            tool_calls: None,
            tool_call_id: Some("call_err".to_string()),
            name: Some("Run".to_string()),
            is_error: Some(true),
            tool_image_attachments: None,
            model_response_replay: None,
        };
        let chat = OpenAIMessageConverter::convert_messages(vec![
            empty_tool_calls_assistant,
            empty_error_tool,
        ]);
        assert!(
            chat[0].get("tool_calls").is_none(),
            "empty tool_calls vec must not serialize as tool_calls: []"
        );
        assert_eq!(
            chat[1]["content"],
            json!("[TOOL ERROR] Tool execution failed")
        );

        let empty_text_with_tool = Message {
            role: "assistant".to_string(),
            content: Some(String::new()),
            reasoning_content: None,
            thinking_signature: None,
            tool_calls: Some(vec![ToolCall {
                id: "call_1".to_string(),
                name: "Read".to_string(),
                arguments: json!({"path": "a.rs"}),
                raw_arguments: None,
            }]),
            tool_call_id: None,
            name: None,
            is_error: None,
            tool_image_attachments: None,
            model_response_replay: None,
        };
        let (_, resp_input) =
            OpenAIMessageConverter::convert_messages_to_responses_input(vec![empty_text_with_tool]);
        assert_eq!(resp_input.len(), 1);
        assert_eq!(resp_input[0]["type"], json!("function_call"));
    }
}

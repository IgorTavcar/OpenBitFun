//! Bound the outgoing inline payload without modifying stored messages or opaque references.
use super::{inline_media, is_image_part, user_parts};
use crate::{client::format::ApiFormat, types::Message};
use anyhow::Result;
use obf_agent_core::types::errors::{AiProviderError, ErrorCategory};
use serde_json::{json, Value};
use std::collections::VecDeque;

const HIGH: usize = 25 * 1024 * 1024;
const LOW: usize = 15 * 1024 * 1024;
const OMITTED: &str = "[Earlier image omitted to reduce request size. Read the image again or ask for it to be attached again if needed.]";

fn part_payload(part: &Value) -> Option<(&str, &str)> {
    if let Some(source) = part.get("source") {
        if let (Some(mime), Some(data)) = (source["media_type"].as_str(), source["data"].as_str()) {
            return Some((mime, data));
        }
    }
    if let Some(inline) = inline_media(part) {
        return Some(inline);
    }
    let value = part
        .get("image_url")
        .or_else(|| part.get("source")?.get("url"))?;
    let url = value.as_str().or_else(|| value.get("url")?.as_str())?;
    let (mime, data) = url.strip_prefix("data:")?.split_once(";base64,")?;
    Some((mime, data))
}

fn replace_payload(part: &mut Value, mime: String, data_base64: String) {
    if let Some(source) = part
        .get_mut("source")
        .filter(|source| source.get("data").is_some())
    {
        source["media_type"] = mime.into();
        source["data"] = data_base64.into();
    } else if let Some(key) = ["inline_data", "inlineData"]
        .into_iter()
        .find(|k| part.get(k).is_some())
    {
        let data = &mut part[key];
        let mime_key = if data.get("mimeType").is_some() {
            "mimeType"
        } else {
            "mime_type"
        };
        data[mime_key] = mime.into();
        data["data"] = data_base64.into();
    } else {
        let data_url = Value::String(format!("data:{};base64,{}", mime, data_base64));
        if let Some(value) = part.get_mut("image_url") {
            if value.is_object() {
                value["url"] = data_url;
            } else {
                *value = data_url;
            }
        } else {
            part["source"]["url"] = data_url;
        }
    }
}

// Desktop and browser control actions reuse the exact coordinates of their
// screenshots. A deferred call retains its gateway name on the wire.
fn can_resize_tool(message: &Message, history: &[Message]) -> bool {
    let mut name = message.name.as_deref();
    if name == Some("CallDeferredTool") {
        name = message.tool_call_id.as_deref().and_then(|id| {
            history
                .iter()
                .rev()
                .flat_map(|message| message.tool_calls.iter().flatten())
                .find(|call| call.id == id && call.name == "CallDeferredTool")
                .and_then(|call| call.arguments["tool_name"].as_str())
        });
    }
    !matches!(
        name,
        None | Some("ComputerUse" | "ControlHub" | "MiniAppBrowser")
    )
}

// A build without the image codec can still replay and bound inline history.
fn normalize(mime: &str, data: &str, resizable: bool) -> Result<Option<(String, String)>> {
    #[cfg(feature = "vision-input")]
    {
        crate::vision_tokens::normalize_inline(mime, data, resizable)
            .map(|preview| preview.map(|p| (p.mime_type, p.data_base64)))
            .map_err(|error| AiProviderError::classified(
                format!("Cannot prepare image for the request: {error}. Supply a smaller still image."),
                ErrorCategory::InvalidRequest,
            ).into())
    }
    #[cfg(not(feature = "vision-input"))]
    {
        use obf_agent_core::types::tool_image_attachment::{
            MAX_IMAGE_BASE64_BYTES, MAX_IMAGE_EDGE,
        };
        if data.len() > MAX_IMAGE_BASE64_BYTES
            || (resizable
                && obf_agent_core::types::token_estimate::inline_image_dimensions(mime, data)
                    .is_some_and(|(w, h)| w.max(h) > MAX_IMAGE_EDGE))
        {
            return Err(AiProviderError::classified(
                "Image exceeds the input limit and this build cannot resize it. Supply a smaller image.".into(),
                ErrorCategory::InvalidRequest,
            ).into());
        }
        Ok(None)
    }
}

pub(super) fn bound_history(messages: &mut [Message], format: ApiFormat) -> Result<()> {
    project_history(messages, format, HIGH, LOW)
}

fn project_history(
    messages: &mut [Message],
    format: ApiFormat,
    high: usize,
    low: usize,
) -> Result<()> {
    let mut retained = VecDeque::new();
    let mut bytes = 0;
    let mut dropped = 0;
    let mut account = |size| {
        retained.push_back(size);
        bytes += size;
        if bytes > high {
            while bytes > low {
                bytes -= retained.pop_front().expect("retained image");
                dropped += 1;
            }
        }
    };

    for index in 0..messages.len() {
        let (history, rest) = messages.split_at_mut(index);
        let message = &mut rest[0];
        if message.role == "tool" {
            if message
                .tool_image_attachments
                .as_ref()
                .is_none_or(Vec::is_empty)
            {
                continue;
            }
            let resizable = can_resize_tool(message, history);
            for image in message.tool_image_attachments.iter_mut().flatten() {
                if let Some((mime, data)) =
                    normalize(&image.mime_type, &image.data_base64, resizable)?
                {
                    image.mime_type = mime;
                    image.data_base64 = data;
                }
                account(image.data_base64.len());
            }
        } else if message.role == "user" {
            let Some(mut parts) = user_parts(&message.content, format) else {
                continue;
            };
            if matches!(format, ApiFormat::OpenAIChat | ApiFormat::OpenAIResponses)
                && parts.iter().any(is_image_part)
            {
                if let Some(index) = parts.iter().position(|p| {
                    !crate::providers::openai::OpenAIMessageConverter::can_render_user_part(
                        p, format,
                    )
                }) {
                    return Err(AiProviderError::classified(format!("Unsupported user content part at index {index} in an OpenAI image message. Use supported text and image parts."), ErrorCategory::InvalidRequest).into());
                }
            }
            let mut changed = false;
            for part in parts.iter_mut().filter(|part| is_image_part(part)) {
                let Some((mime, data)) = part_payload(part) else {
                    continue;
                };
                if let Some((mime, preview)) = normalize(mime, data, true)? {
                    account(preview.len());
                    replace_payload(part, mime, preview);
                    changed = true;
                    continue;
                }
                account(data.len());
            }
            if changed {
                message.content = Some(serde_json::to_string(&parts)?);
            }
        }
    }
    for message in messages {
        if dropped == 0 {
            break;
        }
        if message.role == "tool" {
            if let Some(images) = &mut message.tool_image_attachments {
                let count = dropped.min(images.len());
                if count == 0 {
                    continue;
                }
                images.drain(..count);
                dropped -= count;
                if images.is_empty() {
                    message.tool_image_attachments = None;
                }
                message.content.get_or_insert_with(String::new).push_str(&format!("\n[{count} tool image(s) omitted to reduce request size. Read again if needed.]"));
            }
        } else if message.role == "user" {
            let Some(mut parts) = user_parts(&message.content, format) else {
                continue;
            };
            let before = dropped;
            for part in &mut parts {
                if dropped == 0 {
                    break;
                }
                if is_image_part(part) && part_payload(part).is_some() {
                    *part = json!({"type": "text", "text": OMITTED});
                    dropped -= 1;
                }
            }
            if before != dropped {
                message.content = Some(serde_json::to_string(&parts)?);
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::ToolImageAttachment;

    #[cfg(not(feature = "vision-input"))]
    #[test]
    fn codec_free_projection_checks_the_long_edge_of_an_ordinary_image() {
        // A 2,001 x 1 GIF logical screen descriptor.
        let header = "R0lGODlh0QcBAAAAAA==";
        assert!(normalize("image/gif", header, true).is_err());
        assert_eq!(normalize("image/gif", header, false).unwrap(), None);
    }

    #[test]
    fn oldest_images_drop_to_target_only_after_the_trigger() {
        for (format, inline) in [
            (
                ApiFormat::OpenAIChat,
                json!({"type":"image_url", "image_url":{"url":"data:image/png;base64,AAAA"}}),
            ),
            (
                ApiFormat::OpenAIResponses,
                json!({"type":"input_image", "image_url":"data:image/png;base64,AAAA"}),
            ),
            (
                ApiFormat::Anthropic,
                json!({"type":"image", "source":{"type":"base64", "media_type":"image/png", "data":"AAAA"}}),
            ),
            (
                ApiFormat::Gemini,
                json!({"inlineData":{"mimeType":"image/png", "data":"AAAA"}}),
            ),
        ] {
            let user = Message::user(json!([{"type":"text","text":"compare"}, inline]).to_string());
            let tool = Message {
                role: "tool".into(),
                tool_call_id: Some("snapshot".into()),
                tool_image_attachments: Some(vec![ToolImageAttachment {
                    mime_type: "image/png".into(),
                    data_base64: "BBBB".into(),
                }]),
                ..Message::user("observation".into())
            };
            let history = vec![
                user.clone(),
                tool,
                Message::assistant("Seen".into()),
                user.clone(),
            ];
            let project = |messages: &[Message]| {
                let mut copy = messages.to_vec();
                project_history(&mut copy, format, 12, 8).unwrap();
                copy
            };
            assert_eq!(
                serde_json::to_value(project(&history)).unwrap(),
                serde_json::to_value(&history).unwrap()
            );
            let mut longer = history.clone();
            longer.push(user.clone());
            let trimmed = project(&longer);
            assert!(trimmed[0].content.as_deref().unwrap().contains(OMITTED));
            assert!(trimmed[0].content.as_deref().unwrap().contains("compare"));
            assert!(trimmed[1].tool_image_attachments.is_none());
            assert_eq!(trimmed[1].tool_call_id.as_deref(), Some("snapshot"));
            assert!(trimmed[1]
                .content
                .as_deref()
                .unwrap()
                .contains("observation"));
            assert_eq!(trimmed[3].content, user.content);
            assert_eq!(trimmed[4].content, user.content);
            longer.push(user.clone());
            let extended = project(&longer);
            assert_eq!(
                serde_json::to_value(&extended[..trimmed.len()]).unwrap(),
                serde_json::to_value(trimmed).unwrap()
            );
        }
    }
}

//! Gemini message format converter

use crate::types::{Message, ToolDefinition};
use log::warn;
use serde_json::{json, Map, Value};
use std::collections::HashMap;

pub struct GeminiMessageConverter;

fn gemini_major_version(model_name: &str) -> Option<u32> {
    let lower = model_name.trim().to_ascii_lowercase();
    let idx = lower.find("gemini-")?;
    let rest = &lower[idx + "gemini-".len()..];
    let rest = rest.strip_prefix("live-").unwrap_or(rest);
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().ok()
}

fn is_gemini_3_or_newer(model_name: &str) -> bool {
    gemini_major_version(model_name).is_some_and(|major| major >= 3)
}

fn requires_function_call_id(model_name: &str) -> bool {
    let lower = model_name.trim().to_ascii_lowercase();
    is_gemini_3_or_newer(&lower) || lower.contains("claude-")
}

impl GeminiMessageConverter {
    pub fn convert_messages(
        messages: Vec<Message>,
        model_name: &str,
    ) -> (Option<Value>, Vec<Value>) {
        let mut system_texts = Vec::new();
        let mut contents = Vec::new();
        let mut pending_tool_images = Vec::new();
        let mut call_id_to_name: HashMap<String, String> = HashMap::new();
        let is_gemini_3 = is_gemini_3_or_newer(model_name);
        let include_tool_ids = requires_function_call_id(model_name);

        for msg in messages {
            if msg.role != "tool" && !pending_tool_images.is_empty() {
                Self::push_content(
                    &mut contents,
                    "user",
                    std::mem::take(&mut pending_tool_images),
                );
            }
            match msg.role.as_str() {
                "system" => {
                    if let Some(content) = msg.content.filter(|content| !content.trim().is_empty())
                    {
                        system_texts.push(content);
                    }
                }
                "user" => {
                    let parts = Self::convert_content_parts(msg.content.as_deref(), false);
                    Self::push_content(&mut contents, "user", parts);
                }
                "assistant" => {
                    let mut parts = Vec::new();

                    let mut pending_thought_signature = msg
                        .thinking_signature
                        .filter(|value| !value.trim().is_empty());
                    let has_tool_calls = msg
                        .tool_calls
                        .as_ref()
                        .map(|tool_calls| !tool_calls.is_empty())
                        .unwrap_or(false);

                    if let Some(content) = msg
                        .content
                        .as_deref()
                        .filter(|value| !value.trim().is_empty())
                    {
                        let mut text_parts = Self::convert_content_parts(Some(content), true);
                        // On text-only turns, attach `thoughtSignature` directly onto the
                        // text part (never as a separate empty part without data).
                        if !has_tool_calls {
                            if let Some(signature) = pending_thought_signature.take() {
                                if let Some(first_obj) =
                                    text_parts.first_mut().and_then(Value::as_object_mut)
                                {
                                    first_obj.insert(
                                        "thoughtSignature".to_string(),
                                        Value::String(signature),
                                    );
                                } else {
                                    parts.push(json!({
                                        "text": "",
                                        "thoughtSignature": signature,
                                    }));
                                }
                            }
                        }
                        parts.extend(text_parts);
                    }

                    if let Some(tool_calls) = msg.tool_calls {
                        for (tool_call_index, tool_call) in tool_calls.into_iter().enumerate() {
                            if !tool_call.id.is_empty() && !tool_call.name.is_empty() {
                                call_id_to_name
                                    .insert(tool_call.id.clone(), tool_call.name.clone());
                            }
                            let args = if tool_call.arguments.is_object() {
                                tool_call.arguments
                            } else if tool_call.arguments.is_null() {
                                json!({})
                            } else {
                                json!({ "value": tool_call.arguments })
                            };
                            let mut call_obj = json!({
                                "name": tool_call.name,
                                "args": args,
                            });
                            if include_tool_ids && !tool_call.id.is_empty() {
                                call_obj["id"] = Value::String(tool_call.id);
                            }
                            let mut part = Map::new();
                            part.insert("functionCall".to_string(), call_obj);

                            match pending_thought_signature.take() {
                                Some(signature) => {
                                    part.insert(
                                        "thoughtSignature".to_string(),
                                        Value::String(signature),
                                    );
                                }
                                None if is_gemini_3 && tool_call_index == 0 => {
                                    part.insert(
                                        "thoughtSignature".to_string(),
                                        Value::String(
                                            "skip_thought_signature_validator".to_string(),
                                        ),
                                    );
                                }
                                None => {}
                            }

                            parts.push(Value::Object(part));
                        }
                    }

                    if let Some(signature) = pending_thought_signature {
                        // Preserve signature on an empty text part rather than a dataless part.
                        parts.push(json!({
                            "text": "",
                            "thoughtSignature": signature,
                        }));
                    }

                    Self::push_content(&mut contents, "model", parts);
                }
                "tool" => {
                    let tool_name = msg
                        .name
                        .filter(|n| !n.trim().is_empty())
                        .or_else(|| {
                            msg.tool_call_id
                                .as_deref()
                                .and_then(|id| call_id_to_name.get(id).cloned())
                        })
                        .or_else(|| {
                            msg.tool_call_id
                                .as_deref()
                                .filter(|id| !id.trim().is_empty())
                                .map(str::to_string)
                        })
                        .unwrap_or_else(|| "unknown_tool".to_string());

                    let is_error = msg.is_error.unwrap_or(false);
                    let response = if is_error {
                        let error_text = msg
                            .content
                            .as_deref()
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or("Tool execution failed");
                        json!({ "error": error_text })
                    } else {
                        Self::parse_tool_response(msg.content.as_deref())
                    };
                    let mut function_response = json!({ "name": tool_name, "response": response });
                    if include_tool_ids {
                        if let Some(call_id) = msg
                            .tool_call_id
                            .as_deref()
                            .filter(|id| !id.trim().is_empty())
                        {
                            function_response["id"] = Value::String(call_id.to_string());
                        }
                    }
                    if let Some(images) = msg
                        .tool_image_attachments
                        .filter(|images| !images.is_empty())
                    {
                        let image_parts: Vec<Value> = images.into_iter().map(|image| json!({
                            "inlineData": { "mimeType": image.mime_type, "data": image.data_base64 }
                        })).collect();
                        // Gemini 3+ accepts binary function-response parts. Older
                        // models need ordinary image parts after the tool batch.
                        // Never stringify bytes inside response JSON.
                        if is_gemini_3 {
                            function_response["parts"] = json!(image_parts);
                        } else {
                            pending_tool_images.push(json!({ "text": format!(
                                "Images returned by tool {} (tool_call_id: {}):", tool_name,
                                msg.tool_call_id.as_deref().unwrap_or("unknown")) }));
                            pending_tool_images.extend(image_parts);
                        }
                    }
                    let parts = vec![json!({ "functionResponse": function_response })];

                    Self::push_content(&mut contents, "user", parts);
                }
                _ => {
                    warn!("Unknown Gemini message role: {}", msg.role);
                }
            }
        }

        if !pending_tool_images.is_empty() {
            Self::push_content(&mut contents, "user", pending_tool_images);
        }

        let system_instruction = if system_texts.is_empty() {
            None
        } else {
            Some(json!({
                "parts": [{
                    "text": system_texts.join("\n\n")
                }]
            }))
        };

        (system_instruction, contents)
    }

    pub fn convert_tools(tools: Option<Vec<ToolDefinition>>) -> Option<Vec<Value>> {
        tools.and_then(|tool_defs| {
            let mut native_entries: Vec<(Value, ToolDefinition)> = Vec::new();
            let mut custom_tools = Vec::new();

            for tool in tool_defs {
                if let Some(native_tool) = Self::convert_native_tool(&tool) {
                    native_entries.push((native_tool, tool));
                } else {
                    custom_tools.push(tool);
                }
            }

            // Gemini providers such as AIHubMix reject requests that mix built-in tools
            // with custom function declarations. When custom tools are present, keep all
            // tools in function-calling mode and preserve the caller's full ToolDefinition
            // schema/description instead of clobbering it with a minimal stub.
            let should_fallback_to_function_calling =
                !native_entries.is_empty() && !custom_tools.is_empty();

            let (declarations, mut result_tools): (Vec<Value>, Vec<Value>) =
                if should_fallback_to_function_calling {
                    let decls = custom_tools
                        .into_iter()
                        .chain(native_entries.into_iter().map(|(native_tool, orig_tool)| {
                            if Self::looks_like_schema(&orig_tool.parameters) {
                                orig_tool
                            } else {
                                Self::convert_native_tool_to_custom_definition(native_tool)
                                    .unwrap_or(orig_tool)
                            }
                        }))
                        .map(Self::convert_custom_tool)
                        .collect();
                    (decls, Vec::new())
                } else {
                    let decls = custom_tools
                        .into_iter()
                        .map(Self::convert_custom_tool)
                        .collect();
                    let natives = native_entries
                        .into_iter()
                        .map(|(native_tool, _)| native_tool)
                        .collect();
                    (decls, natives)
                };

            if !declarations.is_empty() {
                result_tools.push(json!({
                    "functionDeclarations": declarations,
                }));
            }

            if result_tools.is_empty() {
                None
            } else {
                Some(result_tools)
            }
        })
    }

    pub fn sanitize_schema(value: Value) -> Value {
        Self::strip_unsupported_schema_fields(value)
    }

    /// Standard JSON Schema sanitization for `generationConfig.responseJsonSchema`.
    /// Preserves JSON Schema draft 2020-12 constructs (`type: [...]`, `anyOf`,
    /// `additionalProperties`, `x-property-order` for `OrderedRequestBody`) without
    /// injecting OpenAPI-only `nullable: true`, while stripping meta-declarations
    /// and rewriting `const` to single-value `enum` (Gemini honors `enum`, ignores `const`).
    pub fn sanitize_json_schema(value: Value) -> Value {
        Self::sanitize_json_schema_inner(value, false)
    }

    fn sanitize_json_schema_inner(value: Value, is_name_map: bool) -> Value {
        match value {
            Value::Object(map) => {
                let mut out = Map::new();
                for (key, val) in map {
                    if !is_name_map
                        && matches!(
                            key.as_str(),
                            "$schema"
                                | "$id"
                                | "$anchor"
                                | "$dynamicAnchor"
                                | "$vocabulary"
                                | "$comment"
                                | "additionalProperties"
                        )
                    {
                        continue;
                    }
                    if !is_name_map && key == "const" {
                        if val.is_string() || val.is_number() || val.is_boolean() {
                            out.insert("enum".to_string(), Value::Array(vec![val]));
                        }
                        continue;
                    }
                    let child_is_name_map = !is_name_map
                        && matches!(
                            key.as_str(),
                            "properties"
                                | "patternProperties"
                                | "$defs"
                                | "definitions"
                                | "dependentSchemas"
                                | "dependencies"
                        );
                    out.insert(
                        key,
                        Self::sanitize_json_schema_inner(val, child_is_name_map),
                    );
                }
                Value::Object(out)
            }
            Value::Array(items) => Value::Array(
                items
                    .into_iter()
                    .map(|item| Self::sanitize_json_schema_inner(item, false))
                    .collect(),
            ),
            other => other,
        }
    }

    fn convert_native_tool(tool: &ToolDefinition) -> Option<Value> {
        let native_name = Self::native_tool_name(&tool.name)?;
        let config = Self::native_tool_config(&tool.parameters);
        Some(json!({
            native_name: config,
        }))
    }

    fn convert_native_tool_to_custom_definition(native_tool: Value) -> Option<ToolDefinition> {
        let map = native_tool.as_object()?;
        let (name, _config) = map.iter().next()?;

        Some(ToolDefinition {
            name: Self::native_tool_fallback_name(name).to_string(),
            description: Self::native_tool_fallback_description(name).to_string(),
            parameters: Self::native_tool_fallback_schema(name),
        })
    }

    fn convert_custom_tool(tool: ToolDefinition) -> Value {
        let parameters = Self::sanitize_schema(tool.parameters);
        json!({
            "name": tool.name,
            "description": tool.description,
            "parameters": parameters,
        })
    }

    fn native_tool_name(tool_name: &str) -> Option<&'static str> {
        match tool_name {
            "WebSearch" | "googleSearch" | "GoogleSearch" => Some("googleSearch"),
            "WebFetch" | "urlContext" | "UrlContext" | "URLContext" => Some("urlContext"),
            "googleSearchRetrieval" | "GoogleSearchRetrieval" => Some("googleSearchRetrieval"),
            "codeExecution" | "CodeExecution" => Some("codeExecution"),
            _ => None,
        }
    }

    fn native_tool_fallback_name(native_name: &str) -> &'static str {
        match native_name {
            "googleSearch" => "WebSearch",
            "urlContext" => "WebFetch",
            "googleSearchRetrieval" => "googleSearchRetrieval",
            "codeExecution" => "codeExecution",
            _ => "unknown_native_tool",
        }
    }

    fn native_tool_fallback_description(native_name: &str) -> &'static str {
        match native_name {
            "googleSearch" => "Search the web for up-to-date information.",
            "urlContext" => "Fetch content from a URL for context.",
            "googleSearchRetrieval" => "Retrieve grounded results from Google Search.",
            "codeExecution" => "Execute model-generated code and return the result.",
            _ => "Gemini native tool fallback.",
        }
    }

    fn native_tool_fallback_schema(native_name: &str) -> Value {
        match native_name {
            "googleSearch" | "googleSearchRetrieval" => json!({
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                    }
                },
                "required": ["query"]
            }),
            "urlContext" => json!({
                "type": "object",
                "properties": {
                    "url": {
                        "type": "string",
                    }
                },
                "required": ["url"]
            }),
            "codeExecution" => json!({
                "type": "object",
                "properties": {}
            }),
            _ => json!({
                "type": "object",
                "properties": {}
            }),
        }
    }

    fn native_tool_config(parameters: &Value) -> Value {
        if Self::looks_like_schema(parameters) {
            json!({})
        } else {
            match parameters {
                Value::Object(map) if !map.is_empty() => parameters.clone(),
                _ => json!({}),
            }
        }
    }

    fn looks_like_schema(parameters: &Value) -> bool {
        let Some(map) = parameters.as_object() else {
            return false;
        };

        map.contains_key("type")
            || map.contains_key("properties")
            || map.contains_key("required")
            || map.contains_key("$schema")
            || map.contains_key("items")
            || map.contains_key("allOf")
            || map.contains_key("anyOf")
            || map.contains_key("oneOf")
            || map.contains_key("enum")
            || map.contains_key("nullable")
            || map.contains_key("format")
    }

    fn push_content(contents: &mut Vec<Value>, role: &str, parts: Vec<Value>) {
        if parts.is_empty() {
            return;
        }

        if let Some(last) = contents.last_mut() {
            let last_role = last.get("role").and_then(Value::as_str).unwrap_or_default();
            if last_role == role {
                if let Some(existing_parts) = last.get_mut("parts").and_then(Value::as_array_mut) {
                    existing_parts.extend(parts);
                    return;
                }
            }
        }

        contents.push(json!({
            "role": role,
            "parts": parts,
        }));
    }

    fn convert_content_parts(content: Option<&str>, is_model_role: bool) -> Vec<Value> {
        let Some(content) = content else {
            return Vec::new();
        };

        if content.trim().is_empty() {
            return Vec::new();
        }

        let Ok(Value::Array(items)) = serde_json::from_str::<Value>(content) else {
            return vec![json!({ "text": content })];
        };
        if !Self::is_content_parts(&items, is_model_role) {
            return vec![json!({ "text": content })];
        }
        let parts: Vec<_> = items
            .iter()
            .filter_map(|item| {
                if let Some(text) = item.get("text").and_then(Value::as_str) {
                    return (!text.is_empty()).then(|| json!({ "text": text }));
                }
                Self::media_part_to_gemini(item)
            })
            .collect();
        if parts.is_empty() {
            vec![json!({ "text": content })]
        } else {
            parts
        }
    }

    pub(crate) fn is_user_content_parts(items: &[Value]) -> bool {
        Self::is_content_parts(items, false)
    }

    fn is_content_parts(items: &[Value], is_model_role: bool) -> bool {
        // A bare array of objects with a text property can be ordinary user JSON.
        items
            .iter()
            .any(|item| item.get("type").is_some() || Self::media_part_to_gemini(item).is_some())
            && items.iter().all(|item| {
                let Some(fields) = item.as_object() else {
                    return false;
                };
                let kind = item["type"].as_str();
                let text = match kind {
                    Some("text" | "input_text" | "output_text") => fields.len() == 2,
                    None if !is_model_role => fields.len() == 1,
                    _ => false,
                } && item["text"].is_string();
                text || (!is_model_role && Self::media_part_to_gemini(item).is_some())
            })
    }

    fn audio_mime_from_format(fmt: &str) -> &'static str {
        match fmt.trim().to_ascii_lowercase().as_str() {
            "wav" => "audio/wav",
            "ogg" => "audio/ogg",
            "flac" => "audio/flac",
            "aac" => "audio/aac",
            "aiff" | "aif" => "audio/aiff",
            _ => "audio/mpeg",
        }
    }

    fn is_gemini_file_uri(uri: &str) -> bool {
        uri.starts_with("gs://") || uri.starts_with("https://generativelanguage.googleapis.com/")
    }

    fn media_part_to_gemini(item: &Value) -> Option<Value> {
        let fields = item.as_object()?;
        let kind = item.get("type").and_then(Value::as_str);

        // Native Gemini fileData / file_data (images, PDFs, audio, video with optional videoMetadata)
        if kind.is_none() && (fields.contains_key("fileData") || fields.contains_key("file_data")) {
            if !fields.keys().all(|key| {
                matches!(
                    key.as_str(),
                    "fileData"
                        | "file_data"
                        | "videoMetadata"
                        | "video_metadata"
                        | "mediaResolution"
                        | "media_resolution"
                )
            }) {
                return None;
            }
            let fd = item
                .get("fileData")
                .or_else(|| item.get("file_data"))?
                .as_object()?;
            let file_uri = fd.get("fileUri").or_else(|| fd.get("file_uri"))?.as_str()?;
            if file_uri.is_empty() {
                return None;
            }
            let mut file_data = json!({ "fileUri": file_uri });
            if let Some(mime) = fd
                .get("mimeType")
                .or_else(|| fd.get("mime_type"))
                .and_then(Value::as_str)
                .filter(|m| !m.is_empty())
            {
                file_data["mimeType"] = json!(mime);
            }
            let mut out = json!({ "fileData": file_data });
            if let Some(vm) = item
                .get("videoMetadata")
                .or_else(|| item.get("video_metadata"))
            {
                out["videoMetadata"] = vm.clone();
            }
            if let Some(mr) = item
                .get("mediaResolution")
                .or_else(|| item.get("media_resolution"))
            {
                out["mediaResolution"] = mr.clone();
            }
            return Some(out);
        }

        // Cross-dialect non-inline URIs / video / file references handled per-part so
        // an external URL or video block never collapses sibling media into raw JSON.
        match kind {
            Some("video" | "video_url") => {
                let raw_url = item
                    .get("video_url")
                    .and_then(|v| v.as_str().or_else(|| v.get("url").and_then(Value::as_str)))
                    .or_else(|| item.get("url").and_then(Value::as_str))
                    .unwrap_or("");
                if let Some((mime, data)) = raw_url
                    .strip_prefix("data:")
                    .and_then(|s| s.split_once(";base64,"))
                {
                    if !mime.is_empty() && !data.is_empty() {
                        let mut out = json!({
                            "inlineData": { "mimeType": mime, "data": data }
                        });
                        if let Some(vm) = item
                            .get("videoMetadata")
                            .or_else(|| item.get("video_metadata"))
                        {
                            out["videoMetadata"] = vm.clone();
                        }
                        return Some(out);
                    }
                }
                if Self::is_gemini_file_uri(raw_url) {
                    let mut out = json!({ "fileData": { "fileUri": raw_url } });
                    if let Some(vm) = item
                        .get("videoMetadata")
                        .or_else(|| item.get("video_metadata"))
                    {
                        out["videoMetadata"] = vm.clone();
                    }
                    return Some(out);
                }
                if !raw_url.is_empty() {
                    return Some(json!({
                        "text": format!("[External video attachment ({raw_url}) requires a Gemini File API or gs:// URI]")
                    }));
                }
                return Some(json!({
                    "text": "[Unsupported video attachment for Gemini API]"
                }));
            }
            Some("image" | "document") if fields.contains_key("source") => {
                let source = item.get("source")?.as_object()?;
                match source.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        let data = source.get("data")?.as_str()?;
                        return Some(json!({ "text": data }));
                    }
                    Some("url") => {
                        let url = source.get("url")?.as_str()?;
                        if Self::is_gemini_file_uri(url) {
                            return Some(json!({ "fileData": { "fileUri": url } }));
                        }
                        return Some(json!({
                            "text": format!("[External {kind} URL ({url}) cannot be inlined by Gemini API]", kind = kind.unwrap_or("media"))
                        }));
                    }
                    Some("file") => {
                        let file_id = source.get("file_id")?.as_str()?;
                        if Self::is_gemini_file_uri(file_id) {
                            return Some(json!({ "fileData": { "fileUri": file_id } }));
                        }
                        return Some(json!({
                            "text": format!("[Unsupported foreign file_id ({file_id}) for Gemini API]")
                        }));
                    }
                    _ => {}
                }
            }
            Some("image_url" | "input_image")
                if fields.keys().all(|key| {
                    matches!(key.as_str(), "type" | "image_url" | "detail" | "file_id")
                }) =>
            {
                if let Some(file_id) = item.get("file_id").and_then(Value::as_str) {
                    if Self::is_gemini_file_uri(file_id) {
                        return Some(json!({ "fileData": { "fileUri": file_id } }));
                    }
                    return Some(json!({
                        "text": format!("[Unsupported foreign image file_id ({file_id}) for Gemini API]")
                    }));
                }
                if let Some(value) = item.get("image_url") {
                    if let Some(url) = value.as_str().or_else(|| {
                        let obj = value.as_object()?;
                        obj.keys()
                            .all(|key| matches!(key.as_str(), "url" | "detail"))
                            .then(|| value["url"].as_str())
                            .flatten()
                    }) {
                        if !url.starts_with("data:") {
                            if Self::is_gemini_file_uri(url) {
                                return Some(json!({ "fileData": { "fileUri": url } }));
                            }
                            if url.starts_with("http://") || url.starts_with("https://") {
                                return Some(json!({
                                    "text": format!("[External image URL ({url}) cannot be inlined by Gemini API]")
                                }));
                            }
                        }
                    }
                }
            }
            Some("file" | "input_file") => {
                let inner = item
                    .get("file")
                    .and_then(Value::as_object)
                    .unwrap_or(fields);
                if inner.get("file_data").and_then(Value::as_str).is_none() {
                    if let Some(url) = inner.get("file_url").and_then(Value::as_str) {
                        if Self::is_gemini_file_uri(url) {
                            return Some(json!({ "fileData": { "fileUri": url } }));
                        }
                        return Some(json!({
                            "text": format!("[External file URL ({url}) cannot be inlined by Gemini API]")
                        }));
                    }
                    if let Some(file_id) = inner.get("file_id").and_then(Value::as_str) {
                        if Self::is_gemini_file_uri(file_id) {
                            return Some(json!({ "fileData": { "fileUri": file_id } }));
                        }
                        return Some(json!({
                            "text": format!("[Unsupported foreign file_id ({file_id}) for Gemini API]")
                        }));
                    }
                }
            }
            _ => {}
        }

        // Inline binary payloads (native Gemini inlineData, Anthropic image/document, OpenAI image_url/file/input_audio)
        let (mime, data): (&str, &str) = match kind {
            None if fields.keys().all(|key| {
                matches!(
                    key.as_str(),
                    "inlineData"
                        | "inline_data"
                        | "mediaResolution"
                        | "media_resolution"
                        | "videoMetadata"
                        | "video_metadata"
                )
            }) =>
            {
                let payload = item
                    .get("inlineData")
                    .or_else(|| item.get("inline_data"))?
                    .as_object()?;
                if !payload
                    .keys()
                    .all(|key| matches!(key.as_str(), "mimeType" | "mime_type" | "data"))
                {
                    return None;
                }
                let mime = payload
                    .get("mimeType")
                    .or_else(|| payload.get("mime_type"))?
                    .as_str()?;
                let data = payload.get("data")?.as_str()?;
                (mime, data)
            }
            Some("image" | "document") if fields.contains_key("source") => {
                let source = item.get("source")?.as_object()?;
                if source.get("type").and_then(Value::as_str) != Some("base64") {
                    return None;
                }
                let mime = source
                    .get("media_type")
                    .or_else(|| source.get("mimeType"))?
                    .as_str()?;
                let data = source.get("data")?.as_str()?;
                (mime, data)
            }
            Some("image_url" | "input_image")
                if fields
                    .keys()
                    .all(|key| matches!(key.as_str(), "type" | "image_url" | "detail")) =>
            {
                let value = item.get("image_url")?;
                let url = value.as_str().or_else(|| {
                    let obj = value.as_object()?;
                    obj.keys()
                        .all(|key| matches!(key.as_str(), "url" | "detail"))
                        .then(|| value["url"].as_str())
                        .flatten()
                })?;
                let (mime, data) = url.strip_prefix("data:")?.split_once(";base64,")?;
                (mime, data)
            }
            Some("file" | "input_file") => {
                let inner = item
                    .get("file")
                    .and_then(Value::as_object)
                    .unwrap_or(fields);
                let file_data = inner.get("file_data")?.as_str()?;
                let (mime, data) = file_data
                    .strip_prefix("data:")
                    .and_then(|s| s.split_once(";base64,"))
                    .unwrap_or(("application/pdf", file_data));
                (mime, data)
            }
            Some("input_audio" | "audio") => {
                let inner = item
                    .get("input_audio")
                    .and_then(Value::as_object)
                    .unwrap_or(fields);
                let data = inner.get("data")?.as_str()?;
                let fmt = inner.get("format").and_then(Value::as_str).unwrap_or("mp3");
                (Self::audio_mime_from_format(fmt), data)
            }
            _ => return None,
        };

        if mime.is_empty() || data.is_empty() {
            return None;
        }
        let mut out = json!({
            "inlineData": {
                "mimeType": mime,
                "data": data
            }
        });
        if let Some(mr) = item
            .get("mediaResolution")
            .or_else(|| item.get("media_resolution"))
        {
            out["mediaResolution"] = mr.clone();
        }
        if let Some(vm) = item
            .get("videoMetadata")
            .or_else(|| item.get("video_metadata"))
        {
            out["videoMetadata"] = vm.clone();
        }
        Some(out)
    }

    fn parse_tool_response(content: Option<&str>) -> Value {
        let Some(content) = content.filter(|value| !value.trim().is_empty()) else {
            return json!({ "content": "Tool execution completed" });
        };

        match serde_json::from_str::<Value>(content) {
            Ok(Value::Object(map)) => Value::Object(map),
            Ok(value) => json!({ "content": value }),
            Err(_) => json!({ "content": content }),
        }
    }

    fn strip_unsupported_schema_fields(value: Value) -> Value {
        match value {
            Value::Object(mut map) => {
                let all_of = map.remove("allOf");
                let any_of = map.remove("anyOf");
                let one_of = map.remove("oneOf");
                let const_val = map.remove("const");
                let (normalized_type, nullable_from_type) =
                    Self::normalize_schema_type(map.remove("type"));

                let mut sanitized = Map::new();
                for (key, value) in map {
                    if key == "x-property-order" {
                        // Preserved temporarily so OrderedRequestBody serializes properties
                        // in intentional order and strips this key before wire emission.
                        if value.is_array() {
                            sanitized.insert(key, value);
                        }
                        continue;
                    }
                    if key == "properties" {
                        if let Value::Object(properties) = value {
                            let cleaned: Map<String, Value> = properties
                                .into_iter()
                                .filter_map(|(name, schema)| match schema {
                                    // JSON Schema boolean forms: `true` accepts any
                                    // value, `false` forbids the property.
                                    Value::Bool(true) => Some((name, json!({}))),
                                    Value::Bool(false) => None,
                                    schema => {
                                        Some((name, Self::strip_unsupported_schema_fields(schema)))
                                    }
                                })
                                .collect();
                            if !cleaned.is_empty() {
                                sanitized.insert(key, Value::Object(cleaned));
                            }
                        }
                        continue;
                    }

                    if key == "items" {
                        // Gemini only accepts a single item schema. Tuple (`items: [...]`)
                        // and boolean forms become an unconstrained element schema.
                        let items = match value {
                            Value::Object(_) => Self::strip_unsupported_schema_fields(value),
                            _ => json!({}),
                        };
                        sanitized.insert(key, items);
                        continue;
                    }

                    if Self::is_supported_schema_key(&key) {
                        sanitized.insert(key, Self::strip_unsupported_schema_fields(value));
                    }
                }

                if let Some(all_of) = all_of {
                    Self::merge_schema_variants(&mut sanitized, all_of, true);
                }

                let mut nullable = nullable_from_type;
                if let Some(any_of) = any_of {
                    nullable |= Self::merge_union_variants(&mut sanitized, any_of);
                }
                if let Some(one_of) = one_of {
                    nullable |= Self::merge_union_variants(&mut sanitized, one_of);
                }

                if let Some(const_str) = const_val.as_ref().and_then(Value::as_str) {
                    if !sanitized.contains_key("enum") {
                        sanitized.insert(
                            "enum".to_string(),
                            Value::Array(vec![Value::String(const_str.to_string())]),
                        );
                    }
                }
                if let Some(schema_type) = normalized_type {
                    if schema_type == "array" && !sanitized.contains_key("items") {
                        // Gemini rejects array schemas without an item schema. An empty
                        // schema preserves the caller's unconstrained element type.
                        sanitized.insert("items".to_string(), json!({}));
                    }
                    sanitized.insert("type".to_string(), Value::String(schema_type));
                }
                if !sanitized.contains_key("type") {
                    // JSON Schema allows untyped schemas whose `properties` / `items`
                    // only constrain matching instances, but Gemini only accepts those
                    // keywords on OBJECT / ARRAY schemas. Infer the structural type.
                    if sanitized.contains_key("properties") {
                        sanitized.insert("type".to_string(), json!("object"));
                    } else if sanitized.contains_key("items") {
                        sanitized.insert("type".to_string(), json!("array"));
                    } else if sanitized
                        .get("enum")
                        .and_then(Value::as_array)
                        .is_some_and(|values| values.iter().all(Value::is_string))
                    {
                        sanitized.insert("type".to_string(), json!("string"));
                    }
                }
                Self::drop_keywords_incompatible_with_type(&mut sanitized);
                if nullable {
                    sanitized.insert("nullable".to_string(), Value::Bool(true));
                }

                Value::Object(sanitized)
            }
            Value::Array(items) => Value::Array(
                items
                    .into_iter()
                    .map(Self::strip_unsupported_schema_fields)
                    .collect(),
            ),
            other => other,
        }
    }

    /// Gemini validates schema keywords against the schema `type` and rejects a request
    /// that carries, for example, `items` on a STRING or `properties` on an ARRAY.
    /// Mixed-type unions and `type` arrays collapse to a single type here, so drop the
    /// keywords that the selected type cannot carry. This only loosens constraints.
    fn drop_keywords_incompatible_with_type(schema: &mut Map<String, Value>) {
        let Some(schema_type) = schema
            .get("type")
            .and_then(Value::as_str)
            .map(str::to_ascii_lowercase)
        else {
            if schema
                .get("enum")
                .and_then(Value::as_array)
                .is_some_and(|values| !values.iter().all(Value::is_string))
            {
                schema.remove("enum");
            }
            return;
        };
        let is_number = matches!(schema_type.as_str(), "number" | "integer");

        if schema_type == "object" {
            let property_names: Option<Vec<String>> = schema
                .get("properties")
                .and_then(Value::as_object)
                .map(|properties| properties.keys().cloned().collect());
            // Gemini rejects `required` entries that are not declared in `properties`.
            match (schema.get_mut("required"), property_names) {
                (Some(Value::Array(required)), Some(names)) => {
                    required.retain(|name| {
                        name.as_str()
                            .is_some_and(|name| names.iter().any(|known| known == name))
                    });
                    if required.is_empty() {
                        schema.remove("required");
                    }
                }
                (Some(_), _) => {
                    schema.remove("required");
                }
                (None, _) => {}
            }
        } else {
            schema.remove("properties");
            schema.remove("required");
        }
        if schema_type != "array" {
            schema.remove("items");
            schema.remove("minItems");
            schema.remove("maxItems");
        }
        if schema_type != "string" {
            schema.remove("minLength");
            schema.remove("maxLength");
            schema.remove("pattern");
        }
        if !is_number {
            schema.remove("minimum");
            schema.remove("maximum");
        }

        if let Some(format_str) = schema.get("format").and_then(Value::as_str) {
            // Gemini OpenAPI Schema only permits a strict subset of format values;
            // unrecognized formats like "uri", "email", or "uuid" trigger HTTP 400.
            let allowed = match schema_type.as_str() {
                "string" => matches!(format_str, "enum" | "date-time"),
                "integer" => matches!(format_str, "int32" | "int64"),
                "number" => matches!(format_str, "float" | "double"),
                _ => false,
            };
            if !allowed {
                schema.remove("format");
            }
        }

        if let Some(values) = schema.get_mut("enum") {
            // Gemini only accepts string enums on STRING schemas.
            let keep = schema_type == "string"
                && match values {
                    Value::Array(values) => {
                        values.retain(Value::is_string);
                        !values.is_empty()
                    }
                    _ => false,
                };
            if !keep {
                schema.remove("enum");
            }
        }
    }

    fn is_supported_schema_key(key: &str) -> bool {
        matches!(
            key,
            "type"
                | "format"
                | "description"
                | "nullable"
                | "enum"
                | "items"
                | "properties"
                | "required"
                | "minItems"
                | "maxItems"
                | "minimum"
                | "maximum"
                | "minLength"
                | "maxLength"
                | "pattern"
        )
    }

    fn normalize_schema_type(type_value: Option<Value>) -> (Option<String>, bool) {
        match type_value {
            Some(Value::String(value)) if value != "null" => (Some(value), false),
            Some(Value::String(_)) => (None, true),
            Some(Value::Array(values)) => {
                let mut types = values
                    .into_iter()
                    .filter_map(|value| value.as_str().map(str::to_string));
                let mut nullable = false;
                let mut selected = None;

                for value in types.by_ref() {
                    if value == "null" {
                        nullable = true;
                    } else if selected.is_none() {
                        selected = Some(value);
                    }
                }

                (selected, nullable)
            }
            _ => (None, false),
        }
    }

    fn merge_union_variants(target: &mut Map<String, Value>, variants: Value) -> bool {
        let mut nullable = false;

        if let Value::Array(variants) = variants {
            for variant in variants {
                let sanitized = Self::strip_unsupported_schema_fields(variant);
                match sanitized {
                    Value::Object(map) => {
                        let is_null_only = map.len() == 1
                            && (map.get("type").and_then(Value::as_str) == Some("null")
                                || map.get("nullable") == Some(&Value::Bool(true)));

                        if is_null_only {
                            nullable = true;
                            continue;
                        }

                        Self::merge_schema_map(target, map, false);
                    }
                    Value::String(value) if value == "null" => nullable = true,
                    _ => {}
                }
            }
        }

        nullable
    }

    fn merge_schema_variants(
        target: &mut Map<String, Value>,
        variants: Value,
        preserve_required: bool,
    ) {
        if let Value::Array(variants) = variants {
            for variant in variants {
                if let Value::Object(map) = Self::strip_unsupported_schema_fields(variant) {
                    Self::merge_schema_map(target, map, preserve_required);
                }
            }
        }
    }

    fn merge_schema_map(
        target: &mut Map<String, Value>,
        source: Map<String, Value>,
        preserve_required: bool,
    ) {
        for (key, value) in source {
            match key.as_str() {
                "properties" => {
                    if let Value::Object(source_props) = value {
                        let target_props = target
                            .entry(key)
                            .or_insert_with(|| Value::Object(Map::new()));
                        if let Value::Object(target_props) = target_props {
                            for (prop_key, prop_value) in source_props {
                                match (target_props.get_mut(&prop_key), prop_value) {
                                    (
                                        Some(Value::Object(existing_prop)),
                                        Value::Object(incoming_prop),
                                    ) => {
                                        Self::merge_schema_map(existing_prop, incoming_prop, false);
                                    }
                                    (None, prop_value) => {
                                        target_props.insert(prop_key, prop_value);
                                    }
                                    _ => {}
                                }
                            }
                        }
                    }
                }
                "enum" => {
                    if let Value::Array(source_enum) = value {
                        let target_enum = target
                            .entry(key)
                            .or_insert_with(|| Value::Array(Vec::new()));
                        if let Value::Array(target_enum) = target_enum {
                            for item in source_enum {
                                if !item.is_null() && !target_enum.contains(&item) {
                                    target_enum.push(item);
                                }
                            }
                        }
                    }
                }
                "required" if preserve_required => {
                    if let Value::Array(source_required) = value {
                        let target_required = target
                            .entry(key)
                            .or_insert_with(|| Value::Array(Vec::new()));
                        if let Value::Array(target_required) = target_required {
                            for item in source_required {
                                if !target_required.contains(&item) {
                                    target_required.push(item);
                                }
                            }
                        }
                    }
                }
                "nullable" => {
                    if value.as_bool().unwrap_or(false) {
                        target.insert(key, Value::Bool(true));
                    }
                }
                "type" => {
                    target.entry(key).or_insert(value);
                }
                _ => {
                    target.entry(key).or_insert(value);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::GeminiMessageConverter;
    use crate::types::{Message, ToolCall, ToolDefinition};
    use serde_json::json;

    #[test]
    fn converts_messages_to_gemini_format() {
        let messages = vec![
            Message::system("You are helpful".to_string()),
            Message::user("Hello".to_string()),
            Message {
                role: "assistant".to_string(),
                content: Some("Working on it".to_string()),
                reasoning_content: Some("Let me think".to_string()),
                thinking_signature: Some("sig_1".to_string()),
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
            },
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

        let (system_instruction, contents) =
            GeminiMessageConverter::convert_messages(messages, "gemini-2.5-pro");

        assert_eq!(
            system_instruction.unwrap()["parts"][0]["text"],
            json!("You are helpful")
        );
        assert_eq!(contents.len(), 3);
        assert_eq!(contents[0]["role"], json!("user"));
        assert_eq!(contents[1]["role"], json!("model"));
        assert_eq!(contents[1]["parts"][0]["text"], json!("Working on it"));
        assert_eq!(
            contents[1]["parts"][1]["functionCall"]["name"],
            json!("get_weather")
        );
        assert_eq!(contents[1]["parts"][1]["thoughtSignature"], json!("sig_1"));
        assert_eq!(
            contents[2]["parts"][0]["functionResponse"]["name"],
            json!("get_weather")
        );
    }

    #[test]
    fn injects_skip_signature_for_first_synthetic_gemini_3_tool_call() {
        let messages = vec![Message {
            role: "assistant".to_string(),
            content: None,
            reasoning_content: None,
            thinking_signature: None,
            tool_calls: Some(vec![ToolCall {
                id: "call_1".to_string(),
                name: "get_weather".to_string(),
                arguments: json!({"city": "Paris"}),
                raw_arguments: None,
            }]),
            tool_call_id: None,
            name: None,
            is_error: None,
            tool_image_attachments: None,
            model_response_replay: None,
        }];

        let (_, contents) =
            GeminiMessageConverter::convert_messages(messages, "gemini-3-flash-preview");

        assert_eq!(contents.len(), 1);
        assert_eq!(
            contents[0]["parts"][0]["thoughtSignature"],
            json!("skip_thought_signature_validator")
        );
    }

    #[test]
    fn native_user_images_stay_in_order_with_text_on_the_gemini_wire() {
        let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1j8AAAAASUVORK5CYII=";
        let message = Message::user(
            json!([
                {"inline_data": {"mime_type": "image/png", "data": png}},
                {"text": "Compare the two images"},
                {"inlineData": {"mimeType": "image/png", "data": png}},
                {"text": "Report the differences"}
            ])
            .to_string(),
        );
        let (_, contents) = GeminiMessageConverter::convert_messages(vec![message], "gemini");
        assert_eq!(
            contents,
            vec![json!({"role": "user", "parts": [
                {"inlineData": {"mimeType": "image/png", "data": png}},
                {"text": "Compare the two images"},
                {"inlineData": {"mimeType": "image/png", "data": png}},
                {"text": "Report the differences"}
            ]})]
        );

        for literal in [
            r#"[{"text":"example JSON"}]"#,
            r#"[{"type":"text","text":""}]"#,
            r#"[{"id":7,"text":"first item"},{"inlineData":{"reference":"attachment-1"}}]"#,
        ] {
            let (_, contents) = GeminiMessageConverter::convert_messages(
                vec![Message::user(literal.into())],
                "gemini",
            );
            assert_eq!(contents[0]["parts"], json!([{"text": literal}]));
        }
    }

    #[test]
    fn converts_data_url_images_to_inline_data() {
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

        let (_, contents) = GeminiMessageConverter::convert_messages(messages, "gemini-2.5-pro");

        assert_eq!(
            contents[0]["parts"][0]["inlineData"]["mimeType"],
            json!("image/png")
        );
        assert_eq!(
            contents[0]["parts"][1]["text"],
            json!("Describe this image")
        );
    }

    #[test]
    fn strips_unsupported_fields_from_tool_schema() {
        let tools = Some(vec![ToolDefinition {
            name: "get_weather".to_string(),
            description: "Get weather".to_string(),
            parameters: json!({
                "$schema": "http://json-schema.org/draft-07/schema#",
                "type": "object",
                "properties": {
                    "city": { "type": "string" },
                    "timezone": {
                        "type": ["string", "null"]
                    },
                    "link": {
                        "anyOf": [
                            {
                                "type": "object",
                                "properties": {
                                    "url": { "type": "string" }
                                },
                                "required": ["url"]
                            },
                            { "type": "null" }
                        ]
                    },
                    "items": {
                        "allOf": [
                            {
                                "type": "object",
                                "properties": {
                                    "name": { "type": "string" }
                                },
                                "required": ["name"]
                            },
                            {
                                "type": "object",
                                "properties": {
                                    "count": { "type": "integer" }
                                },
                                "required": ["count"]
                            }
                        ]
                    }
                },
                "required": ["city"],
                "additionalProperties": false,
                "items": {
                    "type": "object",
                    "additionalProperties": false
                }
            }),
        }]);

        let converted = GeminiMessageConverter::convert_tools(tools).expect("converted tools");
        let schema = &converted[0]["functionDeclarations"][0]["parameters"];

        assert!(schema.get("$schema").is_none());
        assert!(schema.get("additionalProperties").is_none());
        assert!(schema["items"].get("additionalProperties").is_none());
        assert_eq!(schema["properties"]["timezone"]["type"], json!("string"));
        assert_eq!(schema["properties"]["timezone"]["nullable"], json!(true));
        assert_eq!(schema["properties"]["link"]["type"], json!("object"));
        assert_eq!(schema["properties"]["link"]["nullable"], json!(true));
        assert_eq!(schema["properties"]["items"]["type"], json!("object"));
        assert_eq!(
            schema["properties"]["items"]["required"],
            json!(["name", "count"])
        );
    }

    #[test]
    fn adds_items_to_array_schemas_without_restricting_elements() {
        let schema = GeminiMessageConverter::sanitize_schema(json!({
            "type": "object",
            "properties": {
                "value_array": { "type": "array" },
                "typed_array": {
                    "type": "array",
                    "items": { "type": "string" }
                }
            }
        }));

        assert_eq!(schema["properties"]["value_array"]["items"], json!({}));
        assert_eq!(
            schema["properties"]["typed_array"]["items"]["type"],
            json!("string")
        );
    }

    #[test]
    fn infers_structural_type_for_untyped_properties_and_items() {
        let schema = GeminiMessageConverter::sanitize_schema(json!({
            "type": "object",
            "properties": {
                "paragraphs": {
                    "type": "array",
                    "items": {
                        "description": "String or paragraph object.",
                        "properties": { "text": { "type": "string" } },
                        "additionalProperties": true
                    }
                },
                "rows": {
                    "description": "2-D array or integer.",
                    "items": {
                        "type": "array",
                        "items": {
                            "properties": {
                                "value": {},
                                "formula": { "type": "string" }
                            }
                        }
                    }
                },
                "untyped_leaf": { "description": "Anything." }
            }
        }));

        let props = &schema["properties"];
        assert_eq!(props["paragraphs"]["items"]["type"], json!("object"));
        assert_eq!(props["rows"]["type"], json!("array"));
        assert_eq!(props["rows"]["items"]["type"], json!("array"));
        assert_eq!(props["rows"]["items"]["items"]["type"], json!("object"));
        assert!(props["untyped_leaf"].get("type").is_none());
        assert!(props["rows"]["items"]["items"]["properties"]["value"]
            .get("type")
            .is_none());
    }

    #[test]
    fn drops_keywords_that_conflict_with_the_collapsed_union_type() {
        let schema = GeminiMessageConverter::sanitize_schema(json!({
            "type": "object",
            "properties": {
                "string_or_list": {
                    "anyOf": [
                        { "type": "string", "minLength": 1 },
                        { "type": "array", "items": { "type": "string" }, "minItems": 1 }
                    ]
                },
                "list_or_string": {
                    "type": ["array", "string"],
                    "items": { "type": "string" },
                    "maxLength": 10
                },
                "level": { "type": "integer", "enum": [1, 2, 3], "minimum": 1 },
                "mode": { "type": ["string", "null"], "enum": ["fast", "slow", null] },
                "untyped_choice": { "enum": ["a", "b"] },
                "untyped_numeric_choice": { "enum": [1, 2] },
                "tuple": { "type": "array", "items": [{ "type": "string" }, { "type": "integer" }] },
                "any_value": true,
                "never": false
            },
            "required": ["string_or_list", "never", "missing"]
        }));

        let props = &schema["properties"];
        assert_eq!(props["string_or_list"]["type"], json!("string"));
        assert_eq!(props["string_or_list"]["minLength"], json!(1));
        assert!(props["string_or_list"].get("items").is_none());
        assert!(props["string_or_list"].get("minItems").is_none());

        assert_eq!(props["list_or_string"]["type"], json!("array"));
        assert_eq!(props["list_or_string"]["items"]["type"], json!("string"));
        assert!(props["list_or_string"].get("maxLength").is_none());

        assert_eq!(props["level"]["type"], json!("integer"));
        assert_eq!(props["level"]["minimum"], json!(1));
        assert!(props["level"].get("enum").is_none());

        assert_eq!(props["mode"]["type"], json!("string"));
        assert_eq!(props["mode"]["nullable"], json!(true));
        assert_eq!(props["mode"]["enum"], json!(["fast", "slow"]));

        assert_eq!(props["untyped_choice"]["type"], json!("string"));
        assert!(props["untyped_numeric_choice"].get("enum").is_none());
        assert!(props["untyped_numeric_choice"].get("type").is_none());

        assert_eq!(props["tuple"]["items"], json!({}));
        assert_eq!(props["any_value"], json!({}));
        assert!(props.get("never").is_none());
        assert_eq!(schema["required"], json!(["string_or_list"]));
    }

    #[test]
    fn maps_web_search_to_native_google_search_tool() {
        let tools = Some(vec![ToolDefinition {
            name: "WebSearch".to_string(),
            description: "Search the web".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string" }
                },
                "required": ["query"]
            }),
        }]);

        let converted = GeminiMessageConverter::convert_tools(tools).expect("converted tools");
        assert_eq!(converted.len(), 1);
        assert_eq!(converted[0]["googleSearch"], json!({}));
        assert!(converted[0].get("functionDeclarations").is_none());
    }

    #[test]
    fn falls_back_to_function_declarations_when_native_and_custom_tools_mix() {
        let tools = Some(vec![
            ToolDefinition {
                name: "WebSearch".to_string(),
                description: "Search the web".to_string(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "query": { "type": "string" }
                    }
                }),
            },
            ToolDefinition {
                name: "get_weather".to_string(),
                description: "Get weather".to_string(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "city": { "type": "string" }
                    },
                    "required": ["city"]
                }),
            },
        ]);

        let converted = GeminiMessageConverter::convert_tools(tools).expect("converted tools");
        assert_eq!(converted.len(), 1);
        assert!(converted[0].get("googleSearch").is_none());
        assert_eq!(
            converted[0]["functionDeclarations"][0]["name"],
            json!("get_weather")
        );
        assert_eq!(
            converted[0]["functionDeclarations"][1]["name"],
            json!("WebSearch")
        );
    }

    #[test]
    fn maps_web_fetch_to_native_url_context_tool() {
        let tools = Some(vec![ToolDefinition {
            name: "WebFetch".to_string(),
            description: "Fetch a URL".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "url": { "type": "string" }
                },
                "required": ["url"]
            }),
        }]);

        let converted = GeminiMessageConverter::convert_tools(tools).expect("converted tools");
        assert_eq!(converted.len(), 1);
        assert_eq!(converted[0]["urlContext"], json!({}));
    }

    #[test]
    fn preserves_original_web_search_schema_when_mixed_with_custom_tools() {
        let tools = Some(vec![
            ToolDefinition {
                name: "WebSearch".to_string(),
                description: "Custom web search with filters".to_string(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "query": { "type": "string" },
                        "num_results": { "type": "integer" }
                    },
                    "required": ["query"]
                }),
            },
            ToolDefinition {
                name: "Read".to_string(),
                description: "Read a file".to_string(),
                parameters: json!({
                    "type": "object",
                    "properties": { "path": { "type": "string" } },
                    "required": ["path"]
                }),
            },
        ]);

        let converted = GeminiMessageConverter::convert_tools(tools).expect("converted tools");
        let decls = converted[0]["functionDeclarations"]
            .as_array()
            .expect("functionDeclarations");
        let ws = decls
            .iter()
            .find(|d| d["name"] == "WebSearch")
            .expect("WebSearch fallback declaration");
        assert_eq!(ws["description"], json!("Custom web search with filters"));
        assert!(
            ws["parameters"]["properties"].get("num_results").is_some(),
            "fallback WebSearch declaration must preserve its original schema"
        );
    }

    #[test]
    fn attaches_thought_signature_to_text_part_emits_gemini3_call_ids_and_recovers_tool_name() {
        let assistant_text = Message {
            role: "assistant".to_string(),
            content: Some("Summary".to_string()),
            reasoning_content: Some("reasoning".to_string()),
            thinking_signature: Some("sig-text".to_string()),
            tool_calls: None,
            tool_call_id: None,
            name: None,
            is_error: None,
            tool_image_attachments: None,
            model_response_replay: None,
        };
        let assistant_tool = Message {
            role: "assistant".to_string(),
            content: None,
            reasoning_content: None,
            thinking_signature: Some("sig-call".to_string()),
            tool_calls: Some(vec![crate::types::ToolCall {
                id: "call_42".to_string(),
                name: "Read".to_string(),
                arguments: json!({"path": "lib.rs"}),
                raw_arguments: None,
            }]),
            tool_call_id: None,
            name: None,
            is_error: None,
            tool_image_attachments: None,
            model_response_replay: None,
        };
        let tool_without_name = Message {
            role: "tool".to_string(),
            content: Some("file contents".to_string()),
            reasoning_content: None,
            thinking_signature: None,
            tool_calls: None,
            tool_call_id: Some("call_42".to_string()),
            name: None,
            is_error: None,
            tool_image_attachments: None,
            model_response_replay: None,
        };

        let (_, contents) = GeminiMessageConverter::convert_messages(
            vec![
                Message::user("Hi".to_string()),
                assistant_text,
                assistant_tool,
                tool_without_name,
            ],
            "Gemini-3-Pro",
        );

        // Text-only assistant turn carries thoughtSignature on the text part (no dataless part).
        let model_parts = contents[1]["parts"].as_array().expect("model parts");
        let text_part = model_parts
            .iter()
            .find(|p| p.get("text") == Some(&json!("Summary")))
            .expect("summary text part");
        assert_eq!(text_part["thoughtSignature"], json!("sig-text"));
        assert!(
            !model_parts
                .iter()
                .any(|p| p.get("thoughtSignature").is_some()
                    && p.get("text").is_none()
                    && p.get("functionCall").is_none()),
            "must never emit a dataless thoughtSignature-only part"
        );

        // Gemini 3+ includes functionCall.id and functionResponse.id, and recovers missing tool name.
        let call_part = model_parts
            .iter()
            .find(|p| p.get("functionCall").is_some())
            .expect("functionCall part");
        assert_eq!(call_part["functionCall"]["id"], json!("call_42"));

        let resp_part = &contents[2]["parts"][0]["functionResponse"];
        assert_eq!(resp_part["name"], json!("Read"));
        assert_eq!(resp_part["id"], json!("call_42"));
    }

    #[test]
    fn sanitizes_schema_format_const_empty_properties_and_response_json_schema() {
        let input = json!({
            "type": "object",
            "x-property-order": ["url", "kind", "meta"],
            "properties": {
                "url": { "type": "string", "format": "uri" },
                "created": { "type": "string", "format": "date-time" },
                "kind": { "type": "string", "const": "fixed" },
                "meta": { "type": "object", "properties": {} }
            }
        });
        let sanitized = GeminiMessageConverter::sanitize_schema(input.clone());
        assert_eq!(
            sanitized["x-property-order"],
            json!(["url", "kind", "meta"]),
            "x-property-order preserved for OrderedRequestBody"
        );
        assert!(sanitized["properties"]["url"].get("format").is_none());
        assert_eq!(
            sanitized["properties"]["created"]["format"],
            json!("date-time")
        );
        assert_eq!(sanitized["properties"]["kind"]["enum"], json!(["fixed"]));
        assert!(sanitized["properties"]["kind"].get("const").is_none());
        assert!(sanitized["properties"]["meta"].get("properties").is_none());

        let json_schema = GeminiMessageConverter::sanitize_json_schema(json!({
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "type": "object",
            "properties": {
                "note": { "type": ["string", "null"] },
                "tag": { "const": "v1" }
            },
            "additionalProperties": false
        }));
        assert!(json_schema.get("$schema").is_none());
        assert!(json_schema.get("additionalProperties").is_none());
        assert!(
            json_schema["properties"]["note"].get("nullable").is_none(),
            "responseJsonSchema must not inject OpenAPI nullable"
        );
        assert_eq!(json_schema["properties"]["tag"]["enum"], json!(["v1"]));
    }

    #[test]
    fn converts_gemini_file_data_video_metadata_media_resolution_and_cross_dialect_media() {
        let user_parts = json!([
            { "type": "text", "text": "Analyze video and pdf" },
            {
                "fileData": { "mimeType": "video/mp4", "fileUri": "https://generativelanguage.googleapis.com/v1beta/files/vid1" },
                "videoMetadata": { "startOffset": "0s", "endOffset": "10s", "fps": 2 },
                "mediaResolution": { "level": "media_resolution_medium" }
            },
            {
                "type": "document",
                "source": { "type": "base64", "media_type": "application/pdf", "data": "JVBERi0=" }
            },
            {
                "type": "input_audio",
                "input_audio": { "data": "UklGRg==", "format": "wav" }
            }
        ]);

        let (_, contents) = GeminiMessageConverter::convert_messages(
            vec![Message::user(user_parts.to_string())],
            "gemini-3-pro",
        );
        let parts = contents[0]["parts"].as_array().expect("parts");
        assert_eq!(parts[0], json!({ "text": "Analyze video and pdf" }));
        assert_eq!(
            parts[1]["fileData"]["fileUri"],
            json!("https://generativelanguage.googleapis.com/v1beta/files/vid1")
        );
        assert_eq!(parts[1]["videoMetadata"]["fps"], json!(2));
        assert_eq!(
            parts[1]["mediaResolution"]["level"],
            json!("media_resolution_medium")
        );
        assert_eq!(
            parts[2]["inlineData"],
            json!({ "mimeType": "application/pdf", "data": "JVBERi0=" })
        );
        assert_eq!(
            parts[3]["inlineData"],
            json!({ "mimeType": "audio/wav", "data": "UklGRg==" })
        );
    }
}

#[cfg(test)]
mod tool_image_tests {
    use super::*;
    #[test]
    fn computer_use_images_reach_gemini_wire_without_splitting_parallel_results() {
        for model in ["gemini-2.5-pro", "gemini-3-pro"] {
            let messages: Vec<Message> = serde_json::from_value(json!([
                {"role":"tool","name":"ComputerUse","tool_call_id":"observe-1","content":"{\"screenshot_id\":\"shot-a\",\"image_width\":2,\"image_height\":1}","tool_image_attachments":[{"mime_type":"image/png","data_base64":"pixels-a"}]},
                {"role":"tool","name":"ComputerUse","tool_call_id":"observe-2","content":"{\"screenshot_id\":\"shot-b\",\"image_width\":4,\"image_height\":3}","tool_image_attachments":[{"mime_type":"image/png","data_base64":"pixels-b"}]}
            ])).unwrap();
            let (_, contents) = GeminiMessageConverter::convert_messages(messages, model);
            let parts = contents[0]["parts"].as_array().unwrap();
            assert_eq!(
                parts[0]["functionResponse"]["response"]["screenshot_id"],
                "shot-a"
            );
            assert_eq!(parts[1]["functionResponse"]["response"]["image_width"], 4);
            if model.contains("gemini-3") {
                assert_eq!(
                    parts[0]["functionResponse"]["parts"][0]["inlineData"]["data"],
                    "pixels-a"
                );
                assert_eq!(
                    parts[1]["functionResponse"]["parts"][0]["inlineData"]["data"],
                    "pixels-b"
                );
            } else {
                assert_eq!(parts[3]["inlineData"]["data"], "pixels-a");
                assert_eq!(parts[5]["inlineData"]["data"], "pixels-b");
            }
        }
    }
}

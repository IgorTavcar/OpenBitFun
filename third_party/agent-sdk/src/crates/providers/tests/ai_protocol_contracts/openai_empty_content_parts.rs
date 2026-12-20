use obf_agent_providers::providers::openai::OpenAIMessageConverter;
use obf_agent_providers::Message;
use serde_json::json;

#[test]
fn chat_completions_preserves_empty_json_array_as_text() {
    let messages = OpenAIMessageConverter::convert_messages(vec![Message::user("[]".to_string())]);

    assert_eq!(messages[0]["content"], json!("[]"));
}

#[test]
fn responses_preserves_empty_json_array_as_text() {
    let (_, input) =
        OpenAIMessageConverter::convert_messages_to_responses_input(vec![Message::user(
            "[]".to_string(),
        )]);

    assert_eq!(input[0]["content"][0]["type"], json!("input_text"));
    assert_eq!(input[0]["content"][0]["text"], json!("[]"));
}

// --- 4-Protocol Multimodal, Steering & KV-Cache Contracts ---
use futures::StreamExt;
use obf_agent_core::types::responses::{
    ResponsesContextMode, ResponsesRequestSettings, ResponsesTransport,
};
use obf_agent_core::types::{
    ModelResponseReplay, ModelResponseReplayItem, ToolCall, ToolImageAttachment,
};
#[cfg(feature = "vision-input")]
use obf_agent_providers::providers::anthropic::AnthropicMessageConverter;
use obf_agent_providers::providers::gemini::GeminiMessageConverter;
use obf_agent_providers::{AIClient, AIConfig, ModelRequestContext, ToolDefinition};
use std::sync::Arc;

/// Valid 1x1 red PNG (base64)
const PNG_1X1_B64: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
/// Valid 1x1 green 24-bit BMP (58 bytes, base64)
const BMP_1X1_B64: &str =
    "Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABABgAAAAAAAQAAAATCwAAEwsAAAAAAAAAAAAAAP8AAA==";
/// Minimal `%PDF-1.4` header (base64)
const PDF_B64: &str = "JVBERi0xLjQKJSUlRU9GCg==";

#[test]
fn openai_chat_and_responses_multimodal_contracts_match_sdk_3_60() {
    // 1. Arbitrary user JSON with extra keys must NOT be mangled as a text content part
    let raw_json = json!([{"type": "text", "text": "hello", "id": 42}]).to_string();
    let chat_plain =
        OpenAIMessageConverter::convert_messages(vec![Message::user(raw_json.clone())]);
    assert_eq!(chat_plain[0]["content"], json!(raw_json));

    // 2. Multimodal mix: PNG + PDF + file_url + wav + ogg + video_url
    let parts = json!([
        {"type": "text", "text": "Inspect all modalities"},
        {"type": "image_url", "image_url": {"url": format!("data:image/png;base64,{PNG_1X1_B64}")}},
        {"type": "file", "file": {"filename": "spec.pdf", "file_data": format!("data:application/pdf;base64,{PDF_B64}")}},
        {"type": "input_file", "file_url": "https://example.com/manual.pdf", "filename": "manual.pdf"},
        {"type": "input_audio", "input_audio": {"data": "UklGRg==", "format": "wav"}},
        {"type": "input_audio", "input_audio": {"data": "T2dnUw==", "format": "ogg"}},
        {"type": "video_url", "video_url": {"url": "https://example.com/demo.mp4"}}
    ]);

    // OpenAI Chat: keeps wav, degrades ogg & file_url & video_url per-part (no raw JSON collapse!)
    let chat = OpenAIMessageConverter::convert_messages(vec![Message::user(parts.to_string())]);
    let chat_parts = chat[0]["content"].as_array().expect("chat parts array");
    assert_eq!(chat_parts.len(), 7);
    assert_eq!(chat_parts[1]["type"], "image_url");
    assert_eq!(chat_parts[2]["type"], "file");
    assert_eq!(chat_parts[3]["type"], "text");
    assert!(chat_parts[3]["text"].as_str().unwrap().contains("file URL"));
    assert_eq!(chat_parts[4]["type"], "input_audio");
    assert_eq!(chat_parts[4]["input_audio"]["format"], "wav");
    assert_eq!(chat_parts[5]["type"], "text");
    assert!(chat_parts[5]["text"].as_str().unwrap().contains("ogg"));
    assert_eq!(chat_parts[6]["type"], "text");

    // OpenAI Responses: includes required `detail: "auto"` on input_image, keeps file_url as input_file,
    // degrades audio (Responses has no input_audio) and video to input_text!
    let (_, resp) =
        OpenAIMessageConverter::convert_messages_to_responses_input(vec![Message::user(
            parts.to_string(),
        )]);
    let resp_parts = resp[0]["content"]
        .as_array()
        .expect("responses parts array");
    assert_eq!(resp_parts.len(), 7);
    assert_eq!(resp_parts[1]["type"], "input_image");
    assert_eq!(resp_parts[1]["detail"], "auto");
    assert_eq!(resp_parts[2]["type"], "input_file");
    assert_eq!(resp_parts[3]["type"], "input_file");
    assert_eq!(resp_parts[3]["file_url"], "https://example.com/manual.pdf");
    assert_eq!(resp_parts[4]["type"], "input_text");
    assert_eq!(resp_parts[5]["type"], "input_text");
    assert_eq!(resp_parts[6]["type"], "input_text");
}

#[test]
fn openai_responses_replay_preserves_encrypted_reasoning_after_memory_citation_stripping() {
    let raw_text = "Done.<openbitfun-mem-citation>mem-1</openbitfun-mem-citation>";
    let clean_text = "Done.";
    let assistant = Message {
        role: "assistant".to_string(),
        content: Some(clean_text.to_string()),
        reasoning_content: None,
        thinking_signature: None,
        tool_calls: None,
        tool_call_id: None,
        name: None,
        is_error: None,
        tool_image_attachments: None,
        model_response_replay: Some(ModelResponseReplay {
            protocol: "openai_responses".to_string(),
            channel_origin: None,
            channel_fingerprint: None,
            account_origin: None,
            items: vec![
                ModelResponseReplayItem::OpaqueReasoning {
                    item_id: Some("rs_1".to_string()),
                    summary: Vec::new(),
                    content: None,
                    opaque_state: "enc_secret_payload".to_string(),
                },
                ModelResponseReplayItem::AssistantMessage {
                    phase: Some("final_answer".to_string()),
                    text: Some(raw_text.to_string()),
                },
            ],
        }),
    };

    let (_, items) = OpenAIMessageConverter::convert_messages_to_responses_input(vec![
        Message::user("hi".to_string()),
        assistant,
    ]);
    assert_eq!(
        items.len(),
        3,
        "must replay both reasoning and assistant message"
    );
    assert_eq!(items[1]["type"], "reasoning");
    assert_eq!(items[1]["encrypted_content"], "enc_secret_payload");
    assert_eq!(items[2]["type"], "message");
    assert_eq!(items[2]["phase"], "final_answer");
}

#[cfg(feature = "vision-input")]
#[test]
fn anthropic_transcodes_bmp_images_to_real_png_bytes_for_user_and_tool_results() {
    use base64::Engine;

    let user_bmp = json!([
        {"type": "text", "text": "Check BMP"},
        {"type": "image_url", "image_url": {"url": format!("data:image/bmp;base64,{BMP_1X1_B64}")}}
    ]);
    let tool_bmp = Message {
        role: "tool".to_string(),
        content: Some("screenshot".to_string()),
        reasoning_content: None,
        thinking_signature: None,
        tool_calls: None,
        tool_call_id: Some("toolu_1".to_string()),
        name: Some("view_image".to_string()),
        is_error: Some(false),
        tool_image_attachments: Some(vec![ToolImageAttachment {
            mime_type: "image/bmp".to_string(),
            data_base64: BMP_1X1_B64.to_string(),
        }]),
        model_response_replay: None,
    };
    let (_, msgs) = AnthropicMessageConverter::convert_messages(vec![
        Message::user(user_bmp.to_string()),
        Message::assistant_with_tools(vec![ToolCall {
            id: "toolu_1".to_string(),
            name: "view_image".to_string(),
            arguments: json!({"path": "a.bmp"}),
            raw_arguments: None,
        }]),
        tool_bmp,
    ]);

    for (label, img_block) in [
        ("user", &msgs[0]["content"][1]),
        ("tool", &msgs[2]["content"][0]["content"][0]),
    ] {
        assert_eq!(img_block["type"], "image", "{label} block must stay image");
        assert_eq!(img_block["source"]["media_type"], "image/png");
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(img_block["source"]["data"].as_str().unwrap())
            .expect("valid base64");
        assert!(
            decoded.starts_with(b"\x89PNG\r\n\x1a\n"),
            "{label} BMP must be transcoded to real PNG magic bytes, not mislabeled BMP"
        );
    }
}

#[test]
fn gemini_handles_video_external_urls_non_object_args_and_empty_tool_name() {
    let user_parts = json!([
        {"type": "text", "text": "Inspect media"},
        {"inlineData": {"mimeType": "video/mp4", "data": "AAAAIGZ0eXBpc29t"}, "videoMetadata": {"fps": 1}},
        {"type": "video_url", "video_url": {"url": "gs://bucket/clip.mp4"}},
        {"type": "video_url", "video_url": {"url": "https://example.com/clip.mp4"}},
        {"type": "image_url", "image_url": {"url": "https://example.com/pic.png"}},
        {"type": "input_file", "file_url": "https://example.com/doc.pdf"},
        {"inlineData": {"mimeType": "application/pdf", "data": PDF_B64}}
    ]);

    let assistant_bad_args = Message::assistant_with_tools(vec![ToolCall {
        id: "call_1".to_string(),
        name: "RunCode".to_string(),
        arguments: json!("raw_non_object"),
        raw_arguments: None,
    }]);
    let orphan_name_tool = Message {
        role: "tool".to_string(),
        content: Some("ok".to_string()),
        reasoning_content: None,
        thinking_signature: None,
        tool_calls: None,
        tool_call_id: Some("call_unmapped".to_string()),
        name: None,
        is_error: Some(false),
        tool_image_attachments: None,
        model_response_replay: None,
    };

    let (_, contents) = GeminiMessageConverter::convert_messages(
        vec![
            Message::user(user_parts.to_string()),
            assistant_bad_args,
            orphan_name_tool,
        ],
        "gemini-3-flash-preview",
    );

    let p = contents[0]["parts"].as_array().expect("user parts");
    assert_eq!(p.len(), 7, "no sibling media should collapse to raw JSON");
    assert_eq!(p[1]["inlineData"]["mimeType"], "video/mp4");
    assert_eq!(p[1]["videoMetadata"]["fps"], 1);
    assert_eq!(p[2]["fileData"]["fileUri"], "gs://bucket/clip.mp4");
    assert!(p[3]["text"].as_str().unwrap().contains("video"));
    assert!(p[4]["text"].as_str().unwrap().contains("image URL"));
    assert!(p[5]["text"].as_str().unwrap().contains("file URL"));
    assert_eq!(p[6]["inlineData"]["mimeType"], "application/pdf");

    // functionCall.args must always be a JSON object
    assert!(contents[1]["parts"][0]["functionCall"]["args"].is_object());
    // Tool message with missing name must NOT be dropped silently
    assert_eq!(
        contents[2]["parts"][0]["functionResponse"]["name"],
        "call_unmapped"
    );
}

/// Live end-to-end 4-protocol + WebSocket + multimodal (text/image/BMP/file/PDF/audio/video)
/// + steering + KV-cache torture test against `strict_4proto_server.py` (backed by
/// `openai==3.60.0`, `anthropic==2.14.0`, `google-genai==3.6.1` with `strict_reject=true`).
#[ignore]
#[tokio::test]
async fn live_four_protocol_multimodal_steering_and_kv_cache_matrix() {
    obf_agent_providers::tls_provider::ensure_ring_crypto_provider();
    let base_url = std::env::var("OBF_STRICT_SIM_URL")
        .expect("set OBF_STRICT_SIM_URL=http://127.0.0.1:<port>");
    let http = reqwest::Client::new();

    let tools = vec![ToolDefinition {
        name: "RunCode".to_string(),
        description: "Run JS/TS script".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "code": { "type": "string" }
            },
            "required": ["code"]
        }),
    }];

    // Rich multimodal user message combining Text + PNG + BMP + PDF + file_url + wav + ogg + video inlineData + video_url!
    let rich_user_content = json!([
        {"type": "text", "text": "Analyze text, PNG, BMP, PDF, audio, and video."},
        {"type": "image_url", "image_url": {"url": format!("data:image/png;base64,{PNG_1X1_B64}")}},
        {"type": "image_url", "image_url": {"url": format!("data:image/bmp;base64,{BMP_1X1_B64}")}},
        {"type": "file", "file": {"filename": "doc.pdf", "file_data": format!("data:application/pdf;base64,{PDF_B64}")}},
        {"type": "input_file", "file_url": "https://example.com/guide.pdf", "filename": "guide.pdf"},
        {"type": "input_audio", "input_audio": {"data": "UklGRg==", "format": "wav"}},
        {"type": "input_audio", "input_audio": {"data": "T2dnUw==", "format": "ogg"}},
        {"inlineData": {"mimeType": "video/mp4", "data": "AAAAIGZ0eXBpc29t"}, "videoMetadata": {"fps": 1}},
        {"type": "video_url", "video_url": {"url": "gs://bucket/sample.mp4"}}
    ])
    .to_string();

    let protocols = [
        (
            "live_openai_chat",
            "openai",
            "gpt-5",
            format!("{base_url}/v1/chat/completions"),
            None,
        ),
        (
            "live_openai_resp_http",
            "response",
            "gpt-5",
            format!("{base_url}/v1/responses"),
            Some(ResponsesRequestSettings {
                transport: ResponsesTransport::Http,
                context: ResponsesContextMode::Full,
            }),
        ),
        (
            "live_openai_resp_ws",
            "response",
            "gpt-5",
            format!("{base_url}/v1/responses"),
            Some(ResponsesRequestSettings {
                transport: ResponsesTransport::Websocket,
                context: ResponsesContextMode::Incremental,
            }),
        ),
        (
            "live_anthropic",
            "anthropic",
            "claude-sonnet-4-5",
            format!("{base_url}/v1/messages"),
            None,
        ),
        (
            "live_gemini",
            "gemini",
            "gemini-3-flash-preview",
            format!(
                "{base_url}/v1beta/models/gemini-3-flash-preview:streamGenerateContent?alt=sse"
            ),
            None,
        ),
    ];

    for (tag, format, model, req_url, resp_settings) in protocols {
        http.post(format!("{base_url}/_control/reset"))
            .json(&json!({ "tag": tag, "reset_history": true, "strict_reject": true }))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();

        let script = json!({
            "responses": [
                {
                    "reasoning": format!("Step 1 reasoning for {tag}"),
                    "reasoning_content_null": true,
                    "trailing_thought_signature": format == "gemini",
                    "tool_calls": [
                        { "id": "call_live_1", "name": "RunCode", "arguments": "{\"code\":\"return 1;\"}" }
                    ]
                },
                {
                    "reasoning": format!("Step 2 reasoning after steering for {tag}"),
                    "reasoning_content_null": true,
                    "text": "<think>literal quoted tag</think> Handled steering.<openbitfun-mem-citation>mem-42</openbitfun-mem-citation>"
                },
                {
                    "text": "Final turn 2 answer."
                }
            ]
        });
        http.post(format!("{base_url}/_control/script"))
            .json(&script)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();

        let client = AIClient::new(AIConfig {
            name: tag.to_string(),
            base_url: base_url.clone(),
            request_url: req_url.clone(),
            api_key: "sk-test-strict".to_string(),
            model: model.to_string(),
            format: format.to_string(),
            context_window: 128_000,
            max_tokens: Some(4096),
            max_images_per_request: None,
            temperature: None,
            top_p: None,
            inline_think_in_text: true,
            custom_headers: None,
            custom_headers_mode: None,
            skip_ssl_verify: false,
            custom_request_body: if format == "response" {
                Some(json!({ "reasoning": { "effort": "medium" } }))
            } else if format == "anthropic" {
                Some(json!({ "thinking": { "type": "enabled", "budget_tokens": 1024 } }))
            } else {
                None
            },
            custom_request_body_mode: None,
            responses: resp_settings,
        });

        let scope = Arc::new(format!("scope-{tag}"));
        let req_ctx = ModelRequestContext {
            prompt_cache_route_key: Some(format!("route-{tag}")),
            conversation_scope: Some(scope),
            ..Default::default()
        };

        // Round 1: System + static scaffold + rich multimodal user message
        let mut history = vec![
            Message::system("You are a helpful coding assistant.".to_string()),
            Message::user("<system_reminder>\n# Tool Calling Guide (Code Mode)\nUse RunCode.\n</system_reminder>".to_string()),
            Message::user(rich_user_content.clone()),
        ];

        let mut r1_stream = client
            .send_message_stream_once_with_request_context(
                history.clone(),
                Some(tools.clone()),
                Some(req_ctx.clone()),
                None,
            )
            .await
            .unwrap_or_else(|e| panic!("[{tag}] Round 1 failed: {e}"));

        let mut r1_reasoning = String::new();
        let mut r1_sig = None;
        let mut r1_replay = None;
        let mut r1_tool_calls: Vec<ToolCall> = Vec::new();
        let mut fc_sig_locked = false;
        while let Some(chunk) = r1_stream.stream.next().await {
            let chunk = chunk.unwrap_or_else(|e| panic!("[{tag}] Round 1 stream chunk err: {e}"));
            if let Some(rc) = chunk.reasoning_content {
                r1_reasoning.push_str(&rc);
            }
            if let Some(sig) = chunk.thinking_signature {
                if chunk.tool_call.is_some() {
                    if !fc_sig_locked {
                        r1_sig = Some(sig);
                        fc_sig_locked = true;
                    }
                } else if !fc_sig_locked {
                    r1_sig = Some(sig);
                }
            }
            if let Some(tc) = chunk.tool_call {
                if let Some(id) = tc.id.filter(|s| !s.is_empty()) {
                    if let Some(name) = tc.name.filter(|s| !s.is_empty()) {
                        let args = tc
                            .arguments
                            .as_deref()
                            .and_then(|s| serde_json::from_str(s).ok())
                            .unwrap_or_else(|| json!({}));
                        if let Some(existing) = r1_tool_calls.iter_mut().find(|c| c.id == id) {
                            existing.arguments = args;
                        } else {
                            r1_tool_calls.push(ToolCall {
                                id,
                                name,
                                arguments: args,
                                raw_arguments: tc.arguments,
                            });
                        }
                    }
                }
            }
            if let Some(rep) = chunk.model_response_replay {
                r1_replay = Some(rep);
            }
        }
        assert_eq!(
            r1_tool_calls.len(),
            1,
            "[{tag}] expected 1 tool call in Round 1"
        );

        let mut r1_assistant = Message::assistant_with_tools(r1_tool_calls);
        if !r1_reasoning.is_empty() {
            r1_assistant.reasoning_content = Some(r1_reasoning);
        }
        r1_assistant.thinking_signature = r1_sig;
        if let Some(cap) = r1_replay {
            r1_assistant.model_response_replay = Some(ModelResponseReplay {
                protocol: cap.protocol,
                channel_origin: None,
                channel_fingerprint: None,
                account_origin: None,
                items: cap.items,
            });
        }
        history.push(r1_assistant);
        history.push(Message {
            role: "tool".to_string(),
            content: Some("{\"ok\":true}".to_string()),
            reasoning_content: None,
            thinking_signature: None,
            tool_calls: None,
            tool_call_id: Some("call_live_1".to_string()),
            name: Some("RunCode".to_string()),
            is_error: Some(false),
            tool_image_attachments: Some(vec![ToolImageAttachment {
                mime_type: "image/bmp".to_string(),
                data_base64: BMP_1X1_B64.to_string(),
            }]),
            model_response_replay: None,
        });
        // Path A mid-turn steering right after tool_result!
        history.push(Message::user(
            "<system_reminder>\nThe user sent a new message while this turn was running.\n\nNew user message:\nSwitch focus to security.\n</system_reminder>".to_string(),
        ));

        let mut r2_stream = client
            .send_message_stream_once_with_request_context(
                history.clone(),
                Some(tools.clone()),
                Some(req_ctx.clone()),
                None,
            )
            .await
            .unwrap_or_else(|e| panic!("[{tag}] Round 2 (steering) failed: {e}"));

        let mut r2_text = String::new();
        let mut r2_reasoning = String::new();
        let mut r2_sig = None;
        let mut r2_replay = None;
        while let Some(chunk) = r2_stream.stream.next().await {
            let chunk = chunk.unwrap_or_else(|e| panic!("[{tag}] Round 2 stream chunk err: {e}"));
            if let Some(t) = chunk.text {
                r2_text.push_str(&t);
            }
            if let Some(rc) = chunk.reasoning_content {
                r2_reasoning.push_str(&rc);
            }
            if let Some(sig) = chunk.thinking_signature {
                r2_sig = Some(sig);
            }
            if let Some(rep) = chunk.model_response_replay {
                r2_replay = Some(rep);
            }
        }
        assert!(
            r2_text.contains("Handled steering"),
            "[{tag}] missing round 2 text: {r2_text}"
        );
        // Verify InlineThinkParser did NOT corrupt signed thinking with `<think>literal quoted tag</think>`!
        assert!(
            !r2_reasoning.contains("literal quoted tag"),
            "[{tag}] InlineThinkParser leaked quoted <think> into signed reasoning: {r2_reasoning}"
        );

        // Strip `<openbitfun-mem-citation>` as ExecutionEngine does, then send Turn 2 follow-up!
        let clean_r2_text = r2_text
            .split("<openbitfun-mem-citation>")
            .next()
            .unwrap_or(&r2_text)
            .to_string();
        let mut r2_assistant = Message::assistant(clean_r2_text);
        if !r2_reasoning.is_empty() {
            r2_assistant.reasoning_content = Some(r2_reasoning);
        }
        r2_assistant.thinking_signature = r2_sig;
        if let Some(cap) = r2_replay {
            r2_assistant.model_response_replay = Some(ModelResponseReplay {
                protocol: cap.protocol,
                channel_origin: None,
                channel_fingerprint: None,
                account_origin: None,
                items: cap.items,
            });
        }
        history.push(r2_assistant);
        history.push(Message::user(
            "Turn 2 follow-up confirming KV cache.".to_string(),
        ));

        let mut r3_stream = client
            .send_message_stream_once_with_request_context(
                history.clone(),
                Some(tools.clone()),
                Some(req_ctx.clone()),
                None,
            )
            .await
            .unwrap_or_else(|e| panic!("[{tag}] Round 3 (turn 2) failed: {e}"));
        while let Some(chunk) = r3_stream.stream.next().await {
            chunk.unwrap_or_else(|e| panic!("[{tag}] Round 3 stream chunk err: {e}"));
        }

        let report: serde_json::Value = http
            .get(format!("{base_url}/_control/records?tag={tag}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let recs = report["records"].as_array().unwrap();
        assert_eq!(recs.len(), 3, "[{tag}] expected 3 requests");
        for (idx, rec) in recs.iter().enumerate() {
            let errs = rec["validation_errors"].as_array().unwrap();
            assert!(
                errs.is_empty(),
                "[{tag}] req#{} had validation errors: {:?}",
                idx + 1,
                errs
            );
        }
        if tag == "live_openai_resp_http" {
            assert!(
                recs[1]["kv_report"]["replayed_reasoning_items"]
                    .as_u64()
                    .unwrap_or(0)
                    >= 1,
                "Responses HTTP must replay encrypted_content reasoning on round 2"
            );
            assert!(
                recs[2]["kv_report"]["replayed_reasoning_items"]
                    .as_u64()
                    .unwrap_or(0)
                    >= 2,
                "Responses HTTP must replay encrypted_content even after memory citation stripping"
            );
        }
        println!(
            "  [{tag:22}] 3/3 requests PASSED strict SDK validation (errs=0, r2_inc={}, r3_inc={})!",
            recs[1]["kv_report"]["used_incremental"],
            recs[2]["kv_report"]["used_incremental"],
        );
    }

    // Dedicated WebSocket incremental (`previous_response_id`) chain check:
    // Text + reasoning (`content: null`) + tool call + mid-turn steering + memory citation stripping
    // MUST hold `used_incremental == true` and 100% KV prefix across ALL 3 rounds!
    {
        let tag = "live_ws_incremental_chain";
        http.post(format!("{base_url}/_control/reset"))
            .json(&json!({ "tag": tag, "reset_history": true, "strict_reject": true }))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        http.post(format!("{base_url}/_control/script"))
            .json(&json!({
                "responses": [
                    {
                        "reasoning": "WS step 1",
                        "reasoning_content_null": true,
                        "tool_calls": [
                            { "id": "call_ws_1", "name": "RunCode", "arguments": "{\"code\":\"return 42;\"}" }
                        ]
                    },
                    {
                        "reasoning": "WS step 2",
                        "reasoning_content_null": true,
                        "text": "Steering applied.<openbitfun-mem-citation>mem-ws</openbitfun-mem-citation>"
                    },
                    {
                        "text": "Turn 2 WS incremental OK."
                    }
                ]
            }))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();

        let client = AIClient::new(AIConfig {
            name: tag.to_string(),
            base_url: base_url.clone(),
            request_url: format!("{base_url}/v1/responses"),
            api_key: "sk-test-strict".to_string(),
            model: "gpt-5".to_string(),
            format: "response".to_string(),
            context_window: 128_000,
            max_tokens: Some(4096),
            max_images_per_request: None,
            temperature: None,
            top_p: None,
            inline_think_in_text: false,
            custom_headers: None,
            custom_headers_mode: None,
            skip_ssl_verify: false,
            custom_request_body: Some(json!({ "reasoning": { "effort": "medium" } })),
            custom_request_body_mode: None,
            responses: Some(ResponsesRequestSettings {
                transport: ResponsesTransport::Websocket,
                context: ResponsesContextMode::Incremental,
            }),
        });
        let scope = Arc::new(format!("scope-{tag}"));
        let req_ctx = ModelRequestContext {
            prompt_cache_route_key: Some(format!("route-{tag}")),
            conversation_scope: Some(scope),
            ..Default::default()
        };

        let mut history = vec![
            Message::system("You are a helpful coding assistant.".to_string()),
            Message::user("Start task.".to_string()),
        ];

        // Round 1
        let mut s1 = client
            .send_message_stream_once_with_request_context(
                history.clone(),
                Some(tools.clone()),
                Some(req_ctx.clone()),
                None,
            )
            .await
            .unwrap();
        let mut r1_replay = None;
        let mut r1_calls: Vec<ToolCall> = Vec::new();
        while let Some(chunk) = s1.stream.next().await {
            let chunk = chunk.unwrap();
            if let Some(tc) = chunk.tool_call {
                if let Some(id) = tc.id.filter(|s| !s.is_empty()) {
                    if let Some(name) = tc.name.filter(|s| !s.is_empty()) {
                        let args = tc
                            .arguments
                            .as_deref()
                            .and_then(|s| serde_json::from_str(s).ok())
                            .unwrap_or_else(|| json!({}));
                        if let Some(existing) = r1_calls.iter_mut().find(|c| c.id == id) {
                            existing.arguments = args;
                        } else {
                            r1_calls.push(ToolCall {
                                id,
                                name,
                                arguments: args,
                                raw_arguments: tc.arguments,
                            });
                        }
                    }
                }
            }
            if let Some(rep) = chunk.model_response_replay {
                r1_replay = Some(rep);
            }
        }
        let mut a1 = Message::assistant_with_tools(r1_calls);
        let cap1 = r1_replay.expect("WS round 1 must capture replay with content:null reasoning");
        a1.model_response_replay = Some(ModelResponseReplay {
            protocol: cap1.protocol,
            channel_origin: None,
            channel_fingerprint: None,
            account_origin: None,
            items: cap1.items,
        });
        history.push(a1);
        history.push(Message {
            role: "tool".to_string(),
            content: Some("42".to_string()),
            reasoning_content: None,
            thinking_signature: None,
            tool_calls: None,
            tool_call_id: Some("call_ws_1".to_string()),
            name: Some("RunCode".to_string()),
            is_error: Some(false),
            tool_image_attachments: None,
            model_response_replay: None,
        });
        history.push(Message::user(
            "<system_reminder>\nNew user message:\nRefine answer.\n</system_reminder>".to_string(),
        ));

        // Round 2 (steering!)
        let mut s2 = client
            .send_message_stream_once_with_request_context(
                history.clone(),
                Some(tools.clone()),
                Some(req_ctx.clone()),
                None,
            )
            .await
            .unwrap();
        let mut r2_text = String::new();
        let mut r2_replay = None;
        while let Some(chunk) = s2.stream.next().await {
            let chunk = chunk.unwrap();
            if let Some(t) = chunk.text {
                r2_text.push_str(&t);
            }
            if let Some(rep) = chunk.model_response_replay {
                r2_replay = Some(rep);
            }
        }
        let clean_r2 = r2_text
            .split("<openbitfun-mem-citation>")
            .next()
            .unwrap_or(&r2_text)
            .to_string();
        let mut a2 = Message::assistant(clean_r2);
        let cap2 = r2_replay.expect("WS round 2 must capture replay");
        a2.model_response_replay = Some(ModelResponseReplay {
            protocol: cap2.protocol,
            channel_origin: None,
            channel_fingerprint: None,
            account_origin: None,
            items: cap2.items,
        });
        history.push(a2);
        history.push(Message::user("Turn 2 after citation strip.".to_string()));

        // Round 3 (Turn 2 after memory citation stripping!)
        let mut s3 = client
            .send_message_stream_once_with_request_context(
                history.clone(),
                Some(tools.clone()),
                Some(req_ctx.clone()),
                None,
            )
            .await
            .unwrap();
        while let Some(chunk) = s3.stream.next().await {
            chunk.unwrap();
        }

        let report: serde_json::Value = http
            .get(format!("{base_url}/_control/records?tag={tag}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let recs = report["records"].as_array().unwrap();
        assert_eq!(recs.len(), 3);
        assert_eq!(
            recs[1]["kv_report"]["used_incremental"],
            json!(true),
            "WS round 2 (after content:null reasoning + tool + steering) MUST use previous_response_id incremental delta!"
        );
        assert_eq!(
            recs[2]["kv_report"]["used_incremental"],
            json!(true),
            "WS round 3 (after memory citation stripping) MUST keep previous_response_id incremental delta!"
        );
        assert_eq!(recs[1]["kv_report"]["prefix_preserved"], json!(true));
        assert_eq!(recs[2]["kv_report"]["prefix_preserved"], json!(true));
        println!(
            "  [{tag:22}] WS incremental HELD across all 3 rounds (r2_inc=true sent={}, r3_inc=true sent={}, kv=100%)!",
            recs[1]["kv_report"]["sent_item_count"],
            recs[2]["kv_report"]["sent_item_count"],
        );
    }
}

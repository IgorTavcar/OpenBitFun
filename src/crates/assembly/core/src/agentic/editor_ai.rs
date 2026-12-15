//! Editor AI API
//!
//! Ephemeral streaming AI calls for in-editor experiences such as Markdown continuation:
//! - No session or dialog turn is created
//! - No persistence writes
//! - Supports streaming output and cancellation by request id

use crate::agentic::side_question::SideQuestionRuntime;
use crate::infrastructure::ai::AIClientFactory;
use crate::util::types::message::Message as AIMessage;
use futures::StreamExt;
use log::warn;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorAiStreamRequest {
    pub request_id: String,
    pub prompt: String,
    /// Optional model id override. Supports "fast"/"primary" aliases.
    pub model_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorAiStreamResponse {
    pub ok: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorAiCancelRequest {
    pub request_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorAiTextChunkEvent {
    pub request_id: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorAiCompletedEvent {
    pub request_id: String,
    pub full_text: String,
    pub finish_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorAiErrorEvent {
    pub request_id: String,
    pub error: String,
}

fn system_prompt() -> &'static str {
    "You are an in-editor AI writing assistant.\n\
Follow the user's prompt exactly.\n\
- Return only the requested document content.\n\
- Do not add wrapper text or explanations unless the prompt explicitly asks for them.\n\
- Do not call tools.\n"
}

pub async fn editor_ai_cancel(
    runtime: &SideQuestionRuntime,
    request: EditorAiCancelRequest,
) -> Result<(), String> {
    if request.request_id.trim().is_empty() {
        return Err("requestId is required".to_string());
    }

    runtime.cancel(&request.request_id).await;
    Ok(())
}

pub async fn editor_ai_stream(
    runtime: Arc<SideQuestionRuntime>,
    factory: &AIClientFactory,
    emit: impl Fn(&str, serde_json::Value) -> anyhow::Result<()> + Send + 'static,
    request: EditorAiStreamRequest,
) -> Result<EditorAiStreamResponse, String> {
    if request.request_id.trim().is_empty() {
        return Err("requestId is required".to_string());
    }
    if request.prompt.trim().is_empty() {
        return Err("prompt is required".to_string());
    }

    let model_id = request
        .model_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("primary")
        .to_string();

    let client = factory
        .get_client_resolved(&model_id)
        .await
        .map_err(|error| format!("Failed to create AI client: {}", error))?;

    let cancel_token = runtime.register(request.request_id.clone()).await;

    let request_id = request.request_id.clone();
    let prompt = request.prompt.clone();

    tokio::spawn(async move {
        let messages = vec![
            AIMessage::system(system_prompt().to_string()),
            AIMessage::user(prompt),
        ];

        let mut full_text = String::new();
        let mut last_finish_reason: Option<String> = None;

        let mut stream = match client.send_message_stream(messages, None, None).await {
            Ok(response) => response.stream,
            Err(error) => {
                runtime.remove(&request_id).await;
                let payload = EditorAiErrorEvent {
                    request_id,
                    error: format!("AI call failed: {}", error),
                };
                if let Err(emit_error) = emit("editor-ai://error", serde_json::json!(payload)) {
                    warn!("Failed to emit editor AI error: {}", emit_error);
                }
                return;
            }
        };

        while let Some(chunk_result) = stream.next().await {
            if cancel_token.is_cancelled() {
                runtime.remove(&request_id).await;
                return;
            }

            match chunk_result {
                Ok(chunk) => {
                    if let Some(reason) = chunk.finish_reason.clone() {
                        last_finish_reason = Some(reason);
                    }

                    if let Some(text) = chunk.text {
                        if text.is_empty() {
                            continue;
                        }

                        full_text.push_str(&text);
                        let payload = EditorAiTextChunkEvent {
                            request_id: request_id.clone(),
                            text,
                        };
                        if let Err(error) =
                            emit("editor-ai://text-chunk", serde_json::json!(payload))
                        {
                            warn!("Failed to emit editor AI text chunk: {}", error);
                        }
                    }
                }
                Err(error) => {
                    runtime.remove(&request_id).await;
                    let payload = EditorAiErrorEvent {
                        request_id,
                        error: format!("Stream error: {}", error),
                    };
                    if let Err(emit_error) = emit("editor-ai://error", serde_json::json!(payload)) {
                        warn!("Failed to emit editor AI error: {}", emit_error);
                    }
                    return;
                }
            }
        }

        runtime.remove(&request_id).await;

        if cancel_token.is_cancelled() {
            return;
        }

        let payload = EditorAiCompletedEvent {
            request_id,
            full_text: full_text.trim().to_string(),
            finish_reason: last_finish_reason,
        };
        if let Err(error) = emit("editor-ai://completed", serde_json::json!(payload)) {
            warn!("Failed to emit editor AI completion: {}", error);
        }
    });

    Ok(EditorAiStreamResponse { ok: true })
}

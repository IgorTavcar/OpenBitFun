//! Editor AI API
//!
//! Ephemeral streaming AI calls for in-editor experiences such as Markdown continuation:
//! - No session or dialog turn is created
//! - No persistence writes
//! - Supports streaming output and cancellation by request id

use crate::api::app_state::AppState;
use crate::host::HostHandle;
use crate::host::State;
pub use openbitfun_core::agentic::editor_ai::{
    self, EditorAiCancelRequest, EditorAiStreamRequest, EditorAiStreamResponse,
};

// @backend-command
pub async fn editor_ai_cancel(
    state: State<'_, AppState>,
    request: EditorAiCancelRequest,
) -> Result<(), String> {
    editor_ai::editor_ai_cancel(&state.side_question_runtime, request).await
}

// @backend-command
pub async fn editor_ai_stream(
    app: HostHandle,
    state: State<'_, AppState>,
    request: EditorAiStreamRequest,
) -> Result<EditorAiStreamResponse, String> {
    editor_ai::editor_ai_stream(
        state.side_question_runtime.clone(),
        &state.ai_client_factory,
        move |event, payload| app.emit(event, payload),
        request,
    )
    .await
}

//! Git Agent API - Provides Tauri command interface for Git Function Agent

use crate::api::app_state::AppState;
use crate::host::State;
pub use commit_message::{
    GenerateCommitMessageRequest, PreviewCommitMessageRequest, PreviewCommitMessageResponse,
    QuickCommitMessageRequest,
};
use openbitfun_core::function_agents::{commit_message, CommitMessage};

// @backend-command
pub async fn generate_commit_message(
    app_state: State<'_, AppState>,
    request: GenerateCommitMessageRequest,
) -> Result<CommitMessage, String> {
    commit_message::generate_commit_message(app_state.ai_client_factory.clone(), request).await
}

// @backend-command
pub async fn quick_commit_message(
    app_state: State<'_, AppState>,
    request: QuickCommitMessageRequest,
) -> Result<CommitMessage, String> {
    commit_message::quick_commit_message(app_state.ai_client_factory.clone(), request).await
}

// @backend-command
pub async fn preview_commit_message(
    app_state: State<'_, AppState>,
    request: PreviewCommitMessageRequest,
) -> Result<PreviewCommitMessageResponse, String> {
    commit_message::preview_commit_message(app_state.ai_client_factory.clone(), request).await
}

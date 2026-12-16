use super::{
    ExecutionEngine, Message, MessageContent, ModelRoundLifecycle, OpenBitFunError, TokenCounter,
};

/// Indices refer to the unfiltered runtime messages, before reminders and provider conversion.
#[derive(Clone, Copy, Debug)]
pub(in crate::agentic::execution) struct ImageHistory {
    pub(super) pending_start: usize,
    pub(super) omit_uploads: bool,
}

impl ImageHistory {
    pub(in crate::agentic::execution) fn new(messages: &[Message]) -> Self {
        Self::for_turn(messages, false)
    }

    pub(in crate::agentic::execution) fn for_turn(
        messages: &[Message],
        omit_uploads: bool,
    ) -> Self {
        // Starting another turn after a failed request does not establish receipt.
        // Only a model-visible assistant reply consumes the preceding batch.
        Self {
            pending_start: Message::fresh_image_start(messages, 0),
            omit_uploads,
        }
    }

    pub(super) fn estimate_tokens(self, index: usize, message: &Message) -> usize {
        if index < self.pending_start && ExecutionEngine::message_bears_images(message) {
            // Allow for the omission notice and references without reopening snapshots.
            let paths = match &message.content {
                MessageContent::ToolResult { .. } => message
                    .metadata
                    .tool_image_references
                    .iter()
                    .map(|path| TokenCounter::estimate_tokens(path))
                    .sum::<usize>(),
                MessageContent::Multimodal { images, .. } if self.omit_uploads => images
                    .iter()
                    .filter_map(|image| image.image_path.as_deref())
                    .map(TokenCounter::estimate_tokens)
                    .sum(),
                _ => return message.estimate_tokens_with_reasoning(true),
            };
            return message.estimate_non_image_tokens_with_reasoning(true)
                + TokenCounter::estimate_tokens(HISTORY_NOTE)
                + paths;
        }
        message.estimate_tokens_with_reasoning(true)
    }

    /// Reclaim optional uploads before deciding whether a summary is needed.
    pub(super) fn omit_past_uploads(&mut self, messages: &[Message]) -> usize {
        self.omit_uploads = true;
        messages[..self.pending_start]
            .iter()
            .enumerate()
            .filter(|(_, message)| matches!(message.content, MessageContent::Multimodal { .. }))
            .map(|(index, message)| {
                message
                    .estimate_tokens_with_reasoning(true)
                    .saturating_sub(self.estimate_tokens(index, message))
            })
            .sum()
    }
}

pub(super) const HISTORY_NOTE: &str = "[Earlier image pixels omitted.";

/// Counts after resolving available snapshots, before the provider's newest-first limit.
pub(in crate::agentic::execution) struct UploadReplay {
    pub(super) replayed: usize,
    pub(super) pending: usize,
}

impl UploadReplay {
    pub(super) fn can_retry_without_uploads(
        &self,
        error: &OpenBitFunError,
        lifecycle: &ModelRoundLifecycle,
        config: &openbitfun_core_types::AIConfig,
    ) -> bool {
        self.replayed > 0
            && config
                .max_images_per_request
                .is_none_or(|limit| self.pending < limit)
            && !config.custom_request_body.as_ref().is_some_and(|body| {
                ["messages", "input", "contents"]
                    .iter()
                    .any(|key| body.get(*key).is_some())
            })
            && !lifecycle.observed_output()
            && matches!(error, OpenBitFunError::RecoverableContextOverflow(e) if !e.delivery_uncertain)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agentic::execution::context_budget::model_budget;
    use crate::agentic::execution::round_executor::tests::{
        retry_test_success, test_round_context, test_round_executor, RetryTestServer,
    };
    use crate::agentic::tools::ToolUseContext;

    #[tokio::test]
    async fn image_history_reclaims_only_answered_uploads_at_the_budget_or_on_overflow() {
        let mut old = crate::agentic::image_analysis::attachments::test_image();
        old.image_path = Some("old.png".into());
        let new = crate::agentic::image_analysis::attachments::test_image();
        let messages = [
            Message::user_multimodal("First".into(), vec![old]).with_turn_id("old".into()),
            Message::assistant("Seen".into()).with_turn_id("old".into()),
            Message::user_multimodal("Second".into(), vec![new]).with_turn_id("turn-1".into()),
        ];
        let pressure = |budget| {
            ExecutionEngine::estimate_auto_compression_pressure(&messages, None, budget, 0)
        };
        let full = pressure(model_budget(4096, Some(128)));
        let budget = model_budget(500, Some(50));
        let reduced = pressure(budget);
        assert!(full.total_tokens >= budget.input_limit);
        assert!(reduced.total_tokens < budget.input_limit);
        assert!(!full.image_history.omit_uploads);
        assert!(reduced.image_history.omit_uploads);
        let preview = ExecutionEngine::context_composition_for_send(
            &messages,
            &Default::default(),
            None,
            budget,
            "turn-1",
            true,
        );
        assert_eq!(
            preview.conversation as usize + TokenCounter::estimate_request_tokens(&[], None),
            reduced.total_tokens
        );

        // The gateway can have a smaller window than the selected model advertises.
        let server = RetryTestServer::new(vec![
            (400, serde_json::json!({"error": {"code": "context_length_exceeded", "message": "context length exceeded"}}).to_string()),
            retry_test_success(),
        ]);
        let executor = test_round_executor();
        let client = server.client();
        let mut lifecycle = ModelRoundLifecycle::new();
        let mut history = full.image_history;
        for attempt in 0..2 {
            let (outgoing, uploads) = ExecutionEngine::build_ai_message_prefix_for_send(
                &messages,
                "openai",
                ToolUseContext::for_tool_listing(None, None),
                "turn-1",
                history,
                true,
                false,
                &[],
            )
            .await
            .unwrap();
            let result = executor
                .execute_round_with_lifecycle(
                    client.clone(),
                    test_round_context(),
                    outgoing,
                    None,
                    Some(4096),
                    &mut lifecycle,
                    None,
                    None,
                )
                .await;
            if attempt == 0 {
                let err = result.unwrap_err();
                history.omit_uploads =
                    uploads.can_retry_without_uploads(&err, &lifecycle, &client.config);
                assert!(history.omit_uploads);
                let mut partial = ModelRoundLifecycle::new();
                partial.observe_output(true);
                assert!(!uploads.can_retry_without_uploads(&err, &partial, &client.config));
                let mut capped = client.config.clone();
                capped.max_images_per_request = Some(1);
                assert!(!uploads.can_retry_without_uploads(&err, &lifecycle, &capped));
            } else {
                result.unwrap();
                assert_eq!(uploads.replayed, 0);
            }
        }
        assert_eq!(lifecycle.attempts_started(), 2);
        let requests = server.requests.lock().unwrap();
        assert_eq!(requests.len(), 2);
        let original = &requests[0]["messages"];
        let retry = &requests[1]["messages"];
        assert_eq!(original.to_string().matches("data:image/").count(), 2);
        assert_eq!(retry.to_string().matches("data:image/").count(), 1);
        assert!(retry[0].to_string().contains("old.png"));
        assert_eq!(original[2], retry[2]);
    }
}

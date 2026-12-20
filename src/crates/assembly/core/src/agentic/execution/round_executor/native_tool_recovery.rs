use super::*;
use crate::agentic::tools::pipeline::NativeToolCall;
use crate::service::config::types::GlobalConfig;
use openbitfun_agent::recovery::{BatchJournal, RoundRecord};

pub(crate) const RESUMING_NATIVE_TOOL_TURN: &str = "resuming_native_tool_turn";

impl RoundExecutor {
    pub(super) async fn native_round_journal(
        manager: Option<&SessionManager>,
        context: &RoundContext,
        round_id: &str,
        calls: &[ToolCall],
    ) -> OpenBitFunResult<Option<Arc<BatchJournal>>> {
        let Some(manager) = manager else {
            return Ok(None);
        };
        if context
            .context_vars
            .get(openbitfun_runtime_ports::NATIVE_TOOL_RECOVERY_KEY)
            .map(String::as_str)
            != Some("true")
            || !context.workspace.as_ref().is_some_and(|w| !w.is_remote())
            || (calls.is_empty() && context.model_request_context.output_schema.is_none())
        {
            return Ok(None);
        }
        let path = manager.native_journal_path(&context.session_id).await?;
        if !SessionManager::supports_native_tool_batch(calls) {
            // The next model response has advanced past the settled journal.
            match tokio::fs::remove_file(path).await {
                Ok(()) => (),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                Err(e) => return Err(e.into()),
            }
            return Ok(None);
        }
        let retries = context
            .context_vars
            .get(openbitfun_runtime_ports::OUTPUT_RETRIES_CONTEXT_KEY)
            .map(|value| value.parse::<u32>())
            .transpose()
            .map_err(|_| OpenBitFunError::Validation("Invalid output correction budget".into()))?
            .unwrap_or_default();
        Ok(Some(Arc::new(BatchJournal::new(
            path,
            RoundRecord::new(
                &context.session_id,
                &context.dialog_turn_id,
                round_id,
                calls,
                None,
            )
            .with_output_schema(
                context.model_request_context.output_schema.as_ref(),
                retries,
            ),
        ))))
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn execute_tool_round(
        &self,
        context: &RoundContext,
        round_id: &str,
        attempt: u32,
        calls: &[ToolCall],
        client: &Arc<AIClient>,
        messages: &[AIMessage],
        config: &GlobalConfig,
        native: Option<NativeToolCall>,
    ) -> OpenBitFunResult<Vec<Message>> {
        let Some(native) = native else {
            return self
                .execute_product_tools(
                    context, round_id, attempt, calls, client, messages, config, None,
                )
                .await;
        };
        let mut results = native
            .journal
            .begin()
            .await
            .map_err(|e| OpenBitFunError::OutcomeUnknown(e.to_string()))?;
        for call in &calls[results.len()..] {
            if context.cancellation_token.is_cancelled() {
                return Err(OpenBitFunError::Cancelled("Tool batch cancelled".into()));
            }
            // The durable prefix advances before the next permission or dispatch.
            let next = self
                .execute_product_tools(
                    context,
                    round_id,
                    attempt,
                    std::slice::from_ref(call),
                    client,
                    messages,
                    config,
                    Some(native.clone()),
                )
                .await?;
            results.extend(next);
        }
        Ok(results)
    }

    pub(super) async fn resume_native_tool_round(
        &self,
        manager: &SessionManager,
        context: &RoundContext,
        ai_client: &Arc<AIClient>,
        ai_messages: &[AIMessage],
        global_config: &GlobalConfig,
    ) -> OpenBitFunResult<Option<RoundResult>> {
        let first_round = context
            .context_vars
            .get("initial_round_index")
            .and_then(|s| s.parse::<usize>().ok());
        if first_round != Some(context.round_number) {
            return Ok(None);
        }
        let path = manager.native_journal_path(&context.session_id).await?;
        let record = RoundRecord::load(&path)
            .await
            .map_err(|e| OpenBitFunError::OutcomeUnknown(e.to_string()))?
            .ok_or_else(|| {
                OpenBitFunError::OutcomeUnknown("Native tool dispatch evidence disappeared".into())
            })?;
        if record.session_id != context.session_id
            || record.turn_id != context.dialog_turn_id
            || Some(&record.round_id) != context.context_vars.get(RESUMING_NATIVE_TOOL_TURN)
        {
            return Err(OpenBitFunError::OutcomeUnknown(
                "Native tool recovery identities changed".into(),
            ));
        }
        let history = manager.get_context_messages(&context.session_id).await?;
        let checkpointed = record
            .checkpointed_results(&history)
            .map_err(|e| OpenBitFunError::OutcomeUnknown(e.to_string()))?;
        if checkpointed == record.calls.len() {
            return Ok(None);
        }
        let assistant = history
            .iter()
            .rev()
            .find(|m| {
                m.metadata.round_id.as_deref() == Some(&record.round_id)
                    && m.role == crate::agentic::core::MessageRole::Assistant
            })
            .ok_or_else(|| {
                OpenBitFunError::Validation("Missing journaled assistant message".into())
            })?
            .clone();
        let calls = record.calls.clone();
        let id = record.round_id.clone();
        let journal = Arc::new(BatchJournal::new(path, record));
        let results = self
            .execute_tool_round(
                context,
                &id,
                1,
                &calls,
                ai_client,
                ai_messages,
                global_config,
                Some(NativeToolCall {
                    journal,
                    require_fresh_approval: true,
                    batch_len: calls.len(),
                }),
            )
            .await?;
        Ok(Some(RoundResult {
            assistant_message: assistant,
            assistant_message_committed: true,
            tool_calls: calls,
            tool_result_messages: results.into_iter().skip(checkpointed).collect(),
            has_more_rounds: true,
            finish_reason: openbitfun_agent_runtime::events::FinishReason::ToolCalls,
            usage: None,
            provider_metadata: None,
            partial_recovery_reason: None,
            had_assistant_text: false,
            had_thinking_content: false,
        }))
    }
}

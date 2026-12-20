use super::*;
use openbitfun_agent::recovery::RoundRecord;
use openbitfun_runtime_ports::{NativeToolRecovery, ToolReconciliation};

impl SessionManager {
    pub(super) fn validate_native_output_contract(
        record: &RoundRecord,
        turn: &DialogTurnData,
    ) -> OpenBitFunResult<()> {
        let metadata = turn.user_message.metadata.as_ref();
        let schema =
            metadata.and_then(|m| m.get(openbitfun_runtime_ports::OUTPUT_SCHEMA_CONTEXT_KEY));
        let budget =
            metadata.and_then(|m| m.get(openbitfun_runtime_ports::OUTPUT_RETRIES_CONTEXT_KEY));
        if schema.is_some_and(|s| !s.is_object())
            || record.output_schema() != schema
            || budget.map_or(Some(0), |v| v.as_u64())
                != Some(u64::from(record.max_output_retries()))
        {
            return Err(OpenBitFunError::OutcomeUnknown(
                "Native tool recovery output contract does not match the interrupted turn".into(),
            ));
        }
        Ok(())
    }

    pub(crate) fn supports_native_tool_batch(calls: &[crate::agentic::core::ToolCall]) -> bool {
        !calls.is_empty()
            && calls.iter().all(|call| {
                matches!(
                    call.tool_name.as_str(),
                    "Read"
                        | "Write"
                        | "Edit"
                        | "Delete"
                        | "Glob"
                        | "Grep"
                        | "LS"
                        | "GetFileDiff"
                        | "ExecCommand"
                        | "AgentSpawn"
                        | "AgentFork"
                        | "AgentWait"
                        | "AgentList"
                )
            })
    }

    pub(crate) async fn native_journal_path(&self, session_id: &str) -> OpenBitFunResult<PathBuf> {
        let root = self.require_session_storage_path(session_id).await?;
        Ok(self
            .persistence_manager
            .native_tool_journal(&root, session_id))
    }

    /// The OS writer lease belongs to this restored session. The mutation guard
    /// serializes reconciliation with turn admission and other local writers.
    pub(crate) async fn native_tool_recovery(
        &self,
        session_id: &str,
        reconciliation: Option<ToolReconciliation>,
    ) -> OpenBitFunResult<Option<NativeToolRecovery>> {
        let _guard = self.acquire_session_mutation(session_id).await?;
        let session = self
            .get_session(session_id)
            .ok_or_else(|| OpenBitFunError::NotFound(session_id.into()))?;
        let root = self.require_session_storage_path(session_id).await?;
        let path = self
            .persistence_manager
            .native_tool_journal(&root, session_id);
        let record = RoundRecord::load(&path)
            .await
            .map_err(|e| OpenBitFunError::OutcomeUnknown(e.to_string()))?;
        // The failed turn may already have settled and cleared its journal.
        let settled_failure = matches!(session.state, SessionState::Error { .. })
            && record.is_none()
            && reconciliation.is_none();
        if !matches!(session.state, SessionState::Idle) && !settled_failure {
            return Err(OpenBitFunError::Validation(
                "Session must be idle for tool recovery".into(),
            ));
        }
        let Some(mut record) = record else {
            if reconciliation.is_some() {
                return Err(OpenBitFunError::Validation(
                    "No pending tool reconciliation".into(),
                ));
            }
            if let Some(index) = session.dialog_turn_ids.len().checked_sub(1) {
                if let Some(turn) = self
                    .records
                    .load_dialog_turn(&root, session_id, index)
                    .await?
                {
                    if turn.status == TurnStatus::InProgress
                        || turn
                            .recovery
                            .as_ref()
                            .is_some_and(|r| r.status == DialogTurnRecoveryStatus::Interrupted)
                    {
                        return Err(OpenBitFunError::OutcomeUnknown(format!("Turn {} has no durable tool dispatch evidence; verify external effects before continuing", turn.turn_id)));
                    }
                }
            }
            return Ok(None);
        };
        let index = session
            .dialog_turn_ids
            .len()
            .checked_sub(1)
            .ok_or_else(|| OpenBitFunError::Validation("Missing interrupted turn".into()))?;
        let mut turn = self
            .records
            .load_dialog_turn(&root, session_id, index)
            .await?
            .ok_or_else(|| OpenBitFunError::Validation("Missing interrupted turn".into()))?;
        if record.session_id != session_id
            || record.turn_id != turn.turn_id
            || !Self::supports_native_tool_batch(&record.calls)
            || turn
                .user_message
                .metadata
                .as_ref()
                .and_then(|m| m.get(openbitfun_runtime_ports::NATIVE_TOOL_RECOVERY_KEY))
                .and_then(serde_json::Value::as_bool)
                != Some(true)
        {
            return Err(OpenBitFunError::OutcomeUnknown(
                "Tool recovery turn mismatch".into(),
            ));
        }
        Self::validate_native_output_contract(&record, &turn)?;
        if turn.status == TurnStatus::Completed && record.status().reconciliation_required.is_none()
        {
            tokio::fs::remove_file(&path).await?;
            if reconciliation.is_some() {
                return Err(OpenBitFunError::Validation(
                    "Tool turn is already settled".into(),
                ));
            }
            return Ok(None);
        }
        let messages = self.context_store.get_context_messages(session_id);
        record
            .checkpointed_results(&messages)
            .map_err(|e| OpenBitFunError::OutcomeUnknown(e.to_string()))?;
        if let Some(input) = reconciliation {
            record
                .reconcile(&path, &input.call, input.result, input.is_error)
                .await
                .map_err(|e| OpenBitFunError::Validation(e.to_string()))?;
        }
        let usage = super::super::turn_usage::load_turn_token_usage(
            self.persistence_manager.path_manager(),
            session_id,
            &turn.turn_id,
            turn.start_time,
        )
        .await;
        super::super::turn_usage::reconcile_turn_token_usage(&mut turn, usage);
        Ok(Some(NativeToolRecovery {
            output_schema: record.output_schema().cloned(),
            prior_usage: turn.token_usage,
            round: record.status(),
            execution_generation: turn.recovery_epoch.unwrap_or_default(),
        }))
    }

    pub(super) async fn clear_settled_native_journal(
        &self,
        workspace: &Path,
        session_id: &str,
        turn_id: &str,
    ) -> OpenBitFunResult<()> {
        let path = self
            .persistence_manager
            .native_tool_journal(workspace, session_id);
        if let Some(record) = RoundRecord::load(&path)
            .await
            .map_err(|e| OpenBitFunError::OutcomeUnknown(e.to_string()))?
        {
            if record.turn_id == turn_id
                && record.session_id == session_id
                && record.status().reconciliation_required.is_none()
            {
                tokio::fs::remove_file(path).await?;
            }
        }
        Ok(())
    }

    pub(crate) async fn persist_native_tool_instruction(
        &self,
        session_id: &str,
        index: usize,
        assistant: Message,
    ) -> OpenBitFunResult<()> {
        self.append_context_message(session_id, assistant).await;
        let workspace = self.require_session_storage_path(session_id).await?;
        self.persistence_manager
            .save_turn_context_snapshot(
                &workspace,
                session_id,
                index,
                &self.context_store.get_context_messages(session_id),
            )
            .await
    }
}

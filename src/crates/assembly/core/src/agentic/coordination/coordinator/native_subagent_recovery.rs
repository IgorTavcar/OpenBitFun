use super::*;
use crate::agentic::coordination::coordination_store::BackgroundTaskRecord;
use openbitfun_runtime_ports::{
    NativeToolRecovery, PermissionRuleset, ToolReconciliation, NATIVE_TOOL_RECOVERY_KEY,
};

const CHILD_RECOVERY: &str = "sdk_native_background_child_v1";

#[derive(serde::Serialize, serde::Deserialize)]
struct ChildExecution {
    agent_type: String,
    context: HashMap<String, String>,
    ceiling: PermissionRuleset,
    policy: DelegationPolicy,
    restrictions: ToolRuntimeRestrictions,
    deadline_ms: Option<u64>,
}

pub(in crate::agentic::coordination) fn is_pending_child(
    turn: &crate::service::session::DialogTurnData,
) -> bool {
    use crate::service::session::{DialogTurnRecoveryStatus, TurnStatus};
    // Restoring a process that died during a recovered generation persists
    // Cancelled/Interrupted. A normal user cancellation stays terminal.
    let interrupted = turn.status == TurnStatus::InProgress
        || (turn.status == TurnStatus::Cancelled
            && turn
                .recovery
                .as_ref()
                .is_some_and(|r| r.status == DialogTurnRecoveryStatus::Interrupted));
    interrupted
        && turn
            .user_message
            .metadata
            .as_ref()
            .is_some_and(|m| m.get(CHILD_RECOVERY).is_some())
}

pub(super) fn apply_child_contract(
    context: &mut HashMap<String, String>,
    metadata: &serde_json::Value,
) {
    for key in [
        INTERRUPTED_TURN_PERMISSION_MODE_METADATA_KEY,
        INTERRUPTED_TURN_RESOLVED_MODEL_ID_METADATA_KEY,
        INTERRUPTED_TURN_MODEL_BINDING_FINGERPRINT_METADATA_KEY,
        INTERRUPTED_TURN_REASONING_FINGERPRINT_METADATA_KEY,
    ] {
        if let Some(value) = metadata.get(key).and_then(serde_json::Value::as_str) {
            context.insert(key.into(), value.into());
        }
    }
    for key in [
        INTERRUPTED_TURN_REASONING_PRESET_METADATA_KEY,
        INTERRUPTED_TURN_REASONING_SELECTION_METADATA_KEY,
    ] {
        if let Some(value) = metadata.get(key) {
            context.insert(key.into(), value.to_string());
        }
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

impl ConversationCoordinator {
    pub(super) async fn native_child_metadata(
        &self,
        session: &Session,
        agent_type: &str,
        context: &HashMap<String, String>,
        ceiling: Option<&PermissionRuntimeCeiling>,
        policy: DelegationPolicy,
        restrictions: &ToolRuntimeRestrictions,
        turn_index: usize,
        deadline: Option<Instant>,
    ) -> OpenBitFunResult<serde_json::Value> {
        let (model, binding) = self
            .execution_engine
            .resolve_model_id_for_turn(session, turn_index, None, None, ImageInputRequirement::None)
            .await?;
        let selection = session.config.reasoning_preset.as_deref();
        let (preset, fingerprint) =
            SessionManager::resolve_effective_reasoning_preset_for_turn(&model, selection).await?;
        let mode = resolve_submission_permission_mode(
            context
                .get(openbitfun_agent_runtime::permission::PERMISSION_MODE_CONTEXT_KEY)
                .and_then(|v| PermissionMode::parse(v)),
            session.config.permission_mode,
            default_permission_mode_from_global_config().await,
        )
        .mode;
        let mut metadata = serde_json::json!({
            (NATIVE_TOOL_RECOVERY_KEY): true,
            (INTERRUPTED_TURN_PERMISSION_MODE_METADATA_KEY): mode.as_str(),
            (INTERRUPTED_TURN_RESOLVED_MODEL_ID_METADATA_KEY): model,
            (INTERRUPTED_TURN_MODEL_BINDING_FINGERPRINT_METADATA_KEY): binding,
            (INTERRUPTED_TURN_REASONING_PRESET_METADATA_KEY): preset,
            (INTERRUPTED_TURN_REASONING_SELECTION_METADATA_KEY): selection,
            (INTERRUPTED_TURN_REASONING_FINGERPRINT_METADATA_KEY): fingerprint,
        });
        metadata[CHILD_RECOVERY] = serde_json::to_value(ChildExecution {
            agent_type: agent_type.into(),
            context: context.clone(),
            ceiling: ceiling.map_or_else(Vec::new, |c| c.rules().to_vec()),
            policy,
            restrictions: restrictions.clone(),
            deadline_ms: deadline.map(|d| {
                now_ms()
                    .saturating_add(d.saturating_duration_since(Instant::now()).as_millis() as u64)
            }),
        })?;
        Ok(metadata)
    }

    /// The public lease belongs to the parent. Only its stale, direct child
    /// invocation can contribute a checkpoint or receive a reconciliation.
    pub(crate) async fn native_family_tool_recovery(
        &self,
        parent: &str,
        input: Option<ToolReconciliation>,
    ) -> OpenBitFunResult<Option<NativeToolRecovery>> {
        let (parent_input, mut child_input) = match input {
            Some(input) if input.call.session_id != parent => (None, Some(input)),
            input => (input, None),
        };
        let mut status = self
            .session_manager
            .native_tool_recovery(parent, parent_input)
            .await?;
        if let Some(parent_status) = status.as_mut() {
            for record in self
                .background_subagent_outcomes
                .stale_children(parent)
                .await?
            {
                if record.parent_dialog_turn_id != parent_status.round.turn_id {
                    continue;
                }
                let Some(turn) = self
                    .session_manager
                    .load_related_dialog_turn(
                        parent,
                        &record.child_session_id,
                        &record.child_dialog_turn_id,
                    )
                    .await?
                else {
                    continue;
                };
                if !is_pending_child(&turn) {
                    continue;
                }
                let (session, _) = self.owned_child_for_recovery(&record, &turn).await?;
                let path = self
                    .session_manager
                    .native_journal_path(&session.session_id)
                    .await?;
                if !tokio::fs::try_exists(path).await? {
                    continue;
                }
                let target = if child_input.as_ref().is_some_and(|input| {
                    input.call.session_id == session.session_id
                        && input.call.turn_id == turn.turn_id
                }) {
                    child_input.take()
                } else {
                    None
                };
                if let Some(child) = self
                    .session_manager
                    .native_tool_recovery(&session.session_id, target)
                    .await?
                {
                    if parent_status.round.reconciliation_required.is_none() {
                        parent_status.round.reconciliation_required =
                            child.round.reconciliation_required;
                    }
                    parent_status
                        .round
                        .awaiting_approval
                        .extend(child.round.awaiting_approval);
                }
            }
        }
        if child_input.is_some() {
            return Err(OpenBitFunError::validation(
                "No matching interrupted child invocation for this parent turn",
            ));
        }
        Ok(status)
    }

    pub(crate) async fn resume_selected_background_children(
        self: &Arc<Self>,
        parent: &str,
        parent_turn: &str,
        ids: &[String],
        select_all: bool,
        cancellation: Option<&CancellationToken>,
    ) -> OpenBitFunResult<()> {
        for record in self
            .background_subagent_outcomes
            .stale_children(parent)
            .await?
        {
            if record.parent_dialog_turn_id != parent_turn
                || !(ids.contains(&record.bg_task_id) || (select_all && ids.is_empty()))
            {
                continue;
            }
            let Some(turn) = self
                .session_manager
                .load_related_dialog_turn(
                    parent,
                    &record.child_session_id,
                    &record.child_dialog_turn_id,
                )
                .await?
            else {
                continue;
            };
            if !is_pending_child(&turn)
                || !self
                    .background_subagent_outcomes
                    .take_stale_child(&record)
                    .await?
            {
                continue;
            }
            let token = cancellation
                .map(CancellationToken::child_token)
                .unwrap_or_default();
            let suppress = self.register_background_subagent_task(
                record.task_pk,
                parent.to_owned(),
                record.child_session_id.clone(),
                BackgroundSubagentCancelTarget::Direct(token.clone()),
            );
            let coordinator = Arc::clone(self);
            tokio::spawn(async move {
                let result = coordinator
                    .resume_background_child(&record, &turn, Some(&token))
                    .await;
                if !suppress.load(Ordering::SeqCst) {
                    coordinator
                        .background_subagent_outcomes
                        .complete(record.task_pk, result.as_ref())
                        .await;
                }
                coordinator
                    .background_subagent_tasks
                    .remove(&record.task_pk);
            });
        }
        Ok(())
    }

    async fn owned_child_for_recovery(
        &self,
        record: &BackgroundTaskRecord,
        turn: &crate::service::session::DialogTurnData,
    ) -> OpenBitFunResult<(Session, SubagentParentInfo)> {
        let session = self
            .load_owned_subagent_session(&record.child_session_id, &record.parent_session_id)
            .await?;
        let lineage = self
            .load_persisted_subagent_continuation_context(&session)
            .await;
        let parent = lineage
            .subagent_parent_info
            .filter(|p| {
                p.session_id == record.parent_session_id
                    && p.dialog_turn_id == record.parent_dialog_turn_id
                    && p.tool_call_id == record.parent_tool_call_id
            })
            .ok_or_else(|| {
                OpenBitFunError::validation("Background recovery parent invocation mismatch")
            })?;
        if session.config.is_remote_workspace()
            || session.session_id != turn.session_id
            || record.child_dialog_turn_id != turn.turn_id
            || session.dialog_turn_ids.last() != Some(&turn.turn_id)
        {
            return Err(OpenBitFunError::validation(
                "Background recovery child invocation mismatch",
            ));
        }
        Ok((session, parent))
    }

    async fn resume_background_child(
        &self,
        record: &BackgroundTaskRecord,
        turn: &crate::service::session::DialogTurnData,
        cancellation: Option<&CancellationToken>,
    ) -> OpenBitFunResult<SubagentResult> {
        let (session, parent) = self.owned_child_for_recovery(record, turn).await?;
        let evidence = self
            .session_manager
            .native_tool_recovery(&session.session_id, None)
            .await?
            .ok_or_else(|| {
                OpenBitFunError::OutcomeUnknown("Child has no durable tool checkpoint".into())
            })?;
        if let Some(call) = evidence.round.reconciliation_required {
            return Err(OpenBitFunError::OutcomeUnknown(format!(
                "Child tool {} ({}) requires external reconciliation",
                call.tool_name, call.tool_call_id
            )));
        }
        let facts: ChildExecution = serde_json::from_value(
            turn.user_message
                .metadata
                .as_ref()
                .and_then(|m| m.get(CHILD_RECOVERY))
                .cloned()
                .ok_or_else(|| OpenBitFunError::validation("Missing child execution policy"))?,
        )?;
        let timeout = facts
            .deadline_ms
            .map(|deadline| deadline.saturating_sub(now_ms()).div_ceil(1000));
        if timeout == Some(0) {
            return Err(OpenBitFunError::Timeout(
                "Background subagent deadline expired".into(),
            ));
        }
        let ceiling = PermissionRuntimeCeiling::try_new(facts.ceiling)
            .map_err(|e| OpenBitFunError::validation(e.to_string()))?;
        let request = HiddenSubagentExecutionRequest {
            external_executor: None,
            requested_agent_id: None,
            target_session_id: Some(session.session_id.clone()),
            dialog_turn_id: Some(turn.turn_id.clone()),
            session_name: session.session_name.clone(),
            agent_type: facts.agent_type,
            logical_agent_type: session.agent_type.clone(),
            session_config: session.config.clone(),
            initial_messages: Vec::new(),
            user_input_text: turn.user_message.content.clone(),
            created_by: session.created_by.clone(),
            subagent_parent_info: Some(parent),
            context: facts.context,
            permission_runtime_ceiling: Some(ceiling),
            delegation_policy: facts.policy,
            runtime_tool_restrictions: facts.restrictions,
            prompt_cache_source_session_id: None,
            session_kind: SessionKind::Subagent,
            transient: false,
            emit_lifecycle_events: true,
            prepared_session_created: false,
            execution_lease: None,
            external_generation_lease: None,
        };
        self.run_hidden_subagent(
            request,
            cancellation,
            timeout,
            Some(evidence.execution_generation),
        )
        .await
    }
}

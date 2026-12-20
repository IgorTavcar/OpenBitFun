use crate::engine::{
    event_queue::{EventQueue, SessionEventReceiver},
    message::{Message, MessageSemanticKind},
    model_round::{
        run_model_attempt, run_round_tools, ModelAttempt, ModelAttempts, ModelRoundLifecycle,
        StreamDisposition, StreamObservation,
    },
    permission::{PermissionRequestEventReceiver, PermissionRequestManager},
    scheduler::{execution::DialogExecution, ActiveDialogTurn},
    session::residency::SessionResidency,
    turn_execution::{RoundOutput, ToolFailureRecovery, TurnBoundary, TurnExecution},
};
use crate::local::{
    session::{
        DialogTurnData, DialogTurnKind, SessionMetadata, SessionWriteLock, TurnStatus,
        UserMessageData,
    },
    workspace_identity::{
        canonicalize_local_workspace_root, local_workspace_runtime_key,
        local_workspace_stable_storage_id,
    },
};
use crate::stream::StreamProcessor;
use crate::{
    embedding::TurnModel,
    permissions,
    recovery::{BatchJournal, InterruptedCall, RoundRecord, ToolRecovery},
    storage::Records,
    structured_output::{OutputContract, StructuredOutputError},
    tool_batch::{read_definition, ToolBatch},
    turn_handle::{TurnOutput, TurnPublisher},
    ModelProvider, Tool, TurnHandle, TurnTokenUsage,
};
use anyhow::{anyhow, bail, ensure, Context, Result};
use obf_agent_core::ports::{
    AgentSubmissionSource, DialogSubmissionPolicy, PermissionReply, PermissionReplySource,
};
#[cfg(feature = "providers")]
use obf_agent_providers::{AIClient, AIConfig};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// An agent embedded in the calling process. Sessions share this instance's
/// model provider, registered tools, permission mailbox, and workspace.
#[derive(Clone)]
pub struct Agent(Arc<AgentInner>);
struct AgentInner {
    workspace: PathBuf,
    sessions: PathBuf,
    project: String,
    model: Box<dyn ModelProvider>,
    instructions: Option<String>,
    tools: BTreeMap<String, Tool>,
    events: Arc<EventQueue>,
    reader: crate::local::workspace_reader::WorkspaceReader,
    permissions: Arc<PermissionRequestManager>,
    execution: DialogExecution<()>,
    residents: Arc<SessionResidency<SessionWriteLock>>,
}

pub struct AgentBuilder {
    model: Box<dyn ModelProvider>,
    tools: BTreeMap<String, Tool>,
    instructions: Option<String>,
}

impl AgentBuilder {
    #[cfg(feature = "providers")]
    pub fn new(model: AIConfig) -> Self {
        Self::from_provider(AIClient::new(model))
    }

    pub fn from_provider(model: impl ModelProvider + 'static) -> Self {
        Self {
            model: Box::new(model),
            tools: BTreeMap::new(),
            instructions: None,
        }
    }

    pub fn instructions(mut self, instructions: impl Into<String>) -> Self {
        self.instructions = Some(instructions.into());
        self
    }

    pub fn tool(mut self, tool: Tool) -> Result<Self> {
        let name = tool.definition.name.clone();
        ensure!(
            name != "Read" && !self.tools.contains_key(&name),
            "tool already registered: {name}"
        );
        self.tools.insert(name, tool);
        Ok(self)
    }

    pub fn open(self, workspace: &Path, data_root: &Path) -> Result<Agent> {
        ensure!(data_root.is_absolute(), "data root must be absolute");
        let (workspace, normalized) =
            canonicalize_local_workspace_root(workspace).map_err(anyhow::Error::msg)?;
        ensure!(workspace.is_dir(), "workspace must be a directory");
        let project = local_workspace_stable_storage_id(&normalized);
        let reader = crate::local::workspace_reader::WorkspaceReader::open(&workspace)?;
        let events = Arc::new(EventQueue::new(Default::default()));
        Ok(Agent(Arc::new(AgentInner {
            sessions: data_root
                .join("projects")
                .join(local_workspace_runtime_key(&normalized))
                .join("sessions"),
            project,
            workspace,
            model: self.model,
            tools: self.tools,
            instructions: self.instructions,
            events,
            reader,
            permissions: permissions::request_manager(data_root.join("permissions")),
            execution: Default::default(),
            residents: Arc::new(SessionResidency::new(tokio::sync::Semaphore::MAX_PERMITS)),
        })))
    }
}

pub(crate) fn validate_reply(reply: &PermissionReply) -> Result<()> {
    ensure!(
        matches!(
            reply,
            PermissionReply::Once | PermissionReply::Reject { .. }
        ),
        "local tools support one-time approval or rejection"
    );
    Ok(())
}

impl Agent {
    #[cfg(feature = "providers")]
    pub fn open(workspace: &Path, data_root: &Path, model: AIConfig) -> Result<Self> {
        AgentBuilder::new(model).open(workspace, data_root)
    }

    pub fn subscribe_permissions(&self) -> PermissionRequestEventReceiver {
        self.0.permissions.subscribe()
    }

    pub async fn reply(&self, request_id: &str, reply: PermissionReply) -> Result<()> {
        validate_reply(&reply)?;
        self.0
            .permissions
            .reply(request_id, reply, PermissionReplySource::User)
            .await?;
        Ok(())
    }

    pub async fn create_session(&self, name: &str) -> Result<Session> {
        let id = Uuid::new_v4().to_string();
        let metadata = SessionMetadata::new(
            id.clone(),
            name.to_owned(),
            "agent".into(),
            self.0.model.model_id().to_owned(),
        );
        self.session(&id, Some(metadata)).await
    }
    pub async fn restore_session(&self, id: &str) -> Result<Session> {
        self.session(id, None).await
    }
    async fn session(&self, id: &str, new: Option<SessionMetadata>) -> Result<Session> {
        let records = Records::open(
            self.0.residents.clone(),
            &self.0.sessions,
            &self.0.workspace,
            &self.0.project,
            id,
            new,
        )
        .await?;
        Ok(Session {
            id: id.into(),
            agent: self.clone(),
            records: Arc::new(Mutex::new(records)),
        })
    }
}

/// Durable settlement of one local turn. Usage sums the rounds reporting usage.
#[derive(Debug)]
#[non_exhaustive]
pub struct TurnResult<T = String> {
    pub session_id: String,
    pub turn_id: String,
    pub usage: Option<TurnTokenUsage>,
    pub outcome: TurnOutcome<T>,
}

#[derive(Debug)]
#[non_exhaustive]
pub enum TurnOutcome<T = String> {
    Completed(T),
    Cancelled,
    Failed(anyhow::Error),
    /// The host could not establish the durable outcome. Reconcile before retrying.
    OutcomeUnknown(anyhow::Error),
}

/// Additional model requests allowed for correcting an invalid final answer.
#[derive(Clone, Copy, Debug, Default)]
pub struct TypedTurnOptions {
    pub max_output_retries: u32,
}

pub struct Session {
    id: String,
    agent: Agent,
    records: Arc<Mutex<Records>>,
}
impl Session {
    pub fn subscribe_events(&self) -> SessionEventReceiver {
        self.agent.0.events.subscribe_session(&self.id)
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    /// Inspect an interrupted tool round without dispatching tools or contacting the model.
    pub async fn tool_recovery(&self) -> Result<Option<ToolRecovery>> {
        Ok(self
            .records
            .try_lock()
            .context("session is busy")?
            .pending_round()
            .await?
            .map(|r| r.status()))
    }

    /// Supply the result verified with the external system. This operation never invokes the tool.
    pub async fn reconcile_tool_result(
        &self,
        call: &InterruptedCall,
        result: serde_json::Value,
        is_error: bool,
    ) -> Result<()> {
        let records = self.records.try_lock().context("session is busy")?;
        ensure!(
            !records.write_failed,
            "reopen the session before reconciling"
        );
        let mut round = records
            .pending_round()
            .await?
            .ok_or_else(|| anyhow!("no pending tool recovery"))?;
        round
            .reconcile(&records.journal_path(), call, result, is_error)
            .await
    }

    /// Continue the original turn. Unstarted calls return through one-time approval;
    /// an ambiguous invocation stays blocked until its result has been reconciled.
    pub async fn recover_tool_turn(&self, turn_id: &str, cancel: CancellationToken) -> TurnResult {
        self.spawn_turn(
            turn_id.to_owned(),
            None,
            cancel,
            false,
            OutputContract::text,
            0,
        )
        .wait()
        .await
    }

    /// Dropping this future cancels the turn. The task retains the session's
    /// writer through permission cleanup and durable settlement.
    pub async fn run(
        &self,
        prompt: impl Into<String>,
        cancel: CancellationToken,
    ) -> Result<String> {
        match self.run_turn(prompt, cancel).await.outcome {
            TurnOutcome::Completed(text) => Ok(text),
            TurnOutcome::Cancelled => bail!("turn cancelled"),
            TurnOutcome::Failed(error) | TurnOutcome::OutcomeUnknown(error) => Err(error),
        }
    }

    /// Runs the turn through durable settlement and reports its identity and outcome.
    pub async fn run_turn(
        &self,
        prompt: impl Into<String>,
        cancel: CancellationToken,
    ) -> TurnResult {
        self.spawn_turn(
            Uuid::new_v4().to_string(),
            Some(prompt.into()),
            cancel,
            false,
            OutputContract::text,
            0,
        )
        .wait()
        .await
    }

    /// Start observing before the first model request or approval. Admission may still be pending.
    pub async fn start_turn(
        &self,
        prompt: impl Into<String>,
        cancel: CancellationToken,
    ) -> TurnHandle {
        self.spawn_turn(
            Uuid::new_v4().to_string(),
            Some(prompt.into()),
            cancel,
            true,
            OutputContract::text,
            0,
        )
    }

    /// Observe recovery of an existing turn, with a fresh stream and permission scope.
    pub async fn start_tool_recovery(
        &self,
        turn_id: &str,
        cancel: CancellationToken,
    ) -> TurnHandle {
        self.spawn_turn(
            turn_id.to_owned(),
            None,
            cancel,
            true,
            OutputContract::text,
            0,
        )
    }

    /// Run with a per-turn output contract. Only a validated, durably settled answer completes.
    pub async fn run_typed<T>(
        &self,
        prompt: impl Into<String>,
        cancel: CancellationToken,
    ) -> TurnResult<T>
    where
        T: schemars::JsonSchema + serde::de::DeserializeOwned + Send + 'static,
    {
        self.run_typed_with_options(prompt, cancel, TypedTurnOptions::default())
            .await
    }

    /// Configure the correction budget for this turn.
    pub async fn run_typed_with_options<T>(
        &self,
        prompt: impl Into<String>,
        cancel: CancellationToken,
        options: TypedTurnOptions,
    ) -> TurnResult<T>
    where
        T: schemars::JsonSchema + serde::de::DeserializeOwned + Send + 'static,
    {
        self.spawn_turn(
            Uuid::new_v4().to_string(),
            Some(prompt.into()),
            cancel,
            false,
            OutputContract::typed,
            options.max_output_retries,
        )
        .wait()
        .await
    }

    /// Observe, approve and cancel a turn whose final answer must deserialize as T.
    pub async fn start_typed_turn<T>(
        &self,
        prompt: impl Into<String>,
        cancel: CancellationToken,
    ) -> TurnHandle<T>
    where
        T: schemars::JsonSchema + serde::de::DeserializeOwned + Send + 'static,
    {
        self.start_typed_turn_with_options(prompt, cancel, TypedTurnOptions::default())
            .await
    }

    /// Configure the correction budget for this turn.
    pub async fn start_typed_turn_with_options<T>(
        &self,
        prompt: impl Into<String>,
        cancel: CancellationToken,
        options: TypedTurnOptions,
    ) -> TurnHandle<T>
    where
        T: schemars::JsonSchema + serde::de::DeserializeOwned + Send + 'static,
    {
        self.spawn_turn(
            Uuid::new_v4().to_string(),
            Some(prompt.into()),
            cancel,
            true,
            OutputContract::typed,
            options.max_output_retries,
        )
    }

    /// Resume an interrupted tool batch with its original output schema.
    pub async fn start_typed_tool_recovery<T>(
        &self,
        turn_id: &str,
        cancel: CancellationToken,
    ) -> TurnHandle<T>
    where
        T: schemars::JsonSchema + serde::de::DeserializeOwned + Send + 'static,
    {
        self.spawn_turn(
            turn_id.to_owned(),
            None,
            cancel,
            true,
            OutputContract::typed,
            0,
        )
    }

    fn spawn_turn<T: Send + 'static>(
        &self,
        turn_id: String,
        prompt: Option<String>,
        cancel: CancellationToken,
        observe: bool,
        contract: fn() -> Result<OutputContract<T>>,
        mut max_output_retries: u32,
    ) -> TurnHandle<T> {
        let providers = self.agent.0.clone();
        let records = self.records.clone();
        let id = self.id.clone();
        let token = cancel.child_token();
        let handle_token = token.clone();
        let (observer, receiver) = observe.then(TurnPublisher::channel).unzip();
        let publisher = observer.as_ref().map(Arc::downgrade).unwrap_or_default();
        let output = TurnOutput::new(providers.events.clone(), observer);
        let worker_id = turn_id.clone();
        let task = tokio::spawn(async move {
            let turn_id = worker_id;
            let mut usage = None;
            let _admission = tokio::select! {biased;
                _=token.cancelled()=>return Ok((TurnOutcome::Cancelled, usage)),
                lock=providers.execution.lock_session(&id)=>lock,
            };
            let mut records = records.lock().await;
            ensure!(
                !records.write_failed,
                "session checkpoint failed; reopen the session before continuing"
            );
            let contract = contract()?;
            let model = TurnModel::select(providers.model.as_ref(), contract.schema.as_ref())?;
            let (mut turn, pending) = if let Some(prompt) = prompt {
                ensure!(
                    records
                        .turns
                        .last()
                        .map_or(true, |t| t.status != TurnStatus::InProgress),
                    "previous turn requires recovery"
                );
                let ts = now();
                let user_message = Message::user(prompt.clone())
                    .with_turn_id(turn_id.clone())
                    .with_semantic_kind(MessageSemanticKind::ActualUserInput);
                let turn = DialogTurnData::new_with_kind(
                    DialogTurnKind::UserDialog,
                    turn_id.clone(),
                    records.turns.len(),
                    id.clone(),
                    Some(records.metadata.agent_type.clone()),
                    UserMessageData {
                        id: user_message.id.clone(),
                        content: prompt.clone(),
                        timestamp: ts,
                        metadata: None,
                    },
                );
                records.messages.push(user_message);
                (turn, None)
            } else {
                let record = records
                    .pending_round()
                    .await?
                    .ok_or_else(|| anyhow!("no interrupted tool batch"))?;
                ensure!(record.turn_id == turn_id, "stale tool recovery turn");
                ensure!(
                    record.output_schema() == contract.schema.as_ref(),
                    StructuredOutputError::RecoveryMismatch
                );
                ensure!(
                    records.metadata.model_name == providers.model.model_id(),
                    "restore the original model before resuming"
                );
                usage = record.usage.clone();
                max_output_retries = record.max_output_retries;
                let status = record.status();
                if let Some(call) = status.reconciliation_required {
                    if let Some(observer) = &output.observer {
                        observer.finish(
                            crate::ToolInvocation {
                                round_id: call.round_id.clone(),
                                tool_call_id: call.tool_call_id.clone(),
                                tool_name: call.tool_name.clone(),
                            },
                            crate::ToolOutcome::OutcomeUnknown,
                        );
                    }
                    return Ok((
                        TurnOutcome::OutcomeUnknown(anyhow!(
                            "tool {} ({}) requires reconciliation",
                            call.tool_name,
                            call.tool_call_id
                        )),
                        usage,
                    ));
                }
                ensure!(
                    status.awaiting_approval.iter().all(
                        |c| c.tool_name == "Read" || providers.tools.contains_key(&c.tool_name)
                    ),
                    "restore the original tool registration before resuming"
                );
                (records.turns.last().unwrap().clone(), Some(record))
            };
            let mut admission = providers.execution.admit_turn(
                &id,
                ActiveDialogTurn::new(
                    turn_id.clone(),
                    records.metadata.workspace_path.clone(),
                    None,
                    None,
                    records.metadata.agent_type.clone(),
                    turn.user_message.content.clone(),
                    None,
                    DialogSubmissionPolicy::for_source(AgentSubmissionSource::SdkHost),
                    None,
                ),
            );
            let result = providers
                .execute_turn(
                    &mut records,
                    &turn,
                    &token,
                    &mut usage,
                    pending,
                    &output,
                    model,
                    &contract,
                    max_output_retries,
                )
                .await
                .and_then(|value| {
                    ensure!(!token.is_cancelled(), "turn cancelled");
                    Ok(value)
                });
            let mut outcome = match result {
                Ok(value) => {
                    turn.mark_completed();
                    TurnOutcome::Completed(value)
                }
                Err(error) => {
                    if !records.write_failed {
                        records.close_incomplete_tools();
                    }
                    turn.end_time = Some(now());
                    turn.error = Some(error.to_string());
                    if records.write_failed {
                        TurnOutcome::OutcomeUnknown(error)
                    } else if token.is_cancelled() {
                        turn.status = TurnStatus::Cancelled;
                        TurnOutcome::Cancelled
                    } else {
                        turn.status = TurnStatus::Error;
                        TurnOutcome::Failed(error)
                    }
                }
            };
            if !records.write_failed {
                if let Err(error) = records.checkpoint(&turn).await {
                    outcome = TurnOutcome::OutcomeUnknown(error);
                } else if let Err(error) = records.clear_journal().await {
                    records.write_failed = true;
                    outcome = TurnOutcome::OutcomeUnknown(error);
                }
            }
            providers.execution.take_outcome(&id, &turn_id);
            admission.disarm();
            Ok((outcome, usage))
        });
        TurnHandle {
            id: turn_id,
            session_id: self.id.clone(),
            task,
            cancel: handle_token,
            receiver,
            publisher,
            permissions: self.agent.0.permissions.clone(),
        }
    }
}

impl AgentInner {
    async fn execute_turn<T>(
        &self,
        records: &mut Records,
        turn: &DialogTurnData,
        token: &CancellationToken,
        usage: &mut Option<TurnTokenUsage>,
        pending: Option<RoundRecord>,
        output: &TurnOutput,
        model: TurnModel<'_>,
        contract: &OutputContract<T>,
        mut retries: u32,
    ) -> Result<T> {
        if let Some(record) = pending {
            let saved = record.checkpointed_results(&records.messages)?;
            let calls = record.calls.clone();
            let round_id = record.round_id.clone();
            let journal = BatchJournal::new(records.journal_path(), record);
            let batch = self.tool_batch(&calls, &journal, turn, &round_id, token, output);
            let result = batch.execute().await;
            if journal.unsettled().await {
                records.write_failed = true;
            }
            let messages = result?;
            records.messages.extend(messages.into_iter().skip(saved));
        }
        records.checkpoint(turn).await?;
        let mut lifecycle = TurnExecution::new(0, 0);
        let mut answer = None;
        let mut correcting = false;
        crate::drive_turn_rounds!(
            lifecycle,
            || if token.is_cancelled() {
                Err(anyhow!("turn cancelled"))
            } else {
                Ok(())
            },
            |_round_index| {
                let (boundary, text) = self
                    .execute_round(
                        records,
                        turn,
                        token,
                        &mut lifecycle,
                        usage,
                        output,
                        model,
                        correcting,
                        retries,
                    )
                    .await?;
                if matches!(boundary, TurnBoundary::Finish(None)) {
                    match (contract.finish)(text) {
                        Ok(value) => {
                            answer = Some(value);
                            boundary
                        }
                        Err(error) => {
                            let feedback = error
                                .downcast_ref::<StructuredOutputError>()
                                .and_then(|error| error.correction(&mut retries));
                            let Some(feedback) = feedback else {
                                return Err(error);
                            };
                            correcting = true;
                            TurnBoundary::OutputCorrection(feedback)
                        }
                    }
                } else {
                    boundary
                }
            },
            |kind, text| {
                records.messages.push(
                    Message::internal_reminder(kind, text).with_turn_id(turn.turn_id.clone()),
                );
            },
            {
                ensure!(!token.is_cancelled(), "turn cancelled");
            }
        );
        let (_, reason) = lifecycle.into_result();
        if let Some(reason) = reason {
            bail!("turn ended: {reason}")
        }
        answer.context("turn ended without a final answer")
    }

    fn tool_batch<'a>(
        &'a self,
        calls: &'a [crate::engine::message::ToolCall],
        journal: &'a BatchJournal,
        turn: &'a DialogTurnData,
        round: &'a str,
        token: &'a CancellationToken,
        output: &'a TurnOutput,
    ) -> ToolBatch<'a> {
        ToolBatch {
            journal,
            calls,
            tools: &self.tools,
            reader: &self.reader,
            workspace: &self.workspace,
            project: &self.project,
            agent_id: turn.agent_type.as_deref().unwrap_or("agent"),
            session: &turn.session_id,
            turn: &turn.turn_id,
            round,
            permissions: &self.permissions,
            cancel: token,
            observer: output.observer.as_ref(),
        }
    }

    async fn execute_round(
        &self,
        records: &mut Records,
        turn: &DialogTurnData,
        token: &CancellationToken,
        lifecycle: &mut TurnExecution,
        usage: &mut Option<TurnTokenUsage>,
        turn_output: &TurnOutput,
        model: TurnModel<'_>,
        correcting: bool,
        retries: u32,
    ) -> Result<(TurnBoundary, String)> {
        let mut round = ModelRoundLifecycle::new();
        let mut attempts = ModelAttempts::new(1);
        let (attempt, _) = attempts.start(&mut round);
        let input = self
            .instructions
            .iter()
            .cloned()
            .map(obf_agent_core::types::Message::system)
            .chain(
                records
                    .messages
                    .iter()
                    .map(obf_agent_core::types::Message::from),
            )
            .collect();
        let definitions = if correcting {
            Vec::new()
        } else {
            std::iter::once(read_definition())
                .chain(self.tools.values().map(|t| t.definition.clone()))
                .collect()
        };
        let stream = run_model_attempt(token, model.stream(input, definitions), |response| {
            turn_output.stream.process_stream(
                response.stream,
                StreamProcessor::derive_watchdog_timeout(self.model.stream_idle_timeout()),
                response.raw_sse_rx,
                turn.session_id.clone(),
                turn.turn_id.clone(),
                round.round_id.clone(),
                format!("{}-{}", round.round_id, attempt),
                attempt,
                token,
            )
        })
        .await;
        let mut record_usage = |reported: Option<&obf_agent_core::UnifiedTokenUsage>| {
            if let Some(report) = reported {
                let round_usage = TurnTokenUsage {
                    input_tokens: report.prompt_token_count as usize,
                    output_tokens: Some(report.candidates_token_count as usize),
                    total_tokens: report.total_token_count as usize,
                    cached_tokens: report.cached_content_token_count.map(|n| n as usize),
                };
                match usage {
                    Some(total) => total.merge_round(round_usage),
                    None => *usage = Some(round_usage),
                }
            }
        };
        let output = match stream {
            ModelAttempt::Stream(output) => output.map_err(|e| {
                record_usage(e.usage.as_ref());
                anyhow!(e.error)
            })?,
            ModelAttempt::OpenFailed(e) => return Err(e),
            ModelAttempt::Cancelled | ModelAttempt::CancelledAfterOpen(_) => {
                bail!("turn cancelled")
            }
        };
        record_usage(output.usage.as_ref());
        if model.schema().is_some() {
            if let Some(reason) = &output.partial_recovery_reason {
                return Err(StructuredOutputError::Incomplete(reason.clone()).into());
            }
        }
        ensure!(
            !correcting || output.tool_calls.is_empty(),
            "tool calls are forbidden during output correction"
        );
        let text = !output.full_text.trim().is_empty();
        let thinking = !output.full_thinking.is_empty();
        let disposition = attempts.resolve_stream(
            &mut round,
            StreamObservation {
                partial: output.partial_recovery_reason.as_deref(),
                visible_text: text,
                thinking,
                effective_output: output.has_effective_output,
                valid_calls: output.tool_calls.iter().any(|c| c.is_valid()),
                invalid_calls: output.tool_calls.iter().any(|c| !c.is_valid()),
            },
        );
        if let StreamDisposition::Fail { message, .. } | StreamDisposition::Retry { message, .. } =
            disposition
        {
            bail!("{message}")
        }
        let calls: Vec<_> = output
            .tool_calls
            .into_iter()
            .filter(|c| c.is_valid())
            .map(Into::into)
            .collect();
        let mut assistant = Message::assistant_with_reasoning(
            output
                .reasoning_content_present
                .then_some(output.full_thinking),
            output.full_text.clone(),
            calls.clone(),
        )
        .with_turn_id(turn.turn_id.clone())
        .with_round_id(round.round_id.clone());
        assistant.metadata.reasoning_content_kind = output.reasoning_content_kind;
        assistant.metadata.thinking_signature = output.thinking_signature;
        let journal = BatchJournal::new(
            records.journal_path(),
            RoundRecord::new(
                &turn.session_id,
                &turn.turn_id,
                &round.round_id,
                &calls,
                usage.clone(),
            )
            .with_output_schema(model.schema(), retries),
        );
        let batch = self.tool_batch(&calls, &journal, turn, &round.round_id, token, turn_output);
        let phase = run_round_tools(
            !calls.is_empty(),
            token,
            || anyhow!("turn cancelled"),
            async {
                records.messages.push(assistant.clone());
                records.checkpoint(turn).await?;
                Ok(true)
            },
            batch.execute(),
        )
        .await;
        if journal.unsettled().await {
            records.write_failed = true;
        }
        let phase = phase?;
        if !phase.assistant_committed {
            records.messages.push(assistant)
        }
        lifecycle.observe_tool_results(&calls, &phase.messages);
        records.messages.extend(phase.messages);
        use crate::engine::message::InternalReminderKind;
        let reminder = match lifecycle
            .tool_failure_recovery(TurnExecution::DEFAULT_FAILURE_THRESHOLD)
        {
            ToolFailureRecovery::None => None,
            ToolFailureRecovery::Repeated(text) => Some((InternalReminderKind::LoopRecovery, text)),
            ToolFailureRecovery::Periodic(text) => {
                Some((InternalReminderKind::PeriodicLoopRecovery, text))
            }
            ToolFailureRecovery::Exhausted => {
                return Ok((
                    TurnBoundary::Finish(Some("repeated_tool_failures")),
                    output.full_text,
                ))
            }
        };
        if let Some((kind, text)) = reminder {
            records
                .messages
                .push(Message::internal_reminder(kind, text).with_turn_id(turn.turn_id.clone()));
        }
        records.checkpoint(turn).await?;
        ensure!(!token.is_cancelled(), "turn cancelled");
        lifecycle.round_completed();
        if correcting {
            return Ok((TurnBoundary::Finish(None), output.full_text));
        }
        let boundary = lifecycle
            .after_round(
                RoundOutput {
                    injected: false,
                    tool_results: !calls.is_empty(),
                    assistant_text: text,
                    quiet_end: false,
                    thinking,
                    partial_reason: output.partial_recovery_reason.as_deref(),
                    top_level: true,
                },
                |_| async { None },
            )
            .await;
        Ok((boundary, output.full_text))
    }
}

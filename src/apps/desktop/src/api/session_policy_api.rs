//! Turn and session policy commands (logic batch 3).
//!
//! Every client used to decide these rules on its own: whether a message written
//! during a turn steers or queues, which modes a session may switch to, which
//! slash commands exist, how a turn is stopped and which sessions are unread.
//! These commands answer them from the backend owners so the NSH UI, mobile and
//! IM bots (which reach the same core functions through remote-connect) agree.

use crate::api::agentic_api::{
    desktop_image_attachment, desktop_session_scope, desktop_user_message_metadata,
    resolve_missing_image_payloads,
};
use crate::api::app_state::AppState;
use crate::host::{HostHandle, State};
use crate::runtime::DesktopRuntimeContext;
use log::{error, warn};
use openbitfun_agent_runtime::sdk::{
    AgentDialogTurnExecution, AgentDialogTurnRequest, AgentSubmissionSource,
    AgentTurnCancellationRequest, AgentTurnInterruptionRequest,
};
use openbitfun_core::agentic::coordination::{
    submit_user_message_with_runtime, ConversationCoordinator, DialogScheduler,
    DialogSubmissionPolicy, DialogTriggerSource, SessionCommandOutcome, UserMessageSubmitOutcome,
};
use openbitfun_core::agentic::image_analysis::ImageContextData;
use openbitfun_core::agentic::session_policy::{
    acp_client_id_from_mode_id, build_session_mode_catalog_for_workspace, session_commands,
    SessionCommandDescriptor, SessionCommandId, SessionModeCatalog, SessionModeFacts,
    SessionModePreference, SessionModeSource,
};
use openbitfun_core::service::config::types::{AppFlowChatConfig, ChatInputSendDuringTurn};
use openbitfun_core::service::workspace::{WorkspaceKind, WorkspaceService};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

// ── submit_user_message ─────────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitUserMessageRequest {
    pub session_id: String,
    /// The session's own workspace. Optional: a session that is not loaded is
    /// restored from its persisted binding, never from the caller's open UI.
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
    pub text: String,
    #[serde(default)]
    pub display_text: Option<String>,
    /// Defaults to the agent the session is bound to.
    #[serde(default)]
    pub agent_type: Option<String>,
    #[serde(default)]
    pub attachments: Vec<ImageContextData>,
    /// Client-chosen id, so a retried submission is recognized.
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub continue_from_turn_id: Option<String>,
    #[serde(default)]
    pub user_message_metadata: Option<serde_json::Value>,
    /// An explicit choice for this one message (`immediate` steers, `queue`
    /// waits); omitted, the stored `app.flow_chat.send_during_turn` applies.
    #[serde(default)]
    pub send_during_turn: Option<ChatInputSendDuringTurn>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubmitUserMessageResponse {
    /// `started`, `steered` or `queued`.
    pub outcome: &'static str,
    /// The turn the message started, steered or will start.
    pub turn_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queue_item_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub steering_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub forked_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl From<UserMessageSubmitOutcome> for SubmitUserMessageResponse {
    fn from(outcome: UserMessageSubmitOutcome) -> Self {
        match outcome {
            UserMessageSubmitOutcome::Started { turn_id, .. } => Self {
                outcome: "started",
                turn_id,
                queue_item_id: None,
                steering_id: None,
                forked_session_id: None,
                error: None,
            },
            UserMessageSubmitOutcome::Steered {
                turn_id,
                steering_id,
                queue_item_id,
                ..
            } => Self {
                outcome: "steered",
                turn_id,
                queue_item_id: Some(queue_item_id),
                steering_id: Some(steering_id),
                forked_session_id: None,
                error: None,
            },
            UserMessageSubmitOutcome::Queued { turn_id, .. } => Self {
                outcome: "queued",
                queue_item_id: Some(turn_id.clone()),
                turn_id,
                steering_id: None,
                forked_session_id: None,
                error: None,
            },
        }
    }
}

fn trimmed(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

/// The composer's send: the backend applies `app.flow_chat.send_during_turn`
/// and reports whether the message started a turn, steered the running one or
/// waits in the host queue. Remote `send_message` and IM bots run the same
/// core function.
// @backend-command
pub async fn submit_user_message(
    app_state: State<'_, AppState>,
    app_handle: HostHandle,
    runtime: State<'_, DesktopRuntimeContext>,
    coordinator: State<'_, Arc<ConversationCoordinator>>,
    scheduler: State<'_, Arc<DialogScheduler>>,
    request: SubmitUserMessageRequest,
) -> Result<SubmitUserMessageResponse, String> {
    let session_id = request.session_id.trim().to_string();
    if session_id.is_empty() {
        return Err("session_id is required".to_string());
    }
    let workspace_id = trimmed(request.workspace_id);
    let workspace_path = trimmed(request.workspace_path);

    // Check whether this session is bound to an external ACP agent (`acp:<client_id>`)
    // before touching the native coordinator lock.
    let explicit_agent_type = trimmed(request.agent_type);
    let mut recovered_workspace = None;
    let resolved_acp_client_id = if request.continue_from_turn_id.is_none() {
        let mut candidate_agent = explicit_agent_type.clone().or_else(|| {
            coordinator
                .get_session_manager()
                .get_session(&session_id)
                .map(|session| session.agent_type.clone())
        });
        // A tab can outlive its workspace row. Also, the native coordinator
        // can still remember the first ACP agent after a successful handoff.
        let may_be_acp = candidate_agent
            .as_deref()
            .is_none_or(openbitfun_core::agentic::session_policy::is_acp_mode_id);
        if workspace_id.is_none() && workspace_path.is_none() && may_be_acp {
            let sessions = coordinator.get_session_manager();
            if let Some(binding) = sessions
                .resolve_session_workspace_binding(&session_id)
                .await
            {
                if explicit_agent_type.is_none() {
                    if let Some(record) = sessions
                        .load_session_metadata(&binding.session_storage_dir(), &session_id)
                        .await
                        .map_err(|error| error.to_string())?
                    {
                        candidate_agent = Some(record.agent_type);
                    }
                }
                recovered_workspace = binding.workspace_id.filter(|id| !id.trim().is_empty());
            }
        } else if explicit_agent_type.is_none() && may_be_acp {
            if let Ok(Some(metadata)) = runtime
                .session_application()
                .load_session_metadata(
                    desktop_session_scope(
                        workspace_id.clone(),
                        workspace_path.clone().unwrap_or_default(),
                        request.remote_connection_id.clone(),
                        request.remote_ssh_host.clone(),
                    ),
                    &session_id,
                )
                .await
            {
                candidate_agent = Some(metadata.agent_type);
            }
        }
        candidate_agent
            .as_deref()
            .and_then(acp_client_id_from_mode_id)
            .map(str::to_string)
    } else {
        None
    };

    if resolved_acp_client_id.is_none()
        && request
            .user_message_metadata
            .as_ref()
            .and_then(|metadata| metadata.get("acpHandoff"))
            .is_some()
    {
        return Err(
            "An ACP handoff requires an external agent in the current conversation.".into(),
        );
    }

    if let Some(client_id) = resolved_acp_client_id {
        let workspace_id = workspace_id.or(recovered_workspace);
        if workspace_id.is_none() && workspace_path.is_none() {
            return Err(
                "Cannot resolve the workspace for this ACP conversation. Reopen it before sending."
                    .into(),
            );
        }
        let turn_id = trimmed(request.turn_id).unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let display_text = trimmed(request.display_text);
        if let Some(service) = app_state.acp_client_service.as_ref() {
            let has_context = !request.attachments.is_empty()
                || request
                    .user_message_metadata
                    .as_ref()
                    .is_some_and(|m| m.get("acpHandoff").is_some());
            if let Some((running, event)) = service
                .steer_if_running(
                    &session_id,
                    &client_id,
                    &turn_id,
                    &request.text,
                    display_text.as_deref(),
                    request.send_during_turn,
                    has_context,
                )
                .await?
            {
                if let Some(event) = event {
                    let transport = crate::host::HostTransportAdapter::new(app_handle);
                    crate::deliver_projected_event(&transport, event).await;
                }
                return Ok(SubmitUserMessageResponse {
                    outcome: "steered",
                    turn_id: running,
                    steering_id: Some(turn_id),
                    queue_item_id: None,
                    forked_session_id: None,
                    error: None,
                });
            }
        }
        let image_contexts = if request.attachments.is_empty() {
            None
        } else {
            Some(resolve_missing_image_payloads(request.attachments)?)
        };
        crate::api::acp_client_api::dispatch_acp_dialog_turn(
            app_state.inner(),
            app_handle,
            crate::api::acp_client_api::StartAcpDialogTurnRequest {
                session_id: session_id.clone(),
                client_id,
                user_input: request.text,
                original_user_input: display_text,
                image_contexts,
                user_message_metadata: request.user_message_metadata,
                turn_id: turn_id.clone(),
                workspace_id,
                workspace_path,
                remote_connection_id: request.remote_connection_id,
                remote_ssh_host: request.remote_ssh_host,
                timeout_seconds: None,
            },
        )
        .await?;
        let parent = app_state
            .acp_client_service
            .as_ref()
            .and_then(|service| service.steering_turn_id(&session_id, &turn_id));
        return Ok(SubmitUserMessageResponse {
            outcome: if parent.is_some() {
                "steered"
            } else {
                "started"
            },
            steering_id: parent.as_ref().map(|_| turn_id.clone()),
            turn_id: parent.unwrap_or(turn_id),
            queue_item_id: None,
            forked_session_id: None,
            error: None,
        });
    }

    if request.continue_from_turn_id.is_none()
        && (workspace_id.is_some() || workspace_path.is_some())
    {
        runtime
            .session_application()
            .ensure_session_loaded(
                desktop_session_scope(
                    workspace_id.clone(),
                    workspace_path.clone().unwrap_or_default(),
                    request.remote_connection_id.clone(),
                    request.remote_ssh_host.clone(),
                ),
                &session_id,
                false,
            )
            .await
            .map_err(|error| error.to_string())?;
    }
    let attachments = if request.attachments.is_empty() {
        Vec::new()
    } else {
        resolve_missing_image_payloads(request.attachments)?
            .into_iter()
            .map(desktop_image_attachment)
            .collect()
    };
    let agent_type = match explicit_agent_type {
        Some(agent_type) => agent_type,
        None => coordinator
            .get_session_manager()
            .get_session(&session_id)
            .map(|session| session.agent_type.clone())
            .unwrap_or_default(),
    };
    let dialog_request = AgentDialogTurnRequest {
        session_id,
        message: request.text,
        output_schema: None,
        original_message: trimmed(request.display_text),
        turn_id: trimmed(request.turn_id),
        execution: AgentDialogTurnExecution::default(),
        agent_type,
        workspace_path,
        workspace_id,
        remote_connection_id: request.remote_connection_id,
        remote_ssh_host: request.remote_ssh_host,
        policy: DialogSubmissionPolicy::for_source(DialogTriggerSource::DesktopUi),
        reply_route: None,
        prepended_reminders: Vec::new(),
        attachments,
        metadata: desktop_user_message_metadata(request.user_message_metadata),
    };
    if let Some(source_turn) = request.continue_from_turn_id {
        let (branch_id, outcome) = Box::pin(
            runtime
                .session_application()
                .compatibility()
                .submit_external_session_continuation(&source_turn, dialog_request),
        )
        .await?;
        crate::fleet::refresh_local_now().await;
        let mut response = match outcome {
            Ok(outcome) => SubmitUserMessageResponse::from(outcome),
            Err(error) => SubmitUserMessageResponse {
                outcome: "failed",
                turn_id: String::new(),
                queue_item_id: None,
                steering_id: None,
                forked_session_id: None,
                error: Some(error),
            },
        };
        response.forked_session_id = Some(branch_id);
        return Ok(response);
    }
    let outcome = submit_user_message_with_runtime(
        runtime.agent_runtime(),
        scheduler.inner(),
        dialog_request,
        request.send_during_turn,
    )
    .await
    .map_err(|error| format!("Failed to submit message: {}", error.message))?;
    Ok(outcome.into())
}

// ── Mode catalog ────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetSessionModeCatalogRequest {
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
}

async fn flow_chat_preference(app_state: &AppState) -> SessionModePreference {
    let config = app_state
        .config_service
        .get_config::<AppFlowChatConfig>(Some("app.flow_chat"))
        .await
        .unwrap_or_default();
    SessionModePreference {
        strategy: config.default_mode_strategy,
        default_mode_id: config.default_mode_id,
        last_mode_id: config.last_mode_id,
    }
}

/// A started session is one that already ran a turn; its binding is fixed.
fn session_mode_facts(
    coordinator: &ConversationCoordinator,
    session_id: &str,
) -> Option<SessionModeFacts> {
    coordinator
        .get_session_manager()
        .get_session(session_id)
        .map(|session| SessionModeFacts {
            mode_id: session.agent_type.clone(),
            started: !session.dialog_turn_ids.is_empty(),
        })
}

fn is_assistant_workspace_record(
    workspace: Option<&openbitfun_core::service::workspace::WorkspaceInfo>,
) -> bool {
    workspace.is_some_and(|workspace| workspace.workspace_kind == WorkspaceKind::Assistant)
}

/// Resolves whether the referenced workspace is an assistant workspace (`WorkspaceKind::Assistant`).
pub(crate) async fn is_assistant_workspace(
    workspace_service: &WorkspaceService,
    workspace_id: Option<&str>,
    workspace_path: Option<&str>,
    remote_connection_id: Option<&str>,
    remote_ssh_host: Option<&str>,
) -> bool {
    if let Some(id) = workspace_id.map(str::trim).filter(|id| !id.is_empty()) {
        if let Some(workspace) = workspace_service.get_workspace(id).await {
            return is_assistant_workspace_record(Some(&workspace));
        }
    }
    if let Some(path) = workspace_path.map(str::trim).filter(|p| !p.is_empty()) {
        if let Ok(Some(workspace)) = workspace_service
            .resolve_legacy_workspace_reference(None, path, remote_connection_id, remote_ssh_host)
            .await
        {
            return is_assistant_workspace_record(Some(&workspace));
        }
    }
    false
}

/// The modes a composer offers for a workspace (and optionally a session), in
/// display order, with which entries the session can switch to and the default
/// a new session starts as.
// @backend-command
pub async fn get_session_mode_catalog(
    state: State<'_, AppState>,
    runtime: State<'_, DesktopRuntimeContext>,
    coordinator: State<'_, Arc<ConversationCoordinator>>,
    startup_trace: State<'_, crate::startup_trace::DesktopStartupTrace>,
    request: GetSessionModeCatalogRequest,
) -> Result<SessionModeCatalog, String> {
    let session_id = trimmed(request.session_id);
    let workspace_id = trimmed(request.workspace_id);
    let workspace_path = trimmed(request.workspace_path);
    let remote_connection_id = request.remote_connection_id;
    let remote_ssh_host = request.remote_ssh_host;
    let modes = crate::api::agentic_api::get_available_modes(
        state.clone(),
        runtime.clone(),
        startup_trace,
        Some(crate::api::agentic_api::GetAvailableModesRequest {
            include_subagent_counts: None,
            workspace_id: workspace_id.clone(),
            workspace_path: workspace_path.clone(),
            remote_connection_id: remote_connection_id.clone(),
            remote_ssh_host: remote_ssh_host.clone(),
        }),
    )
    .await?;
    let mut rows: Vec<SessionModeSource> = modes
        .into_iter()
        .map(|mode| SessionModeSource {
            id: mode.id,
            name: mode.name,
            description: mode.description,
            ..Default::default()
        })
        .collect();
    let mut persisted_metadata = None;
    let facts = match session_id.as_deref() {
        Some(session_id) => {
            if let Some(in_memory) = session_mode_facts(&coordinator, session_id) {
                Some(in_memory)
            } else if workspace_id.is_some() || workspace_path.is_some() {
                // Read persisted metadata only: do NOT call `ensure_session_loaded`
                // here, because restoring a cold multi-turn session reads every
                // turn JSON file (tens of MB) and acquires an exclusive session
                // lock just to check `agent_type` and whether any turns exist.
                match runtime
                    .session_application()
                    .load_session_metadata(
                        desktop_session_scope(
                            workspace_id.clone(),
                            workspace_path.clone().unwrap_or_default(),
                            remote_connection_id.clone(),
                            remote_ssh_host.clone(),
                        ),
                        session_id,
                    )
                    .await
                {
                    Ok(Some(metadata)) => {
                        let facts = SessionModeFacts {
                            mode_id: metadata.agent_type.clone(),
                            started: metadata.turn_count > 0,
                        };
                        persisted_metadata = Some(metadata);
                        Some(facts)
                    }
                    Ok(None) => None,
                    Err(error) => {
                        warn!(
                            "Mode catalog could not read session metadata: session_id={}, error={}",
                            session_id, error
                        );
                        None
                    }
                }
            } else {
                None
            }
        }
        None => None,
    };
    let mut is_assistant = is_assistant_workspace(
        &state.workspace_service,
        workspace_id.as_deref(),
        workspace_path.as_deref(),
        remote_connection_id.as_deref(),
        remote_ssh_host.as_deref(),
    )
    .await;
    if !is_assistant {
        if let Some(session) = session_id
            .as_deref()
            .and_then(|sid| coordinator.get_session_manager().get_session(sid))
        {
            is_assistant = is_assistant_workspace(
                &state.workspace_service,
                session.config.workspace_id.as_deref(),
                session.config.workspace_path.as_deref(),
                remote_connection_id.as_deref(),
                remote_ssh_host.as_deref(),
            )
            .await;
        } else if let Some(metadata) = persisted_metadata.as_ref() {
            is_assistant = is_assistant_workspace(
                &state.workspace_service,
                metadata.workspace_id.as_deref(),
                metadata.workspace_path.as_deref(),
                remote_connection_id.as_deref(),
                remote_ssh_host.as_deref(),
            )
            .await;
        }
    }
    if !is_assistant {
        if let Some(acp_service) = state.acp_client_service.as_ref() {
            let mut effective_remote_conn = remote_connection_id.clone();
            if effective_remote_conn.is_none() {
                if let Some(wid) = workspace_id.as_deref() {
                    if let Some(ws) = state.workspace_service.get_workspace(wid).await {
                        if ws.workspace_kind == WorkspaceKind::Remote {
                            effective_remote_conn =
                                ws.remote_ssh_connection_id().map(str::to_owned);
                        }
                    }
                }
            }
            rows.extend(
                acp_service
                    .mode_catalog_sources(effective_remote_conn.as_deref())
                    .await,
            );
        }
    }
    let preference = flow_chat_preference(&state).await;
    Ok(build_session_mode_catalog_for_workspace(
        &rows,
        &preference,
        facts.as_ref(),
        is_assistant,
    ))
}

/// Records the user's explicit mode choice the way the desktop harness control
/// does, so every client starts the next session there.
pub(crate) async fn remember_last_mode(app: &HostHandle, mode_id: &str) {
    let Some(id) =
        openbitfun_core::agentic::session_policy::eligible_default_mode_id(Some(mode_id))
    else {
        return;
    };
    if let Err(error) = crate::openbitfun_control_host::set_config_from_gui(
        app,
        "app.flow_chat.last_mode_id",
        serde_json::Value::String(id),
        None,
    )
    .await
    {
        warn!("Failed to record last mode choice: error={}", error);
    }
}

// ── Session commands ────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListSessionCommandsRequest {
    #[serde(default)]
    pub session_id: Option<String>,
}

/// The slash commands a session offers right now, shared with the bot router.
// @backend-command
pub async fn list_session_commands(
    scheduler: State<'_, Arc<DialogScheduler>>,
    request: ListSessionCommandsRequest,
) -> Result<Vec<SessionCommandDescriptor>, String> {
    let running = trimmed(request.session_id)
        .is_some_and(|session_id| scheduler.is_session_busy_or_queued(&session_id));
    Ok(session_commands(running))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteSessionCommandRequest {
    pub session_id: String,
    pub id: String,
    #[serde(default)]
    pub arg: Option<String>,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteSessionCommandResponse {
    pub id: SessionCommandId,
    #[serde(flatten)]
    pub outcome: SessionCommandOutcome,
}

// @backend-command
pub async fn execute_session_command(
    runtime: State<'_, DesktopRuntimeContext>,
    scheduler: State<'_, Arc<DialogScheduler>>,
    request: ExecuteSessionCommandRequest,
) -> Result<ExecuteSessionCommandResponse, String> {
    let id = SessionCommandId::parse(&request.id)
        .ok_or_else(|| format!("unknown_session_command: {}", request.id.trim()))?;
    let session_id = request.session_id.trim().to_string();
    let workspace_id = trimmed(request.workspace_id);
    let workspace_path = trimmed(request.workspace_path);
    if workspace_id.is_some() || workspace_path.is_some() {
        runtime
            .session_application()
            .ensure_session_loaded(
                desktop_session_scope(
                    workspace_id,
                    workspace_path.unwrap_or_default(),
                    request.remote_connection_id,
                    request.remote_ssh_host,
                ),
                &session_id,
                false,
            )
            .await
            .map_err(|error| error.to_string())?;
    }
    let outcome = scheduler
        .execute_session_command(
            &session_id,
            id,
            request.arg.as_deref(),
            DialogTriggerSource::DesktopUi,
        )
        .await
        .map_err(|error| error.to_string())?;
    Ok(ExecuteSessionCommandResponse { id, outcome })
}

// ── stop_dialog_turn ────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StopDialogTurnRequest {
    pub session_id: String,
    /// The turn the client saw running; the host's own active turn otherwise.
    #[serde(default)]
    pub dialog_turn_id: Option<String>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StopDialogTurnResponse {
    pub turn_id: String,
    /// `interrupted` (recoverable) or `cancelled` (the fallback).
    pub method: &'static str,
}

/// Stops a running turn: a recoverable interruption first, hard cancellation
/// when the runtime cannot interrupt this session. Every client gets the same
/// stop, whatever it knows about interruption support.
// @backend-command
pub async fn stop_dialog_turn(
    runtime: State<'_, DesktopRuntimeContext>,
    app_state: State<'_, AppState>,
    scheduler: State<'_, Arc<DialogScheduler>>,
    request: StopDialogTurnRequest,
) -> Result<StopDialogTurnResponse, String> {
    let session_id = request.session_id.trim().to_string();
    if session_id.is_empty() {
        return Err("session_id is required".to_string());
    }
    let turn_id = trimmed(request.dialog_turn_id)
        .or_else(|| scheduler.stoppable_dialog_turn_id(&session_id))
        .or_else(|| {
            app_state
                .acp_client_service
                .as_ref()
                .and_then(|service| service.execution_snapshot(&session_id))
                .and_then(|snapshot| snapshot.projection.active_turn_id)
        })
        .ok_or_else(|| format!("No running turn to stop for session: {session_id}"))?;

    if let Some(acp_client_service) = app_state.acp_client_service.as_ref() {
        match acp_client_service
            .cancel_openbitfun_session(&session_id)
            .await
        {
            Ok(true) => {
                return Ok(StopDialogTurnResponse {
                    turn_id,
                    method: "cancelled",
                })
            }
            Ok(false) => {}
            Err(error) => return Err(format!("Failed to cancel ACP dialog turn: {error}")),
        }
    }

    let interruption = runtime
        .agent_runtime()
        .interrupt_turn(AgentTurnInterruptionRequest {
            session_id: session_id.clone(),
            turn_id: turn_id.clone(),
            source: Some(AgentSubmissionSource::DesktopUi),
            wait_timeout_ms: Some(30_000),
        })
        .await;
    let reason = match interruption {
        Ok(_) => {
            return Ok(StopDialogTurnResponse {
                turn_id,
                method: "interrupted",
            })
        }
        Err(error) => error.into_message(),
    };
    runtime
        .agent_runtime()
        .cancel_turn(AgentTurnCancellationRequest {
            session_id: session_id.clone(),
            turn_id: Some(turn_id.clone()),
            source: Some(AgentSubmissionSource::DesktopUi),
            requester_session_id: None,
            reason: Some(format!("recoverable interruption unavailable: {reason}")),
            wait_timeout_ms: None,
            cancel_descendants: true,
        })
        .await
        .map_err(|error| {
            error!(
                "Failed to stop dialog turn: session_id={}, turn_id={}, error={}",
                session_id, turn_id, error
            );
            format!("Failed to stop dialog turn: {}", error.into_message())
        })?;
    Ok(StopDialogTurnResponse {
        turn_id,
        method: "cancelled",
    })
}

// ── mark_session_seen ───────────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkSessionSeenRequest {
    pub session_id: String,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
    /// The newest activity the reader saw (ms). Omitted for a live read, which
    /// acknowledges the current result; a migrated client mark sends it.
    #[serde(default)]
    pub seen_through_ms: Option<u64>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MarkSessionSeenResponse {
    pub changed: bool,
}

/// Acknowledges a session's unread result on the host, so every client stops
/// marking it unread.
// @backend-command
pub async fn mark_session_seen(
    runtime: State<'_, DesktopRuntimeContext>,
    request: MarkSessionSeenRequest,
) -> Result<MarkSessionSeenResponse, String> {
    let session_id = request.session_id.trim().to_string();
    if session_id.is_empty() {
        return Err("session_id is required".to_string());
    }
    let changed = runtime
        .session_application()
        .mark_session_seen(
            desktop_session_scope(
                trimmed(request.workspace_id),
                trimmed(request.workspace_path).unwrap_or_default(),
                request.remote_connection_id,
                request.remote_ssh_host,
            ),
            &session_id,
            request.seen_through_ms,
        )
        .await
        .map_err(|error| format!("Failed to mark session seen: {error}"))?;
    if changed {
        crate::fleet::refresh_local_now().await;
    }
    Ok(MarkSessionSeenResponse { changed })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn submit_outcomes_project_to_the_wire_shape() {
        let queued: SubmitUserMessageResponse = UserMessageSubmitOutcome::Queued {
            session_id: "s".into(),
            turn_id: "t".into(),
        }
        .into();
        assert_eq!(
            serde_json::to_value(&queued).unwrap(),
            serde_json::json!({"outcome": "queued", "turnId": "t", "queueItemId": "t"})
        );
        let steered: SubmitUserMessageResponse = UserMessageSubmitOutcome::Steered {
            session_id: "s".into(),
            turn_id: "running".into(),
            steering_id: "steer".into(),
            queue_item_id: "next".into(),
        }
        .into();
        assert_eq!(
            serde_json::to_value(&steered).unwrap(),
            serde_json::json!({"outcome": "steered", "turnId": "running", "steeringId": "steer", "queueItemId": "next"})
        );
        let started: SubmitUserMessageResponse = UserMessageSubmitOutcome::Started {
            session_id: "s".into(),
            turn_id: "t".into(),
        }
        .into();
        assert_eq!(
            serde_json::to_value(&started).unwrap(),
            serde_json::json!({"outcome": "started", "turnId": "t"})
        );
    }

    #[test]
    fn requests_accept_the_client_shapes() {
        let submit: SubmitUserMessageRequest = serde_json::from_value(serde_json::json!({
            "sessionId": "s", "text": "hi", "attachments": []
        }))
        .unwrap();
        assert!(submit.workspace_id.is_none());
        assert!(submit.agent_type.is_none());
        assert!(submit.send_during_turn.is_none());
        let explicit: SubmitUserMessageRequest = serde_json::from_value(serde_json::json!({
            "sessionId": "s", "text": "hi", "sendDuringTurn": "queue"
        }))
        .unwrap();
        assert_eq!(
            explicit.send_during_turn,
            Some(ChatInputSendDuringTurn::Queue)
        );
        let seen: MarkSessionSeenRequest = serde_json::from_value(serde_json::json!({
            "sessionId": "s", "workspaceId": "w", "seenThroughMs": 12
        }))
        .unwrap();
        assert_eq!(seen.seen_through_ms, Some(12));
        let stop: StopDialogTurnRequest =
            serde_json::from_value(serde_json::json!({"sessionId": "s"})).unwrap();
        assert!(stop.dialog_turn_id.is_none());
        let command: ExecuteSessionCommandRequest = serde_json::from_value(
            serde_json::json!({"sessionId": "s", "id": "reload", "arg": "skills"}),
        )
        .unwrap();
        assert_eq!(
            SessionCommandId::parse(&command.id),
            Some(SessionCommandId::Reload)
        );
    }

    #[tokio::test]
    async fn assistant_workspace_lookup_distinguishes_assistant_and_project_workspaces() {
        use openbitfun_core::service::workspace::{
            WorkspaceInfo, WorkspaceInfoRuntimeExt, WorkspaceOpenOptions,
        };

        let temp_dir = tempfile::tempdir().expect("tempdir");
        let project = WorkspaceInfo::new_without_worktree(
            temp_dir.path().to_owned(),
            WorkspaceOpenOptions::default(),
        )
        .await
        .expect("project workspace");
        let mut assistant = project.clone();
        assistant.id = "assistant-1".into();
        assistant.workspace_kind = WorkspaceKind::Assistant;

        assert!(is_assistant_workspace_record(Some(&assistant)));
        assert!(!is_assistant_workspace_record(Some(&project)));
        assert!(!is_assistant_workspace_record(None));

        let rows = vec![
            SessionModeSource {
                id: "Standard".into(),
                name: "Standard".into(),
                description: "Default".into(),
                ..Default::default()
            },
            SessionModeSource {
                id: "Claw".into(),
                name: "Claw".into(),
                description: "Personal assistant".into(),
                ..Default::default()
            },
        ];
        let assistant_catalog = build_session_mode_catalog_for_workspace(
            &rows,
            &SessionModePreference::default(),
            None,
            is_assistant_workspace_record(Some(&assistant)),
        );
        assert_eq!(assistant_catalog.default_mode_id, "Claw");
        assert_eq!(assistant_catalog.entries.len(), 1);
        assert_eq!(assistant_catalog.entries[0].id, "Claw");

        let project_catalog = build_session_mode_catalog_for_workspace(
            &rows,
            &SessionModePreference::default(),
            None,
            is_assistant_workspace_record(Some(&project)),
        );
        assert_eq!(project_catalog.default_mode_id, "Standard");
        assert!(project_catalog
            .entries
            .iter()
            .all(|entry| !entry.id.eq_ignore_ascii_case("claw")));
    }
}

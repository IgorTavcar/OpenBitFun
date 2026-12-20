//! Session HostInvoke handlers for CLI Peer Host.

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use openbitfun_agent_runtime::sdk::{
    AgentSessionModelSelection, AgentSessionModelSelectionUpdateRequest,
    AgentSessionRestoreRequest, AgentSessionRestoreResult, PortErrorKind, RuntimeError,
    SessionEventBackfill, SessionEventProjectionSnapshot, SessionInteractionSnapshot,
};
use openbitfun_core::agentic::core::Session;
use openbitfun_core::agentic::get_agent_registry;
use openbitfun_core::util::errors::OpenBitFunError;
use openbitfun_events::{project_agentic_frontend_event, AgenticEvent};
use openbitfun_product_domains::product_search::SessionContentSearchRequest;
use openbitfun_runtime_ports::{
    AgentSessionArchiveRequest, AgentSessionArchiveStateRequest, AgentSessionCreateRequest,
    AgentSessionDeleteRequest, AgentSessionForkAtTurnRequest, AgentSessionForkRequest,
    AgentSessionLineageRequest, AgentSessionModeUpdateRequest, AgentSessionRenameRequest,
    AgentSessionUsageRequest, AgentThreadGoalGetRequest, SessionStoragePathRequest,
    SessionTurnWindowRequest,
};

use crate::diagnostics::{OUTCOME_UNKNOWN_ERROR_CODE, SESSION_IN_USE_ERROR_CODE};
use crate::peer_host::args::{get_string, optional_bool, optional_string, request_value};
use crate::peer_host::state::PeerHostState;

use super::snapshot::{
    local_snapshot_session_stats, require_local_snapshot_workspace, resolve_snapshot_workspace,
};

async fn session_storage_request(
    state: &PeerHostState,
    request: &Value,
) -> Result<SessionStoragePathRequest, String> {
    if let Some(id) = optional_string(request, "workspaceId") {
        let workspace = state
            .workspace_service
            .require_workspace(&id)
            .await
            .map_err(|error| error.to_string())?;
        let remote =
            workspace.workspace_kind == openbitfun_core::service::workspace::WorkspaceKind::Remote;
        return Ok(SessionStoragePathRequest {
            workspace_path: workspace.root_path.clone(),
            remote_connection_id: if remote {
                Some(
                    workspace
                        .remote_ssh_connection_id()
                        .ok_or("Remote workspace is missing its saved SSH connection ID")?
                        .to_owned(),
                )
            } else {
                None
            },
            remote_ssh_host: if remote {
                workspace
                    .metadata
                    .get("sshHost")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            } else {
                None
            },
        });
    }
    let workspace_path = get_string(request, "workspacePath")?;
    let workspace_path = workspace_path.trim();
    if workspace_path.is_empty() {
        return Err("workspace_path is required".to_string());
    }
    Ok(SessionStoragePathRequest {
        workspace_path: PathBuf::from(workspace_path),
        remote_connection_id: optional_string(request, "remoteConnectionId"),
        remote_ssh_host: optional_string(request, "remoteSshHost"),
    })
}

fn frontend_events(events: Vec<AgenticEvent>) -> Vec<Value> {
    events
        .into_iter()
        .filter_map(project_agentic_frontend_event)
        .map(|event| {
            json!({
                "eventName": event.event_name,
                "payload": event.payload,
            })
        })
        .collect()
}

fn runtime_event_snapshot_to_json(snapshot: SessionEventProjectionSnapshot) -> Value {
    json!({
        "sessionId": snapshot.session_id,
        "streamId": snapshot.stream_id,
        "cursor": snapshot.cursor,
        "activeTurnId": snapshot.active_turn_id,
        "events": frontend_events(snapshot.events),
    })
}

fn running_turn_snapshot_to_json(
    mut snapshot: SessionEventProjectionSnapshot,
    acp: bool,
) -> Option<Value> {
    snapshot.active_turn_id.as_ref()?;
    let terminal = snapshot.events.iter().rev().find_map(|event| match event {
        AgenticEvent::DialogTurnStarted { .. } | AgenticEvent::DialogTurnRecovered { .. } => {
            Some(false)
        }
        AgenticEvent::DialogTurnCompleted { .. }
        | AgenticEvent::DialogTurnCancelled { .. }
        | AgenticEvent::DialogTurnFailed { .. }
        | AgenticEvent::DialogTurnInterrupted { .. } => Some(true),
        _ => None,
    });
    if terminal == Some(true) {
        return None;
    }
    for event in &mut snapshot.events {
        if let AgenticEvent::DeepReviewQueueStateChanged {
            session_id,
            turn_id,
            queue_state,
        } = event
        {
            queue_state.controls_available = queue_state.controls_available
                && openbitfun_agent_runtime::deep_review::has_live_deep_review_reviewer_control(
                    session_id,
                    turn_id,
                    &queue_state.tool_id,
                );
        }
    }
    let mut projected = runtime_event_snapshot_to_json(snapshot);
    let events = projected["events"].as_array_mut()?;
    if events.is_empty() {
        return None;
    }
    if acp {
        for event in events {
            match event["eventName"].as_str() {
                Some("agentic://dialog-turn-started") => {
                    event["payload"]["turnIndex"] = Value::Null
                }
                Some("agentic://model-round-started") => {
                    event["payload"]["renderHints"] = json!({"disableExploreGrouping": true});
                }
                _ => {}
            }
        }
    }
    Some(projected)
}

/// Project the incremental catch-up answer in the same event shape the
/// snapshot uses, so a controller applies both through one path.
///
/// A Host with no journal cannot prove contiguity either, so it answers the
/// same way an aged-out cursor does: take a snapshot.
fn session_event_backfill_to_json(
    backfill: Option<SessionEventBackfill>,
    interaction_snapshot: SessionInteractionSnapshot,
) -> Value {
    match backfill {
        Some(SessionEventBackfill::Delta {
            stream_id,
            cursor,
            events,
        }) => json!({
            "kind": "delta",
            "streamId": stream_id,
            "cursor": cursor,
            "events": frontend_events(events),
            // Replaying events rebuilds the card; only the mailbox makes it
            // answerable. A catch-up that skipped this left a blocking
            // interaction on screen that no surface could resolve.
            "interactionSnapshot": interaction_snapshot,
        }),
        Some(SessionEventBackfill::SnapshotRequired) | None => json!({
            "kind": "snapshotRequired",
        }),
    }
}

/// Serve everything a controller missed after the cursor it already applied.
pub(crate) fn load_session_event_backfill(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = validated_session_id(request)?;
    let stream_id = get_string(request, "streamId")?;
    let cursor = request.get("cursor").and_then(Value::as_u64).unwrap_or(0);
    Ok(session_event_backfill_to_json(
        state
            .agent_runtime
            .session_events_since(&session_id, &stream_id, cursor),
        state
            .agent_runtime
            .session_interaction_snapshot(&session_id),
    ))
}

pub(super) async fn ensure_session_workspace_runtime_ownership(
    state: &PeerHostState,
    request: &Value,
) -> Result<SessionStoragePathRequest, String> {
    let scope = session_storage_request(state, request).await?;
    if optional_string(request, "workspaceId").is_some() {
        let coordinator = openbitfun_core::agentic::coordination::get_global_coordinator()
            .ok_or("Conversation coordinator is unavailable")?;
        if let Some(connection) = scope.remote_connection_id.as_deref() {
            coordinator
                .ensure_verified_remote_workspace_runtime_ownership(
                    &scope.workspace_path,
                    connection,
                    scope.remote_ssh_host.as_deref(),
                )
                .map_err(|error| error.to_string())?;
        } else {
            coordinator
                .ensure_workspace_runtime_ownership(&scope.workspace_path, None, None)
                .map_err(|error| error.to_string())?;
        }
        return Ok(scope);
    }
    state
        .compatibility
        .ensure_workspace_runtime_ownership(&scope)
        .map_err(|error| format!("Agent Runtime ownership is unavailable: {error}"))?;
    Ok(scope)
}

pub(super) async fn resolved_session_storage_path(
    state: &PeerHostState,
    request: &Value,
) -> Result<PathBuf, String> {
    if let Some(id) = optional_string(request, "workspaceId") {
        use openbitfun_runtime_ports::SessionStorePort;
        return openbitfun_core::agentic::session::CoreSessionStorePort::default()
            .resolve_workspace_storage(&id)
            .await
            .map(|resolution| resolution.effective_storage_path)
            .map_err(|error| error.to_string());
    }
    resolved_session_storage_scope(state, session_storage_request(state, request).await?).await
}

pub(super) async fn resolved_session_storage_scope(
    state: &PeerHostState,
    scope: SessionStoragePathRequest,
) -> Result<PathBuf, String> {
    state
        .compatibility
        .resolve_persisted_session_storage_path(scope)
        .await
        .map_err(|error| format!("Failed to resolve session storage path: {error}"))
}

/// Whether the controller named the session's workspace, by ID or by the
/// legacy path projection. Only such requests can (re)load the session.
fn has_session_workspace_scope(request: &Value) -> bool {
    ["workspaceId", "workspacePath"]
        .iter()
        .any(|key| optional_string(request, key).is_some())
}

fn validated_session_id(request: &Value) -> Result<String, String> {
    let session_id = get_string(request, "sessionId")?;
    openbitfun_agent_runtime::session_control::validate_session_id(&session_id)?;
    Ok(session_id)
}

fn system_time_to_unix_secs(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn session_to_json(session: Session, turn_count: usize) -> Value {
    json!({
        "sessionId": session.session_id,
        "sessionName": session.session_name,
        "agentType": session.agent_type,
        "modelName": session.config.model_id,
        "reasoningPreset": session.config.reasoning_preset,
        "lastUserDialogAgentType": session.last_user_dialog_agent_type,
        "lastSubmittedAgentType": session.last_submitted_agent_type,
        "state": format!("{:?}", session.state),
        "turnCount": turn_count,
        "createdAt": system_time_to_unix_secs(session.created_at),
    })
}

fn overlay_live_session_state(restored: &mut Session, live: Option<Session>) {
    let Some(live) = live else {
        return;
    };
    if live.session_id == restored.session_id {
        restored.state = live.state;
    }
}

fn restored_session_to_json(restored: AgentSessionRestoreResult) -> Value {
    let session = restored.session;
    json!({
        "sessionId": session.session_id,
        "sessionName": session.session_name,
        "agentType": session.agent_type,
        "modelName": session.model_id,
        "reasoningPreset": session.reasoning_preset,
        "lastUserDialogAgentType": session.last_user_dialog_agent_type,
        "lastSubmittedAgentType": session.last_submitted_agent_type,
        "state": format!("{:?}", restored.state),
        "turnCount": session.turn_count,
        "createdAt": session.created_at_ms / 1000,
    })
}

fn peer_core_session_error(operation: &str, error: OpenBitFunError) -> String {
    match error {
        OpenBitFunError::SessionInUse { session_id } => format!(
            "{SESSION_IN_USE_ERROR_CODE}: Session is already open for writing: {session_id}"
        ),
        error => format!("{operation}: {error}"),
    }
}

fn peer_runtime_session_error(operation: &str, error: RuntimeError) -> String {
    match error {
        RuntimeError::Port(port_error) if port_error.kind == PortErrorKind::SessionInUse => {
            format!("{SESSION_IN_USE_ERROR_CODE}: {}", port_error.message)
        }
        RuntimeError::Port(port_error) if port_error.kind == PortErrorKind::OutcomeUnknown => {
            format!("{OUTCOME_UNKNOWN_ERROR_CODE}: {}", port_error.message)
        }
        error => format!("{operation}: {}", error.into_message()),
    }
}

pub(crate) async fn list_persisted_sessions(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let workspace_path = resolved_session_storage_path(state, request).await?;
    let list = state
        .compatibility
        .list_persisted_sessions(&workspace_path)
        .await
        .map_err(|e| format!("Failed to list persisted sessions: {e}"))?;
    serde_json::to_value(list).map_err(|e| format!("serialize sessions: {e}"))
}

pub(crate) async fn list_persisted_sessions_page(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let workspace_path = resolved_session_storage_path(state, request).await?;
    let limit = request.get("limit").and_then(|v| v.as_u64()).unwrap_or(50) as usize;
    let cursor = optional_string(request, "cursor");
    let session_ids = request
        .get("session_ids")
        .or_else(|| request.get("sessionIds"))
        .filter(|value| !value.is_null())
        .map(|value| serde_json::from_value::<Vec<String>>(value.clone()))
        .transpose()
        .map_err(|error| format!("Invalid session activity ids: {error}"))?;
    let query = session_catalog_query(request)?;
    let refresh_external_discovery = request
        .get("refresh_external_discovery")
        .or_else(|| request.get("refreshExternalDiscovery"))
        .map(|value| {
            value
                .as_bool()
                .ok_or("Invalid external discovery refresh flag")
        })
        .transpose()?
        .unwrap_or(false);
    let page = state
        .compatibility
        .list_persisted_sessions_page_with_activity_and_query(
            &state.agent_runtime,
            &workspace_path,
            cursor.as_deref(),
            limit,
            session_ids.as_deref(),
            query.as_ref(),
            refresh_external_discovery,
        )
        .await
        .map_err(|e| format!("Failed to list persisted session page: {e}"))?;
    if page.discovery_refreshed && page.discovery_sources.is_some() {
        crate::fleet_host::refresh_local_now().await;
    }
    serde_json::to_value(page).map_err(|e| format!("serialize session page: {e}"))
}

fn session_catalog_query(
    request: &Value,
) -> Result<Option<openbitfun_services_core::session::page::SessionCatalogQuery>, String> {
    let query = request
        .get("query")
        .filter(|value| !value.is_null())
        .map(|value| {
            serde_json::from_value::<openbitfun_services_core::session::page::SessionCatalogQuery>(
                value.clone(),
            )
        })
        .transpose()
        .map_err(|error| format!("Invalid session catalog query: {error}"))?;
    let workspace_id = optional_string(request, "workspaceId");
    Ok(query.filter(|query| Some(query.workspace_id.as_str()) == workspace_id.as_deref()))
}

/// CLI Peer observers can acknowledge results and persist title presentation
/// without projecting Session history back into the Runtime.
/// Read one session's persisted metadata, like Desktop
/// `load_persisted_session_metadata`. Direct lookups also reach hidden child
/// sessions, which list-level visibility filtering would drop. A controller
/// uses it to adopt a freshly created or forked session and to seed title
/// metadata; `null` means the host has no such session.
pub(crate) async fn load_persisted_session_metadata(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = validated_session_id(request)?;
    let workspace_path = resolved_session_storage_path(state, request).await?;
    let metadata = state
        .compatibility
        .load_persisted_session_metadata(&workspace_path, &session_id)
        .await
        .map_err(|error| format!("Failed to load persisted session metadata: {error}"))?;
    serde_json::to_value(metadata).map_err(|error| error.to_string())
}

pub(crate) async fn save_session_metadata(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    use openbitfun_core::service::session::{
        apply_session_title_metadata, apply_session_unread_completion, SessionMetadata,
    };
    let request = request_value(args);
    let fields: Vec<String> =
        serde_json::from_value(request.get("fields").cloned().unwrap_or(Value::Null))
            .map_err(|error| format!("Invalid session metadata fields: {error}"))?;
    if fields.iter().any(|field| {
        !matches!(
            field.as_str(),
            "unreadCompletion" | "needsUserAttention" | "titleMetadata"
        )
    }) {
        return Err(
            "CLI Peer Host supports only session notification and title metadata updates"
                .to_string(),
        );
    }
    let incoming: SessionMetadata =
        serde_json::from_value(request.get("metadata").cloned().unwrap_or(Value::Null))
            .map_err(|error| format!("Invalid session presentation metadata: {error}"))?;
    let workspace_path = resolved_session_storage_path(state, request).await?;
    state
        .compatibility
        .update_persisted_session_metadata(&workspace_path, &incoming.session_id, |current| {
            if fields.iter().any(|field| field == "unreadCompletion") {
                apply_session_unread_completion(current, &incoming);
            }
            if fields.iter().any(|field| field == "needsUserAttention") {
                current.needs_user_attention = incoming.needs_user_attention.clone();
            }
            if fields.iter().any(|field| field == "titleMetadata") {
                apply_session_title_metadata(current, &incoming);
            }
        })
        .await
        .map_err(|error| format!("Failed to update session presentation metadata: {error}"))?;
    crate::fleet_host::refresh_local_now().await;
    Ok(Value::Null)
}

fn parse_seen_through_ms(request: &Value) -> Option<u64> {
    request
        .get("seenThroughMs")
        .or_else(|| request.get("seen_through_ms"))
        .and_then(Value::as_u64)
}

/// Acknowledges a session's unread completion receipt on this CLI host so
/// every client (desktop, phone, browser) and this host's fleet digest stop
/// marking the session unread. Mirrors Desktop `mark_session_seen`.
pub(crate) async fn mark_session_seen(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = validated_session_id(request)?;
    let seen_through_ms = parse_seen_through_ms(request);
    let storage_path = if has_session_workspace_scope(request) {
        ensure_session_workspace_runtime_ownership(state, request).await?;
        resolved_session_storage_path(state, request).await?
    } else {
        state
            .compatibility
            .find_session_storage_path(&state.workspace_service, &session_id)
            .await
            .map_err(|error| format!("Failed to locate session workspace: {error}"))?
            .ok_or_else(|| format!("Session metadata not found: {session_id}"))?
    };
    let changed = state
        .compatibility
        .acknowledge_session_unread(&storage_path, &session_id, seen_through_ms)
        .await
        .map_err(|error| format!("Failed to mark session seen: {error}"))?;
    if changed {
        crate::fleet_host::refresh_local_now().await;
    }
    Ok(json!({ "changed": changed }))
}

pub(crate) async fn search_session_content(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let search_request: SessionContentSearchRequest = serde_json::from_value(request.clone())
        .map_err(|error| format!("Invalid session content search request: {error}"))?;
    let workspace_path = resolved_session_storage_path(state, request).await?;
    let response = state
        .compatibility
        .search_persisted_session_content(
            &workspace_path,
            &search_request.query,
            search_request.normalized_limit(),
            search_request.include_archived,
        )
        .await
        .map_err(|error| format!("Failed to search persisted session content: {error}"))?;
    serde_json::to_value(response).map_err(|error| format!("serialize search response: {error}"))
}

pub(crate) async fn load_session_turns(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = validated_session_id(request)?;
    let workspace_path = resolved_session_storage_path(state, request).await?;
    let limit = request
        .get("limit")
        .and_then(|value| value.as_u64())
        .map(|value| value as usize);
    let turns = state
        .compatibility
        .load_persisted_session_turns(&workspace_path, &session_id, limit)
        .await
        .map_err(|e| format!("Failed to load session turns: {e}"))?;
    serde_json::to_value(turns).map_err(|e| format!("serialize turns: {e}"))
}

/// Logic batch 4: the typed transcript view, the same projection the desktop
/// host answers (`openbitfun_core::session_transcript_view_from_turns`).
pub(crate) async fn get_session_transcript_view(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = validated_session_id(request)?;
    let workspace_path = resolved_session_storage_path(state, request).await?;
    let limit = request
        .get("limit")
        .and_then(|value| value.as_u64())
        .map(|value| value as usize)
        .filter(|value| *value > 0);
    let before_turn_index = request
        .get("before_turn_index")
        .or_else(|| request.get("beforeTurnIndex"))
        .and_then(|value| value.as_u64())
        .map(|value| value as usize);
    let figure_source = request
        .get("figure_source")
        .or_else(|| request.get("figureSource"))
        .filter(|value| !value.is_null())
        .map(|value| {
            serde_json::from_value::<openbitfun_core::TranscriptFigureSourceRequest>(value.clone())
        })
        .transpose()
        .map_err(|error| format!("Invalid published figure request: {error}"))?;
    if figure_source.is_some() && (limit != Some(1) || before_turn_index.is_none()) {
        return Err("Published figure source requires a single-turn before page".to_string());
    }
    let cursor = optional_string(request, "cursor");
    let refresh = optional_bool(request, "refresh_external_history")
        .or_else(|| optional_bool(request, "refreshExternalHistory"))
        .unwrap_or(false);
    if refresh && cursor.is_none() && before_turn_index.is_none() {
        state
            .compatibility
            .refresh_external_session_history(&workspace_path, &session_id)
            .await
            .map_err(|error| format!("Failed to refresh external history: {error}"))?;
    }
    let page = state
        .compatibility
        .load_persisted_session_turns_page(&workspace_path, &session_id, before_turn_index, limit)
        .await
        .map_err(|e| format!("Failed to load session transcript: {e}"))?;
    let is_before_page = before_turn_index.is_some();
    let mut view = if is_before_page {
        openbitfun_core::session_transcript_view_before_from_turns(
            &session_id,
            &page.turns,
            page.has_earlier,
        )
    } else {
        openbitfun_core::session_transcript_view_from_turns(
            &session_id,
            &page.turns,
            cursor.as_deref(),
            page.has_earlier,
        )
    };
    if let Some(figure) = &figure_source {
        let later_turns = if let Some(before) =
            figure.binding_refresh_before_index(before_turn_index.unwrap_or_default())?
        {
            state
                .compatibility
                .load_persisted_session_turns_page(
                    &workspace_path,
                    &session_id,
                    Some(before),
                    Some(1),
                )
                .await
                .map_err(|error| format!("Failed to load figure refresh turn: {error}"))?
                .turns
        } else {
            Vec::new()
        };
        openbitfun_core::attach_transcript_figure_source(
            &mut view,
            &page.turns,
            figure,
            &later_turns,
        )?;
        view.summarize_tool_results();
        return serde_json::to_value(view)
            .map_err(|error| format!("serialize transcript: {error}"));
    }
    let explicit_workspace_id = optional_string(request, "workspace_id")
        .or_else(|| optional_string(request, "workspaceId"));
    let settled_turn_indices: std::collections::BTreeSet<usize> = view
        .turns
        .iter()
        .filter(|turn| turn.settled)
        .map(|turn| turn.turn_index)
        .collect();
    let need_metadata =
        !is_before_page || (explicit_workspace_id.is_none() && !settled_turn_indices.is_empty());
    let metadata = if need_metadata {
        state
            .compatibility
            .load_persisted_session_metadata(&workspace_path, &session_id)
            .await
            .ok()
            .flatten()
    } else {
        None
    };
    let snapshot_workspace_id = explicit_workspace_id.or_else(|| {
        metadata
            .as_ref()
            .and_then(|meta| meta.workspace_id.as_deref())
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
    });
    if !settled_turn_indices.is_empty() {
        if let Some(workspace_id) = snapshot_workspace_id.as_deref() {
            if let Ok(manager) =
                openbitfun_core::service::snapshot::open_snapshot_history_for_workspace(
                    workspace_id,
                )
                .await
            {
                if let Ok(by_turn) = manager
                    .get_turn_file_change_summaries_for_turns(&session_id, &settled_turn_indices)
                    .await
                {
                    for turn in &mut view.turns {
                        if !turn.settled {
                            continue;
                        }
                        if let Some(changes) = by_turn.get(&turn.turn_index) {
                            turn.file_changes = changes
                                .iter()
                                .map(|entry| openbitfun_core::TranscriptTurnFileChange {
                                    file_path: entry.file_path.clone(),
                                    lines_added: entry.lines_added,
                                    lines_removed: entry.lines_removed,
                                    change_kind: entry.change_kind.clone(),
                                    operation_id: Some(entry.operation_id.clone()),
                                })
                                .collect();
                        }
                    }
                }
            }
        }
    }
    if !is_before_page {
        if let Some(metadata) = metadata.as_ref() {
            view.attach_session_metadata(
                metadata,
                page.turns.last().map(|turn| turn.turn_id.as_str()),
            );
        }
    }
    let running_turn = if is_before_page {
        None
    } else if let Some(snapshot) =
        crate::get_acp_client_service().and_then(|service| service.execution_snapshot(&session_id))
    {
        if snapshot.running {
            let projection = snapshot.projection;
            running_turn_snapshot_to_json(
                SessionEventProjectionSnapshot {
                    session_id: projection.session_id,
                    stream_id: projection.stream_id,
                    cursor: projection.cursor,
                    active_turn_id: projection.active_turn_id,
                    events: projection.events,
                },
                true,
            )
        } else {
            None
        }
    } else {
        state
            .agent_runtime
            .session_event_projection_snapshot(&session_id)
            .and_then(|snapshot| running_turn_snapshot_to_json(snapshot, false))
    };
    let running_turn = running_turn.filter(|snapshot| {
        snapshot["activeTurnId"].as_str().is_some_and(|turn_id| {
            !view
                .turns
                .iter()
                .any(|turn| turn.turn_id == turn_id && turn.settled)
        })
    });
    if !is_before_page
        && running_turn.is_none()
        && openbitfun_core::is_prompt_suggestion_enabled().await
    {
        view.prompt_suggestion =
            openbitfun_core::resolved_transcript_prompt_suggestion(metadata.as_ref(), &page.turns);
    }
    let tool_detail =
        optional_string(request, "tool_detail").or_else(|| optional_string(request, "toolDetail"));
    if tool_detail.as_deref() == Some(openbitfun_core::TRANSCRIPT_TOOL_DETAIL_SUMMARY) {
        view.summarize_tool_results();
    }
    let mut response =
        serde_json::to_value(view).map_err(|e| format!("serialize transcript view: {e}"))?;
    if let Some(snapshot) = running_turn {
        response["runningTurn"] = snapshot;
    }
    Ok(response)
}

pub(crate) async fn load_session_turn_window(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    read_session_turn_window(state, args, false).await
}

pub(crate) async fn load_session_trajectory(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    read_session_turn_window(state, args, true).await
}

async fn read_session_turn_window(
    state: &PeerHostState,
    args: &Value,
    trajectory: bool,
) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = validated_session_id(request)?;
    let workspace_path = resolved_session_storage_path(state, request).await?;
    let response = state
        .compatibility
        .load_session_turn_window_from_storage_path(
            &workspace_path,
            SessionTurnWindowRequest {
                workspace_path: workspace_path.clone(),
                session_id,
                include_internal: optional_bool(request, "includeInternal").unwrap_or(false),
                target_storage_turn_index: if trajectory
                    && optional_bool(request, "catalogOnly").unwrap_or(false)
                {
                    usize::MAX
                } else {
                    request
                        .get("targetStorageTurnIndex")
                        .and_then(Value::as_u64)
                        .ok_or_else(|| "targetStorageTurnIndex is required".to_string())?
                        as usize
                },
                expected_turn_id: optional_string(request, "expectedTurnId"),
                expected_catalog_revision: optional_string(request, "expectedCatalogRevision"),
                before: if trajectory {
                    0
                } else {
                    request.get("before").and_then(Value::as_u64).unwrap_or(4) as usize
                },
                after: if trajectory {
                    request
                        .get("after")
                        .and_then(Value::as_u64)
                        .unwrap_or(8)
                        .clamp(1, 8) as usize
                } else {
                    request.get("after").and_then(Value::as_u64).unwrap_or(12) as usize
                },
            },
        )
        .await
        .map_err(|e| format!("Failed to load session Turn window: {e}"))?;
    if trajectory && optional_bool(request, "catalogOnly").unwrap_or(false) {
        if let openbitfun_services_core::session::SessionTurnWindowResponse::NotFound { catalog }
        | openbitfun_services_core::session::SessionTurnWindowResponse::Stale { catalog } =
            response
        {
            return serde_json::to_value(
                openbitfun_services_core::session::trajectory::SessionTrajectoryPage::Catalog {
                    catalog,
                },
            )
            .map_err(|e| format!("serialize trajectory catalog: {e}"));
        }
        return Err("Unexpected trajectory catalog response".into());
    }
    if trajectory {
        let page = openbitfun_services_core::session::trajectory::project_session_trajectory(
            response,
            request.get("query").and_then(Value::as_str).unwrap_or(""),
            request
                .get("nodeOffset")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize,
        );
        return serde_json::to_value(page).map_err(|e| format!("serialize trajectory: {e}"));
    }
    serde_json::to_value(response).map_err(|e| format!("serialize Turn window: {e}"))
}

pub(crate) async fn restore_session_view(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = validated_session_id(request)?;
    let storage_request = session_storage_request(state, request).await?;
    let include_internal = request
        .get("includeInternal")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let tail_turn_count = request
        .get("tailTurnCount")
        .and_then(|v| v.as_u64())
        .map(|n| n as usize)
        .filter(|n| *n > 0)
        .map(|n| n.min(16));

    if let Some(acp_service) = crate::get_acp_client_service() {
        if let Ok(storage_path) =
            resolved_session_storage_scope(state, storage_request.clone()).await
        {
            if let Err(error) = acp_service
                .recover_stored_dialog_turn(&storage_path, &session_id)
                .await
            {
                tracing::warn!(
                    "Failed to recover stored ACP dialog turn: session_id={}, error={}",
                    session_id,
                    error
                );
            }
        }
    }

    let (mut session, turns, total_turn_count, turn_catalog, timings) = state
        .compatibility
        .restore_session_view_for_workspace(
            storage_request,
            &session_id,
            include_internal,
            tail_turn_count,
        )
        .await
        .map_err(|e| format!("Failed to restore session view: {e}"))?;
    let live_session = state
        .compatibility
        .loaded_session_snapshot(&session_id)
        .map_err(|e| format!("Failed to read live session state: {e}"))?;
    overlay_live_session_state(&mut session, live_session);
    // The Session is the account's, not one controller's. Every attached
    // surface of the same account resumes the same blocking interactions and
    // the same live Turn projection, including work this host started in its
    // own TUI — otherwise a controller renders a Turn it can watch but never
    // answer. The Runtime mailbox remains the arbiter for double answers.
    let interaction_snapshot = state
        .agent_runtime
        .session_interaction_snapshot(&session_id);
    let mut runtime_event_snapshot = state
        .agent_runtime
        .session_event_projection_snapshot(&session_id)
        .map(runtime_event_snapshot_to_json);
    if session.agent_type.starts_with("acp:") {
        if let Some(acp_service) = crate::get_acp_client_service() {
            if let Some(acp) = acp_service.execution_snapshot(&session_id) {
                let projection = acp.projection;
                session.state = if acp.running {
                    openbitfun_core::agentic::core::SessionState::Processing {
                        current_turn_id: projection.active_turn_id.clone().unwrap_or_default(),
                        phase: openbitfun_core::agentic::core::ProcessingPhase::Streaming,
                    }
                } else {
                    openbitfun_core::agentic::core::SessionState::Idle
                };
                runtime_event_snapshot = Some(runtime_event_snapshot_to_json(
                    SessionEventProjectionSnapshot {
                        session_id: projection.session_id,
                        stream_id: projection.stream_id,
                        cursor: projection.cursor,
                        active_turn_id: projection.active_turn_id,
                        events: projection.events,
                    },
                ));
            } else {
                session.state = openbitfun_core::agentic::core::SessionState::Idle;
                runtime_event_snapshot = None;
            }
        }
    }

    let loaded_turn_count = turns.len();
    let is_partial = loaded_turn_count < total_turn_count;
    Ok(json!({
        "session": session_to_json(session, total_turn_count),
        "turns": turns,
        "interactionSnapshot": interaction_snapshot,
        "runtimeEventSnapshot": runtime_event_snapshot,
        "turnCatalog": turn_catalog,
        "contextRestoreState": "pending",
        "isPartial": is_partial,
        "loadedTurnCount": loaded_turn_count,
        "totalTurnCount": total_turn_count,
        "timings": timings,
    }))
}

pub(crate) async fn restore_session_with_turns(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = validated_session_id(request)?;
    let storage_request = session_storage_request(state, request).await?;
    let include_internal = request
        .get("includeInternal")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let (session, turns) = state
        .compatibility
        .restore_session_with_turns_for_workspace(storage_request, &session_id, include_internal)
        .await
        .map_err(|error| peer_core_session_error("Failed to restore session with turns", error))?;

    let turn_count = turns.len();
    Ok(json!({
        "session": session_to_json(session, turn_count),
        "turns": turns,
    }))
}

pub(crate) async fn restore_session(state: &PeerHostState, args: &Value) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = validated_session_id(request)?;
    let workspace = resolve_snapshot_workspace(state, request).await?;
    let include_internal = request
        .get("includeInternal")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let restored = state
        .agent_runtime
        .restore_session(AgentSessionRestoreRequest {
            workspace_id: Some(workspace.id),
            workspace_path: String::new(),
            session_id,
            include_internal,
            remote_connection_id: None,
            remote_ssh_host: None,
        })
        .await
        .map_err(|error| peer_runtime_session_error("Failed to restore session", error))?;

    Ok(restored_session_to_json(restored))
}

async fn is_assistant_workspace(
    state: &PeerHostState,
    workspace_id: Option<&str>,
    workspace_path: Option<&str>,
    remote_connection_id: Option<&str>,
    remote_ssh_host: Option<&str>,
) -> bool {
    if let Some(id) = workspace_id.map(str::trim).filter(|id| !id.is_empty()) {
        if let Some(workspace) = state.workspace_service.get_workspace(id).await {
            return workspace.workspace_kind
                == openbitfun_core::service::workspace::WorkspaceKind::Assistant;
        }
    }
    if let Some(path) = workspace_path.map(str::trim).filter(|p| !p.is_empty()) {
        if let Ok(Some(workspace)) = state
            .workspace_service
            .resolve_legacy_workspace_reference(None, path, remote_connection_id, remote_ssh_host)
            .await
        {
            return workspace.workspace_kind
                == openbitfun_core::service::workspace::WorkspaceKind::Assistant;
        }
    }
    false
}

fn resolve_peer_create_session_agent_type(
    requested_agent_type: &str,
    is_assistant: bool,
) -> String {
    openbitfun_core::agentic::session_policy::resolve_session_agent_type_for_workspace(
        requested_agent_type,
        is_assistant,
    )
}

fn validate_peer_session_mode_update(
    facts: Option<&openbitfun_core::agentic::session_policy::SessionModeFacts>,
    requested_mode_id: &str,
    is_assistant: bool,
) -> Result<String, String> {
    if let Some(facts) = facts {
        openbitfun_core::agentic::session_policy::check_session_mode_rebind_for_workspace(
            facts,
            requested_mode_id,
            is_assistant,
        )?;
    } else {
        openbitfun_core::agentic::session_policy::check_assistant_workspace_mode(
            requested_mode_id,
            is_assistant,
        )?;
    }
    Ok(
        if openbitfun_core::agentic::session_policy::is_assistant_mode_id(requested_mode_id) {
            openbitfun_core::agentic::session_policy::ASSISTANT_MODE_ID.to_string()
        } else {
            requested_mode_id.to_string()
        },
    )
}

pub(crate) async fn create_session(state: &PeerHostState, args: &Value) -> Result<Value, String> {
    let request = request_value(args);
    let session_name = get_string(request, "sessionName")?;
    let requested_agent_type = get_string(request, "agentType")?;
    let session_id = optional_string(request, "sessionId");
    let workspace_id = optional_string(request, "workspaceId")
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty());
    // The workspace ID selects the owning workspace; the path is only the
    // legacy projection a pre-ID controller sends, so it is required only when
    // no ID names the workspace.
    let workspace_path = match workspace_id.as_deref() {
        Some(_) => optional_string(request, "workspacePath"),
        None => Some(get_string(request, "workspacePath")?),
    };
    let remote_connection_id = optional_string(request, "remoteConnectionId");
    let remote_ssh_host = optional_string(request, "remoteSshHost");
    let is_assistant = is_assistant_workspace(
        state,
        workspace_id.as_deref(),
        workspace_path.as_deref(),
        remote_connection_id.as_deref(),
        remote_ssh_host.as_deref(),
    )
    .await;
    let agent_type = resolve_peer_create_session_agent_type(&requested_agent_type, is_assistant);

    let model_id = request
        .get("config")
        .and_then(|c| {
            c.get("modelName")
                .or_else(|| c.get("model_name"))
                .or_else(|| c.get("modelId"))
                .or_else(|| c.get("model_id"))
        })
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| optional_string(request, "modelName"));

    let mut metadata = serde_json::Map::new();
    if let Some(preference) = request.get("reuseBlank").filter(|value| !value.is_null()) {
        metadata.insert("reuseBlank".into(), preference.clone());
    }
    let create_request = AgentSessionCreateRequest {
        session_name,
        agent_type,
        agent_route_key: None,
        workspace_path,
        project_workspace_path: None,
        execution_target: None,
        workspace_id,
        remote_connection_id,
        remote_ssh_host,
        model_id,
        metadata,
    };
    let session = match session_id {
        Some(session_id) => {
            state
                .agent_runtime
                .create_session_with_id(session_id, create_request)
                .await
        }
        None => state.agent_runtime.create_session(create_request).await,
    }
    .map_err(|error| peer_runtime_session_error("Failed to create session", error))?;

    let mut response = json!({
        "sessionId": session.session_id,
        "sessionName": session.session_name,
        "agentType": session.agent_type,
        "modelId": session.model_id,
    });
    if session.reused {
        response["reused"] = Value::Bool(true);
    } else {
        state
            .statistics
            .sessions_created
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }
    if let Some(id) = session.workspace_id {
        response["workspaceId"] = Value::String(id);
    }
    if let Some(path) = session.workspace_path {
        response["workspacePath"] = Value::String(path);
    }
    if !session.reused {
        crate::fleet_host::refresh_local_now().await;
    }
    Ok(response)
}

pub(crate) async fn delete_session(state: &PeerHostState, args: &Value) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = validated_session_id(request)?;
    let workspace_path = optional_string(request, "workspacePath").unwrap_or_default();
    state
        .agent_runtime
        .delete_session(AgentSessionDeleteRequest {
            workspace_id: optional_string(request, "workspaceId"),
            workspace_path,
            session_id: session_id.clone(),
            remote_connection_id: optional_string(request, "remoteConnectionId"),
            remote_ssh_host: optional_string(request, "remoteSshHost"),
        })
        .await
        .map_err(|error| peer_runtime_session_error("Failed to delete session", error))?;
    if let Some(acp_service) = crate::get_acp_client_service() {
        acp_service.forget_session_recovery(&session_id);
        acp_service.release_openbitfun_session(&session_id).await;
    }
    crate::fleet_host::refresh_local_now().await;
    Ok(Value::Null)
}

pub(crate) async fn update_session_title(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = validated_session_id(request)?;
    let title = get_string(request, "title")
        .or_else(|_| get_string(request, "sessionName"))
        .or_else(|_| get_string(request, "name"))?;
    let trimmed_title = title.trim().to_string();
    let (workspace_id, workspace_path, remote_connection_id, remote_ssh_host) =
        if has_session_workspace_scope(request) {
            let scope = session_storage_request(state, request).await?;
            (
                optional_string(request, "workspaceId"),
                scope.workspace_path.to_string_lossy().to_string(),
                scope.remote_connection_id,
                scope.remote_ssh_host,
            )
        } else {
            (None, String::new(), None, None)
        };
    state
        .agent_runtime
        .rename_session(AgentSessionRenameRequest {
            workspace_id,
            workspace_path,
            session_id,
            session_name: trimmed_title.clone(),
            remote_connection_id,
            remote_ssh_host,
        })
        .await
        .map_err(|error| peer_runtime_session_error("Failed to update session title", error))?;
    crate::fleet_host::refresh_local_now().await;
    Ok(json!(trimmed_title))
}

pub(crate) async fn render_session_markdown(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = validated_session_id(request)?;
    ensure_session_workspace_runtime_ownership(state, request).await?;
    let storage_path = resolved_session_storage_path(state, request).await?;
    state
        .compatibility
        .render_persisted_session_markdown(&storage_path, &session_id)
        .await
        .map(Value::String)
        .map_err(|error| peer_core_session_error("Failed to render session Markdown", error))
}

pub(crate) async fn export_session_transcript(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = validated_session_id(request)?;
    let storage_path = if has_session_workspace_scope(request) {
        ensure_session_workspace_runtime_ownership(state, request).await?;
        resolved_session_storage_path(state, request).await?
    } else {
        state
            .compatibility
            .find_session_storage_path(&state.workspace_service, &session_id)
            .await
            .map_err(|error| format!("Failed to locate session workspace: {error}"))?
            .ok_or_else(|| format!("Session metadata not found: {session_id}"))?
    };
    let options = openbitfun_core::service::session::SessionTranscriptExportOptions {
        tools: optional_bool(request, "tools").unwrap_or(true),
        tool_inputs: optional_bool(request, "toolInputs").unwrap_or(false),
        thinking: optional_bool(request, "thinking").unwrap_or(false),
        turns: request
            .get("turns")
            .and_then(|v| serde_json::from_value::<Vec<String>>(v.clone()).ok()),
    };
    let export = state
        .compatibility
        .export_persisted_session_transcript(&storage_path, &session_id, &options)
        .await
        .map_err(|error| peer_core_session_error("Failed to export session transcript", error))?;
    serde_json::to_value(export).map_err(|error| error.to_string())
}

/// Fork a session through the selected persisted turn, like Desktop
/// `fork_session`. A controller uses it to branch from a turn and to save a
/// temporary `/btw` side question as an independent session.
pub(crate) async fn fork_session(state: &PeerHostState, args: &Value) -> Result<Value, String> {
    let request = request_value(args);
    let source_turn_id = get_string(request, "sourceTurnId")?;
    if source_turn_id.trim().is_empty() {
        return Err("source_turn_id is required".to_string());
    }
    branch_session(state, request, Some(source_turn_id)).await
}

/// Copy the whole session through its latest persisted turn, like Desktop
/// `copy_session` (advertised as `whole_session_copy_v1`).
pub(crate) async fn copy_session(state: &PeerHostState, args: &Value) -> Result<Value, String> {
    branch_session(state, request_value(args), None).await
}

/// The Agent Runtime owns session copy semantics; this only resolves the
/// owning workspace and projects the result in Desktop's `SessionBranchResult`
/// wire shape.
async fn branch_session(
    state: &PeerHostState,
    request: &Value,
    source_turn_id: Option<String>,
) -> Result<Value, String> {
    let source_session_id = get_string(request, "sourceSessionId")?;
    openbitfun_agent_runtime::session_control::validate_session_id(&source_session_id)?;
    let scope = ensure_session_workspace_runtime_ownership(state, request).await?;
    let workspace_id = optional_string(request, "workspaceId");
    let target_agent_type = optional_string(request, "targetAgentType")
        .or_else(|| optional_string(request, "target_agent_type"));
    // The runtime resolves an owning workspace ID itself; the path is only the
    // pre-ID upgrade input for controllers that cannot send one.
    let workspace_path = if workspace_id.is_some() {
        String::new()
    } else {
        scope.workspace_path.to_string_lossy().to_string()
    };
    let mut result = match source_turn_id {
        Some(source_turn_id) => {
            state
                .agent_runtime
                .fork_session_at_turn(AgentSessionForkAtTurnRequest {
                    workspace_id: workspace_id.clone(),
                    workspace_path: workspace_path.clone(),
                    source_session_id,
                    source_turn_id,
                    remote_connection_id: scope.remote_connection_id.clone(),
                    remote_ssh_host: scope.remote_ssh_host.clone(),
                })
                .await
        }
        None => {
            state
                .agent_runtime
                .fork_session(AgentSessionForkRequest {
                    workspace_id: workspace_id.clone(),
                    workspace_path: workspace_path.clone(),
                    source_session_id,
                    remote_connection_id: scope.remote_connection_id.clone(),
                    remote_ssh_host: scope.remote_ssh_host.clone(),
                })
                .await
        }
    }
    .map_err(|error| format!("Failed to fork session: {}", error.into_message()))?;
    if let Some(client_id) = target_agent_type
        .as_deref()
        .and_then(openbitfun_core::agentic::session_policy::acp_client_id_from_mode_id)
    {
        match super::acp::attach_external_branch_to_acp(
            state,
            &result.session_id,
            client_id,
            workspace_id.as_deref(),
            (!workspace_path.trim().is_empty()).then_some(workspace_path.as_str()),
            scope.remote_connection_id.as_deref(),
            scope.remote_ssh_host.as_deref(),
        )
        .await
        {
            Ok(agent_type) => {
                result.agent_type = agent_type;
            }
            Err(error) => {
                let _ = state
                    .agent_runtime
                    .delete_session(AgentSessionDeleteRequest {
                        workspace_id,
                        workspace_path,
                        session_id: result.session_id.clone(),
                        remote_connection_id: scope.remote_connection_id,
                        remote_ssh_host: scope.remote_ssh_host,
                    })
                    .await;
                return Err(format!("Failed to attach ACP continuation: {error}"));
            }
        }
    }
    crate::fleet_host::refresh_local_now().await;
    Ok(json!({
        "sessionId": result.session_id,
        "sessionName": result.session_name,
        "agentType": result.agent_type,
    }))
}

/// Restore an archived session, like Desktop `unarchive_session`. Without it a
/// session archived from a controller could never come back on this host.
pub(crate) async fn unarchive_session(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = validated_session_id(request)?;
    let scope = ensure_session_workspace_runtime_ownership(state, request).await?;
    state
        .agent_runtime
        .set_session_archived(AgentSessionArchiveStateRequest {
            workspace_id: optional_string(request, "workspaceId"),
            workspace_path: scope.workspace_path.to_string_lossy().to_string(),
            session_id,
            archived: false,
            remote_connection_id: scope.remote_connection_id,
            remote_ssh_host: scope.remote_ssh_host,
        })
        .await
        .map_err(|error| format!("Failed to save session metadata: {}", error.into_message()))?;
    crate::fleet_host::refresh_local_now().await;
    Ok(Value::Null)
}

/// The workspace's archived sessions, like Desktop `list_archived_sessions`.
pub(crate) async fn list_archived_sessions(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    use openbitfun_core::service::session::SessionStatus;
    let request = request_value(args);
    let workspace_path = resolved_session_storage_path(state, request).await?;
    let archived: Vec<_> = state
        .compatibility
        .list_persisted_sessions(&workspace_path)
        .await
        .map_err(|error| format!("Failed to list sessions: {error}"))?
        .into_iter()
        .filter(|session| session.status == SessionStatus::Archived)
        .collect();
    serde_json::to_value(archived).map_err(|error| error.to_string())
}

/// Permanently delete every archived session in the workspace, like Desktop
/// `delete_all_archived_sessions`; answers how many were deleted. Each
/// deletion goes through the same runtime path as `delete_session`.
pub(crate) async fn delete_all_archived_sessions(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    use openbitfun_core::service::session::SessionStatus;
    let request = request_value(args);
    let workspace_path = resolved_session_storage_path(state, request).await?;
    let archived = state
        .compatibility
        .list_persisted_sessions(&workspace_path)
        .await
        .map_err(|error| format!("Failed to list sessions: {error}"))?
        .into_iter()
        .filter(|session| session.status == SessionStatus::Archived);
    let mut deleted: u32 = 0;
    for session in archived {
        state
            .agent_runtime
            .delete_session(AgentSessionDeleteRequest {
                workspace_id: optional_string(request, "workspaceId"),
                workspace_path: optional_string(request, "workspacePath").unwrap_or_default(),
                session_id: session.session_id,
                remote_connection_id: optional_string(request, "remoteConnectionId"),
                remote_ssh_host: optional_string(request, "remoteSshHost"),
            })
            .await
            .map_err(|error| peer_runtime_session_error("Failed to delete session", error))?;
        deleted += 1;
    }
    if deleted > 0 {
        crate::fleet_host::refresh_local_now().await;
    }
    Ok(json!(deleted))
}

/// The fork/branch tree around a session, like Desktop `get_session_lineage`.
pub(crate) async fn get_session_lineage(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = validated_session_id(request)?;
    let scope = session_storage_request(state, request).await?;
    let lineage = state
        .agent_runtime
        .get_session_lineage(AgentSessionLineageRequest {
            workspace_id: optional_string(request, "workspaceId"),
            workspace_path: scope.workspace_path.to_string_lossy().to_string(),
            anchor_session_id: session_id,
            remote_connection_id: scope.remote_connection_id,
            remote_ssh_host: scope.remote_ssh_host,
        })
        .await
        .map_err(|error| format!("Failed to load session lineage: {}", error.into_message()))?;
    serde_json::to_value(lineage).map_err(|error| error.to_string())
}

pub(crate) async fn archive_session(state: &PeerHostState, args: &Value) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = validated_session_id(request)?;
    let storage_request = session_storage_request(state, request).await?;
    state
        .agent_runtime
        .archive_session(AgentSessionArchiveRequest {
            workspace_id: optional_string(request, "workspaceId"),
            workspace_path: storage_request.workspace_path.to_string_lossy().to_string(),
            session_id,
            remote_connection_id: storage_request.remote_connection_id,
            remote_ssh_host: storage_request.remote_ssh_host,
        })
        .await
        .map_err(|error| format!("Failed to archive session: {}", error.into_message()))?;
    crate::fleet_host::refresh_local_now().await;
    Ok(Value::Null)
}

pub(crate) async fn touch_session_activity(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = validated_session_id(request)?;
    ensure_session_workspace_runtime_ownership(state, request).await?;
    let workspace_path = resolved_session_storage_path(state, request).await?;
    let _mutation = state
        .compatibility
        .begin_persisted_session_mutation(&workspace_path, &session_id)
        .await
        .map_err(|error| format!("Failed to lock session activity update: {error}"))?;
    state
        .compatibility
        .touch_persisted_session(&workspace_path, &session_id)
        .await
        .map_err(|e| format!("Failed to update session activity: {e}"))?;
    crate::fleet_host::refresh_local_now().await;
    Ok(Value::Null)
}

pub(crate) async fn get_session_thread_goal(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = validated_session_id(request)?;
    let storage_request = if has_session_workspace_scope(request) {
        session_storage_request(state, request).await?
    } else {
        SessionStoragePathRequest {
            workspace_path: PathBuf::from("."),
            remote_connection_id: None,
            remote_ssh_host: None,
        }
    };
    let goal = state
        .agent_runtime
        .get_thread_goal(AgentThreadGoalGetRequest {
            session_id,
            workspace_path: storage_request
                .workspace_path
                .to_string_lossy()
                .into_owned(),
            remote_connection_id: storage_request.remote_connection_id,
            remote_ssh_host: storage_request.remote_ssh_host,
        })
        .await
        .map_err(|error| error.into_message())?;
    Ok(json!({ "goal": goal }))
}

pub(super) async fn read_session_header_for_selector(
    state: &PeerHostState,
    request: &Value,
    session_id: &str,
) -> Result<openbitfun_core::agentic::core::Session, String> {
    openbitfun_core_types::validate_session_id(session_id)?;
    let storage_path = if has_session_workspace_scope(request) {
        ensure_session_workspace_runtime_ownership(state, request).await?;
        Some(resolved_session_storage_path(state, request).await?)
    } else {
        None
    };
    state
        .compatibility
        .read_session_header(
            storage_path.as_deref(),
            session_id,
            optional_bool(request, "includeInternal").unwrap_or(false),
        )
        .await
        .map_err(|error| error.to_string())
}

pub(crate) async fn get_model_routing_status(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let session = if let Some(session_id) = optional_string(request, "sessionId") {
        Some(read_session_header_for_selector(state, request, &session_id).await?)
    } else {
        None
    };
    let status =
        openbitfun_core::agentic::execution::round_model_routing::configuration::session_status(
            session.as_ref(),
            optional_bool(request, "probe").unwrap_or(false),
        )
        .await
        .map_err(|error| error.to_string())?;
    serde_json::to_value(status).map_err(|error| error.to_string())
}

pub(crate) async fn update_session_model(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = validated_session_id(request)?;
    let model_name = get_string(request, "modelName")?;
    let routing_mode = optional_string(request, "routingMode");
    let reasoning_preset = optional_string(request, "reasoningPreset")
        .map(|preset| preset.trim().to_string())
        .filter(|preset| !preset.is_empty());
    let context_window_override = match request.get("contextWindowOverride") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(value) => {
            let tokens = value
                .as_u64()
                .and_then(|raw| usize::try_from(raw).ok())
                .ok_or_else(|| "contextWindowOverride must be a positive integer".to_string())?;
            Some(Some(tokens))
        }
    };
    if has_session_workspace_scope(request) {
        ensure_session_workspace_runtime_ownership(state, request).await?;
        let storage = resolved_session_storage_path(state, request).await?;
        state
            .compatibility
            .update_session_model_selection_from_storage_path_with_options(
                &storage,
                &session_id,
                &model_name,
                reasoning_preset.as_deref(),
                routing_mode.as_deref(),
                context_window_override,
                optional_bool(request, "includeInternal").unwrap_or(false),
            )
            .await
            .map_err(|error| peer_core_session_error("Failed to update session model", error))?;
        return Ok(Value::Null);
    }
    state
        .agent_runtime
        .update_session_model_selection(AgentSessionModelSelectionUpdateRequest {
            session_id,
            selection: AgentSessionModelSelection {
                model_id: model_name,
                reasoning_preset,
                routing_mode,
                context_window_override,
            },
        })
        .await
        .map_err(|error| format!("Failed to update session model: {}", error.into_message()))?;
    Ok(Value::Null)
}

pub(crate) async fn update_session_mode(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = validated_session_id(request)?;
    let requested_mode_id = get_string(request, "modeId")?;
    if has_session_workspace_scope(request) {
        ensure_coordinator_session(state, args).await?;
    }
    let loaded_session = openbitfun_core::agentic::coordination::get_global_coordinator()
        .and_then(|coordinator| coordinator.get_session_manager().get_session(&session_id));
    let request_workspace_id = optional_string(request, "workspaceId");
    let request_workspace_path = optional_string(request, "workspacePath");
    let remote_connection_id = optional_string(request, "remoteConnectionId");
    let remote_ssh_host = optional_string(request, "remoteSshHost");
    let session_workspace_id = loaded_session
        .as_ref()
        .and_then(|session| session.config.workspace_id.as_deref())
        .or(request_workspace_id.as_deref());
    let session_workspace_path = loaded_session
        .as_ref()
        .and_then(|session| session.config.workspace_path.as_deref())
        .or(request_workspace_path.as_deref());
    let is_assistant = is_assistant_workspace(
        state,
        session_workspace_id,
        session_workspace_path,
        remote_connection_id.as_deref(),
        remote_ssh_host.as_deref(),
    )
    .await;
    let facts = loaded_session.as_ref().map(|session| {
        openbitfun_core::agentic::session_policy::SessionModeFacts {
            mode_id: session.agent_type.clone(),
            started: !session.dialog_turn_ids.is_empty(),
        }
    });
    let mode_id =
        validate_peer_session_mode_update(facts.as_ref(), &requested_mode_id, is_assistant)?;
    state
        .agent_runtime
        .update_session_mode(AgentSessionModeUpdateRequest {
            session_id,
            mode_id,
            agent_route_key: None,
        })
        .await
        .map_err(|error| format!("Failed to update session mode: {}", error.into_message()))?;
    Ok(Value::Null)
}

pub(crate) async fn ensure_coordinator_session(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = validated_session_id(request)?;
    ensure_session_workspace_runtime_ownership(state, request).await?;
    if state
        .compatibility
        .is_session_loaded_in_memory(&session_id)
        .map_err(|error| error.to_string())?
    {
        return Ok(Value::Null);
    }
    let storage = resolved_session_storage_path(state, request).await?;
    let include_internal = optional_bool(request, "includeInternal").unwrap_or(false);

    state
        .compatibility
        .ensure_session_loaded_from_storage_path(&storage, &session_id, include_internal)
        .await
        .map(|_| Value::Null)
        .map_err(|error| peer_core_session_error("Failed to ensure session", error))
}

fn mode_sources_from_available_modes(
    value: &Value,
) -> Vec<openbitfun_core::agentic::session_policy::SessionModeSource> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let id = item.get("id").and_then(Value::as_str)?.trim();
            if id.is_empty() {
                return None;
            }
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .unwrap_or(id);
            let description = item
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim();
            Some(
                openbitfun_core::agentic::session_policy::SessionModeSource {
                    id: id.to_string(),
                    name: name.to_string(),
                    description: description.to_string(),
                    ..Default::default()
                },
            )
        })
        .collect()
}

async fn peer_flow_chat_preference(
) -> openbitfun_core::agentic::session_policy::SessionModePreference {
    let config = match openbitfun_core::service::config::get_global_config_service().await {
        Ok(config_service) => config_service
            .get_config::<openbitfun_core::service::config::types::AppFlowChatConfig>(Some(
                "app.flow_chat",
            ))
            .await
            .unwrap_or_default(),
        Err(_) => Default::default(),
    };
    openbitfun_core::agentic::session_policy::SessionModePreference {
        strategy: config.default_mode_strategy,
        default_mode_id: config.default_mode_id,
        last_mode_id: config.last_mode_id,
    }
}

pub(crate) async fn get_session_mode_catalog(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = optional_string(request, "sessionId");
    let workspace_id = optional_string(request, "workspaceId");
    let workspace_path = optional_string(request, "workspacePath");
    let remote_connection_id = optional_string(request, "remoteConnectionId");
    let remote_ssh_host = optional_string(request, "remoteSshHost");

    let mode_dtos = get_available_modes(state, args).await?;
    let mut rows = mode_sources_from_available_modes(&mode_dtos);

    let mut persisted_metadata = None;
    let loaded_session = match session_id.as_deref() {
        Some(sid) => {
            let existing = openbitfun_core::agentic::coordination::get_global_coordinator()
                .and_then(|coordinator| coordinator.get_session_manager().get_session(sid));
            if existing.is_none() && has_session_workspace_scope(request) {
                match resolved_session_storage_path(state, request).await {
                    Ok(storage_path) => {
                        match state
                            .compatibility
                            .load_persisted_session_metadata(&storage_path, sid)
                            .await
                        {
                            Ok(metadata) => {
                                persisted_metadata = metadata;
                            }
                            Err(error) => {
                                tracing::warn!(
                                    "Peer mode catalog could not read session metadata: session_id={}, error={}",
                                    sid,
                                    error
                                );
                            }
                        }
                    }
                    Err(error) => {
                        tracing::warn!(
                            "Peer mode catalog could not resolve session storage path: session_id={}, error={}",
                            sid,
                            error
                        );
                    }
                }
            }
            existing
        }
        None => None,
    };

    let facts = loaded_session
        .as_ref()
        .map(
            |session| openbitfun_core::agentic::session_policy::SessionModeFacts {
                mode_id: session.agent_type.clone(),
                started: !session.dialog_turn_ids.is_empty(),
            },
        )
        .or_else(|| {
            persisted_metadata.as_ref().map(|metadata| {
                openbitfun_core::agentic::session_policy::SessionModeFacts {
                    mode_id: metadata.agent_type.clone(),
                    started: metadata.turn_count > 0,
                }
            })
        });

    let mut is_assistant = is_assistant_workspace(
        state,
        workspace_id.as_deref(),
        workspace_path.as_deref(),
        remote_connection_id.as_deref(),
        remote_ssh_host.as_deref(),
    )
    .await;
    if !is_assistant {
        if let Some(session) = loaded_session.as_ref() {
            is_assistant = is_assistant_workspace(
                state,
                session.config.workspace_id.as_deref(),
                session.config.workspace_path.as_deref(),
                remote_connection_id.as_deref(),
                remote_ssh_host.as_deref(),
            )
            .await;
        } else if let Some(metadata) = persisted_metadata.as_ref() {
            is_assistant = is_assistant_workspace(
                state,
                metadata.workspace_id.as_deref(),
                metadata.workspace_path.as_deref(),
                remote_connection_id.as_deref(),
                remote_ssh_host.as_deref(),
            )
            .await;
        }
    }

    if !is_assistant {
        if let Ok(acp_service) = super::acp::acp_service().await {
            let mut effective_remote_conn = remote_connection_id.clone();
            if effective_remote_conn.is_none() {
                if let Some(wid) = workspace_id.as_deref() {
                    if let Some(ws) = state.workspace_service.get_workspace(wid).await {
                        if ws.workspace_kind
                            == openbitfun_core::service::workspace::WorkspaceKind::Remote
                        {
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

    let preference = peer_flow_chat_preference().await;
    let catalog =
        openbitfun_core::agentic::session_policy::build_session_mode_catalog_for_workspace(
            &rows,
            &preference,
            facts.as_ref(),
            is_assistant,
        );
    serde_json::to_value(catalog).map_err(|error| error.to_string())
}

pub(crate) async fn get_available_modes(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let workspace_id = super::external_sources::workspace_id(state, request)
        .await
        .map_err(|error| error.encode())?;
    // Plugin and external-source snapshots are keyed by the workspace ID; the
    // record lookup only proves the ID names an open workspace on this host.
    if let Some(id) = workspace_id.as_deref() {
        state
            .workspace_service
            .require_workspace(id)
            .await
            .map_err(|error| error.to_string())?;
        if let Err(error) = openbitfun_core::plugin_host::ensure_configured_plugin_instance(
            crate::PLUGIN_HOST_LAUNCH_POLICY,
            id,
        )
        .await
        {
            openbitfun_core::plugin_host::report_configured_plugin_activation_failure(
                "CLI Peer mode catalog",
                workspace_id.as_deref(),
                error,
            )
            .await;
        }
        if let Err(error) =
            openbitfun_core::external_sources::ensure_external_source_workspace_snapshot(
                workspace_id.as_deref(),
            )
            .await
        {
            tracing::warn!(
                "Failed to initialize external agent sources for Peer mode catalog: {error}"
            );
        }
    }
    let mode_infos = get_agent_registry()
        .get_modes_info_for_workspace(workspace_id.as_deref(), workspace_id.is_some())
        .await;
    let include_counts = request
        .get("includeSubagentCounts")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let counts = if include_counts {
        let local_scope = match workspace_id.as_deref() {
            Some(id) => {
                state
                    .workspace_service
                    .require_workspace(id)
                    .await
                    .map_err(|error| error.to_string())?
                    .workspace_kind
                    != openbitfun_core::service::workspace::WorkspaceKind::Remote
            }
            None => false,
        };
        Some(
            get_agent_registry()
                .mode_manageable_subagent_counts(&mode_infos, workspace_id.as_deref(), local_scope)
                .await,
        )
    } else {
        None
    };
    let dtos: Vec<Value> = mode_infos
        .into_iter()
        .map(|info| {
            let config_profile_id = info
                .config_profile_id
                .clone()
                .unwrap_or_else(|| info.id.clone());
            let count = counts
                .as_ref()
                .and_then(|counts| counts.get(&config_profile_id))
                .copied();
            let mut dto = json!({
                "id": info.id,
                "name": info.name,
                "description": info.description,
                "isReadonly": info.is_readonly,
                "toolCount": info.tool_count,
                "defaultTools": info.default_tools,
                "promptCacheScopeKey": info.prompt_cache_scope_key,
                "configProfileId": config_profile_id,
                "configProfileLabel": info.config_profile_label,
                "configProfileMemberModeIds": info.config_profile_member_mode_ids,
                "source": info.source,
                "path": info.path,
                "model": info.model,
            });
            if let Some(count) = count {
                dto.as_object_mut()
                    .unwrap()
                    .insert("manageableSubagentCount".into(), Value::from(count));
            }
            dto
        })
        .collect();
    Ok(Value::Array(dtos))
}

pub(crate) async fn get_session_stats(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = get_string(request, "sessionId")?;
    let workspace = resolve_snapshot_workspace(state, request).await?;
    openbitfun_agent_runtime::session_control::validate_session_id(&session_id)
        .map_err(session_stats_validation_error)?;
    require_local_snapshot_workspace(&workspace)?;

    let scope = ensure_session_workspace_runtime_ownership(state, request).await?;
    let storage_path = resolved_session_storage_scope(state, scope).await?;
    let read = state
        .compatibility
        .begin_persisted_session_read(&storage_path, &session_id)
        .await
        .map_err(|error| format!("Failed to open a consistent snapshot view: {error}"))?;

    let stats = local_snapshot_session_stats(
        state.local_workspace_snapshot.as_ref(),
        workspace.id,
        session_id,
        read.visible_turn_end(),
    )
    .await?;

    Ok(json!({
        "session_id": stats.session_id,
        "total_files": stats.total_files,
        "total_turns": stats.total_turns,
        "total_changes": stats.total_changes
    }))
}

/// Builds the session usage / context-breakdown report with the same shared
/// runtime port the Desktop command uses, so a controller reading this host's
/// session gets an identical `SessionUsageReport` DTO. Read-only: the report
/// owner opens its own consistent persisted-session view.
pub(crate) async fn get_session_usage_report(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = validated_session_id(request)?;
    let scope = session_storage_request(state, request).await?;
    let options = usage_report_options(request)?;
    let path_label = scope.workspace_path.to_string_lossy().into_owned();
    let mut report = state
        .agent_runtime
        .generate_session_usage(AgentSessionUsageRequest {
            workspace_id: optional_string(request, "workspaceId"),
            session_id,
            workspace_path: Some(path_label.clone()),
            remote_connection_id: scope.remote_connection_id.clone(),
            remote_ssh_host: scope.remote_ssh_host.clone(),
            include_hidden_subagents: options.include_hidden_subagents,
            include_system_prompt_preview: options.include_system_prompt_preview,
            context_preview_category: options.context_preview_category,
            context_estimate: options.context_estimate,
        })
        .await
        .map_err(|error| {
            format!(
                "Failed to generate session usage report: {}",
                error.into_message()
            )
        })?;
    report.workspace.path_label = Some(path_label);
    report.workspace.remote_connection_id = scope.remote_connection_id;
    report.workspace.remote_ssh_host = scope.remote_ssh_host;
    serde_json::to_value(report).map_err(|error| format!("serialize usage report: {error}"))
}

#[derive(Debug, PartialEq, Eq)]
struct UsageReportOptions {
    include_hidden_subagents: bool,
    include_system_prompt_preview: bool,
    context_preview_category: Option<openbitfun_core_types::UsageContextCategory>,
    context_estimate: Option<openbitfun_core_types::UsageContextEstimateRequest>,
}

/// Reads the Desktop `GetSessionUsageReportRequest` option fields with the
/// same defaults (hidden subagents included, no prompt preview). Accepts both
/// the snake_case Tauri shape and camelCase, and ignores absent/null fields so
/// older controllers keep working.
fn usage_report_options(request: &Value) -> Result<UsageReportOptions, String> {
    let context_preview_category = ["contextPreviewCategory", "context_preview_category"]
        .iter()
        .find_map(|key| request.get(*key))
        .filter(|value| !value.is_null())
        .map(|value| serde_json::from_value(value.clone()))
        .transpose()
        .map_err(|error| format!("Invalid context preview category: {error}"))?;
    Ok(UsageReportOptions {
        include_hidden_subagents: optional_bool(request, "includeHiddenSubagents").unwrap_or(true),
        include_system_prompt_preview: optional_bool(request, "includeSystemPromptPreview")
            .unwrap_or(false),
        context_preview_category,
        context_estimate: ["contextEstimate", "context_estimate"]
            .iter()
            .find_map(|key| request.get(*key))
            .filter(|value| !value.is_null())
            .map(|value| serde_json::from_value(value.clone()))
            .transpose()
            .map_err(|error| format!("Invalid context estimate options: {error}"))?,
    })
}

fn session_stats_validation_error(error: impl std::fmt::Display) -> String {
    format!("Failed to get session stats: Validation error: {error}")
}

pub(crate) async fn save_session_turn(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    ensure_session_workspace_runtime_ownership(state, request).await?;
    let workspace_path = resolved_session_storage_path(state, request).await?;
    let turn_data = request
        .get("turnData")
        .or_else(|| request.get("turn_data"))
        .cloned()
        .ok_or_else(|| "Missing 'turn_data' field".to_string())?;

    let turn: openbitfun_core::service::session::DialogTurnData =
        serde_json::from_value(turn_data).map_err(|e| format!("Invalid turn_data: {e}"))?;
    openbitfun_agent_runtime::session_control::validate_session_id(&turn.session_id)?;
    if let Some(request_session_id) = optional_string(request, "sessionId") {
        openbitfun_agent_runtime::session_control::validate_session_id(&request_session_id)?;
        if request_session_id != turn.session_id {
            return Err("turn_data session_id does not match request session_id".to_string());
        }
    }
    state
        .compatibility
        .ensure_session_loaded_from_storage_path(&workspace_path, &turn.session_id, false)
        .await
        .map_err(|error| format!("Failed to load session before saving a Turn: {error}"))?;
    let mutation = state
        .compatibility
        .begin_persisted_session_mutation(&workspace_path, &turn.session_id)
        .await
        .map_err(|error| format!("Failed to lock session turn save: {error}"))?;

    state
        .compatibility
        .save_persisted_dialog_turn(&mutation, &turn)
        .await
        .map_err(|e| format!("Failed to save session turn: {e}"))?;
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    #[test]
    fn usage_report_options_match_desktop_defaults_and_legacy_payloads() {
        use openbitfun_core_types::UsageContextCategory;
        use serde_json::json;
        assert_eq!(
            super::usage_report_options(&json!({ "session_id": "s" })).unwrap(),
            super::UsageReportOptions {
                include_hidden_subagents: true,
                include_system_prompt_preview: false,
                context_preview_category: None,
                context_estimate: None,
            }
        );
        let snake = json!({
            "include_hidden_subagents": false,
            "include_system_prompt_preview": true,
            "context_preview_category": "toolDefinitions",
        });
        assert_eq!(
            super::usage_report_options(&snake).unwrap(),
            super::UsageReportOptions {
                include_hidden_subagents: false,
                include_system_prompt_preview: true,
                context_preview_category: Some(UsageContextCategory::ToolDefinitions),
                context_estimate: None,
            }
        );
        // A category a newer controller knows maps to Unknown instead of failing.
        let future = json!({ "contextPreviewCategory": "somethingNew" });
        assert_eq!(
            super::usage_report_options(&future)
                .unwrap()
                .context_preview_category,
            Some(UsageContextCategory::Unknown)
        );
        for key in ["contextEstimate", "context_estimate"] {
            let options = super::usage_report_options(
                &json!({key: {"includeContents": true, "contextOnly": true}}),
            )
            .unwrap();
            assert_eq!(
                options.context_estimate,
                Some(openbitfun_core_types::UsageContextEstimateRequest {
                    include_contents: true,
                    context_only: true,
                })
            );
        }
        assert!(super::usage_report_options(&json!({ "context_preview_category": 3 })).is_err());
    }

    use super::{
        overlay_live_session_state, peer_core_session_error, peer_runtime_session_error,
        restored_session_to_json, running_turn_snapshot_to_json, runtime_event_snapshot_to_json,
        session_stats_validation_error,
    };
    use openbitfun_agent_runtime::sdk::{
        AgentSessionRestoreResult, AgentSessionSummary, PortError, PortErrorKind, RuntimeError,
        SessionEventProjectionSnapshot, SessionState,
    };
    use openbitfun_core::agentic::core::{
        ProcessingPhase, Session as CoreSession, SessionConfig, SessionState as CoreSessionState,
    };
    use openbitfun_core::util::errors::OpenBitFunError;
    use openbitfun_events::AgenticEvent;

    #[test]
    fn session_catalog_query_keeps_legacy_peers_and_workspace_identity_compatible() {
        for field in [
            "workspace_id",
            "workspaceId",
            "workspace_path",
            "workspacePath",
        ] {
            let mut request = serde_json::json!({"sessionId": "session-1"});
            request[field] = serde_json::json!("workspace");
            assert!(super::has_session_workspace_scope(&request));
            request[field] = serde_json::json!(" ");
            assert!(!super::has_session_workspace_scope(&request));
        }
        let query =
            serde_json::json!({"workspaceId": "main", "ordering": "updated", "source": "codex"});
        for field in ["workspace_id", "workspaceId"] {
            let mut request = serde_json::json!({"query": query});
            request[field] = serde_json::json!("main");
            assert_eq!(
                super::session_catalog_query(&request)
                    .unwrap()
                    .unwrap()
                    .workspace_id,
                "main"
            );
            request[field] = serde_json::json!("another-workspace");
            assert!(super::session_catalog_query(&request).unwrap().is_none());
        }
        assert!(
            super::session_catalog_query(&serde_json::json!({"workspace_path": "/old/peer"}))
                .unwrap()
                .is_none()
        );
        assert!(super::session_catalog_query(
            &serde_json::json!({"workspace_path": "/old/peer", "query": query})
        )
        .unwrap()
        .is_none());
        assert!(
            super::session_catalog_query(&serde_json::json!({"query": {"source": "codex"}}))
                .is_err()
        );
    }

    #[test]
    fn peer_writer_conflicts_keep_the_stable_transport_code() {
        let core_error = peer_core_session_error(
            "Failed to restore session with turns",
            OpenBitFunError::SessionInUse {
                session_id: "session-1".to_string(),
            },
        );
        let runtime_error = peer_runtime_session_error(
            "Failed to restore session",
            RuntimeError::Port(PortError::new(
                PortErrorKind::SessionInUse,
                "Session is already open for writing: session-1",
            )),
        );

        assert_eq!(
            core_error,
            "session_in_use: Session is already open for writing: session-1"
        );
        assert_eq!(runtime_error, core_error);
    }

    #[test]
    fn peer_restore_projects_runtime_events_with_the_cursor_fence() {
        let value = runtime_event_snapshot_to_json(SessionEventProjectionSnapshot {
            session_id: "session-1".to_string(),
            stream_id: "runtime-a".to_string(),
            cursor: 7,
            active_turn_id: Some("turn-1".to_string()),
            events: vec![AgenticEvent::TextChunk {
                session_id: "session-1".to_string(),
                turn_id: "turn-1".to_string(),
                round_id: "round-1".to_string(),
                attempt_id: None,
                attempt_index: None,
                text: "hello".to_string(),
            }],
        });

        assert_eq!(value["sessionId"], "session-1");
        assert_eq!(value["streamId"], "runtime-a");
        assert_eq!(value["cursor"], 7);
        assert_eq!(value["activeTurnId"], "turn-1");
        assert_eq!(value["events"][0]["eventName"], "agentic://text-chunk");
        assert_eq!(value["events"][0]["payload"]["text"], "hello");
    }

    #[test]
    fn transcript_running_turn_snapshot_replays_progress_and_omits_terminal_turns() {
        let snapshot = SessionEventProjectionSnapshot {
            session_id: "session-1".into(),
            stream_id: "stream-1".into(),
            cursor: 12,
            active_turn_id: Some("turn-1".into()),
            events: vec![
                AgenticEvent::DialogTurnStarted {
                    session_id: "session-1".into(),
                    turn_id: "turn-1".into(),
                    turn_index: 4,
                    user_input: "continue the remote task".into(),
                    original_user_input: None,
                    user_message_metadata: None,
                    session_binding: None,
                },
                AgenticEvent::TextChunk {
                    session_id: "session-1".into(),
                    turn_id: "turn-1".into(),
                    round_id: "round-1".into(),
                    attempt_id: None,
                    attempt_index: None,
                    text: "already completed work".into(),
                },
            ],
        };
        let projected = running_turn_snapshot_to_json(snapshot.clone(), false).unwrap();
        assert_eq!(projected["activeTurnId"], "turn-1");
        assert_eq!(projected["cursor"], 12);
        assert!(projected["events"].as_array().unwrap().iter().any(|event| {
            event["eventName"] == "agentic://text-chunk"
                && event["payload"]["text"] == "already completed work"
        }));

        let mut terminal = snapshot;
        terminal.events.push(AgenticEvent::DialogTurnCompleted {
            session_id: "session-1".into(),
            turn_id: "turn-1".into(),
            total_rounds: 1,
            total_tools: 0,
            duration_ms: 1,
            partial_recovery_reason: None,
            success: Some(true),
            finish_reason: None,
            has_final_response: Some(true),
            background_delivery: None,
        });
        assert!(running_turn_snapshot_to_json(terminal, false).is_none());
    }

    #[test]
    fn peer_writer_errors_keep_operation_context_when_they_are_not_conflicts() {
        let error = peer_runtime_session_error(
            "Failed to restore session",
            RuntimeError::MissingSessionRestorePort,
        );

        assert_eq!(
            error,
            "Failed to restore session: agent session restore port is not registered"
        );
    }

    #[test]
    fn peer_rename_unknown_outcomes_keep_the_stable_transport_code() {
        let error = peer_runtime_session_error(
            "Failed to rename session",
            RuntimeError::Port(PortError::new(
                PortErrorKind::OutcomeUnknown,
                "inspect authoritative state",
            )),
        );

        assert_eq!(error, "outcome_unknown: inspect authoritative state");
    }

    #[test]
    fn peer_attach_and_raw_mutations_reuse_core_runtime_ownership() {
        let session_source = include_str!("session.rs");
        for mutation in [
            "pub(crate) async fn touch_session_activity",
            "pub(crate) async fn ensure_coordinator_session",
            "pub(crate) async fn save_session_turn",
        ] {
            let body = session_source
                .split_once(mutation)
                .unwrap_or_else(|| panic!("missing Peer mutation: {mutation}"))
                .1
                .split_once("pub(crate) async fn")
                .unwrap_or_else(|| panic!("missing Peer mutation boundary: {mutation}"))
                .0;
            assert!(body.contains("ensure_session_workspace_runtime_ownership"));
        }

        let workspace_source = include_str!("workspace.rs");
        let open = workspace_source
            .split_once("pub(crate) async fn open_workspace")
            .expect("Peer workspace open")
            .1
            .split_once("pub(crate) async fn reload_config")
            .expect("Peer workspace open boundary")
            .0;
        assert!(open.contains("ensure_workspace_runtime_ownership"));

        let snapshot_source = include_str!("snapshot.rs");
        let rollback = snapshot_source
            .split_once("pub(crate) async fn rollback_session_to_turn")
            .expect("Peer rollback")
            .1
            .split_once("#[cfg(test)]")
            .expect("Peer rollback boundary")
            .0;
        assert!(rollback.contains("ensure_session_workspace_runtime_ownership"));
    }

    #[test]
    fn peer_mode_catalog_activates_plugins_before_reading_the_registry() {
        let source = include_str!("session.rs").replace("\r\n", "\n");
        let command = source
            .split_once("pub(crate) async fn get_available_modes(")
            .expect("Peer mode catalog")
            .1
            .split_once("pub(crate) async fn get_session_stats(")
            .expect("Peer mode catalog boundary")
            .0;

        let activation = command
            .find("ensure_configured_plugin_instance(")
            .expect("configured plugin activation");
        let catalog_read = command
            .find(".get_modes_info_for_workspace(")
            .expect("registry mode catalog read");
        assert!(activation < catalog_read);
    }

    #[test]
    fn basic_restore_keeps_peer_host_session_shape() {
        let value = restored_session_to_json(AgentSessionRestoreResult {
            session: AgentSessionSummary {
                session_id: "session_1".to_string(),
                session_name: "Main".to_string(),
                agent_type: "Standard".to_string(),
                model_id: Some("provider/model".to_string()),
                reasoning_preset: Some("high".to_string()),
                last_user_dialog_agent_type: Some("plan".to_string()),
                last_submitted_agent_type: Some("Standard".to_string()),
                turn_count: 3,
                created_at_ms: 12_345,
                last_active_at_ms: 20_000,
            },
            state: SessionState::Idle,
        });

        assert_eq!(value["sessionId"], "session_1");
        assert_eq!(value["sessionName"], "Main");
        assert_eq!(value["agentType"], "Standard");
        assert_eq!(value["modelName"], "provider/model");
        assert_eq!(value["reasoningPreset"], "high");
        assert_eq!(value["lastUserDialogAgentType"], "plan");
        assert_eq!(value["lastSubmittedAgentType"], "Standard");
        assert_eq!(value["state"], "Idle");
        assert_eq!(value["turnCount"], 3);
        assert_eq!(value["createdAt"], 12);
        assert!(value.get("lastActiveAt").is_none());
    }

    #[test]
    fn session_stats_validation_keeps_compatibility_error_category() {
        assert_eq!(
            session_stats_validation_error("session_id cannot contain path separators"),
            "Failed to get session stats: Validation error: session_id cannot contain path separators"
        );
    }

    #[test]
    fn view_restore_uses_the_cli_hosts_live_processing_state() {
        let mut restored = CoreSession::new_with_id(
            "session_1".to_string(),
            "Main".to_string(),
            "Standard".to_string(),
            SessionConfig::default(),
        );
        let mut live = restored.clone();
        live.state = CoreSessionState::Processing {
            current_turn_id: "turn_1".to_string(),
            phase: ProcessingPhase::Streaming,
        };

        overlay_live_session_state(&mut restored, Some(live));

        assert!(matches!(
            restored.state,
            CoreSessionState::Processing {
                ref current_turn_id,
                ..
            } if current_turn_id == "turn_1"
        ));
    }

    #[test]
    fn peer_assistant_workspace_enforces_claw_on_create_and_mode_update() {
        assert_eq!(
            super::resolve_peer_create_session_agent_type("Standard", true),
            "Claw"
        );
        assert_eq!(
            super::resolve_peer_create_session_agent_type("Creative", false),
            "Creative"
        );

        let fresh_claw = openbitfun_core::agentic::session_policy::SessionModeFacts {
            mode_id: "Claw".into(),
            started: false,
        };
        assert_eq!(
            super::validate_peer_session_mode_update(Some(&fresh_claw), "claw", true).unwrap(),
            "Claw"
        );
        let err = super::validate_peer_session_mode_update(Some(&fresh_claw), "Standard", true)
            .unwrap_err();
        assert!(
            err.starts_with(openbitfun_core::agentic::session_policy::SESSION_MODE_LOCKED_CODE),
            "{err}"
        );
        let err = super::validate_peer_session_mode_update(None, "Ultimate", true).unwrap_err();
        assert!(
            err.starts_with(openbitfun_core::agentic::session_policy::SESSION_MODE_LOCKED_CODE),
            "{err}"
        );

        let dtos = serde_json::json!([
            { "id": "Standard", "name": "Standard", "description": "Default mode" },
            { "id": "Claw", "name": "Claw", "description": "Assistant mode" },
        ]);
        let sources = super::mode_sources_from_available_modes(&dtos);
        let assistant_catalog =
            openbitfun_core::agentic::session_policy::build_session_mode_catalog_for_workspace(
                &sources,
                &Default::default(),
                None,
                true,
            );
        assert_eq!(assistant_catalog.default_mode_id, "Claw");
        assert_eq!(assistant_catalog.entries.len(), 1);
        assert_eq!(assistant_catalog.entries[0].id, "Claw");
    }

    #[test]
    fn mark_session_seen_accepts_camel_and_snake_case_seen_through_ms() {
        use serde_json::json;
        assert_eq!(
            super::parse_seen_through_ms(&json!({ "seenThroughMs": 1_763_000_000_000u64 })),
            Some(1_763_000_000_000u64)
        );
        assert_eq!(
            super::parse_seen_through_ms(&json!({ "seen_through_ms": 1_763_000_000_500u64 })),
            Some(1_763_000_000_500u64)
        );
        assert_eq!(
            super::parse_seen_through_ms(&json!({ "seenThroughMs": null })),
            None
        );
        assert_eq!(super::parse_seen_through_ms(&json!({})), None);
    }

    #[test]
    fn mark_session_seen_and_save_session_metadata_refresh_fleet_digest() {
        let source = include_str!("session.rs").replace("\r\n", "\n");
        let mark_seen = source
            .split_once("pub(crate) async fn mark_session_seen(")
            .expect("CLI peer mark_session_seen")
            .1
            .split_once("pub(crate) async fn search_session_content(")
            .expect("CLI peer mark_session_seen boundary")
            .0;
        assert!(mark_seen.contains("ensure_session_workspace_runtime_ownership"));
        assert!(mark_seen.contains("find_session_storage_path"));
        assert!(mark_seen.contains("acknowledge_session_unread"));
        assert!(mark_seen.contains("crate::fleet_host::refresh_local_now().await"));

        let save_meta = source
            .split_once("pub(crate) async fn save_session_metadata(")
            .expect("CLI peer save_session_metadata")
            .1
            .split_once("fn parse_seen_through_ms(")
            .expect("CLI peer save_session_metadata boundary")
            .0;
        assert!(save_meta.contains("crate::fleet_host::refresh_local_now().await"));

        let create = source
            .split_once("pub(crate) async fn create_session(")
            .expect("CLI peer create_session")
            .1
            .split_once("pub(crate) async fn delete_session(")
            .expect("CLI peer create_session boundary")
            .0;
        assert!(create.contains("crate::fleet_host::refresh_local_now().await"));

        let branch = source
            .split_once("async fn branch_session(")
            .expect("CLI peer branch_session")
            .1
            .split_once("pub(crate) async fn unarchive_session(")
            .expect("CLI peer branch_session boundary")
            .0;
        assert!(branch.contains("crate::fleet_host::refresh_local_now().await"));
    }
}

pub(crate) async fn ensure_control_conversation(
    state: &PeerHostState,
    _args: &Value,
) -> Result<Value, String> {
    let result = state
        .compatibility
        .ensure_control_conversation()
        .await
        .map_err(|error| error.to_string())?;
    serde_json::to_value(result).map_err(|error| error.to_string())
}

pub(crate) async fn record_voice_exchange(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = serde_json::from_value(args.get("request").unwrap_or(args).clone())
        .map_err(|error| error.to_string())?;
    state
        .compatibility
        .record_voice_exchange(request)
        .await
        .map_err(|error| error.to_string())?;
    Ok(Value::Null)
}

pub(crate) async fn create_control_conversation(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = serde_json::from_value(args.get("request").unwrap_or(args).clone())
        .map_err(|error| error.to_string())?;
    let result = state
        .compatibility
        .create_control_conversation(request)
        .await
        .map_err(|error| error.to_string())?;
    serde_json::to_value(result).map_err(|error| error.to_string())
}

pub(crate) async fn search_referenceable_sessions(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    use openbitfun_core::agentic::core::SessionKind;
    use openbitfun_core::service::session::SessionStatus;
    use openbitfun_core::service::workspace::WorkspaceKind;

    let request = request_value(args);
    let query = request
        .get("query")
        .and_then(Value::as_str)
        .map(|q| q.trim().to_lowercase());
    if query.as_deref() == Some("") {
        return Ok(json!([]));
    }
    let limit = request
        .get("limit")
        .and_then(Value::as_u64)
        .and_then(|v| usize::try_from(v).ok())
        .unwrap_or(20)
        .clamp(1, 30);

    let scheduler = state.compatibility.dialog_scheduler();
    let mut workspaces = state.workspace_service.get_opened_workspaces().await;
    workspaces.sort_by_key(|workspace| std::cmp::Reverse(workspace.last_accessed));

    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Candidate {
        session_id: String,
        session_name: String,
        workspace_id: String,
        workspace_path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        remote_connection_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        remote_ssh_host: Option<String>,
        workspace_label: String,
        last_activity_at: u64,
    }

    let mut candidates = Vec::new();
    for workspace in workspaces {
        let remote_connection_id = workspace.remote_ssh_connection_id().map(ToOwned::to_owned);
        let remote_ssh_host = workspace
            .metadata
            .get("sshHost")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let workspace_path = if workspace.workspace_kind == WorkspaceKind::Remote {
            openbitfun_core::service::remote_ssh::workspace_state::normalize_remote_workspace_path(
                &workspace.root_path.to_string_lossy(),
            )
        } else {
            workspace.root_path.to_string_lossy().to_string()
        };
        let storage_req = SessionStoragePathRequest {
            workspace_path: PathBuf::from(&workspace_path),
            remote_connection_id: remote_connection_id.clone(),
            remote_ssh_host: remote_ssh_host.clone(),
        };
        let storage_path = match resolved_session_storage_scope(state, storage_req).await {
            Ok(path) => path,
            Err(_) => continue,
        };
        let metadata = match state
            .compatibility
            .list_persisted_sessions(&storage_path)
            .await
        {
            Ok(list) => list,
            Err(_) => continue,
        };
        for session in metadata {
            if session.status == SessionStatus::Archived
                || !matches!(session.session_kind, SessionKind::Standard)
                || scheduler.is_session_busy_or_queued(&session.session_id)
                || query
                    .as_ref()
                    .is_some_and(|q| !session.session_name.to_lowercase().contains(q))
            {
                continue;
            }
            candidates.push(Candidate {
                session_id: session.session_id,
                session_name: session.session_name,
                workspace_id: workspace.id.clone(),
                workspace_path: workspace_path.clone(),
                remote_connection_id: remote_connection_id.clone(),
                remote_ssh_host: remote_ssh_host.clone(),
                workspace_label: workspace.name.clone(),
                last_activity_at: session.last_active_at,
            });
        }
    }
    candidates.sort_by(|left, right| right.last_activity_at.cmp(&left.last_activity_at));
    candidates.truncate(limit);
    serde_json::to_value(candidates).map_err(|error| error.to_string())
}

pub(crate) async fn archive_all_sessions(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    use openbitfun_core::agentic::core::SessionKind;
    use openbitfun_core::service::session::SessionStatus;

    let request = request_value(args);
    let workspace_id = optional_string(request, "workspaceId");
    let scope = ensure_session_workspace_runtime_ownership(state, request).await?;
    let storage_path = resolved_session_storage_scope(state, scope.clone()).await?;
    let sessions = state
        .compatibility
        .list_persisted_sessions(&storage_path)
        .await
        .map_err(|error| format!("Failed to list sessions: {error}"))?;
    let mut archived_count: u32 = 0;
    for metadata in sessions {
        if metadata.status != SessionStatus::Archived
            && metadata.session_kind == SessionKind::Standard
        {
            state
                .agent_runtime
                .set_session_archived(AgentSessionArchiveStateRequest {
                    workspace_id: workspace_id.clone(),
                    workspace_path: scope.workspace_path.to_string_lossy().to_string(),
                    session_id: metadata.session_id,
                    archived: true,
                    remote_connection_id: scope.remote_connection_id.clone(),
                    remote_ssh_host: scope.remote_ssh_host.clone(),
                })
                .await
                .map_err(|error| {
                    format!("Failed to save session metadata: {}", error.into_message())
                })?;
            archived_count += 1;
        }
    }
    if archived_count > 0 {
        crate::fleet_host::refresh_local_now().await;
    }
    Ok(json!(archived_count))
}

pub(crate) async fn list_sessions(state: &PeerHostState, args: &Value) -> Result<Value, String> {
    let request = request_value(args);
    let scope = session_storage_request(state, request).await?;
    let storage_path = resolved_session_storage_scope(state, scope).await?;
    let coordinator = openbitfun_core::agentic::coordination::get_global_coordinator()
        .ok_or("Conversation coordinator is unavailable")?;
    let summaries = coordinator
        .list_sessions(&storage_path)
        .await
        .map_err(|error| format!("Failed to list sessions: {error}"))?;
    let responses: Vec<Value> = summaries
        .into_iter()
        .map(|summary| {
            let created_at = summary
                .created_at
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs();
            json!({
                "sessionId": summary.session_id,
                "sessionName": summary.session_name,
                "agentType": summary.agent_type,
                "modelName": null,
                "reasoningPreset": null,
                "lastUserDialogAgentType": summary.last_user_dialog_agent_type,
                "lastSubmittedAgentType": summary.last_submitted_agent_type,
                "state": format!("{:?}", summary.state),
                "turnCount": summary.turn_count,
                "createdAt": created_at,
            })
        })
        .collect();
    Ok(Value::Array(responses))
}

pub(crate) async fn set_session_memory_mode(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    use openbitfun_core::service::session::SessionMemoryMode;

    let request = request_value(args);
    let session_id = get_string(request, "sessionId")?;
    let session_id = session_id.trim();
    if session_id.is_empty() {
        return Err("session_id is required".to_string());
    }
    let mode_raw = get_string(request, "mode")?;
    let mode = match mode_raw.trim().to_ascii_lowercase().as_str() {
        "enabled" => SessionMemoryMode::Enabled,
        "disabled" => SessionMemoryMode::Disabled,
        "polluted" => {
            return Err("polluted memory mode is internal and cannot be set directly".to_string())
        }
        other => return Err(format!("unsupported memory mode: {other}")),
    };
    let coordinator = openbitfun_core::agentic::coordination::get_global_coordinator()
        .ok_or("Conversation coordinator is unavailable")?;
    if coordinator
        .get_session_manager()
        .get_session(session_id)
        .is_some()
    {
        coordinator
            .ensure_session_runtime_ownership(session_id, None)
            .map_err(|error| error.to_string())?;
    }
    let scope = ensure_session_workspace_runtime_ownership(state, request).await?;
    let storage_path = resolved_session_storage_scope(state, scope).await?;
    coordinator
        .get_session_manager()
        .set_session_memory_mode(&storage_path, session_id, mode)
        .await
        .map_err(|error| error.to_string())?;
    Ok(json!({ "success": true, "mode": mode }))
}

pub(crate) async fn reload_session_context(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request: openbitfun_runtime_ports::AgentContextReloadRequest =
        serde_json::from_value(request_value(args).clone())
            .map_err(|error| format!("Invalid reload_session_context request: {error}"))?;
    state
        .compatibility
        .reload_session_context(request)
        .await
        .map_err(|error| error.to_string())?;
    Ok(Value::Null)
}

pub(crate) async fn generate_session_title(args: &Value) -> Result<Value, String> {
    let request = request_value(args);
    let session_id = get_string(request, "sessionId")?;
    let user_message = get_string(request, "userMessage")?;
    let max_length = request
        .get("maxLength")
        .or_else(|| request.get("max_length"))
        .and_then(Value::as_u64)
        .and_then(|v| usize::try_from(v).ok());
    let coordinator = openbitfun_core::agentic::coordination::get_global_coordinator()
        .ok_or("Conversation coordinator is unavailable")?;
    let title = coordinator
        .generate_session_title(&session_id, &user_message, max_length)
        .await
        .map_err(|error| format!("Failed to generate session title: {error}"))?;
    Ok(Value::String(title))
}

pub(crate) async fn ensure_assistant_bootstrap(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    use openbitfun_core::service::workspace::WorkspaceKind;

    let request = request_value(args);
    let session_id = get_string(request, "sessionId")?;
    let workspace = if let Some(id) = optional_string(request, "workspaceId") {
        state
            .workspace_service
            .require_workspace(&id)
            .await
            .map_err(|error| error.to_string())?
    } else {
        let path = get_string(request, "workspacePath")?;
        state
            .workspace_service
            .resolve_legacy_workspace_reference(None, &path, None, None)
            .await
            .map_err(|error| error.to_string())?
            .ok_or_else(|| "Assistant workspace ID is unavailable".to_string())?
    };
    if workspace.workspace_kind != WorkspaceKind::Assistant {
        return Err(format!(
            "Workspace {} is not an assistant workspace",
            workspace.id
        ));
    }
    let coordinator = openbitfun_core::agentic::coordination::get_global_coordinator()
        .ok_or("Conversation coordinator is unavailable")?;
    use openbitfun_core::agentic::coordination::{
        AssistantBootstrapBlockReason, AssistantBootstrapEnsureOutcome,
        AssistantBootstrapSkipReason,
    };
    let outcome = coordinator
        .ensure_assistant_bootstrap(
            session_id,
            workspace.root_path.to_string_lossy().into_owned(),
        )
        .await
        .map_err(|error| format!("Failed to ensure assistant bootstrap: {error}"))?;
    Ok(match outcome {
        AssistantBootstrapEnsureOutcome::Started {
            session_id,
            turn_id,
        } => json!({
            "status": "started",
            "reason": "bootstrap_started",
            "sessionId": session_id,
            "turnId": turn_id,
            "detail": null,
        }),
        AssistantBootstrapEnsureOutcome::Skipped { session_id, reason } => json!({
            "status": "skipped",
            "reason": match reason {
                AssistantBootstrapSkipReason::BootstrapNotRequired => "bootstrap_not_required",
                AssistantBootstrapSkipReason::SessionHasExistingTurns => "session_has_existing_turns",
                AssistantBootstrapSkipReason::SessionNotIdle => "session_not_idle",
            },
            "sessionId": session_id,
            "turnId": null,
            "detail": null,
        }),
        AssistantBootstrapEnsureOutcome::Blocked {
            session_id,
            reason,
            detail,
        } => json!({
            "status": "blocked",
            "reason": match reason {
                AssistantBootstrapBlockReason::ModelUnavailable => "model_unavailable",
            },
            "sessionId": session_id,
            "turnId": null,
            "detail": detail,
        }),
    })
}

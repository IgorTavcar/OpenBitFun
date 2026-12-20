//! Closed SDK dispatch. Shell requests cannot invoke arbitrary Desktop commands.
use super::*;
use crate::api::miniapp_agent_api as agent;

fn decode<T: serde::de::DeserializeOwned>(value: Value) -> Result<T, String> {
    serde_json::from_value(value).map_err(|e| e.to_string())
}
fn encode(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| e.to_string())
}

const MAX_CHAT_CONTEXT_FILES: usize = 16;
const MAX_CHAT_CONTEXT_TOTAL_BYTES: usize = 8 * 1024 * 1024;

fn validate_chat_context_filename(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.chars().any(|ch| ch.is_control())
    {
        return Err(format!("Invalid MiniApp context filename: {name}"));
    }
    Ok(trimmed.to_string())
}

async fn write_chat_context_files(
    state: &AppState,
    app_id: &str,
    files: &[Value],
) -> Result<Vec<Value>, String> {
    if files.len() > MAX_CHAT_CONTEXT_FILES {
        return Err(format!(
            "Too many MiniApp context files (max {MAX_CHAT_CONTEXT_FILES})"
        ));
    }
    let mut prepared: Vec<(String, String)> = Vec::with_capacity(files.len());
    let mut total_bytes: usize = 0;
    for entry in files {
        let Some(obj) = entry.as_object() else {
            return Err("MiniApp context file entry must be an object".into());
        };
        let raw_name = obj
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| "MiniApp context file requires a string name".to_string())?;
        let name = validate_chat_context_filename(raw_name)?;
        let content_val = obj
            .get("content")
            .ok_or_else(|| format!("MiniApp context file '{name}' requires content"))?;
        let content = match content_val {
            Value::String(text) => text.clone(),
            other => serde_json::to_string_pretty(other).map_err(|e| e.to_string())?,
        };
        total_bytes = total_bytes.saturating_add(content.len());
        if total_bytes > MAX_CHAT_CONTEXT_TOTAL_BYTES {
            return Err(format!(
                "MiniApp context files exceed size limit ({MAX_CHAT_CONTEXT_TOTAL_BYTES} bytes)"
            ));
        }
        prepared.push((name, content));
    }

    let data_dir = crate::api::miniapp_api::resolve_miniapp_data_dir(state, app_id).await;
    let context_dir = data_dir.join("context").join("latest");
    tokio::task::spawn_blocking(move || -> Result<Vec<Value>, String> {
        std::fs::create_dir_all(&context_dir)
            .map_err(|e| format!("Failed to create MiniApp context directory: {e}"))?;
        let mut written = Vec::with_capacity(prepared.len());
        for (name, content) in prepared {
            let target = context_dir.join(&name);
            std::fs::write(&target, content.as_bytes())
                .map_err(|e| format!("Failed to write MiniApp context file '{name}': {e}"))?;
            written.push(json!({
                "name": name,
                "path": target.to_string_lossy().to_string(),
            }));
        }
        Ok(written)
    })
    .await
    .map_err(|e| format!("MiniApp context file task failed: {e}"))?
}

pub(crate) async fn call(
    app: &HostHandle,
    instance: &MiniAppInstance,
    view_id: &str,
    method: String,
    mut params: Value,
) -> Result<Value, String> {
    let state = crate::host::State::from(app.state::<AppState>());
    let miniapp = state
        .miniapp_manager
        .get(&instance.app_id)
        .await
        .map_err(|e| e.to_string())?;
    let strict = state
        .miniapp_manager
        .uses_market_strict_runtime(&instance.app_id)
        .await;
    let object = params
        .as_object_mut()
        .ok_or("MiniApp SDK params must be an object")?;
    // Identity and execution context always come from the authenticated instance.
    object.insert("appId".into(), json!(instance.app_id));
    object.insert("workspacePath".into(), json!(instance.workspace_path));
    let host = app.state::<DesktopMiniApps>();
    let result = match method.as_str() {
        "worker.call" => {
            let inner_method = string(&params, "method")?;
            let inner_params = params.get("params").cloned().unwrap_or(json!({}));
            if miniapp
                .permissions
                .node
                .as_ref()
                .is_some_and(|node| !node.enabled)
                || strict
            {
                match inner_method.as_str() {
                    "storage.get" => {
                        miniapp_api::get_miniapp_storage(
                            state,
                            instance.app_id.clone(),
                            string(&inner_params, "key")?,
                        )
                        .await
                    }
                    "storage.set" => {
                        miniapp_api::set_miniapp_storage(
                            state,
                            instance.app_id.clone(),
                            string(&inner_params, "key")?,
                            inner_params.get("value").cloned().unwrap_or(Value::Null),
                        )
                        .await?;
                        Ok(Value::Null)
                    }
                    _ => {
                        miniapp_api::miniapp_host_call(
                            state,
                            miniapp_api::MiniAppHostCallRequest {
                                app_id: instance.app_id.clone(),
                                method: inner_method,
                                params: inner_params,
                                workspace_path: instance.workspace_path.clone(),
                            },
                        )
                        .await
                    }
                }
            } else {
                miniapp_api::miniapp_worker_call(
                    state,
                    miniapp_api::MiniAppWorkerCallRequest {
                        app_id: instance.app_id.clone(),
                        method: inner_method,
                        params: inner_params,
                        workspace_path: instance.workspace_path.clone(),
                    },
                )
                .await
            }
        }
        "ai.complete" => encode(miniapp_api::miniapp_ai_complete(state, decode(params)?).await?),
        "ai.getModels" => {
            encode(miniapp_api::miniapp_ai_list_models(state, decode(params)?).await?)
        }
        "ai.chat" => {
            let stream_id = string(&params, "streamId")?;
            // Namespace the stream to this instance, so cancellation cannot reach another app.
            params["streamId"] = json!(format!("{}:{}", instance.instance_id, stream_id));
            if let Some(lease) = host
                .shells
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .get_mut(view_id)
            {
                lease
                    .streams
                    .insert(params["streamId"].as_str().unwrap().into());
            }
            miniapp_api::miniapp_ai_chat(app.clone(), state, decode(params)?).await?;
            Ok(json!({"streamId":stream_id}))
        }
        "ai.cancel" => {
            let stream_id = string(&params, "streamId")?;
            params["streamId"] = json!(format!("{}:{}", instance.instance_id, stream_id));
            miniapp_api::miniapp_ai_cancel(state, decode(params)?).await?;
            Ok(Value::Null)
        }
        "agent.ensureSession" => {
            if params.get("appDataWorkspace").is_none() {
                params["appDataWorkspace"] = json!("");
            }
            let result =
                agent::miniapp_agent_ensure_session(state, crate::host::State::from(app.state()), decode(params)?).await?;
            host.sessions.lock().unwrap_or_else(|p| p.into_inner())
                .entry(instance.instance_id.clone()).or_default().insert(result.session_id.clone());
            encode(result)
        }
        "agent.run" => {
            if strict {
                let session_id = string(&params, "sessionId")?;
                if !host
                    .sessions
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .get(&instance.instance_id)
                    .is_some_and(|sessions| sessions.contains(&session_id))
                {
                    return Err("Marketplace MiniApps must call agent.ensureSession first".into());
                }
            }
            let result =
                agent::miniapp_agent_run(state, crate::host::State::from(app.state()), crate::host::State::from(app.state()), decode(params)?).await?;
            host.sessions.lock().unwrap_or_else(|p| p.into_inner())
                .entry(instance.instance_id.clone()).or_default().insert(result.session_id.clone());
            encode(result)
        }
        "agent.cancel" => {
            agent::miniapp_agent_cancel(state, crate::host::State::from(app.state()), decode(params)?).await?;
            Ok(Value::Null)
        }
        "agent.whiteboardSession" => {
            let coordinator = app.state::<Arc<openbitfun_core::agentic::coordination::ConversationCoordinator>>();
            agent::whiteboard_session_action(&state, &coordinator, decode(params)?).await?;
            Ok(Value::Null)
        }
        "agent.turnText" => {
            encode(agent::miniapp_agent_turn_text(state, crate::host::State::from(app.state()), decode(params)?).await?)
        }
        // Reloading a view does not revoke accepted work. Explicit cancellation
        // remains available by the session/turn identity owned by the application.
        "agent.cancelStaleRuns" => Err("This instance survives view reloads. Cancel a specific Agent turn, or stop the instance explicitly in OpenBitFun.".into()),
        "deck.renderPage" => {
            if strict
                && !miniapp
                    .permissions
                    .host
                    .as_ref()
                    .is_some_and(|p| p.deck_render)
            {
                return Err("MiniApp lacks host.deck_render permission".into());
            }
            encode(super::deck_render::render_slide_page(decode(params)?).await?)
        }
        "authorizeLocal" => {
            let action = string(&params, "action")?;
            let permissions = miniapp.permissions.host.as_ref();
            let granted = match action.as_str() {
                "dialog.open" | "dialog.save" | "dialog.message" => {
                    !strict || permissions.is_some_and(|p| p.dialog)
                }
                "clipboard.readText" => !strict || permissions.is_some_and(|p| p.clipboard_read),
                "clipboard.writeText" => !strict || permissions.is_some_and(|p| p.clipboard_write),
                "system.openExternal" => !strict || permissions.is_some_and(|p| p.open_external),
                "system.saveFile" => !strict || permissions.is_some_and(|p| p.dialog),
                "system.revealInFolder" => {
                    !strict || permissions.is_some_and(|p| p.reveal_in_folder)
                }
                "notifications.system" => miniapp
                    .permissions
                    .notifications
                    .as_ref()
                    .is_some_and(|p| p.system),
                "chat.open" | "chat.toggle" | "chat.close" => true,
                "chat.sendMessage" | "chat.claimComposer" => {
                    miniapp.permissions.agent.as_ref().is_some_and(|p| p.enabled)
                        || super::chat::chat_allowed(&miniapp.permissions, strict)
                }
                "chat.focusSession" => {
                    super::chat::chat_allowed(&miniapp.permissions, strict)
                }
                _ => false,
            };
            if action == "chat.focusSession" {
                let session_id = string(&params, "sessionId")?;
                super::chat::require_session(&host, &instance.instance_id, &session_id)?;
            }
            if !granted {
                return Err(format!("MiniApp lacks permission for {action}"));
            }
            if action == "chat.sendMessage" {
                if let Some(files) = params.get("contextFiles").and_then(Value::as_array) {
                    if !files.is_empty() {
                        let written = write_chat_context_files(
                            state.inner(),
                            &instance.app_id,
                            files,
                        )
                        .await?;
                        return Ok(json!({ "contextFiles": written }));
                    }
                }
            }
            Ok(Value::Null)
        }
        "system.revealInFolder" => {
            let is_window = instance
                .primary_view
                .iter()
                .chain(instance.pending_view.iter())
                .any(|view| view.view_id == view_id && view.kind == MiniAppViewKind::Window);
            if !is_window {
                return Err("system.revealInFolder is only available in an independent desktop window".into());
            }
            if strict
                && !miniapp
                    .permissions
                    .host
                    .as_ref()
                    .is_some_and(|p| p.reveal_in_folder)
            {
                return Err("MiniApp lacks permission for system.revealInFolder".into());
            }
            let path = string(&params, "path")?;
            tokio::task::spawn_blocking(move || {
                crate::api::commands::reveal_local_path_in_explorer(
                    std::path::Path::new(&path),
                    &path,
                )
            })
            .await
            .map_err(|e| format!("Failed to reveal in folder: {e}"))??;
            Ok(Value::Null)
        }
        "grantSelectedPath" => {
            let is_window = instance
                .primary_view
                .iter()
                .chain(instance.pending_view.iter())
                .any(|view| view.view_id == view_id && view.kind == MiniAppViewKind::Window);
            if !is_window {
                return Err("grantSelectedPath is only available in an independent desktop window".into());
            }
            miniapp_api::grant_miniapp_path(
                state,
                instance.app_id.clone(),
                string(&params, "path")?,
            )
            .await?;
            Ok(Value::Null)
        }
        _ => Err(format!(
            "MiniApp SDK method is unsupported in an independent window: {method}"
        )),
    };
    result
}

const AGENTIC_EVENTS: &[&str] = &[
    "dialog-turn-started",
    "model-round-started",
    "model-round-completed",
    "text-chunk",
    "tool-event",
    "dialog-turn-completed",
    "dialog-turn-failed",
    "dialog-turn-cancelled",
    "token-usage-updated",
    "subagent-session-linked",
];

/// Subscribes MiniApp SDK event listeners only while at least one MiniApp shell
/// is active, and removes them as soon as the last shell closes. Uses
/// `listen_value` / `listen_prefix_value` so hot-path streaming events never
/// incur JSON serialize+deserialize round-trips.
pub(crate) fn sync_event_subscriptions(app: &HostHandle) {
    let host = app.state::<DesktopMiniApps>();
    let has_shells = !host
        .shells
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .is_empty();
    let mut listeners = host.sdk_listeners.lock().unwrap_or_else(|p| p.into_inner());
    if !has_shells {
        for id in listeners.drain(..) {
            app.unlisten(id);
        }
        return;
    }
    if !listeners.is_empty() {
        return;
    }

    let handle = app.clone();
    listeners.push(
        app.listen_value("miniapp://ai-stream", move |_event, payload| {
            let Some(stream) = payload["streamId"].as_str() else {
                return;
            };
            let host = handle.state::<DesktopMiniApps>();
            for lease in host
                .shells
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .values_mut()
            {
                if lease.streams.contains(stream) {
                    let mut payload = payload.clone();
                    payload["streamId"] =
                        json!(stream.split_once(':').map(|(_, id)| id).unwrap_or(stream));
                    lease.push("ai:stream", payload);
                }
            }
        }),
    );

    let handle = app.clone();
    listeners.push(
        app.listen_prefix_value("agentic://", move |full_event, payload| {
            let Some(event_name) = full_event.strip_prefix("agentic://") else {
                return;
            };
            if !AGENTIC_EVENTS.contains(&event_name) {
                return;
            }
            let Some(session) = payload["sessionId"].as_str() else {
                return;
            };
            let parent = payload["parentSessionId"].as_str();
            let host = handle.state::<DesktopMiniApps>();
            let mut owners = host.sessions.lock().unwrap_or_else(|p| p.into_inner());
            let mut shells = host.shells.lock().unwrap_or_else(|p| p.into_inner());
            let mut enriched: Option<Value> = None;
            for lease in shells.values_mut() {
                let sessions = owners.entry(lease.instance_id.clone()).or_default();
                if sessions.contains(session)
                    || (event_name == "subagent-session-linked"
                        && parent.is_some_and(|parent| sessions.contains(parent)))
                {
                    sessions.insert(session.to_owned());
                    let event_payload = enriched.get_or_insert_with(|| {
                        let mut cloned = payload.clone();
                        cloned["sourceEvent"] = json!(event_name);
                        cloned
                    });
                    lease.push("agent:event", event_payload.clone());
                }
            }
        }),
    );

    for name in [
        "miniapp-updated",
        "miniapp-recompiled",
        "miniapp-rolled-back",
    ] {
        let handle = app.clone();
        listeners.push(app.listen_value(name, move |_event, payload| {
            let Some(app_id) = payload["id"].as_str() else {
                return;
            };
            let host = handle.state::<DesktopMiniApps>();
            let instances = host.instances.snapshot();
            for lease in host
                .shells
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .values_mut()
            {
                if instances.instances.iter().any(|instance| {
                    instance.instance_id == lease.instance_id && instance.app_id == app_id
                }) {
                    lease.push("reload", Value::Null);
                }
            }
        }));
    }

    let handle = app.clone();
    listeners.push(app.listen_prefix_value(
        "miniapp://worker-event:",
        move |full_event, payload| {
            let Some(app_id) = full_event.strip_prefix("miniapp://worker-event:") else {
                return;
            };
            let host = handle.state::<DesktopMiniApps>();
            let instances = host.instances.snapshot();
            for lease in host
                .shells
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .values_mut()
            {
                if instances.instances.iter().any(|instance| {
                    instance.instance_id == lease.instance_id && instance.app_id == app_id
                }) {
                    lease.push(
                        "worker:event",
                        json!({"event": payload["event"], "data": payload["data"]}),
                    );
                }
            }
        },
    ));
}

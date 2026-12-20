//! Shared command router for IM-bot connections (Telegram / Feishu / WeChat).
//!
//! All user-facing menu/command logic lives here.  Platform adapters only
//! handle message I/O and render the platform-agnostic [`HandleResult`] /
//! [`crate::service::remote_connect::bot::menu::MenuView`] returned from
//! [`handle_command`].
//!
//! Public surface kept stable so existing adapters keep compiling:
//!   - Types: `BotChatState`, `BotCommand`, `BotAction`, `BotActionStyle`,
//!     `BotInteractiveRequest`, `BotInteractionHandler`, `BotMessageSender`,
//!     `BotQuestion`, `BotQuestionOption`, `BotDisplayMode`, `BotLanguage`,
//!     `HandleResult`, `ForwardRequest`, `ForwardedTurnResult`, `PendingAction`.
//!   - Functions: `parse_command`, `handle_command`, `welcome_message`,
//!     `complete_im_bot_pairing`, `current_bot_language`,
//!     `execute_forwarded_turn`, `apply_interactive_request`.

use crate::service_agent_runtime::{
    remote_opened_workspace_catalog, remote_workspace_display_name, remote_workspace_metadata,
};
use log::{error, info, warn};
use serde_json::Value;
use std::sync::Arc;

pub use super::locale::{current_bot_language, BotLanguage};
use super::locale::{fmt_count, strings_for, BotStrings};
use super::menu::{MenuItem, MenuView};
pub use openbitfun_services_integrations::remote_connect::bot::{
    parse_command, BotAction, BotActionStyle, BotChatState, BotCommand, BotDisplayMode,
    BotInteractionHandler, BotInteractiveRequest, BotMessageSender, BotQuestion, BotQuestionOption,
    BotTurnMessage, BotTurnMessageSender, BotWorkspaceChoice, BotWorkspaceRef, PendingAction,
    RemoteBotTarget, RemoteDeviceTarget,
};

// ── Constants ──────────────────────────────────────────────────────

/// How many invalid replies are tolerated before pending state is auto-cleared.
const PENDING_INVALID_LIMIT: u8 = 3;

/// A still-blocked host interaction is re-presented this often. It stays below
/// the five-minute menu TTL so the prompt remains answerable.
const INTERACTION_REPRESENT_SECS: u64 = 240;

/// How often a local turn watcher checks for blocked tools and lost events.
const LOCAL_TURN_TICK: std::time::Duration = std::time::Duration::from_secs(2);

/// How often a local watcher reads the persisted turn while the tracker shows
/// neither it nor another running turn, so a settlement whose event was lost
/// is still observed and a turn that will never run ends the watch.
const LOCAL_SETTLE_PROBE: std::time::Duration = std::time::Duration::from_secs(30);

/// After this long the chat is told the turn is still running. The watcher
/// keeps waiting and delivers the result when the turn settles.
const STILL_RUNNING_NOTICE_AFTER: std::time::Duration = std::time::Duration::from_secs(3600);

/// Consecutive failed polls of a remote host before the chat is told it is
/// unreachable.
const REMOTE_OFFLINE_NOTICE_AFTER: u32 = 3;

/// Longest wait between polls of an unreachable remote host.
const REMOTE_POLL_MAX_BACKOFF: std::time::Duration = std::time::Duration::from_secs(30);

// ── Global delegated identity provider (set by desktop layer) ─────

use openbitfun_services_integrations::remote_connect::bot::delegation;
pub use openbitfun_services_integrations::remote_connect::bot::delegation::set_delegated_identity_provider;

// ── Per-chat state ─────────────────────────────────────────────────

pub struct HandleResult {
    pub reply: String,
    pub actions: Vec<BotAction>,
    pub forward_to_session: Option<ForwardRequest>,
    /// Same content as [`MenuView`] — adapters that want to render a richer
    /// view (Telegram inline keyboard, Feishu card, WeChat numbered text)
    /// can read this directly instead of `actions`.
    pub menu: MenuView,
}

pub struct ForwardRequest {
    pub remote_target: Option<RemoteBotTarget>,
    pub session_id: String,
    pub content: String,
    pub agent_type: String,
    pub turn_id: String,
    pub image_contexts: Vec<crate::agentic::image_analysis::ImageContextData>,
}

pub struct ForwardedTurnResult {
    pub completed_remote_tools: Vec<String>,
    pub display_text: String,
    pub full_text: String,
}

// ── BotCommand ─────────────────────────────────────────────────────

pub fn welcome_message(language: BotLanguage) -> &'static str {
    strings_for(language).welcome
}

// ── MenuView -> HandleResult helpers ───────────────────────────────

fn result_from_menu(state: &mut BotChatState, view: MenuView) -> HandleResult {
    let actions: Vec<BotAction> = view.items.iter().cloned().map(BotAction::from).collect();
    state.last_menu_commands = view.numeric_commands();
    HandleResult {
        reply: view.render_text_block(),
        actions,
        forward_to_session: None,
        menu: view,
    }
}

fn result_from_menu_with_forward(
    state: &mut BotChatState,
    view: MenuView,
    forward: Option<ForwardRequest>,
) -> HandleResult {
    let mut r = result_from_menu(state, view);
    r.forward_to_session = forward;
    r
}

// ── Menu builders ──────────────────────────────────────────────────

fn welcome_view(s: &'static BotStrings) -> MenuView {
    MenuView::plain(s.welcome_title)
        .with_body(s.welcome)
        .with_footer(s.welcome_body)
}

fn ready_to_chat_body(state: &BotChatState, s: &'static BotStrings) -> Option<String> {
    // Always show the workspace / assistant name (a human-meaningful
    // identifier) regardless of whether a session is active. We deliberately
    // do NOT surface `current_session_id` — the random UUID tail (e.g.
    // "5cff6a1") is opaque to the user and adds nothing useful. If the
    // user wants to manage sessions they can use /resume which renders
    // proper session names.
    let context_line = if state.display_mode == BotDisplayMode::Pro {
        match state.current_workspace_path() {
            Some(p) => Some(format!(
                "{}: {}",
                s.current_workspace_label,
                short_path_name(p)
            )),
            None => (state.active_remote_device.is_none()).then(|| s.no_workspace.to_string()),
        }
    } else {
        // Assistant mode: prefer the cached assistant display name (set by
        // pairing / switch / resume flows from workspace identity facts). The
        // workspace path's directory name is meaningless here — the actual
        // assistant folder is usually `workspace` or `workspace-<uuid>`,
        // both of which look like noise to the user.
        match &state.current_assistant {
            Some(p) => {
                let label = state
                    .current_assistant_name
                    .as_deref()
                    .filter(|n| !n.trim().is_empty())
                    .map(|n| n.to_string())
                    .unwrap_or_else(|| short_path_name(p));
                Some(format!("{}: {}", s.current_assistant_label, label))
            }
            None => (state.active_remote_device.is_none()).then(|| s.no_assistant.to_string()),
        }
    };

    if let Some(ref dev) = state.active_remote_device {
        let device_line = format!("{}: {}", s.devices_remote_prefix, dev.device_name);
        return Some(match context_line {
            Some(ctx) => format!("{device_line} · {ctx}"),
            None => device_line,
        });
    }
    context_line
}

/// Refresh the selected assistant label from current identity facts, including
/// states that already cached an obsolete directory name. Peer control must
/// never resolve a peer path against this host's workspace service.
async fn refresh_assistant_name(state: &mut BotChatState) {
    use crate::service::workspace::get_global_workspace_service;
    if state.active_remote_device.is_some() || state.assistant_workspace_ref().is_none() {
        return;
    }
    let Some(service) = get_global_workspace_service() else {
        return;
    };
    refresh_assistant_name_from_workspaces(state, &service.get_assistant_workspaces().await);
}

fn refresh_assistant_name_from_workspaces(
    state: &mut BotChatState,
    workspaces: &[crate::service::workspace::WorkspaceInfo],
) {
    let Some(reference) = state.assistant_workspace_ref() else {
        return;
    };
    // Upgrade-only ingress. Explicit IDs never fall back to a legacy path.
    match crate::service::workspace::legacy_compat::resolve_legacy_workspace_reference(
        workspaces,
        reference.workspace_id.as_deref(),
        &reference.path,
        None,
        None,
    ) {
        Ok(Some(workspace)) => {
            state.current_assistant_id = Some(workspace.id.clone());
            state.current_assistant = Some(workspace.root_path.to_string_lossy().into_owned());
            state.current_assistant_name =
                Some(remote_workspace_display_name(&workspace).to_string());
        }
        Ok(None) => {}
        Err(error) => log::warn!("Failed to upgrade bot assistant workspace identity: {error}"),
    }
}

fn short_path_name(path: &str) -> String {
    std::path::Path::new(path)
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| path.to_string())
}

/// Keep reply numbers stable between the main menu and help.
fn navigation_items(mode: BotDisplayMode, s: &BotStrings, last_item: MenuItem) -> Vec<MenuItem> {
    let (new_session, switch_context, switch_mode) = match mode {
        BotDisplayMode::Pro => (
            MenuItem::primary(s.item_new_code_session, "/new_code_session"),
            s.item_switch_workspace,
            MenuItem::default(s.item_switch_to_assistant, "/assistant"),
        ),
        BotDisplayMode::Assistant => (
            MenuItem::primary(s.item_new_session, "/new"),
            s.item_switch_assistant,
            MenuItem::default(s.item_switch_to_expert, "/expert"),
        ),
    };
    vec![
        new_session,
        MenuItem::default(s.item_resume_session, "/resume"),
        MenuItem::default(switch_context, "/switch"),
        MenuItem::default(s.item_switch_model, "/model"),
        MenuItem::default(s.item_devices, "/devices"),
        switch_mode,
        last_item,
    ]
}

fn main_menu_view(state: &BotChatState, s: &'static BotStrings) -> MenuView {
    let title = if state.display_mode == BotDisplayMode::Pro {
        s.main_title_expert
    } else {
        s.main_title_assistant
    };
    let items = navigation_items(
        state.display_mode,
        s,
        MenuItem::default(s.item_help, "/help"),
    );
    let mut view = MenuView::plain(title).with_items(items);
    view.body = ready_to_chat_body(state, s);
    view
}

fn need_session_view(state: &BotChatState, s: &'static BotStrings) -> MenuView {
    let mut items = Vec::new();
    if state.display_mode == BotDisplayMode::Pro {
        items.push(MenuItem::primary(
            s.item_new_code_session,
            "/new_code_session",
        ));
    } else {
        items.push(MenuItem::primary(s.item_new_session, "/new"));
    }
    items.push(MenuItem::default(s.item_resume_session, "/resume"));
    items.push(MenuItem::default(s.item_back, "/menu"));
    MenuView::plain(s.need_session_title).with_items(items)
}

fn confirm_mode_switch_view(target_mode: BotDisplayMode, s: &'static BotStrings) -> MenuView {
    let target_label = if target_mode == BotDisplayMode::Pro {
        s.mode_expert
    } else {
        s.mode_assistant
    };
    let body = format!(
        "{} → {}\n\n1. {}",
        s.mode_confirm_switch_prefix, target_label, s.item_confirm_switch
    );
    MenuView::plain(s.switch_mode_title)
        .with_numbered_body(body)
        .with_items(vec![
            MenuItem::primary(s.item_confirm_switch, "1"),
            MenuItem::default(s.item_back, "/menu"),
        ])
        .with_footer(s.pending_back_hint)
}

// ── Model switching ────────────────────────────────────────────────

fn model_selection_view(
    current_model_id: &Option<String>,
    options: &[(String, String)],
    s: &'static BotStrings,
) -> MenuView {
    let mut items = Vec::new();
    let mut body = String::new();

    // An empty or absent selection follows the primary model.
    let current = current_model_id
        .as_deref()
        .filter(|m| !m.is_empty())
        .unwrap_or("primary");
    for (i, (model_id, label)) in options.iter().enumerate() {
        let marker = if current == model_id.as_str() {
            s.current_marker
        } else {
            ""
        };
        body.push_str(&format!("{}. {}{}\n", i + 1, label, marker));
        items.push(MenuItem::default(
            truncate_label(label, 24),
            (i + 1).to_string(),
        ));
    }

    items.push(MenuItem::default(s.item_back, "/menu"));
    MenuView::plain(s.switch_model_title)
        .with_numbered_body(body.trim_end().to_string())
        .with_items(items)
        .with_footer(s.footer_reply_model)
}

fn model_display_name(
    model: &crate::service::remote_connect::remote_server::RemoteModelConfig,
) -> String {
    format!("{} · {}", model.model_name, model.name)
}

/// Labels a `primary`/`fast` alias with the configured model it resolves to,
/// so a chat user sees which model the alias actually runs.
fn model_alias_label(
    alias: &str,
    target: Option<&crate::service::remote_connect::remote_server::RemoteModelConfig>,
    s: &'static BotStrings,
) -> String {
    let model = target
        .map(model_display_name)
        .unwrap_or_else(|| s.switch_model_not_configured.to_string());
    s.switch_model_alias_template
        .replace("{alias}", alias)
        .replace("{model}", &model)
}

/// Menu entries for a catalog: the primary alias, the fast alias when it is
/// configured, then every enabled model.
fn model_selection_options(
    catalog: &crate::service::remote_connect::remote_server::RemoteModelCatalog,
    s: &'static BotStrings,
) -> Vec<(String, String)> {
    let resolve = |id: &Option<String>| {
        id.as_deref()
            .filter(|id| !id.is_empty())
            .and_then(|id| catalog.models.iter().find(|m| m.id == id))
    };
    let mut options = vec![(
        "primary".to_string(),
        model_alias_label(
            s.switch_model_primary,
            resolve(&catalog.default_models.primary),
            s,
        ),
    )];
    if let Some(fast) = resolve(&catalog.default_models.fast) {
        options.push((
            "fast".to_string(),
            model_alias_label(s.switch_model_fast, Some(fast), s),
        ));
    }
    options.extend(
        catalog
            .models
            .iter()
            .filter(|m| m.enabled)
            .map(|m| (m.id.clone(), model_display_name(m))),
    );
    options
}

/// Merge account-wide `FleetModels` into the target device's local model
/// options so a bot running on a device with few or zero local models can
/// select models hosted on any online device in the account (`fleet:<device>/<model>`).
fn merge_fleet_model_options(
    catalog: Option<&crate::service::remote_connect::remote_server::RemoteModelCatalog>,
    fleet_models: Option<&openbitfun_product_domains::fleet::FleetModels>,
    s: &'static BotStrings,
) -> (Vec<(String, String)>, bool) {
    let mut options = match catalog {
        Some(cat) if cat.models.iter().any(|m| m.enabled) => model_selection_options(cat, s),
        _ => Vec::new(),
    };
    let mut has_concrete = catalog.is_some_and(|cat| cat.models.iter().any(|m| m.enabled));
    let mut seen: std::collections::BTreeSet<String> =
        options.iter().map(|(id, _)| id.clone()).collect();

    if let Some(fleet) = fleet_models {
        for device in &fleet.devices {
            if !device.online {
                continue;
            }
            for choice in &device.models {
                if !choice.selectable || choice.model_ref.trim().is_empty() {
                    continue;
                }
                if !seen.insert(choice.model_ref.clone()) {
                    continue;
                }
                let lbl = choice.model.model_label();
                let base = if lbl.detail.is_empty() {
                    lbl.label
                } else {
                    format!("{} · {}", lbl.label, lbl.detail)
                };
                let display = if device.is_this_device || device.name.trim().is_empty() {
                    base
                } else {
                    format!("{base} ({})", device.name.trim())
                };
                options.push((choice.model_ref.clone(), display));
                has_concrete = true;
            }
        }
    }

    (options, has_concrete)
}

async fn start_switch_model(state: &mut BotChatState, s: &'static BotStrings) -> HandleResult {
    use crate::service_agent_runtime::CoreServiceAgentRuntime;
    let session_id = match state.current_session_id.clone() {
        Some(id) => id,
        None => {
            return result_from_menu(
                state,
                MenuView::plain(s.switch_model_no_session)
                    .with_items(vec![MenuItem::default(s.item_back, "/menu")]),
            );
        }
    };

    // A bot menu reads the configured models and the session selection only: the
    // models.dev bodies belong to the host's own settings surface, and a chat
    // controller never offers provider or reasoning-catalog editing.
    // The session lives on the routed device, so its catalog and selection
    // are read there; this host's session store does not know the session.
    let target_device_id = state
        .active_remote_device
        .as_ref()
        .map(|dev| dev.device_id.as_str());
    let catalog = if state.active_remote_device.is_some() {
        load_remote_device_model_catalog(state, &session_id).await
    } else {
        CoreServiceAgentRuntime::load_remote_model_catalog(Some(&session_id)).await
    };
    let fleet_models = match super::bot_fleet_port() {
        Some(port) => port.models(target_device_id).await,
        None => None,
    };

    let (catalog_opt, catalog_err) = match catalog {
        Ok(c) => (Some(c), None),
        Err(e) => (None, Some(e)),
    };

    let (options, has_concrete) =
        merge_fleet_model_options(catalog_opt.as_ref(), fleet_models.as_ref(), s);

    if !has_concrete {
        if let Some(err) = catalog_err {
            return result_from_menu(
                state,
                MenuView::plain(format!("{}{err}", s.switch_model_failed_prefix))
                    .with_items(vec![MenuItem::default(s.item_back, "/menu")]),
            );
        }
        return result_from_menu(
            state,
            MenuView::plain(s.switch_model_no_models)
                .with_items(vec![MenuItem::default(s.item_back, "/menu")]),
        );
    }

    let current_model_id = catalog_opt.and_then(|c| c.session_model_id);
    let view = model_selection_view(&current_model_id, &options, s);
    state.set_pending(PendingAction::SelectModel {
        options,
        current_model_id,
    });
    result_from_menu(state, view)
}

async fn load_remote_device_model_catalog(
    state: &BotChatState,
    session_id: &str,
) -> Result<crate::service::remote_connect::remote_server::RemoteModelCatalog, String> {
    use crate::service::remote_connect::remote_server::RemoteResponse;
    let command = serde_json::json!({ "cmd": "get_model_catalog", "session_id": session_id });
    match exec_remote_command(state, &command).await? {
        RemoteResponse::ModelCatalog { catalog } => Ok(catalog),
        _ => Err("Unexpected remote model catalog response".to_string()),
    }
}

fn model_applied_result(
    state: &mut BotChatState,
    model_name: &str,
    s: &'static BotStrings,
) -> HandleResult {
    let body = format!("{}{}", s.switch_model_applied_prefix, model_name);
    let view = main_menu_view(state, s).with_body(body);
    result_from_menu(state, view)
}

fn model_failed_result(
    state: &mut BotChatState,
    error: impl std::fmt::Display,
    s: &'static BotStrings,
) -> HandleResult {
    result_from_menu(
        state,
        MenuView::plain(format!("{}{error}", s.switch_model_failed_prefix))
            .with_items(vec![MenuItem::default(s.item_back, "/menu")]),
    )
}

async fn select_model(
    state: &mut BotChatState,
    model_id: &str,
    model_name: &str,
    s: &'static BotStrings,
) -> HandleResult {
    use crate::service::remote_connect::remote_server::RemoteResponse;
    use crate::service_agent_runtime::CoreServiceAgentRuntime;
    let session_id = match state.current_session_id.clone() {
        Some(id) => id,
        None => {
            return result_from_menu(state, MenuView::plain(s.switch_model_no_session));
        }
    };

    if state.active_remote_device.is_some() {
        // `reasoning_preset` is omitted on purpose: an explicit null clears
        // the session's preset, while the local path leaves it unchanged.
        let command = serde_json::json!({
            "cmd": "set_session_model",
            "session_id": session_id,
            "model_id": model_id,
        });
        return match exec_remote_command(state, &command).await {
            Ok(RemoteResponse::SessionModelUpdated { .. }) => {
                model_applied_result(state, model_name, s)
            }
            Ok(_) => model_failed_result(state, "Unexpected remote model update response", s),
            Err(error) => model_failed_result(state, error, s),
        };
    }

    let coordinator = match crate::agentic::coordination::get_global_coordinator() {
        Some(c) => c,
        None => {
            return result_from_menu(
                state,
                MenuView::plain(format!(
                    "{}{}",
                    s.switch_model_failed_prefix, s.session_system_unavailable,
                )),
            );
        }
    };
    let runtime = match CoreServiceAgentRuntime::agent_runtime(coordinator.clone()) {
        Ok(runtime) => runtime,
        Err(error) => {
            return result_from_menu(
                state,
                MenuView::plain(format!("{}{error}", s.switch_model_failed_prefix,)),
            );
        }
    };

    match CoreServiceAgentRuntime::update_remote_session_model(
        coordinator.as_ref(),
        &runtime,
        &session_id,
        model_id,
        None,
    )
    .await
    {
        Ok(_) => model_applied_result(state, model_name, s),
        Err(e) => model_failed_result(state, e, s),
    }
}

// ── Public entry points ────────────────────────────────────────────

async fn open_bot_workspace(
    workspace_service: &crate::service::workspace::WorkspaceService,
    workspace_id: &str,
) -> Result<crate::service::workspace::WorkspaceInfo, String> {
    let coordinator = crate::agentic::coordination::get_global_coordinator()
        .ok_or_else(|| "Conversation coordinator not initialized".to_string())?;
    coordinator
        .select_workspace_with_runtime_ownership(workspace_service, workspace_id)
        .await
        .map_err(|error| error.to_string())
}

/// IM pairing bootstrap: assistant mode + default assistant workspace + new
/// Claw session.  Mutates `state.display_mode/current_assistant/
/// current_session_id` on success.
pub async fn bootstrap_im_chat_after_pairing(state: &mut BotChatState) -> String {
    use crate::service::workspace::get_global_workspace_service;

    state.display_mode = BotDisplayMode::Assistant;
    let language = current_bot_language().await;
    let s = strings_for(language);

    let ws_service = match get_global_workspace_service() {
        Some(s) => s,
        None => return s.bootstrap_workspace_unavailable.to_string(),
    };

    let mut assistants = ws_service.get_assistant_workspaces().await;
    if assistants.is_empty() {
        match ws_service.create_assistant_workspace(None).await {
            Ok(w) => assistants.push(w),
            Err(e) => return format!("{}{e}", s.assistant_create_failed_prefix),
        }
    }

    let picked = ws_service
        .get_primary_assistant_workspace()
        .await
        .or_else(|| assistants.first().cloned());

    let Some(ws_info) = picked else {
        return s.bootstrap_workspace_unavailable.to_string();
    };

    if let Err(e) = open_bot_workspace(ws_service.as_ref(), &ws_info.id).await {
        return format!("{}{e}", s.workspace_open_failed_prefix);
    }

    state.current_assistant_id = Some(ws_info.id.clone());
    state.current_assistant = Some(ws_info.root_path.to_string_lossy().to_string());
    state.current_assistant_name = Some(remote_workspace_display_name(&ws_info).to_string());
    state.current_session_id = None;

    let create_res = create_session(state, "Claw").await;
    if state.current_session_id.is_none() {
        let detail = create_res.reply.lines().next().unwrap_or("").to_string();
        return format!("{}{detail}", s.bootstrap_session_failed_prefix);
    }

    s.bootstrap_ready.to_string()
}

/// Mark chat paired, run assistant/session bootstrap, return main menu.
pub async fn complete_im_bot_pairing(state: &mut BotChatState) -> HandleResult {
    if let Err(error) = super::super::device::require_remote_control() {
        return result_from_menu(state, MenuView::plain(error.to_string()));
    }
    state.paired = true;
    let language = current_bot_language().await;
    let s = strings_for(language);

    // If the desktop is logged into an account, inject the delegated
    // identity + relay_url so the bot can use /devices and remote RPC.
    if state.relay_url.is_none() || !state.has_delegated_identity() {
        if let Some((relay_url, account)) = delegation::issue().await {
            state.relay_url = Some(relay_url);
            state.delegated_account = Some(account);
            info!("Bot inherited account identity for multi-device control");
        }
    }

    let note = bootstrap_im_chat_after_pairing(state).await;

    let mut view = main_menu_view(state, s);
    let combined_body = match view.body.take() {
        Some(b) => format!("{}\n\n{}\n\n{}", s.paired_success, note, b),
        None => format!("{}\n\n{}", s.paired_success, note),
    };
    view = view.with_body(combined_body);
    result_from_menu(state, view)
}

/// Public adapter helper: install an interactive request received from the
/// session executor onto the chat state and refresh its TTL.
fn interaction_tool(action: &PendingAction) -> Option<&str> {
    match action {
        PendingAction::AskUserQuestion { tool_id, .. }
        | PendingAction::ConfirmRemoteTool { tool_id, .. } => Some(tool_id),
        _ => None,
    }
}

fn same_interaction(
    a: &PendingAction,
    a_target: Option<&RemoteBotTarget>,
    b: &PendingAction,
    b_target: Option<&RemoteBotTarget>,
) -> bool {
    interaction_tool(a) == interaction_tool(b)
        && a_target.map(|t| (&t.device_id, &t.session_id))
            == b_target.map(|t| (&t.device_id, &t.session_id))
}

pub fn apply_interactive_request(state: &mut BotChatState, req: &BotInteractiveRequest) -> bool {
    // An expired menu is discarded, but an expired host interaction is still
    // blocking its turn and keeps its place (and its queue).
    if state.pending_expired()
        && !state
            .pending_action
            .as_ref()
            .is_some_and(|action| interaction_tool(action).is_some())
    {
        state.clear_pending();
    }
    if let Some(current) = state
        .pending_action
        .as_ref()
        .filter(|action| interaction_tool(action).is_some())
    {
        if same_interaction(
            current,
            state.pending_remote_target.as_ref(),
            &req.pending_action,
            req.remote_target.as_ref(),
        ) {
            if state.pending_presentation_failed {
                // The user never saw the earlier prompt: install and send
                // this presentation so its buttons match the state.
                state.set_pending(req.pending_action.clone());
                state.pending_presentation_failed = false;
                state.last_menu_commands =
                    req.menu.items.iter().map(|i| i.command.clone()).collect();
                return true;
            }
            // Keep a remotely blocked interaction answerable while preserving
            // its partially collected answers and original button token.
            state.set_pending(current.clone());
            return false;
        }
        if !state.pending_interactions.iter().any(|queued| {
            same_interaction(
                &queued.pending_action,
                queued.remote_target.as_ref(),
                &req.pending_action,
                req.remote_target.as_ref(),
            )
        }) {
            state.pending_interactions.push_back(req.clone());
        }
        return false;
    }
    state.set_pending(req.pending_action.clone());
    state.pending_remote_target = req.remote_target.clone();
    state.pending_presentation_failed = false;
    state.last_menu_commands = req.menu.items.iter().map(|i| i.command.clone()).collect();
    true
}

/// Record that the chat never received `req` although it is the current
/// interaction, so its next re-presentation sends it again.
pub fn mark_interaction_undelivered(state: &mut BotChatState, req: &BotInteractiveRequest) {
    if state.pending_action.as_ref().is_some_and(|current| {
        same_interaction(
            current,
            state.pending_remote_target.as_ref(),
            &req.pending_action,
            req.remote_target.as_ref(),
        )
    }) {
        state.pending_presentation_failed = true;
    }
}

/// Return the next still-pending prompt for the adapter to install and display.
/// `target` is the turn's device, or `None` for a turn that ran on this host.
pub(super) fn retire_completed_remote_tools(
    state: &mut BotChatState,
    target: Option<&RemoteBotTarget>,
    tool_ids: &[String],
) -> Option<BotInteractiveRequest> {
    let completed = |action: &PendingAction, origin: Option<&RemoteBotTarget>| {
        let same_origin = match (origin, target) {
            (Some(origin), Some(target)) => {
                origin.device_id == target.device_id && origin.session_id == target.session_id
            }
            (None, None) => true,
            _ => false,
        };
        same_origin
            && interaction_tool(action).is_some_and(|id| tool_ids.iter().any(|tool| tool == id))
    };
    state
        .pending_interactions
        .retain(|request| !completed(&request.pending_action, request.remote_target.as_ref()));
    if state
        .pending_action
        .as_ref()
        .is_some_and(|action| completed(action, state.pending_remote_target.as_ref()))
    {
        let mut queued = std::mem::take(&mut state.pending_interactions);
        state.clear_pending();
        state.last_menu_commands.clear();
        let next = queued.pop_front();
        state.pending_interactions = queued;
        next
    } else {
        None
    }
}

fn finish_bot_interaction(state: &mut BotChatState, s: &'static BotStrings) -> HandleResult {
    advance_bot_interaction(state, s.answers_submitted.to_string())
}

/// Retire the current interaction and present the next queued one, led by
/// `notice`. A queued prompt was never sent to the chat when it was queued, so
/// it is rendered here instead of being installed silently.
fn advance_bot_interaction(state: &mut BotChatState, notice: String) -> HandleResult {
    let mut queued = std::mem::take(&mut state.pending_interactions);
    state.clear_pending();
    if let Some(next) = queued.pop_front() {
        apply_interactive_request(state, &next);
        state.pending_interactions = queued;
        let mut view = next.menu;
        view.body = Some(format!("{notice}\n\n{}", view.body.unwrap_or_default()));
        result_from_menu(state, view)
    } else {
        result_from_menu(state, MenuView::plain(notice))
    }
}

// ── Dispatch ───────────────────────────────────────────────────────

pub async fn handle_command(
    state: &mut BotChatState,
    cmd: BotCommand,
    images: Vec<super::super::remote_server::ImageAttachment>,
) -> HandleResult {
    if let Err(error) = super::super::device::require_remote_control() {
        return result_from_menu(state, MenuView::plain(error.to_string()));
    }
    if state.active_remote_device.is_none()
        && !state.account_remote_context
        && state.current_workspace.as_ref().is_some_and(|workspace| {
            workspace.remote_ssh_host.as_deref().map(str::trim) == Some("localhost")
                && workspace
                    .remote_connection_id
                    .as_deref()
                    .is_none_or(|id| id.trim().is_empty())
        })
    {
        if let Some(service) = crate::service::workspace::get_global_workspace_service() {
            repair_local_bot_workspace_state(state, &service.list_workspace_infos().await);
        }
    }

    let image_contexts: Vec<crate::agentic::image_analysis::ImageContextData> =
        super::super::remote_server::images_to_contexts(if images.is_empty() {
            None
        } else {
            Some(&images)
        });
    dispatch(state, cmd, image_contexts).await
}

async fn dispatch(
    state: &mut BotChatState,
    cmd: BotCommand,
    image_contexts: Vec<crate::agentic::image_analysis::ImageContextData>,
) -> HandleResult {
    let language = current_bot_language().await;
    let s = strings_for(language);

    // Auto-expire pending actions before any branch. A host interaction
    // (question or approval) is owned by its blocked turn, not by the menu
    // TTL: the turn watcher retires it when the turn settles, so keep it
    // answerable instead of discarding a question the host still waits on.
    if state.pending_expired() {
        if let Some(current) = state
            .pending_action
            .clone()
            .filter(|action| interaction_tool(action).is_some())
        {
            let invalid_count = state.pending_invalid_count;
            state.set_pending(current);
            state.pending_invalid_count = invalid_count;
        } else {
            state.clear_pending();
            // Only intercept an ambiguous bare numeric reply after a menu
            // picker expired; an explicit command or natural chat message
            // should proceed immediately instead of being discarded.
            if matches!(cmd, BotCommand::NumberSelection(_)) {
                let mut view = main_menu_view(state, s);
                view = view.with_body(s.pending_expired);
                return result_from_menu(state, view);
            }
        }
    }

    // Universal escape hatches: /menu and /start always return the main menu
    // and clear any pending action.
    if matches!(cmd, BotCommand::Menu) {
        state.clear_pending();
        return menu_or_welcome(state, s);
    }

    // Pairing-code submitted after pairing already completed → just nudge.
    if let BotCommand::PairingCode(_) = &cmd {
        if state.paired {
            let view = MenuView::plain(s.main_title_assistant)
                .with_body(s.paired_success)
                .with_items(main_menu_view(state, s).items);
            return result_from_menu(state, view);
        }
        // Not paired path is handled by the platform wait_for_pairing loop.
    }

    if !state.paired {
        return result_from_menu(state, welcome_view(s));
    }

    // Refresh both legacy missing labels and cached names after identity edits.
    refresh_assistant_name(state).await;

    // Handle /stop as task cancellation when an active session exists.
    if let BotCommand::CancelTask(turn_id) = &cmd {
        return handle_cancel_task(state, turn_id.as_deref(), s).await;
    }

    // Numeric replies: when there is a pending action, route to it.  When
    // there isn't, treat the number as an index into `last_menu_commands`.
    if let BotCommand::NumberSelection(n) = cmd {
        return handle_number(state, n, s).await;
    }

    // Any explicit navigation command replaces a non-blocking menu picker so
    // an early return (e.g. "no active session" in /model) never leaves an
    // earlier picker active to hijack the next numeric reply. Blocking host
    // interactions (questions / tool approvals) remain intact until answered.
    if !matches!(cmd, BotCommand::ChatMessage(_))
        && state
            .pending_action
            .as_ref()
            .is_some_and(|action| interaction_tool(action).is_none())
    {
        state.clear_pending();
    }

    match cmd {
        BotCommand::Help => {
            let items = navigation_items(
                state.display_mode,
                s,
                MenuItem::default(s.item_back, "/menu"),
            );
            result_from_menu(
                state,
                MenuView::plain(s.item_help)
                    .with_body(s.help_body)
                    .with_items(items),
            )
        }
        BotCommand::Settings => menu_or_welcome(state, s),
        BotCommand::SwitchMode(target) => switch_mode(state, target, s).await,
        BotCommand::SetVerbose(on) => set_verbose(state, on, s).await,
        BotCommand::SwitchContext => start_switch(state, s).await,
        BotCommand::NewSession => new_session_for_mode(state, s).await,
        BotCommand::NewCodeSession => guarded_new(state, "Standard", s).await,
        BotCommand::NewClawSession => guarded_new(state, "Claw", s).await,
        BotCommand::ResumeSession => start_resume(state, 0, s).await,
        BotCommand::SwitchModel => start_switch_model(state, s).await,
        BotCommand::ChatMessage(msg) => handle_chat(state, &msg, image_contexts, s).await,
        BotCommand::Menu
        | BotCommand::CancelTask(_)
        | BotCommand::NumberSelection(_)
        | BotCommand::PairingCode(_) => menu_or_welcome(state, s), // already handled
        BotCommand::ListDevices => list_devices(state, s).await,
    }
}

// ── Multi-device control ──────────────────────────────────────────
//
// In OpenBitFun 2.0, `/devices` and `/model` read live Fleet Link state via
// `BotFleetPort` (no legacy relay token required). When no Fleet port is
// installed (older harnesses / unit tests), `/devices` falls back to the
// delegated account directory path.

fn devices_unavailable_view(s: &'static BotStrings) -> MenuView {
    MenuView::plain(s.devices_title)
        .with_body(s.devices_account_required)
        .with_items(vec![MenuItem::default(s.item_back, "/menu")])
}

fn format_fleet_route(
    route: Option<&openbitfun_product_domains::fleet::FleetDeviceRoute>,
    s: &'static BotStrings,
) -> Option<String> {
    use openbitfun_product_domains::fleet::FleetRouteKind;
    let route = route?;
    let kind = match route.kind {
        FleetRouteKind::DirectLan => s.devices_route_lan,
        FleetRouteKind::DirectIpv4 | FleetRouteKind::DirectIpv6 => s.devices_route_p2p,
        FleetRouteKind::RelayedPeer | FleetRouteKind::RelayedServer => s.devices_route_relay,
        FleetRouteKind::Local | FleetRouteKind::Unknown => return None,
    };
    Some(match route.latency_ms {
        Some(ms) => format!("{kind} {ms}ms"),
        None => kind.to_string(),
    })
}

/// Build the selectable device list from the live 2.0 `FleetNavigator`: local
/// runtime host first, then every other online runtime device (excluding the
/// cloud control-plane node) annotated with its Link route and latency.
fn fleet_device_menu_options(
    local_device_id: Option<&str>,
    navigator: &openbitfun_product_domains::fleet::FleetNavigator,
    s: &'static BotStrings,
) -> Vec<(String, String)> {
    use openbitfun_product_domains::fleet::{FleetDeviceState, FleetHostKind};
    let mut local_label = s.devices_local.to_string();
    let mut remote = Vec::new();
    for device in &navigator.devices {
        if device.host_kind == FleetHostKind::Cloud {
            continue;
        }
        let is_local =
            device.is_client_device || local_device_id == Some(device.device_id.as_str());
        let name = device.name.trim();
        let display_name = if name.is_empty() {
            device.device_id.as_str()
        } else {
            name
        };
        if is_local {
            local_label = format!("{} ({display_name})", s.devices_local);
        } else if device.state == FleetDeviceState::Online {
            let label = match format_fleet_route(device.route.as_ref(), s) {
                Some(route) => format!("{display_name} · {route}"),
                None => display_name.to_string(),
            };
            remote.push((device.device_id.clone(), label));
        }
    }
    let mut options = vec![("local".to_string(), local_label)];
    options.extend(remote);
    options
}

async fn list_devices(state: &mut BotChatState, s: &'static BotStrings) -> HandleResult {
    let local_device_id = crate::service::remote_connect::DeviceIdentity::from_current_machine()
        .map(|identity| identity.device_id)
        .map_err(|e| warn!("Bot list_devices could not resolve the local device id: {e}"))
        .ok();

    // Prefer live OpenBitFun 2.0 Fleet Link presence when available.
    if let Some(port) = super::bot_fleet_port() {
        if let Some(navigator) = port.navigator().await {
            let effective_local = navigator
                .devices
                .iter()
                .find(|d| d.is_client_device)
                .map(|d| d.device_id.as_str())
                .or(local_device_id.as_deref());
            if let (Some(local_id), Some(active)) =
                (effective_local, state.active_remote_device.as_ref())
            {
                if active.device_id == local_id {
                    info!("Bot active device is this host; switching back to the local target");
                    state.select_local_device();
                }
            }
            let options = fleet_device_menu_options(effective_local, &navigator, s);
            let view = device_selection_view(state, &options, s);
            state.set_pending(PendingAction::SelectDevice { options });
            return result_from_menu(state, view);
        }
    }

    if !state.has_delegated_identity() || state.relay_url.is_none() {
        if let Some((relay, account)) = delegation::issue().await {
            state.relay_url = Some(relay);
            state.delegated_account = Some(account);
        }
    }
    let Some(relay_url) = state.relay_url.clone() else {
        return result_from_menu(state, devices_unavailable_view(s));
    };
    let Some(session) = state.delegated_account.as_ref() else {
        return result_from_menu(state, devices_unavailable_view(s));
    };

    let devices = match session.list_devices(&relay_url).await {
        Ok(d) => d,
        Err(e) => {
            error!("Bot list_devices failed: {e}");
            return result_from_menu(
                state,
                MenuView::plain(format!("{}{e}", s.devices_list_failed_prefix))
                    .with_items(vec![MenuItem::default(s.item_back, "/menu")]),
            );
        }
    };

    if let (Some(local_id), Some(active)) = (
        local_device_id.as_deref(),
        state.active_remote_device.as_ref(),
    ) {
        if active.device_id == local_id {
            info!("Bot active device is this host; switching back to the local target");
            state.select_local_device();
        }
    }
    let options = device_menu_options(local_device_id.as_deref(), devices, s);

    let view = device_selection_view(state, &options, s);
    state.set_pending(PendingAction::SelectDevice { options });
    result_from_menu(state, view)
}

/// Build the selectable device list: the local host first, then every other
/// online account device. The relay entry for this host is folded into the
/// local entry so the same machine is never offered twice.
fn device_menu_options(
    local_device_id: Option<&str>,
    devices: Vec<crate::service::remote_connect::account::DeviceInfo>,
    s: &'static BotStrings,
) -> Vec<(String, String)> {
    let mut local_label = s.devices_local.to_string();
    let mut remote = Vec::new();
    for d in devices {
        if local_device_id == Some(d.device_id.as_str()) {
            let name = d
                .device_alias
                .as_deref()
                .map(str::trim)
                .filter(|alias| !alias.is_empty())
                .unwrap_or(d.device_name.as_str());
            if !name.trim().is_empty() {
                local_label = format!("{} ({})", s.devices_local, name.trim());
            }
        } else if d.online {
            remote.push((d.device_id, d.device_name));
        }
    }
    let mut options = vec![("local".to_string(), local_label)];
    options.extend(remote);
    options
}

fn device_selection_view(
    state: &BotChatState,
    options: &[(String, String)],
    s: &'static BotStrings,
) -> MenuView {
    let mut body = String::new();
    let mut items = Vec::new();
    for (i, (device_id, device_name)) in options.iter().enumerate() {
        let is_current = if device_id == "local" {
            state.active_remote_device.is_none()
        } else {
            state
                .active_remote_device
                .as_ref()
                .is_some_and(|active| active.device_id == *device_id)
        };
        let marker = if is_current { s.current_marker } else { "" };
        body.push_str(&format!("{}. {}{}\n", i + 1, device_name, marker));
        items.push(MenuItem::default(
            truncate_label(device_name, 24),
            (i + 1).to_string(),
        ));
    }
    items.push(MenuItem::default(s.item_back, "/menu"));

    MenuView::plain(s.devices_title)
        .with_numbered_body(body.trim_end().to_string())
        .with_items(items)
        .with_footer(s.devices_pick_to_switch)
}

// ── Remote device RPC helpers ────────────────────────────────────

/// Execute a RemoteCommand on the active remote device and return the reply
/// JSON string. Caller must check `state.active_remote_device.is_some()` first.
///
/// The device answers over OBP on OpenBitFun Link (`obp_remote_command`
/// through the `mesh_route` port, like the bot's turn lane in
/// `RemoteBotTarget`). A device that is not on Link gets an explicit
/// `device_not_on_link` error; 2.0 has no relay fallback.
async fn exec_remote_rpc(state: &BotChatState, command_json: &str) -> Result<String, String> {
    use crate::service::remote_connect::mesh_route::{
        call_mesh, mesh_route, CAPABILITY_REMOTE_COMMAND_V1, OBP_REMOTE_COMMAND,
    };
    let device = state
        .active_remote_device
        .as_ref()
        .ok_or("no active remote device")?;
    let command: Value = serde_json::from_str(command_json)
        .map_err(|error| format!("invalid remote command: {error}"))?;
    call_mesh(
        mesh_route(),
        &device.device_id,
        CAPABILITY_REMOTE_COMMAND_V1,
        OBP_REMOTE_COMMAND,
        serde_json::json!({ "command": command }),
    )
    .await
    .map(|value| value.to_string())
}

/// Run one `RemoteCommand` (as wire JSON) on the active remote device and
/// decode the typed reply. An `error` reply becomes `Err`, so a caller never
/// mistakes a remote failure for an empty result or falls back to this host.
async fn exec_remote_command(
    state: &BotChatState,
    command: &Value,
) -> Result<crate::service::remote_connect::remote_server::RemoteResponse, String> {
    let raw = exec_remote_rpc(state, &command.to_string()).await?;
    parse_remote_response(&raw)
}

fn parse_remote_response(
    raw: &str,
) -> Result<crate::service::remote_connect::remote_server::RemoteResponse, String> {
    use crate::service::remote_connect::remote_server::RemoteResponse;
    match serde_json::from_str::<RemoteResponse>(raw) {
        Ok(RemoteResponse::Error { message }) => Err(message),
        Ok(response) => Ok(response),
        Err(error) => Err(format!("Unexpected remote device response: {error}")),
    }
}

fn menu_or_welcome(state: &mut BotChatState, s: &'static BotStrings) -> HandleResult {
    if state.paired {
        result_from_menu(state, main_menu_view(state, s))
    } else {
        result_from_menu(state, welcome_view(s))
    }
}

// ── Mode switching ─────────────────────────────────────────────────

async fn switch_mode(
    state: &mut BotChatState,
    target: BotDisplayMode,
    s: &'static BotStrings,
) -> HandleResult {
    if state.display_mode == target {
        let body = if target == BotDisplayMode::Pro {
            s.mode_already_expert
        } else {
            s.mode_already_assistant
        };
        let mut view = main_menu_view(state, s);
        view = view.with_body(body);
        return result_from_menu(state, view);
    }
    state.display_mode = target;
    let body = if target == BotDisplayMode::Pro {
        s.mode_switched_to_expert
    } else {
        s.mode_switched_to_assistant
    };
    let mut view = main_menu_view(state, s);
    view = view.with_body(body);
    result_from_menu(state, view)
}

async fn confirm_then_run(
    state: &mut BotChatState,
    target: BotDisplayMode,
    target_cmd: String,
    s: &'static BotStrings,
) -> HandleResult {
    state.set_pending(PendingAction::ConfirmModeSwitch {
        target_mode: target,
        target_cmd,
    });
    result_from_menu(state, confirm_mode_switch_view(target, s))
}

async fn set_verbose(state: &mut BotChatState, _on: bool, s: &'static BotStrings) -> HandleResult {
    let view = main_menu_view(state, s).with_body(s.stream_auto_mode_notice);
    result_from_menu(state, view)
}

// ── Switch context (workspace or assistant) ────────────────────────

fn remote_workspace_choices(response: &str) -> Result<Vec<BotWorkspaceChoice>, String> {
    let value: Value = serde_json::from_str(response).map_err(|error| error.to_string())?;
    if value.get("resp").and_then(Value::as_str) == Some("error") {
        return Err(value
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Remote workspace service unavailable")
            .to_string());
    }
    if value.get("resp").and_then(Value::as_str) != Some("recent_workspaces") {
        return Err("Unexpected remote workspace catalog response".to_string());
    }
    // Field presence negotiates the authoritative catalog. In particular an
    // empty opened list must not resurrect entries from recent history.
    let rows = match value.get("opened_workspaces") {
        Some(Value::Array(rows)) => rows,
        None | Some(Value::Null) => value
            .get("workspaces")
            .and_then(Value::as_array)
            .ok_or_else(|| "Invalid legacy workspace catalog response".to_string())?,
        _ => return Err("Invalid opened workspace catalog response".to_string()),
    };
    Ok(rows
        .iter()
        .filter_map(|workspace| {
            // The bot keeps its existing Pro/Assistant picker separation.
            if workspace.get("workspace_kind").and_then(Value::as_str) == Some("assistant") {
                return None;
            }
            let text = |key| {
                workspace
                    .get(key)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
            };
            let path = text("path")?;
            let local = matches!(text("workspace_kind"), Some("normal" | "assistant"));
            Some(
                BotWorkspaceChoice::new(
                    path,
                    text("name").unwrap_or(path),
                    text("remote_connection_id")
                        .filter(|_| !local)
                        .map(str::to_string),
                    text("remote_ssh_host")
                        .filter(|_| !local)
                        .map(str::to_string),
                )
                .with_workspace_id(text("workspace_id").map(str::to_string)),
            )
        })
        .collect())
}

async fn load_remote_workspace_choices(
    state: &BotChatState,
) -> Result<Vec<BotWorkspaceChoice>, String> {
    let response = exec_remote_rpc(state, r#"{"cmd":"list_recent_workspaces"}"#).await?;
    remote_workspace_choices(&response)
}

fn show_workspace_choices(
    state: &mut BotChatState,
    options: Vec<BotWorkspaceChoice>,
    s: &'static BotStrings,
) -> HandleResult {
    state.clear_pending();
    if options.is_empty() {
        return result_from_menu(
            state,
            MenuView::plain(s.switch_no_workspaces)
                .with_items(vec![MenuItem::default(s.item_back, "/menu")]),
        );
    }
    let view = workspace_selection_view(state, &options, s);
    state.set_pending(PendingAction::SelectWorkspace { options });
    result_from_menu(state, view)
}

fn local_pro_workspace_choices(
    workspaces: Vec<openbitfun_runtime_ports::RemoteRecentWorkspaceFacts>,
) -> Vec<BotWorkspaceChoice> {
    workspaces
        .into_iter()
        .filter(|workspace| {
            workspace.kind != openbitfun_runtime_ports::RemoteWorkspaceKind::Assistant
        })
        .map(|workspace| {
            BotWorkspaceChoice::new(
                workspace.path,
                workspace.name,
                workspace.remote_connection_id,
                workspace.remote_ssh_host,
            )
            .with_workspace_id(Some(workspace.workspace_id))
        })
        .collect()
}

fn current_workspace_choice<'a>(
    options: &'a [BotWorkspaceChoice],
    selected: &BotWorkspaceChoice,
) -> Option<&'a BotWorkspaceChoice> {
    options.iter().find(|option| {
        if let Some(id) = selected.workspace_id.as_deref() {
            return option.workspace_id.as_deref() == Some(id);
        }
        option.path == selected.path
            && option.remote_connection_id == selected.remote_connection_id
            && option.remote_ssh_host == selected.remote_ssh_host
    })
}

fn workspace_list_changed_result(
    state: &mut BotChatState,
    result: HandleResult,
    s: &'static BotStrings,
) -> HandleResult {
    let mut view = result.menu;
    view.title = format!("{}\n{}", s.workspace_list_changed, view.title);
    result_from_menu(state, view)
}

async fn start_local_switch(
    state: &mut BotChatState,
    service: &crate::service::workspace::WorkspaceService,
    s: &'static BotStrings,
) -> HandleResult {
    let workspaces = remote_opened_workspace_catalog(service).await;
    state.clear_pending();
    if state.display_mode == BotDisplayMode::Pro {
        show_workspace_choices(state, local_pro_workspace_choices(workspaces), s)
    } else {
        let options: Vec<_> = workspaces
            .into_iter()
            .filter(|workspace| {
                workspace.kind == openbitfun_runtime_ports::RemoteWorkspaceKind::Assistant
            })
            .map(|workspace| (workspace.workspace_id, workspace.name))
            .collect();
        if options.is_empty() {
            return result_from_menu(
                state,
                MenuView::plain(s.switch_no_assistants)
                    .with_items(vec![MenuItem::default(s.item_back, "/menu")]),
            );
        }
        let view = assistant_selection_view(state, &options, s);
        state.set_pending(PendingAction::SelectAssistant { options });
        result_from_menu(state, view)
    }
}

async fn start_switch(state: &mut BotChatState, s: &'static BotStrings) -> HandleResult {
    state.clear_pending();
    // Remote device catalogs never fall back to this host's workspaces.
    if state.active_remote_device.is_some() {
        if state.display_mode != BotDisplayMode::Pro {
            return start_remote_assistant_switch(state, s).await;
        }
        return match load_remote_workspace_choices(state).await {
            Ok(options) => show_workspace_choices(state, options, s),
            Err(error) => result_from_menu(
                state,
                MenuView::plain(format!("{}{error}", s.workspace_open_failed_prefix))
                    .with_items(vec![MenuItem::default(s.item_back, "/menu")]),
            ),
        };
    }
    let Some(service) = crate::service::workspace::get_global_workspace_service() else {
        return result_from_menu(
            state,
            MenuView::plain(s.workspace_service_unavailable)
                .with_items(vec![MenuItem::default(s.item_back, "/menu")]),
        );
    };
    start_local_switch(state, &service, s).await
}

fn workspace_selection_view(
    state: &BotChatState,
    options: &[BotWorkspaceChoice],
    s: &'static BotStrings,
) -> MenuView {
    let mut items = Vec::new();
    let mut body = String::new();
    for (i, choice) in options.iter().enumerate() {
        // The ID decides the current item whenever both sides carry one; the
        // legacy triple is only for rows a pre-ID host could not label.
        let is_current = state.current_workspace.as_ref().is_some_and(|current| {
            match (
                current.workspace_id.as_deref(),
                choice.workspace_id.as_deref(),
            ) {
                (Some(current_id), Some(choice_id)) => current_id == choice_id,
                _ => {
                    current.path == choice.path
                        && current.remote_connection_id == choice.remote_connection_id
                        && current.remote_ssh_host == choice.remote_ssh_host
                }
            }
        });
        let marker = if is_current { s.current_marker } else { "" };
        let host_hint = choice
            .remote_ssh_host
            .as_deref()
            .filter(|host| !host.is_empty())
            .map(|host| format!(" ({host})"))
            .unwrap_or_default();
        body.push_str(&format!(
            "{}. {}{}{}\n",
            i + 1,
            choice.name,
            host_hint,
            marker
        ));
        items.push(MenuItem::default(
            truncate_label(&choice.name, 24),
            (i + 1).to_string(),
        ));
    }
    items.push(MenuItem::default(s.item_back, "/menu"));
    MenuView::plain(s.switch_pick_workspace)
        .with_numbered_body(body.trim_end().to_string())
        .with_items(items)
        .with_footer(s.footer_reply_workspace)
}

fn assistant_selection_view(
    state: &BotChatState,
    options: &[(String, String)],
    s: &'static BotStrings,
) -> MenuView {
    let mut items = Vec::new();
    let mut body = String::new();
    for (i, (workspace_id, name)) in options.iter().enumerate() {
        let is_current = state.current_assistant_id.as_deref() == Some(workspace_id.as_str());
        let marker = if is_current { s.current_marker } else { "" };
        body.push_str(&format!("{}. {}{}\n", i + 1, name, marker));
        items.push(MenuItem::default(
            truncate_label(name, 24),
            (i + 1).to_string(),
        ));
    }
    items.push(MenuItem::default(s.item_back, "/menu"));
    MenuView::plain(s.switch_pick_assistant)
        .with_numbered_body(body.trim_end().to_string())
        .with_items(items)
        .with_footer(s.footer_reply_assistant)
}

fn session_selection_view(
    state: &BotChatState,
    options: &[(String, String)],
    page: usize,
    has_more: bool,
    s: &'static BotStrings,
) -> MenuView {
    let mut items = Vec::new();
    let mut body = String::new();
    for (i, (id, name)) in options.iter().enumerate() {
        let is_current = state.current_session_id.as_deref() == Some(id.as_str());
        let marker = if is_current { s.current_marker } else { "" };
        body.push_str(&format!("{}. {}{}\n", i + 1, name, marker));
        items.push(MenuItem::default(
            truncate_label(name, 26),
            (i + 1).to_string(),
        ));
    }
    if has_more {
        items.push(MenuItem::default(s.item_next_page, "0"));
    }
    items.push(MenuItem::default(s.item_back, "/menu"));
    let footer = if has_more {
        s.footer_reply_session_or_next
    } else {
        s.footer_reply_session
    };
    MenuView::plain(format!("{} · #{}", s.resume_page_label, page + 1))
        .with_numbered_body(body.trim_end().to_string())
        .with_items(items)
        .with_footer(footer)
}

async fn select_workspace(
    state: &mut BotChatState,
    choice: &BotWorkspaceChoice,
    s: &'static BotStrings,
) -> HandleResult {
    if state.active_remote_device.is_some() {
        let options = match load_remote_workspace_choices(state).await {
            Ok(options) => options,
            Err(error) => {
                return result_from_menu(
                    state,
                    MenuView::plain(format!("{}{error}", s.workspace_open_failed_prefix))
                        .with_items(vec![MenuItem::default(s.item_back, "/menu")]),
                )
            }
        };
        let Some(choice) = current_workspace_choice(&options, choice) else {
            let result = show_workspace_choices(state, options, s);
            return workspace_list_changed_result(state, result, s);
        };
        // A choice the device labelled with an ID is selected by that ID
        // alone, so an ID-aware host can never fall back to the path. Rows
        // from a pre-ID host carry no ID and get the legacy projection.
        let cmd = match choice.workspace_id.as_deref() {
            Some(workspace_id) => serde_json::json!({
                "cmd": "set_workspace",
                "workspace_id": workspace_id,
            }),
            None => serde_json::json!({
                "cmd": "set_workspace",
                "path": choice.path,
                "remote_connection_id": choice.remote_connection_id,
                "remote_ssh_host": choice.remote_ssh_host,
            }),
        };
        let cmd_json = serde_json::to_string(&cmd).unwrap_or_default();
        return match exec_remote_rpc(state, &cmd_json).await {
            Ok(resp) => {
                let val: serde_json::Value = match serde_json::from_str(&resp) {
                    Ok(v) => v,
                    Err(e) => {
                        return result_from_menu(
                            state,
                            MenuView::plain(format!("{}{e}", s.workspace_open_failed_prefix)),
                        );
                    }
                };
                if val.get("success").and_then(|value| value.as_bool()) != Some(true) {
                    let message = val
                        .get("error")
                        .and_then(|value| value.as_str())
                        .or_else(|| val.get("message").and_then(|value| value.as_str()))
                        .unwrap_or(s.workspace_open_failed_prefix);
                    return result_from_menu(
                        state,
                        MenuView::plain(message.to_string())
                            .with_items(vec![MenuItem::default(s.item_back, "/menu")]),
                    );
                }
                let workspace_path = val
                    .get("path")
                    .and_then(|value| value.as_str())
                    .unwrap_or(&choice.path)
                    .to_string();
                let workspace_ref = BotWorkspaceRef::with_identity(
                    workspace_path.clone(),
                    val.get("remote_connection_id")
                        .and_then(|value| value.as_str())
                        .map(str::to_string)
                        .or_else(|| choice.remote_connection_id.clone()),
                    val.get("remote_ssh_host")
                        .and_then(|value| value.as_str())
                        .map(str::to_string)
                        .or_else(|| choice.remote_ssh_host.clone()),
                )
                .with_workspace_id(
                    val.get("workspace_id")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .or_else(|| choice.workspace_id.clone()),
                );
                state.current_workspace = Some(workspace_ref);
                state.current_session_id = None;
                let body = format!(
                    "{}: {}\n{}: {}",
                    s.devices_remote_prefix,
                    state
                        .active_remote_device
                        .as_ref()
                        .map(|device| device.device_name.as_str())
                        .unwrap_or("remote"),
                    s.current_workspace_label,
                    choice.name,
                );
                let mut view = main_menu_view(state, s);
                view = view.with_body(body);
                result_from_menu(state, view)
            }
            Err(error) => result_from_menu(
                state,
                MenuView::plain(format!("{}{error}", s.workspace_open_failed_prefix))
                    .with_items(vec![MenuItem::default(s.item_back, "/menu")]),
            ),
        };
    }

    use crate::service::workspace::get_global_workspace_service;

    let ws_service = match get_global_workspace_service() {
        Some(svc) => svc,
        None => {
            return result_from_menu(state, MenuView::plain(s.workspace_service_unavailable));
        }
    };
    select_local_workspace(state, &ws_service, choice, s).await
}

fn bot_workspace_ref(workspace: &crate::service::workspace::WorkspaceInfo) -> BotWorkspaceRef {
    BotWorkspaceRef::with_identity(
        workspace.root_path.to_string_lossy().to_string(),
        remote_workspace_metadata(
            &workspace.workspace_kind,
            &workspace.metadata,
            "connectionId",
        ),
        remote_workspace_metadata(&workspace.workspace_kind, &workspace.metadata, "sshHost"),
    )
    .with_workspace_id(Some(workspace.id.clone()))
}

/// Repair the host-only local marker emitted by older bot versions using this
/// host's registry. Never reinterpret another device's paths or an explicit SSH
/// connection, and preserve ambiguous local/remote roots.
fn repair_local_bot_workspace_state(
    state: &mut BotChatState,
    workspaces: &[crate::service::workspace::WorkspaceInfo],
) {
    if state.active_remote_device.is_some() || state.account_remote_context {
        return;
    }
    let Some(current) = state.current_workspace.as_mut() else {
        return;
    };
    if let Ok(Some(record)) =
        crate::service::workspace::legacy_compat::resolve_legacy_workspace_reference(
            workspaces,
            current.workspace_id.as_deref(),
            &current.path,
            current.remote_connection_id.as_deref(),
            current.remote_ssh_host.as_deref(),
        )
    {
        *current = bot_workspace_ref(&record);
    }
}

async fn select_local_workspace(
    state: &mut BotChatState,
    ws_service: &crate::service::workspace::WorkspaceService,
    choice: &BotWorkspaceChoice,
    s: &'static BotStrings,
) -> HandleResult {
    let options = local_pro_workspace_choices(remote_opened_workspace_catalog(ws_service).await);
    let Some(choice) = current_workspace_choice(&options, choice) else {
        let result = show_workspace_choices(state, options, s);
        return workspace_list_changed_result(state, result, s);
    };
    let result = async {
        let id = choice
            .workspace_id
            .as_deref()
            .ok_or_else(|| "Workspace catalog is missing its ID".to_string())?;
        let coordinator = crate::agentic::coordination::get_global_coordinator()
            .ok_or_else(|| "Conversation coordinator not initialized".to_string())?;
        coordinator
            .select_workspace_with_runtime_ownership(ws_service, id)
            .await
            .map_err(|error| error.to_string())
    }
    .await;
    match result {
        Ok(info) => {
            let workspace_path = info.root_path.to_string_lossy().to_string();
            let workspace_ref = bot_workspace_ref(&info);
            state.current_workspace = Some(workspace_ref.clone());
            state.current_session_id = None;
            info!(
                "Bot switched workspace to: {workspace_path} (connection_id={:?}, ssh_host={:?})",
                workspace_ref.remote_connection_id, workspace_ref.remote_ssh_host
            );

            let session_count = count_workspace_sessions_for_ref(&workspace_ref).await;
            let body = format!(
                "{}: {} · {}",
                s.current_workspace_label,
                choice.name,
                fmt_count(s.workspace_session_count_fmt, session_count),
            );
            let mut view = main_menu_view(state, s);
            view = view.with_body(body);
            result_from_menu(state, view)
        }
        Err(e) => result_from_menu(
            state,
            MenuView::plain(format!("{}{e}", s.workspace_open_failed_prefix)),
        ),
    }
}

/// Assistants on the active remote device, keyed by workspace ID. A legacy
/// device that reports no ID is keyed by its path so it stays selectable.
async fn load_remote_assistants(
    state: &BotChatState,
) -> Result<Vec<crate::service::remote_connect::remote_server::AssistantEntry>, String> {
    use crate::service::remote_connect::remote_server::RemoteResponse;
    match exec_remote_command(state, &serde_json::json!({ "cmd": "list_assistants" })).await? {
        RemoteResponse::AssistantList { assistants } => Ok(assistants),
        _ => Err("Unexpected remote assistant list response".to_string()),
    }
}

fn remote_assistant_key(
    assistant: &crate::service::remote_connect::remote_server::AssistantEntry,
) -> String {
    assistant
        .workspace_id
        .clone()
        .unwrap_or_else(|| assistant.path.clone())
}

fn remote_assistant_options(
    assistants: &[crate::service::remote_connect::remote_server::AssistantEntry],
) -> Vec<(String, String)> {
    assistants
        .iter()
        .map(|assistant| (remote_assistant_key(assistant), assistant.name.clone()))
        .collect()
}

/// Record a remote assistant as this chat's selection. The device's own
/// active workspace is left alone; session RPCs carry the workspace ID.
fn adopt_remote_assistant(
    state: &mut BotChatState,
    assistant: &crate::service::remote_connect::remote_server::AssistantEntry,
) {
    state.current_assistant = Some(assistant.path.clone());
    state.current_assistant_id = assistant.workspace_id.clone();
    state.current_assistant_name = Some(assistant.name.clone());
}

async fn start_remote_assistant_switch(
    state: &mut BotChatState,
    s: &'static BotStrings,
) -> HandleResult {
    let assistants = match load_remote_assistants(state).await {
        Ok(assistants) => assistants,
        Err(error) => {
            return result_from_menu(
                state,
                MenuView::plain(format!("{}{error}", s.workspace_open_failed_prefix))
                    .with_items(vec![MenuItem::default(s.item_back, "/menu")]),
            )
        }
    };
    let options = remote_assistant_options(&assistants);
    if options.is_empty() {
        return result_from_menu(
            state,
            MenuView::plain(s.switch_no_assistants)
                .with_items(vec![MenuItem::default(s.item_back, "/menu")]),
        );
    }
    let view = assistant_selection_view(state, &options, s);
    state.set_pending(PendingAction::SelectAssistant { options });
    result_from_menu(state, view)
}

async fn select_remote_assistant(
    state: &mut BotChatState,
    key: &str,
    s: &'static BotStrings,
) -> HandleResult {
    let assistants = match load_remote_assistants(state).await {
        Ok(assistants) => assistants,
        Err(error) => {
            return result_from_menu(
                state,
                MenuView::plain(format!("{}{error}", s.workspace_open_failed_prefix))
                    .with_items(vec![MenuItem::default(s.item_back, "/menu")]),
            )
        }
    };
    let Some(assistant) = assistants
        .iter()
        .find(|assistant| remote_assistant_key(assistant) == key)
    else {
        let result = start_remote_assistant_switch(state, s).await;
        return workspace_list_changed_result(state, result, s);
    };
    adopt_remote_assistant(state, assistant);
    state.current_session_id = None;
    let body = format!("{}: {}", s.current_assistant_label, assistant.name);
    let view = main_menu_view(state, s).with_body(body);
    result_from_menu(state, view)
}

/// An assistant-mode chat with no selection adopts the device's only
/// assistant. Several assistants need an explicit choice; none means the user
/// must create one. Never guesses between assistants.
async fn adopt_sole_remote_assistant(
    state: &mut BotChatState,
) -> Result<Option<RemoteDeviceWorkspaceFacts>, String> {
    let assistants = load_remote_assistants(state).await?;
    let [assistant] = assistants.as_slice() else {
        return Ok(None);
    };
    adopt_remote_assistant(state, assistant);
    Ok(state
        .assistant_workspace_ref()
        .as_ref()
        .map(RemoteDeviceWorkspaceFacts::from_ref))
}

async fn select_assistant(
    state: &mut BotChatState,
    workspace_id: &str,
    s: &'static BotStrings,
) -> HandleResult {
    use crate::service::workspace::get_global_workspace_service;

    if state.active_remote_device.is_some() {
        return select_remote_assistant(state, workspace_id, s).await;
    }

    let ws_service = match get_global_workspace_service() {
        Some(svc) => svc,
        None => {
            return result_from_menu(state, MenuView::plain(s.workspace_service_unavailable));
        }
    };
    select_local_assistant(state, &ws_service, workspace_id, s).await
}

async fn select_local_assistant(
    state: &mut BotChatState,
    ws_service: &crate::service::workspace::WorkspaceService,
    workspace_id: &str,
    s: &'static BotStrings,
) -> HandleResult {
    let workspaces = remote_opened_workspace_catalog(ws_service).await;
    let Some(workspace) = workspaces.iter().find(|workspace| {
        workspace.kind == openbitfun_runtime_ports::RemoteWorkspaceKind::Assistant
            && workspace.workspace_id == workspace_id
    }) else {
        let result = start_local_switch(state, ws_service, s).await;
        return workspace_list_changed_result(state, result, s);
    };
    let name = &workspace.name;
    match open_bot_workspace(ws_service, &workspace.workspace_id).await {
        Ok(_info) => {
            state.current_assistant = Some(workspace.path.clone());
            state.current_assistant_id = Some(workspace_id.to_string());
            state.current_assistant_name = Some(name.to_string());
            state.current_session_id = None;
            info!("Bot switched assistant to workspace: {workspace_id}");

            let reference = state.assistant_workspace_ref().expect("selected assistant");
            let session_count = count_workspace_sessions_for_ref(&reference).await;
            let body = format!(
                "{}: {} · {}",
                s.current_assistant_label,
                name,
                fmt_count(s.workspace_session_count_fmt, session_count),
            );
            let mut view = main_menu_view(state, s);
            view = view.with_body(body);
            result_from_menu(state, view)
        }
        Err(e) => result_from_menu(
            state,
            MenuView::plain(format!("{}{e}", s.workspace_open_failed_prefix)),
        ),
    }
}

/// Upgrade-only conversion of persisted bot state; all operations below use ID.
async fn resolve_bot_workspace(
    workspace: &BotWorkspaceRef,
) -> Result<crate::service::workspace::WorkspaceInfo, String> {
    let service = crate::service::workspace::get_global_workspace_service()
        .ok_or_else(|| "Workspace service is unavailable".to_string())?;
    if let Some(id) = workspace.workspace_id.as_deref() {
        return service
            .require_workspace(id)
            .await
            .map_err(|error| error.to_string());
    }
    service
        .resolve_legacy_workspace_reference(
            None,
            &workspace.path,
            workspace.remote_connection_id.as_deref(),
            workspace.remote_ssh_host.as_deref(),
        )
        .await
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "Workspace ID is unavailable; select a saved workspace".to_string())
}

async fn resolve_bot_session_storage_path_for_ref(
    workspace: &BotWorkspaceRef,
) -> Option<std::path::PathBuf> {
    use crate::agentic::session::CoreSessionStorePort;
    use openbitfun_runtime_ports::SessionStorePort;
    let record = resolve_bot_workspace(workspace).await.ok()?;
    CoreSessionStorePort::default()
        .resolve_workspace_storage(&record.id)
        .await
        .ok()
        .map(|resolution| resolution.effective_storage_path)
}

async fn count_workspace_sessions_for_ref(workspace: &BotWorkspaceRef) -> usize {
    use crate::agentic::persistence::PersistenceManager;
    use crate::infrastructure::PathManager;

    let storage_path = match resolve_bot_session_storage_path_for_ref(workspace).await {
        Some(path) => path,
        None => return 0,
    };
    let pm = match PathManager::new() {
        Ok(pm) => std::sync::Arc::new(pm),
        Err(_) => return 0,
    };
    let store = match PersistenceManager::new(pm) {
        Ok(store) => store,
        Err(_) => return 0,
    };
    store
        .list_session_metadata(&storage_path)
        .await
        .map(|v| v.len())
        .unwrap_or(0)
}

fn truncate_label(label: &str, max_chars: usize) -> String {
    let trimmed = label.trim();
    if trimmed.chars().count() <= max_chars {
        trimmed.to_string()
    } else {
        let truncated: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
        format!("{truncated}…")
    }
}

// ── Resume / new session ──────────────────────────────────────────

#[derive(Debug, Clone)]
struct RemoteDeviceWorkspaceFacts {
    /// Record ID reported by the device. A device that reports it accepts
    /// ID-only workspace references; a device that does not is a pre-ID host.
    workspace_id: Option<String>,
    path: String,
    remote_connection_id: Option<String>,
    remote_ssh_host: Option<String>,
}

impl RemoteDeviceWorkspaceFacts {
    /// Workspace fields for a session-level RPC to this device. An ID-aware
    /// device gets only the ID so it can never fall back to the path; a
    /// pre-ID device gets the legacy projection it still understands.
    fn apply_to_command(&self, command: &mut serde_json::Value) {
        let Some(fields) = command.as_object_mut() else {
            return;
        };
        match self.workspace_id.as_deref() {
            Some(workspace_id) => {
                fields.insert(
                    "workspace_id".into(),
                    Value::String(workspace_id.to_string()),
                );
            }
            None => {
                fields.insert("workspace_path".into(), Value::String(self.path.clone()));
                fields.insert(
                    "remote_connection_id".into(),
                    serde_json::to_value(&self.remote_connection_id).unwrap_or(Value::Null),
                );
                fields.insert(
                    "remote_ssh_host".into(),
                    serde_json::to_value(&self.remote_ssh_host).unwrap_or(Value::Null),
                );
            }
        }
    }
}

impl RemoteDeviceWorkspaceFacts {
    fn from_ref(workspace: &BotWorkspaceRef) -> Self {
        Self {
            workspace_id: workspace.workspace_id.clone(),
            path: workspace.path.clone(),
            remote_connection_id: workspace.remote_connection_id.clone(),
            remote_ssh_host: workspace.remote_ssh_host.clone(),
        }
    }
}

/// Workspace for a session-level RPC on the active remote device, chosen the
/// same way the local host chooses: assistant sessions use the selected
/// assistant, expert sessions the selected project. `None` for an assistant
/// session means "let the device use its default assistant". Only an expert
/// session with no selection falls back to the device's open workspace.
async fn remote_session_workspace(
    state: &BotChatState,
    assistant: bool,
) -> Result<Option<RemoteDeviceWorkspaceFacts>, String> {
    if assistant {
        return Ok(state
            .assistant_workspace_ref()
            .as_ref()
            .map(RemoteDeviceWorkspaceFacts::from_ref));
    }
    if let Some(workspace) = state.current_workspace.as_ref() {
        return Ok(Some(RemoteDeviceWorkspaceFacts::from_ref(workspace)));
    }
    query_remote_device_workspace(state).await.map(Some)
}

async fn query_remote_device_workspace(
    state: &BotChatState,
) -> Result<RemoteDeviceWorkspaceFacts, String> {
    let cmd = serde_json::json!({ "cmd": "device_query_info" });
    let cmd_json = serde_json::to_string(&cmd).unwrap_or_default();
    let resp = exec_remote_rpc(state, &cmd_json).await?;
    let val: serde_json::Value = serde_json::from_str(&resp).map_err(|error| error.to_string())?;
    if val.get("resp").and_then(|value| value.as_str()) == Some("error") {
        return Err(val
            .get("message")
            .and_then(|value| value.as_str())
            .unwrap_or("Failed to query remote device workspace")
            .to_string());
    }
    let path = val
        .get("workspace_path")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            "No workspace is open on the remote device; select a recent workspace or create one first"
                .to_string()
        })?;
    Ok(RemoteDeviceWorkspaceFacts {
        workspace_id: val
            .get("workspace_id")
            .and_then(|value| value.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string),
        path: path.to_string(),
        remote_connection_id: val
            .get("remote_connection_id")
            .and_then(|value| value.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string),
        remote_ssh_host: val
            .get("remote_ssh_host")
            .and_then(|value| value.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string),
    })
}

async fn start_resume(
    state: &mut BotChatState,
    page: usize,
    s: &'static BotStrings,
) -> HandleResult {
    // ── Remote device branch ──
    if state.active_remote_device.is_some() {
        let assistant = state.display_mode != BotDisplayMode::Pro;
        let workspace = match remote_session_workspace(state, assistant).await {
            Ok(Some(workspace)) => workspace,
            Ok(None) => match adopt_sole_remote_assistant(state).await {
                Ok(Some(workspace)) => workspace,
                Ok(None) => {
                    return result_from_menu(
                        state,
                        MenuView::plain(s.no_assistant).with_items(vec![
                            MenuItem::primary(s.item_switch_assistant, "/switch"),
                            MenuItem::default(s.item_back, "/menu"),
                        ]),
                    );
                }
                Err(error) => {
                    return result_from_menu(
                        state,
                        MenuView::plain(format!("{}{error}", s.resume_list_failed_prefix))
                            .with_items(vec![MenuItem::default(s.item_back, "/menu")]),
                    );
                }
            },
            Err(error) => {
                return result_from_menu(
                    state,
                    MenuView::plain(format!("{}{error}", s.resume_list_failed_prefix))
                        .with_items(vec![MenuItem::default(s.item_back, "/menu")]),
                );
            }
        };
        let mut cmd = serde_json::json!({
            "cmd": "list_sessions",
            "limit": 10,
            "offset": page * 10,
        });
        workspace.apply_to_command(&mut cmd);
        let cmd_json = serde_json::to_string(&cmd).unwrap_or_default();
        match exec_remote_rpc(state, &cmd_json).await {
            Ok(resp) => {
                let val: serde_json::Value = match serde_json::from_str(&resp) {
                    Ok(v) => v,
                    Err(e) => {
                        return result_from_menu(
                            state,
                            MenuView::plain(format!("{}{e}", s.resume_list_failed_prefix)),
                        );
                    }
                };
                if val.get("resp").and_then(|value| value.as_str()) == Some("error") {
                    let message = val
                        .get("message")
                        .and_then(|value| value.as_str())
                        .unwrap_or(s.resume_list_failed_prefix);
                    return result_from_menu(
                        state,
                        MenuView::plain(message.to_string())
                            .with_items(vec![MenuItem::default(s.item_back, "/menu")]),
                    );
                }
                let sessions = val
                    .get("sessions")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let has_more = val
                    .get("has_more")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if sessions.is_empty() {
                    return result_from_menu(state, need_session_view(state, s));
                }
                let mut options: Vec<(String, String)> = Vec::new();
                let mut body = String::new();
                let mut items = Vec::new();
                for (i, sess) in sessions.iter().enumerate() {
                    let sid = sess
                        .get("session_id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let name = sess
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or(s.resume_untitled);
                    let agent = sess
                        .get("agent_type")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let count = sess
                        .get("message_count")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0);
                    let msg_hint = match count {
                        0 => s.resume_msg_count_zero.to_string(),
                        1 => s.resume_msg_count_one.to_string(),
                        n => fmt_count(s.resume_msg_count_many_fmt, n as usize),
                    };
                    let is_current = state.current_session_id.as_deref() == Some(sid);
                    let marker = if is_current { s.current_marker } else { "" };
                    body.push_str(&format!(
                        "{}. {}{}\n   {} · {}\n",
                        i + 1,
                        name,
                        marker,
                        agent,
                        msg_hint
                    ));
                    items.push(MenuItem::default(
                        truncate_label(name, 26),
                        (i + 1).to_string(),
                    ));
                    options.push((sid.to_string(), name.to_string()));
                }
                if has_more {
                    items.push(MenuItem::default(s.item_next_page, "0"));
                }
                items.push(MenuItem::default(s.item_back, "/menu"));
                state.set_pending(PendingAction::SelectSession {
                    options,
                    page,
                    has_more,
                });
                let footer = if has_more {
                    s.footer_reply_session_or_next
                } else {
                    s.footer_reply_session
                };
                let dev = state.active_remote_device.as_ref().unwrap();
                let view = MenuView::plain(format!(
                    "{} · {} · #{}",
                    s.resume_page_label,
                    dev.device_name,
                    page + 1
                ))
                .with_numbered_body(body.trim_end().to_string())
                .with_items(items)
                .with_footer(footer);
                return result_from_menu(state, view);
            }
            Err(e) => {
                return result_from_menu(
                    state,
                    MenuView::plain(format!("{}{e}", s.resume_list_failed_prefix))
                        .with_items(vec![MenuItem::default(s.item_back, "/menu")]),
                );
            }
        }
    }

    // ── Local branch (original logic) ──
    use crate::agentic::persistence::PersistenceManager;
    use crate::infrastructure::PathManager;

    let workspace_ref = if state.display_mode == BotDisplayMode::Pro {
        match state.current_workspace.clone() {
            Some(workspace) => workspace,
            None => {
                return result_from_menu(
                    state,
                    MenuView::plain(s.no_workspace).with_items(vec![
                        MenuItem::primary(s.item_switch_workspace, "/switch"),
                        MenuItem::default(s.item_back, "/menu"),
                    ]),
                );
            }
        }
    } else {
        match state.assistant_workspace_ref() {
            Some(reference) => reference,
            None => {
                return result_from_menu(
                    state,
                    MenuView::plain(s.no_assistant).with_items(vec![
                        MenuItem::primary(s.item_switch_assistant, "/switch"),
                        MenuItem::default(s.item_back, "/menu"),
                    ]),
                );
            }
        }
    };

    let Some(storage_path) = resolve_bot_session_storage_path_for_ref(&workspace_ref).await else {
        return result_from_menu(
            state,
            MenuView::plain(format!(
                "{}{}",
                s.resume_list_failed_prefix,
                "Failed to resolve session storage for the current workspace"
            )),
        );
    };

    let page_size = 10usize;
    let offset = page * page_size;

    let pm = match PathManager::new() {
        Ok(pm) => std::sync::Arc::new(pm),
        Err(e) => {
            return result_from_menu(
                state,
                MenuView::plain(format!("{}{e}", s.resume_list_failed_prefix)),
            );
        }
    };
    let store = match PersistenceManager::new(pm) {
        Ok(store) => store,
        Err(e) => {
            return result_from_menu(
                state,
                MenuView::plain(format!("{}{e}", s.resume_list_failed_prefix)),
            );
        }
    };
    let all_meta = match store.list_session_metadata(&storage_path).await {
        Ok(m) => m,
        Err(e) => {
            return result_from_menu(
                state,
                MenuView::plain(format!("{}{e}", s.resume_list_failed_prefix)),
            );
        }
    };

    if all_meta.is_empty() {
        return result_from_menu(state, need_session_view(state, s));
    }

    let total = all_meta.len();
    let has_more = offset + page_size < total;
    let sessions: Vec<_> = all_meta.into_iter().skip(offset).take(page_size).collect();

    let mut body = String::new();
    let mut items = Vec::new();
    let mut options = Vec::new();
    for (i, sess) in sessions.iter().enumerate() {
        let is_current = state.current_session_id.as_deref() == Some(&sess.session_id);
        let marker = if is_current { s.current_marker } else { "" };
        let ts = chrono::DateTime::from_timestamp(sess.last_active_at as i64 / 1000, 0)
            .map(|dt| dt.format("%m-%d %H:%M").to_string())
            .unwrap_or_default();
        let msg_hint = match sess.turn_count {
            0 => s.resume_msg_count_zero.to_string(),
            1 => s.resume_msg_count_one.to_string(),
            n => fmt_count(s.resume_msg_count_many_fmt, n),
        };
        body.push_str(&format!(
            "{}. [{}] {}{}\n   {} · {}\n",
            i + 1,
            sess.agent_type,
            sess.session_name,
            marker,
            ts,
            msg_hint,
        ));
        items.push(MenuItem::default(
            truncate_label(&format!("[{}] {}", sess.agent_type, sess.session_name), 26),
            (i + 1).to_string(),
        ));
        options.push((sess.session_id.clone(), sess.session_name.clone()));
    }
    if has_more {
        items.push(MenuItem::default(s.item_next_page, "0"));
    }
    items.push(MenuItem::default(s.item_back, "/menu"));

    state.set_pending(PendingAction::SelectSession {
        options,
        page,
        has_more,
    });

    let footer = if has_more {
        s.footer_reply_session_or_next
    } else {
        s.footer_reply_session
    };
    let view = MenuView::plain(format!("{} · #{}", s.resume_page_label, page + 1))
        .with_numbered_body(body.trim_end().to_string())
        .with_items(items)
        .with_footer(footer);
    result_from_menu(state, view)
}

async fn select_session(
    state: &mut BotChatState,
    session_id: &str,
    session_name: &str,
    s: &'static BotStrings,
) -> HandleResult {
    state.current_session_id = Some(session_id.to_string());
    info!("Bot resumed session: {session_id}");

    // A remote session's transcript lives on the device, never in this
    // host's session store.
    let last_pair = if state.active_remote_device.is_some() {
        load_remote_last_dialog_pair(state, session_id).await
    } else {
        load_last_dialog_pair_from_turns(state.current_workspace.as_ref(), session_id).await
    };
    let mut body = format!("{}{}\n", s.resume_resumed_prefix, session_name);
    if let Some((user_text, ai_text)) = last_pair {
        body.push('\n');
        body.push_str(s.resume_last_dialog_header);
        body.push('\n');
        body.push_str(&format!("{}: {}\n\n", s.resume_you_label, user_text));
        body.push_str(&format!("AI: {}\n\n", ai_text));
        body.push_str(s.resume_continue_hint);
    } else {
        body.push('\n');
        body.push_str(s.resume_first_message_hint);
    }

    // Resumed session leaves the user ready to chat — show no menu so the
    // chat surface stays uncluttered.
    let view = MenuView::plain("").with_body(body);
    result_from_menu(state, view)
}

const RESUME_PREVIEW_USER_CHARS: usize = 200;
const RESUME_PREVIEW_AI_CHARS: usize = 400;

async fn load_remote_last_dialog_pair(
    state: &BotChatState,
    session_id: &str,
) -> Option<(String, String)> {
    use crate::service::remote_connect::remote_server::RemoteResponse;
    let command = serde_json::json!({
        "cmd": "get_session_messages",
        "session_id": session_id,
        "limit": null,
        "before_message_id": null,
    });
    match exec_remote_command(state, &command).await {
        Ok(RemoteResponse::Messages { messages, .. }) => last_dialog_pair_from_messages(&messages),
        Ok(_) => None,
        Err(error) => {
            warn!("Bot could not load the remote resume preview: {error}");
            None
        }
    }
}

/// Last user message and the assistant replies after it.
fn last_dialog_pair_from_messages(
    messages: &[crate::service::remote_connect::remote_server::ChatMessage],
) -> Option<(String, String)> {
    let user_index = messages
        .iter()
        .rposition(|message| message.role == "user")?;
    let user_text = strip_user_message_tags(&messages[user_index].content);
    if user_text.is_empty() {
        return None;
    }
    let ai_text = messages[user_index + 1..]
        .iter()
        .filter(|message| message.role == "assistant" && !message.content.trim().is_empty())
        .map(|message| message.content.trim())
        .collect::<Vec<_>>()
        .join("\n");
    if ai_text.is_empty() {
        return None;
    }
    Some((
        truncate_text(&user_text, RESUME_PREVIEW_USER_CHARS),
        truncate_text(&ai_text, RESUME_PREVIEW_AI_CHARS),
    ))
}

async fn load_last_dialog_pair_from_turns(
    workspace: Option<&BotWorkspaceRef>,
    session_id: &str,
) -> Option<(String, String)> {
    let workspace = workspace?;
    let storage_path = resolve_bot_session_storage_path_for_ref(workspace).await?;
    let coordinator = crate::agentic::coordination::get_global_coordinator()?;
    let turns = coordinator
        .load_visible_persisted_session_turns(&storage_path, session_id)
        .await
        .ok()?;
    let turn = turns.last()?;

    let user_text = strip_user_message_tags(&turn.user_message.content);
    if user_text.is_empty() {
        return None;
    }

    let mut ai_text = String::new();
    for round in &turn.model_rounds {
        for t in &round.text_items {
            if t.is_subagent_item.unwrap_or(false) {
                continue;
            }
            if !t.content.is_empty() {
                if !ai_text.is_empty() {
                    ai_text.push('\n');
                }
                ai_text.push_str(&t.content);
            }
        }
    }
    if ai_text.is_empty() {
        return None;
    }
    Some((
        truncate_text(&user_text, RESUME_PREVIEW_USER_CHARS),
        truncate_text(&ai_text, RESUME_PREVIEW_AI_CHARS),
    ))
}

fn strip_user_message_tags(raw: &str) -> String {
    crate::agentic::core::strip_prompt_markup(raw)
}

fn truncate_text(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        trimmed.to_string()
    } else {
        let truncated: String = trimmed.chars().take(max_chars).collect();
        format!("{truncated}…")
    }
}

async fn new_session_for_mode(state: &mut BotChatState, s: &'static BotStrings) -> HandleResult {
    let agent_type = if state.display_mode == BotDisplayMode::Pro {
        "Standard"
    } else {
        "Claw"
    };
    guarded_new(state, agent_type, s).await
}

async fn guarded_new(
    state: &mut BotChatState,
    agent_type: &str,
    s: &'static BotStrings,
) -> HandleResult {
    let needs_pro = matches!(agent_type, "Standard" | "Ultimate");
    let needs_assistant = matches!(agent_type, "Claw");

    if needs_pro && state.display_mode != BotDisplayMode::Pro {
        let target_cmd = "/new_code_session";
        return confirm_then_run(state, BotDisplayMode::Pro, target_cmd.to_string(), s).await;
    }
    if needs_assistant && state.display_mode != BotDisplayMode::Assistant {
        return confirm_then_run(
            state,
            BotDisplayMode::Assistant,
            "/new_claw_session".to_string(),
            s,
        )
        .await;
    }
    if needs_pro && state.current_workspace.is_none() && state.active_remote_device.is_none() {
        return result_from_menu(
            state,
            MenuView::plain(s.no_workspace).with_items(vec![
                MenuItem::primary(s.item_switch_workspace, "/switch"),
                MenuItem::default(s.item_back, "/menu"),
            ]),
        );
    }
    create_session(state, agent_type).await
}

/// Remember where the device placed a new session when this chat had no
/// selection, so later resume and model calls target the same workspace.
async fn adopt_created_remote_workspace(state: &mut BotChatState, is_claw: bool, reply: &Value) {
    let text = |key: &str| {
        reply
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    let Some(path) = text("workspace_path") else {
        return;
    };
    let workspace_id = text("workspace_id");
    if is_claw {
        if state.assistant_workspace_ref().is_some() {
            return;
        }
        let name = match load_remote_assistants(state).await {
            Ok(assistants) => assistants
                .into_iter()
                .find(|assistant| {
                    workspace_id.is_some() && assistant.workspace_id == workspace_id
                        || assistant.path == path
                })
                .map(|assistant| assistant.name),
            Err(error) => {
                warn!("Bot could not name the remote default assistant: {error}");
                None
            }
        };
        state.current_assistant = Some(path);
        state.current_assistant_id = workspace_id;
        state.current_assistant_name = name;
    } else if state.current_workspace.is_none() {
        state.current_workspace = Some(
            BotWorkspaceRef::with_identity(
                path,
                text("remote_connection_id"),
                text("remote_ssh_host"),
            )
            .with_workspace_id(workspace_id),
        );
    }
}

async fn create_session(state: &mut BotChatState, agent_type: &str) -> HandleResult {
    let language = current_bot_language().await;
    let s = strings_for(language);

    // ── Remote device branch ──
    // When switched to a remote device, create the session there via RPC.
    if state.active_remote_device.is_some() {
        // Like a client-created session, send no title: the owning device
        // applies its localized default and later names the session from the
        // first message. A fixed title here would be stored as user-edited and
        // block that naming.
        let session_name = crate::service::i18n::generated_locale_contract::generated_shared_term(
            crate::service::config::get_app_language().await,
            "sessions.new",
        )
        .unwrap_or("New Session");
        let is_claw = agent_type == "Claw";
        let workspace = match remote_session_workspace(state, is_claw).await {
            Ok(workspace) => workspace,
            Err(error) => {
                return result_from_menu(
                    state,
                    MenuView::plain(format!("{}{error}", s.session_create_failed_prefix))
                        .with_items(vec![MenuItem::default(s.item_back, "/menu")]),
                );
            }
        };
        let mut cmd = serde_json::json!({
            "cmd": "create_session",
            "agent_type": agent_type,
        });
        // An assistant session with no selection omits the workspace so the
        // device places it in its own default assistant.
        if let Some(workspace) = workspace.as_ref() {
            workspace.apply_to_command(&mut cmd);
        }
        let cmd_json = serde_json::to_string(&cmd).unwrap_or_default();
        match exec_remote_rpc(state, &cmd_json).await {
            Ok(resp) => {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&resp) {
                    if val.get("resp").and_then(|value| value.as_str()) == Some("error") {
                        let message = val
                            .get("message")
                            .and_then(|value| value.as_str())
                            .unwrap_or(s.session_create_failed_prefix);
                        return result_from_menu(
                            state,
                            MenuView::plain(message.to_string())
                                .with_items(vec![MenuItem::default(s.item_back, "/menu")]),
                        );
                    }
                    if let Some(sid) = val.get("session_id").and_then(|v| v.as_str()) {
                        adopt_created_remote_workspace(state, is_claw, &val).await;
                        state.current_session_id = Some(sid.to_string());
                        let body = format!(
                            "{}{}\n\n{}",
                            s.session_created_prefix, session_name, s.session_start_hint
                        );
                        let dev = state.active_remote_device.as_ref().unwrap();
                        let view = MenuView::plain("").with_body(format!(
                            "{}: {}\n{}",
                            s.devices_remote_prefix, dev.device_name, body
                        ));
                        return result_from_menu(state, view);
                    }
                }
                return result_from_menu(state, MenuView::plain(s.session_create_failed_prefix));
            }
            Err(e) => {
                return result_from_menu(
                    state,
                    MenuView::plain(format!("{}{e}", s.session_create_failed_prefix))
                        .with_items(vec![MenuItem::default(s.item_back, "/menu")]),
                );
            }
        }
    }

    // ── Local branch (original logic) ──
    use crate::agentic::coordination::get_global_coordinator;
    use crate::service::workspace::get_global_workspace_service;
    use crate::service_agent_runtime::CoreServiceAgentRuntime;
    use openbitfun_runtime_ports::RemoteSessionWorkspaceIdentity;
    use openbitfun_services_integrations::remote_connect::{
        build_remote_session_create_request, RemoteConnectSubmissionSource,
    };

    let is_claw = agent_type == "Claw";

    let coordinator = match get_global_coordinator() {
        Some(c) => c,
        None => {
            return result_from_menu(state, MenuView::plain(s.session_system_unavailable));
        }
    };

    let workspace_ref = if is_claw {
        if let Some(reference) = state.assistant_workspace_ref() {
            Some(reference)
        } else {
            let ws_service = match get_global_workspace_service() {
                Some(s) => s,
                None => {
                    return result_from_menu(
                        state,
                        MenuView::plain(s.workspace_service_unavailable),
                    );
                }
            };
            let resolved: Option<(String, String, String)> =
                if let Some(primary_ws) = ws_service.get_primary_assistant_workspace().await {
                    Some((
                        primary_ws.id.clone(),
                        primary_ws.root_path.to_string_lossy().to_string(),
                        remote_workspace_display_name(&primary_ws).to_string(),
                    ))
                } else {
                    match ws_service.create_assistant_workspace(None).await {
                        Ok(ws_info) => Some((
                            ws_info.id.clone(),
                            ws_info.root_path.to_string_lossy().to_string(),
                            remote_workspace_display_name(&ws_info).to_string(),
                        )),
                        Err(e) => {
                            return result_from_menu(
                                state,
                                MenuView::plain(format!("{}{e}", s.assistant_create_failed_prefix)),
                            );
                        }
                    }
                };
            if let Some((ref id, ref path, ref name)) = resolved {
                state.current_assistant_id = Some(id.clone());
                state.current_assistant = Some(path.clone());
                state.current_assistant_name = Some(name.clone());
            }
            resolved.map(|(id, path, _)| {
                let mut reference = BotWorkspaceRef::local(path);
                reference.workspace_id = Some(id);
                reference
            })
        }
    } else {
        state.current_workspace.clone()
    };

    let session_name = ""; // The owning runtime chooses the localized default title.

    let Some(workspace_ref) = workspace_ref else {
        let view = if is_claw {
            MenuView::plain(s.no_assistant).with_items(vec![
                MenuItem::primary(s.item_switch_assistant, "/switch"),
                MenuItem::default(s.item_back, "/menu"),
            ])
        } else {
            MenuView::plain(s.no_workspace).with_items(vec![
                MenuItem::primary(s.item_switch_workspace, "/switch"),
                MenuItem::default(s.item_back, "/menu"),
            ])
        };
        return result_from_menu(state, view);
    };

    let record = match resolve_bot_workspace(&workspace_ref).await {
        Ok(record) => record,
        Err(error) => {
            return result_from_menu(
                state,
                MenuView::plain(format!("{}{}", s.session_create_failed_prefix, error)),
            )
        }
    };
    let identity = bot_workspace_ref(&record);
    let request = build_remote_session_create_request(
        session_name,
        agent_type,
        Some(record.root_path.to_string_lossy().into_owned()),
        RemoteSessionWorkspaceIdentity::new(
            identity.remote_connection_id,
            identity.remote_ssh_host,
        )
        .with_workspace_id(Some(record.id)),
        RemoteConnectSubmissionSource::Bot,
    );
    let runtime = match CoreServiceAgentRuntime::agent_runtime(coordinator.clone()) {
        Ok(runtime) => runtime,
        Err(error) => {
            return result_from_menu(
                state,
                MenuView::plain(format!("{}{}", s.session_create_failed_prefix, error)),
            );
        }
    };
    match runtime.create_session(request).await {
        Ok(session) => {
            state.current_session_id = Some(session.session_id.clone());
            let created_name = if session.session_name.trim().is_empty() {
                s.resume_untitled
            } else {
                session.session_name.trim()
            };
            let body = format!(
                "{}{}\n{}{}\n\n{}",
                s.session_created_prefix,
                created_name,
                s.session_workspace_label,
                if is_claw {
                    state
                        .current_assistant_name
                        .clone()
                        .unwrap_or_else(|| short_path_name(&workspace_ref.path))
                } else {
                    short_path_name(&workspace_ref.path)
                },
                s.session_start_hint,
            );
            let view = MenuView::plain("").with_body(body);
            result_from_menu(state, view)
        }
        Err(e) => result_from_menu(
            state,
            MenuView::plain(format!(
                "{}{}",
                s.session_create_failed_prefix,
                CoreServiceAgentRuntime::runtime_error_message(e)
            )),
        ),
    }
}

// ── Cancel ─────────────────────────────────────────────────────────

async fn handle_cancel_task(
    state: &mut BotChatState,
    requested_turn_id: Option<&str>,
    s: &'static BotStrings,
) -> HandleResult {
    use crate::service::remote_connect::remote_server::get_or_init_global_dispatcher;

    let session_id = match state.current_session_id.clone() {
        Some(id) => id,
        None => {
            return result_from_menu(state, MenuView::plain(s.task_no_active));
        }
    };
    if state.active_remote_device.is_some() {
        let command = serde_json::json!({"cmd":"cancel_task","session_id":session_id,"turn_id":requested_turn_id});
        return match exec_remote_rpc(state, &command.to_string()).await {
            Ok(reply)
                if serde_json::from_str::<Value>(&reply)
                    .ok()
                    .is_some_and(|v| v["resp"] == "task_cancelled") =>
            {
                state.clear_pending();
                result_from_menu(state, MenuView::plain(s.task_cancel_requested))
            }
            result => result_from_menu(
                state,
                MenuView::plain(format!(
                    "{}{}",
                    s.task_cancel_failed_prefix,
                    result
                        .err()
                        .unwrap_or_else(|| "Remote cancellation was not accepted".into())
                )),
            ),
        };
    }
    let dispatcher = get_or_init_global_dispatcher();
    match dispatcher.cancel_task(&session_id, requested_turn_id).await {
        Ok(_) => {
            state.clear_pending();
            result_from_menu(state, MenuView::plain(s.task_cancel_requested))
        }
        Err(e) => result_from_menu(
            state,
            MenuView::plain(format!("{}{e}", s.task_cancel_failed_prefix)),
        ),
    }
}

// ── Numeric reply routing ─────────────────────────────────────────

async fn handle_number(state: &mut BotChatState, n: usize, s: &'static BotStrings) -> HandleResult {
    if let Some(pending) = state.pending_action.clone() {
        return route_pending(state, pending, &n.to_string(), s).await;
    }
    // No pending action: 0 always returns to main menu.
    if n == 0 {
        return menu_or_welcome(state, s);
    }
    if n >= 1 && n <= state.last_menu_commands.len() {
        let cmd_str = state.last_menu_commands[n - 1].clone();
        let next_cmd = parse_command(&cmd_str);
        return Box::pin(dispatch(state, next_cmd, vec![])).await;
    }
    handle_chat(state, &n.to_string(), vec![], s).await
}

async fn route_pending(
    state: &mut BotChatState,
    pending: PendingAction,
    raw_input: &str,
    s: &'static BotStrings,
) -> HandleResult {
    match pending {
        PendingAction::ConfirmRemoteTool {
            tool_id,
            action_token,
            description: _,
        } => {
            let command = match raw_input.trim() {
                input if input == "1" || input == format!("approve-tool:{action_token}") => {
                    serde_json::json!({"cmd":"confirm_tool","tool_id":tool_id})
                }
                input if input == "2" || input == format!("reject-tool:{action_token}") => {
                    serde_json::json!({"cmd":"reject_tool","tool_id":tool_id,"reason":"Rejected by bot user"})
                }
                _ => return Box::pin(pending_invalid(state, s)).await,
            };
            let Some(target) = state.pending_remote_target.clone() else {
                // A local turn's approval: answer the permission on this host.
                return answer_local_tool_confirmation(state, &command, s).await;
            };
            match target.rpc(command).await {
                Ok(reply) if reply["resp"] == "interaction_accepted" => {
                    finish_bot_interaction(state, s)
                }
                result => result_from_menu(
                    state,
                    MenuView::plain(format!(
                        "{}{}",
                        s.answers_submit_failed_prefix,
                        result
                            .err()
                            .unwrap_or_else(|| "Invalid remote interaction response".into())
                    )),
                ),
            }
        }
        PendingAction::SelectWorkspace { options } => {
            let parsed: Option<usize> = raw_input.parse().ok();
            match parsed {
                Some(0) => {
                    state.clear_pending();
                    menu_or_welcome(state, s)
                }
                Some(n) if n >= 1 && n <= options.len() => {
                    state.clear_pending();
                    let choice = options[n - 1].clone();
                    select_workspace(state, &choice, s).await
                }
                _ => Box::pin(pending_invalid(state, s)).await,
            }
        }
        PendingAction::SelectAssistant { options } => {
            let parsed: Option<usize> = raw_input.parse().ok();
            match parsed {
                Some(0) => {
                    state.clear_pending();
                    menu_or_welcome(state, s)
                }
                Some(n) if n >= 1 && n <= options.len() => {
                    state.clear_pending();
                    let (path, _) = &options[n - 1];
                    select_assistant(state, path, s).await
                }
                _ => Box::pin(pending_invalid(state, s)).await,
            }
        }
        PendingAction::SelectSession {
            options,
            page,
            has_more,
        } => {
            let parsed: Option<usize> = raw_input.parse().ok();
            match parsed {
                Some(0) if has_more => {
                    state.clear_pending();
                    start_resume(state, page + 1, s).await
                }
                Some(0) => {
                    state.clear_pending();
                    menu_or_welcome(state, s)
                }
                Some(n) if n >= 1 && n <= options.len() => {
                    state.clear_pending();
                    let (id, name) = options[n - 1].clone();
                    select_session(state, &id, &name, s).await
                }
                _ => Box::pin(pending_invalid(state, s)).await,
            }
        }
        PendingAction::AskUserQuestion {
            tool_id,
            questions,
            current_index,
            answers,
            awaiting_custom_text,
            pending_answer,
        } => {
            handle_question_reply(
                state,
                tool_id,
                questions,
                current_index,
                answers,
                awaiting_custom_text,
                pending_answer,
                raw_input,
                s,
            )
            .await
        }
        PendingAction::SelectModel {
            options,
            current_model_id: _,
        } => {
            let parsed: Option<usize> = raw_input.parse().ok();
            match parsed {
                Some(0) => {
                    state.clear_pending();
                    menu_or_welcome(state, s)
                }
                Some(n) if n >= 1 && n <= options.len() => {
                    state.clear_pending();
                    let (model_id, model_name) = options[n - 1].clone();
                    select_model(state, &model_id, &model_name, s).await
                }
                _ => {
                    let trimmed = raw_input.trim();
                    if let Some((model_id, model_name)) =
                        options.iter().find(|(id, _)| id == trimmed).cloned()
                    {
                        state.clear_pending();
                        select_model(state, &model_id, &model_name, s).await
                    } else {
                        Box::pin(pending_invalid(state, s)).await
                    }
                }
            }
        }
        PendingAction::ConfirmModeSwitch {
            target_mode,
            target_cmd,
        } => {
            let parsed: Option<usize> = raw_input.parse().ok();
            match parsed {
                Some(1) => {
                    state.clear_pending();
                    state.display_mode = target_mode;
                    let next_cmd = parse_command(&target_cmd);
                    Box::pin(dispatch(state, next_cmd, vec![])).await
                }
                Some(0) => {
                    state.clear_pending();
                    menu_or_welcome(state, s)
                }
                _ => Box::pin(pending_invalid(state, s)).await,
            }
        }
        PendingAction::SelectDevice { options } => {
            let parsed: Option<usize> = raw_input.parse().ok();
            match parsed {
                Some(n) if n >= 1 && n <= options.len() => {
                    state.clear_pending();
                    let (device_id, device_name) = options[n - 1].clone();
                    if device_id == "local" {
                        // Switch back to local
                        state.select_local_device();
                        let body = s.devices_switched_local.to_string();
                        let mut view = main_menu_view(state, s);
                        view = view.with_body(body);
                        result_from_menu(state, view)
                    } else {
                        // Switch to remote device (strip any route/latency suffix)
                        let clean_name = device_name
                            .split(" · ")
                            .next()
                            .unwrap_or(&device_name)
                            .trim()
                            .to_string();
                        state.select_remote_device(
                            crate::service::remote_connect::bot::RemoteDeviceTarget {
                                device_id: device_id.clone(),
                                device_name: clean_name.clone(),
                            },
                        );
                        let body = format!("{}: {}", s.devices_switched_to, clean_name);
                        let mut view = main_menu_view(state, s);
                        view = view.with_body(body);
                        result_from_menu(state, view)
                    }
                }
                Some(0) => {
                    state.clear_pending();
                    menu_or_welcome(state, s)
                }
                _ => Box::pin(pending_invalid(state, s)).await,
            }
        }
    }
}

/// Answer a tool approval of a turn running on this host through the same
/// interaction owner the mobile and relay surfaces use.
async fn answer_local_tool_confirmation(
    state: &mut BotChatState,
    command: &Value,
    s: &'static BotStrings,
) -> HandleResult {
    use openbitfun_services_integrations::remote_connect::{
        handle_remote_interaction_command, RemoteCommand, RemoteResponse,
    };
    let command = match serde_json::from_value::<RemoteCommand>(command.clone()) {
        Ok(command) => command,
        Err(error) => {
            return result_from_menu(
                state,
                MenuView::plain(format!("{}{error}", s.answers_submit_failed_prefix)),
            )
        }
    };
    let host = crate::service_agent_runtime::CoreServiceAgentRuntime::remote_interaction_host();
    match handle_remote_interaction_command(&host, &command).await {
        RemoteResponse::InteractionAccepted { .. } => finish_bot_interaction(state, s),
        RemoteResponse::Error { message } => {
            // The approval is no longer pending on the host (answered
            // elsewhere or the turn ended); do not keep a dead prompt.
            advance_bot_interaction(
                state,
                format!("{}{message}", s.answers_submit_failed_prefix),
            )
        }
        _ => result_from_menu(
            state,
            MenuView::plain(format!(
                "{}Invalid interaction response",
                s.answers_submit_failed_prefix
            )),
        ),
    }
}

/// Re-show the current pending view with an "invalid input" prefix so the
/// user retains context.  After [`PENDING_INVALID_LIMIT`] consecutive invalid
/// replies the pending state is cleared and the user is returned to the main
/// menu.
async fn pending_invalid(state: &mut BotChatState, s: &'static BotStrings) -> HandleResult {
    state.pending_invalid_count = state.pending_invalid_count.saturating_add(1);
    if state.pending_invalid_count >= PENDING_INVALID_LIMIT {
        state.clear_pending();
        let mut view = main_menu_view(state, s);
        view = view.with_body(s.pending_invalid_after_retries);
        return result_from_menu(state, view);
    }
    // Re-render the pending prompt with an invalid-input notice so the user
    // sees the option list again instead of just an opaque error.
    let pending = match state.pending_action.clone() {
        Some(p) => p,
        None => {
            return result_from_menu(state, main_menu_view(state, s));
        }
    };
    let mut view = match &pending {
        PendingAction::ConfirmRemoteTool {
            action_token,
            description,
            ..
        } => remote_tool_view(action_token, description, s),
        PendingAction::SelectWorkspace { options } => workspace_selection_view(state, options, s),
        PendingAction::SelectAssistant { options } => assistant_selection_view(state, options, s),
        PendingAction::SelectSession {
            options,
            page,
            has_more,
        } => session_selection_view(state, options, *page, *has_more, s),
        PendingAction::AskUserQuestion {
            questions,
            current_index,
            awaiting_custom_text,
            ..
        } => build_question_view(s, questions, *current_index, *awaiting_custom_text),
        PendingAction::SelectModel {
            options,
            current_model_id,
        } => model_selection_view(current_model_id, options, s),
        PendingAction::ConfirmModeSwitch { target_mode, .. } => {
            confirm_mode_switch_view(*target_mode, s)
        }
        PendingAction::SelectDevice { options } => device_selection_view(state, options, s),
    };
    let original_body = view.body.take().unwrap_or_default();
    let new_body = if original_body.is_empty() {
        s.pending_invalid_input.to_string()
    } else {
        format!("{}\n\n{}", s.pending_invalid_input, original_body)
    };
    view = view.with_body(new_body);
    result_from_menu(state, view)
}

// ── Question handling ─────────────────────────────────────────────

fn question_option_line(index: usize, option: &BotQuestionOption) -> String {
    if option.description.is_empty() {
        format!("{}. {}", index + 1, option.label)
    } else {
        format!("{}. {} - {}", index + 1, option.label, option.description)
    }
}

fn build_question_view(
    s: &'static BotStrings,
    questions: &[BotQuestion],
    current_index: usize,
    awaiting_custom_text: bool,
) -> MenuView {
    let question = &questions[current_index];
    let title = format!(
        "{} {}/{}",
        s.question_title,
        current_index + 1,
        questions.len()
    );

    let mut body = String::new();
    if !question.header.is_empty() {
        body.push_str(&question.header);
        body.push('\n');
    }
    body.push_str(&question.question);
    body.push_str("\n\n");
    for (idx, option) in question.options.iter().enumerate() {
        body.push_str(&question_option_line(idx, option));
        body.push('\n');
    }
    body.push_str(&format!(
        "{}. {}\n",
        question.options.len() + 1,
        s.item_other,
    ));

    let footer = if awaiting_custom_text {
        s.footer_question_custom
    } else if question.multi_select {
        s.footer_question_multi
    } else {
        s.footer_question_single
    };

    let mut items: Vec<MenuItem> = Vec::new();
    if !awaiting_custom_text && !question.multi_select {
        for (idx, option) in question.options.iter().enumerate() {
            items.push(MenuItem::default(
                truncate_label(&option.label, 24),
                (idx + 1).to_string(),
            ));
        }
        items.push(MenuItem::default(
            s.item_other,
            (question.options.len() + 1).to_string(),
        ));
    }
    items.push(MenuItem::default(s.item_back, "/menu"));

    MenuView::plain(title)
        .with_numbered_body(body.trim_end().to_string())
        .with_items(items)
        .with_footer(footer)
}

fn parse_question_numbers(input: &str) -> Option<Vec<usize>> {
    let mut result = Vec::new();
    for part in input.split(',') {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        let value = trimmed.parse::<usize>().ok()?;
        result.push(value);
    }
    if result.is_empty() {
        None
    } else {
        Some(result)
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_question_reply(
    state: &mut BotChatState,
    tool_id: String,
    questions: Vec<BotQuestion>,
    current_index: usize,
    answers: Vec<Value>,
    awaiting_custom_text: bool,
    pending_answer: Option<Value>,
    message: &str,
    s: &'static BotStrings,
) -> HandleResult {
    let interaction = if let Some(target) = state.pending_remote_target.as_ref() {
        target.start_question_interaction(&tool_id).await
    } else if let Some(session_id) = state.current_session_id.as_deref() {
        crate::agentic::tools::user_input_manager::get_user_input_manager()
            .start_interaction(session_id, &tool_id)
            .map_err(|error| error.to_string())
    } else {
        Err("Question has no associated session".into())
    };
    let mut result = handle_question_reply_after_interaction(
        state,
        tool_id,
        questions,
        current_index,
        answers,
        awaiting_custom_text,
        pending_answer,
        message,
        s,
    )
    .await;
    if let Err(error) = interaction {
        if matches!(
            state.pending_action,
            Some(PendingAction::AskUserQuestion { .. })
        ) {
            let warning = format!("Question timeout could not be stopped: {error}");
            result.reply = format!("{warning}\n\n{}", result.reply);
            result.menu = result.menu.with_body(result.reply.clone());
        }
    }
    result
}

async fn handle_question_reply_after_interaction(
    state: &mut BotChatState,
    tool_id: String,
    questions: Vec<BotQuestion>,
    current_index: usize,
    mut answers: Vec<Value>,
    awaiting_custom_text: bool,
    pending_answer: Option<Value>,
    message: &str,
    s: &'static BotStrings,
) -> HandleResult {
    let Some(question) = questions.get(current_index).cloned() else {
        return result_from_menu(state, MenuView::plain(s.question_invalid_state));
    };

    if awaiting_custom_text {
        let custom_text = message.trim();
        if custom_text.is_empty() {
            state.set_pending(PendingAction::AskUserQuestion {
                tool_id,
                questions,
                current_index,
                answers,
                awaiting_custom_text: true,
                pending_answer,
            });
            return result_from_menu(state, MenuView::plain(s.question_custom_required));
        }
        let final_value = match pending_answer {
            Some(Value::Array(existing)) => {
                let mut values: Vec<Value> = existing
                    .into_iter()
                    .filter(|v| v.as_str() != Some("Other"))
                    .collect();
                values.push(Value::String(custom_text.to_string()));
                Value::Array(values)
            }
            _ => Value::String(custom_text.to_string()),
        };
        answers.push(final_value);
    } else {
        let selections = match parse_question_numbers(message) {
            Some(values) => values,
            None => {
                state.set_pending(PendingAction::AskUserQuestion {
                    tool_id,
                    questions,
                    current_index,
                    answers,
                    awaiting_custom_text: false,
                    pending_answer: None,
                });
                return Box::pin(pending_invalid(state, s)).await;
            }
        };
        if !question.multi_select && selections.len() != 1 {
            state.set_pending(PendingAction::AskUserQuestion {
                tool_id,
                questions,
                current_index,
                answers,
                awaiting_custom_text: false,
                pending_answer: None,
            });
            return Box::pin(pending_invalid(state, s)).await;
        }
        let other_index = question.options.len() + 1;
        let mut labels = Vec::new();
        let mut includes_other = false;
        for selection in selections {
            if selection == other_index {
                includes_other = true;
                labels.push(Value::String(s.item_other.to_string()));
            } else if selection >= 1 && selection <= question.options.len() {
                labels.push(Value::String(question.options[selection - 1].label.clone()));
            } else {
                state.set_pending(PendingAction::AskUserQuestion {
                    tool_id,
                    questions,
                    current_index,
                    answers,
                    awaiting_custom_text: false,
                    pending_answer: None,
                });
                let _ = other_index;
                return Box::pin(pending_invalid(state, s)).await;
            }
        }
        let pending_answer_next = if question.multi_select {
            Some(Value::Array(labels.clone()))
        } else {
            labels.into_iter().next()
        };
        if includes_other {
            state.set_pending(PendingAction::AskUserQuestion {
                tool_id,
                questions,
                current_index,
                answers,
                awaiting_custom_text: true,
                pending_answer: pending_answer_next,
            });
            return result_from_menu(state, MenuView::plain(s.question_custom_for_other_prefix));
        }
        answers.push(if question.multi_select {
            pending_answer_next.unwrap_or_else(|| Value::Array(Vec::new()))
        } else {
            pending_answer_next.unwrap_or_else(|| Value::String(String::new()))
        });
    }

    if current_index + 1 < questions.len() {
        let view = build_question_view(s, &questions, current_index + 1, false);
        state.set_pending(PendingAction::AskUserQuestion {
            tool_id,
            questions,
            current_index: current_index + 1,
            answers,
            awaiting_custom_text: false,
            pending_answer: None,
        });
        return result_from_menu(state, view);
    }

    if let Some(target) = state.pending_remote_target.clone() {
        let payload: serde_json::Map<String, Value> = answers
            .iter()
            .enumerate()
            .map(|(i, v)| (i.to_string(), v.clone()))
            .collect();
        match target
            .rpc(serde_json::json!({"cmd":"answer_question","tool_id":tool_id,"answers":payload}))
            .await
        {
            Ok(reply)
                if reply["resp"] == "answer_accepted"
                    || reply["resp"] == "interaction_accepted" =>
            {
                return finish_bot_interaction(state, s);
            }
            result => {
                return result_from_menu(
                    state,
                    MenuView::plain(format!(
                        "{}{}",
                        s.answers_submit_failed_prefix,
                        result
                            .err()
                            .unwrap_or_else(|| "Invalid remote answer response".into())
                    )),
                )
            }
        }
    }
    let result = submit_question_answers(&tool_id, &answers, s).await;
    if result.reply == s.answers_submitted {
        finish_bot_interaction(state, s)
    } else {
        result
    }
}

async fn submit_question_answers(
    tool_id: &str,
    answers: &[Value],
    s: &'static BotStrings,
) -> HandleResult {
    use crate::agentic::tools::user_input_manager::get_user_input_manager;

    let mut payload = serde_json::Map::new();
    for (idx, value) in answers.iter().enumerate() {
        payload.insert(idx.to_string(), value.clone());
    }
    let manager = get_user_input_manager();
    match manager.send_answer(tool_id, Value::Object(payload)) {
        Ok(_) => HandleResult {
            reply: s.answers_submitted.to_string(),
            actions: vec![],
            forward_to_session: None,
            menu: MenuView::plain(s.answers_submitted),
        },
        Err(e) => HandleResult {
            reply: format!("{}{e}", s.answers_submit_failed_prefix),
            actions: vec![],
            forward_to_session: None,
            menu: MenuView::plain(format!("{}{e}", s.answers_submit_failed_prefix)),
        },
    }
}

// ── Free-form chat handling ───────────────────────────────────────

async fn handle_chat(
    state: &mut BotChatState,
    message: &str,
    image_contexts: Vec<crate::agentic::image_analysis::ImageContextData>,
    s: &'static BotStrings,
) -> HandleResult {
    if message.starts_with("approve-tool:") || message.starts_with("reject-tool:") {
        let matches_pending = state
            .pending_action
            .as_ref()
            .is_some_and(|pending| match pending {
                PendingAction::ConfirmRemoteTool { action_token, .. } => {
                    message == format!("approve-tool:{action_token}")
                        || message == format!("reject-tool:{action_token}")
                }
                _ => false,
            });
        if !matches_pending {
            return result_from_menu(state, MenuView::plain(s.pending_invalid_input));
        }
    }
    // Blocking host interactions (questions & tool approvals) must always
    // consume the reply. For non-blocking navigation pickers, a natural-language
    // chat message escapes the picker cleanly instead of being discarded as
    // "invalid input" (preserving exact legacy model_id button callbacks).
    if let Some(pending) = state.pending_action.clone() {
        let keep_in_pending = match &pending {
            PendingAction::AskUserQuestion { .. } | PendingAction::ConfirmRemoteTool { .. } => true,
            PendingAction::SelectModel { options, .. } => {
                let trimmed = message.trim();
                options.iter().any(|(id, _)| id == trimmed)
            }
            PendingAction::SelectWorkspace { .. }
            | PendingAction::SelectAssistant { .. }
            | PendingAction::SelectSession { .. }
            | PendingAction::SelectDevice { .. }
            | PendingAction::ConfirmModeSwitch { .. } => false,
        };
        if keep_in_pending {
            return route_pending(state, pending, message, s).await;
        }
        state.clear_pending();
    }

    // ── Remote device branch ──
    // When switched to a remote device, run the turn directly on that device
    // over OpenBitFun Link (preferring native push via `bot_channel_run_turn`,
    // falling back to legacy `send_message` + poll only for older 2.0 peers).
    if let Some(device) = state.active_remote_device.as_ref() {
        // Session maintenance always belongs to the selected runtime.
        if let Some((command, arg)) = crate::agentic::session_policy::parse_session_command(message)
        {
            if command == crate::agentic::session_policy::SessionCommandId::Prune {
                let Some(session_id) = state.current_session_id.as_deref() else {
                    return result_from_menu(state, need_session_view(state, s));
                };
                if let Some(port) = super::bot_fleet_port() {
                    let text = match remote_prune(
                        port.as_ref(),
                        &device.device_id,
                        session_id,
                        arg.as_deref(),
                        s,
                    )
                    .await
                    {
                        Ok(reply) => reply,
                        Err(error) => format!("{}{error}", s.session_command_failed_prefix),
                    };
                    return result_from_menu(state, MenuView::plain(text));
                }
            }
            return result_from_menu(state, MenuView::plain(s.session_command_remote_unsupported));
        }
        let session_id = match state.current_session_id.clone() {
            Some(id) => id,
            None => return result_from_menu(state, need_session_view(state, s)),
        };
        let remote_target = match (state.relay_url.clone(), state.delegated_account.clone()) {
            (Some(relay_url), Some(account)) => RemoteBotTarget {
                relay_url,
                account,
                session_id: session_id.clone(),
                device_id: device.device_id.clone(),
                device_name: device.device_name.clone(),
            },
            _ if super::bot_fleet_port().is_some() => remote_target_for_pushed_device(
                device.device_id.clone(),
                device.device_name.clone(),
                session_id.clone(),
            ),
            _ => return result_from_menu(state, devices_unavailable_view(s)),
        };
        let forward = ForwardRequest {
            remote_target: Some(remote_target),
            session_id,
            content: message.to_string(),
            agent_type: String::new(),
            turn_id: format!("turn_{}", uuid::Uuid::new_v4()),
            image_contexts,
        };
        result_from_menu_with_forward(state, MenuView::default(), Some(forward))
    } else {
        // ── Local branch (original logic) ──

        if state.display_mode == BotDisplayMode::Pro && state.current_workspace.is_none() {
            return result_from_menu(
                state,
                MenuView::plain(s.no_workspace).with_items(vec![
                    MenuItem::primary(s.item_switch_workspace, "/switch"),
                    MenuItem::default(s.item_back, "/menu"),
                ]),
            );
        }
        if state.current_session_id.is_none() {
            return result_from_menu(state, need_session_view(state, s));
        }

        let session_id = state.current_session_id.clone().unwrap();
        if let Some((command, arg)) = crate::agentic::session_policy::parse_session_command(message)
        {
            return run_session_command(state, &session_id, command, arg.as_deref(), s).await;
        }
        let turn_id = format!("turn_{}", uuid::Uuid::new_v4());

        let agent_type =
            match crate::service_agent_runtime::CoreServiceAgentRuntime::bot_dialog_agent(
                &session_id,
                None,
            )
            .await
            {
                Ok(Some(agent)) => agent,
                Ok(None) => {
                    return result_from_menu(state, MenuView::plain(s.acp_chat_unsupported))
                }
                Err(error) => {
                    return result_from_menu(
                        state,
                        MenuView::plain(format!("{}{error}", s.send_failed_prefix)),
                    )
                }
            };

        // Intentionally do NOT send a "Processing..." / "Queued" interstitial
        // message with a Cancel-task menu. The session manager queues new user
        // messages automatically: the user can simply send another message and
        // it will be processed once the current atomic step finishes. Showing
        // a cancel button adds noise (especially on WeChat where every reply
        // costs a context_token slot) without giving the user anything they
        // actually need. The empty `MenuView::default()` here is silently
        // dropped by every adapter's `send_handle_result` (see the
        // empty-text guards in weixin.rs / feishu.rs / telegram.rs).
        let view = MenuView::default();

        let forward = ForwardRequest {
            remote_target: None,
            session_id,
            content: message.to_string(),
            agent_type,
            turn_id,
            image_contexts,
        };

        result_from_menu_with_forward(state, view, Some(forward))
    } // end local branch
}

async fn remote_prune(
    port: &dyn super::BotFleetPort,
    device: &str,
    session_id: &str,
    arg: Option<&str>,
    s: &BotStrings,
) -> Result<String, String> {
    let commands = port
        .call_fleet(
            device,
            "list_session_commands",
            serde_json::json!({"request": {"sessionId": session_id}}),
        )
        .await?;
    let Some(descriptor) = commands
        .as_array()
        .and_then(|rows| rows.iter().find(|row| row["id"] == "prune"))
    else {
        return Ok(s.session_command_prune_unsupported.into());
    };
    if descriptor["available"] == false {
        return Ok(s.session_command_busy.into());
    }
    let response = port
        .call_fleet(
            device,
            "execute_session_command",
            serde_json::json!({"request": {"sessionId": session_id, "id": "prune", "arg": arg}}),
        )
        .await?;
    let result =
        serde_json::from_value(response["prune"].clone()).map_err(|error| error.to_string())?;
    Ok(prune_reply(result, s))
}

fn prune_reply(
    result: openbitfun_product_domains::context_prune::ContextPruneResult,
    s: &BotStrings,
) -> String {
    let mut message = s
        .session_command_pruned
        .replace("{turns}", &result.recent_turns.to_string())
        .replace("{users}", &result.earlier_user_messages.to_string())
        .replace("{images}", &result.images_replaced.to_string());
    if result.exceeds_window {
        message.push(' ');
        message.push_str(s.session_command_prune_smaller);
    }
    message
}

/// Execute a session command through the same owner as the composer.
async fn run_session_command(
    state: &mut BotChatState,
    session_id: &str,
    command: crate::agentic::session_policy::SessionCommandId,
    arg: Option<&str>,
    s: &'static BotStrings,
) -> HandleResult {
    use crate::agentic::coordination::{
        get_global_scheduler, DialogTriggerSource, SessionCommandOutcome, SESSION_COMMAND_BUSY_CODE,
    };
    let Some(scheduler) = get_global_scheduler() else {
        return result_from_menu(
            state,
            MenuView::plain(format!(
                "{}Dialog scheduler is not initialized",
                s.session_command_failed_prefix
            )),
        );
    };
    let text = match scheduler
        .execute_session_command(session_id, command, arg, DialogTriggerSource::Bot)
        .await
    {
        Ok(SessionCommandOutcome::Pruned { prune }) => prune_reply(prune, s),
        Ok(SessionCommandOutcome::CompactionStarted { .. }) => {
            s.session_command_compact_started.to_string()
        }
        Ok(SessionCommandOutcome::InitStarted { .. }) => s.session_command_init_started.to_string(),
        Ok(SessionCommandOutcome::Reloaded { .. }) => s.session_command_reloaded.to_string(),
        Err(error) if error.to_string().contains(SESSION_COMMAND_BUSY_CODE) => {
            s.session_command_busy.to_string()
        }
        Err(error) => format!("{}{error}", s.session_command_failed_prefix),
    };
    result_from_menu(state, MenuView::plain(text))
}

// ── Forwarded turn execution & cross-device push ──────────────────

/// Constructs an immutable `RemoteBotTarget` for OpenBitFun 2.0 Link-routed
/// interactions and file reads (no legacy 1.x relay URL or delegated token).
pub(crate) fn remote_target_for_pushed_device(
    device_id: String,
    device_name: String,
    session_id: String,
) -> RemoteBotTarget {
    RemoteBotTarget {
        relay_url: String::new(),
        device_id,
        device_name,
        session_id,
        account: crate::service::remote_connect::AccountSession::new(
            String::new(),
            String::new(),
            [0u8; 32],
        )
        .into(),
    }
}

/// Converts a pushed cross-device `BotChannelDeliveryPayload::Interaction` into
/// a renderable `BotInteractiveRequest` on the live channel owner.
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_pushed_interaction(
    session_id: &str,
    source_device_id: &str,
    source_device_name: &str,
    local_device_id: Option<&str>,
    tool_id: String,
    tool_name: String,
    status: String,
    input_preview: Option<String>,
    tool_input: Option<Value>,
    language: BotLanguage,
) -> Option<BotInteractiveRequest> {
    let s = strings_for(language);
    let tool = openbitfun_services_integrations::remote_connect::RemoteToolStatus {
        id: tool_id,
        name: tool_name,
        status,
        duration_ms: None,
        start_ms: None,
        input_preview,
        tool_input,
        plan: None,
    };
    let (mut view, pending_action) = blocked_tool_interaction(&tool, s)?;
    let is_remote =
        !source_device_id.trim().is_empty() && local_device_id != Some(source_device_id);
    let remote_target = if is_remote {
        let display_name = if source_device_name.trim().is_empty() {
            source_device_id.to_string()
        } else {
            source_device_name.trim().to_string()
        };
        view.title = format!("{display_name} · {session_id} · {}", view.title);
        Some(remote_target_for_pushed_device(
            source_device_id.to_string(),
            display_name,
            session_id.to_string(),
        ))
    } else {
        None
    };
    Some(BotInteractiveRequest {
        remote_target,
        reply: view.render_text_block(),
        actions: view.items.iter().cloned().map(BotAction::from).collect(),
        menu: view,
        pending_action,
    })
}

fn is_unsupported_push_turn_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("unknown command")
        || lower.contains("unsupported")
        || lower.contains("no handler")
        || lower.contains("not implemented")
        || lower.contains("command_not_found")
}

/// Attempts to submit a cross-device bot turn via `bot_channel_run_turn` so the
/// executing runtime device streams completed plain-text segments, interactions,
/// and final results directly back to the account IM channel via
/// `fleet_bot_deliver` with zero polling.
///
/// Returns `None` when no Fleet port is installed or when the target is an
/// older 2.0 build that does not implement `bot_channel_run_turn` yet, letting
/// the caller fall back seamlessly to legacy polling.
pub(crate) async fn try_start_remote_push_turn(
    forward: &ForwardRequest,
    reply_bot_type: &str,
    reply_chat_id: &str,
) -> Option<Result<openbitfun_product_domains::fleet::BotChannelRunTurnResponse, String>> {
    let port = super::bot_fleet_port()?;
    try_start_remote_push_turn_with_port(port.as_ref(), forward, reply_bot_type, reply_chat_id)
        .await
}

async fn try_start_remote_push_turn_with_port(
    port: &dyn super::BotFleetPort,
    forward: &ForwardRequest,
    reply_bot_type: &str,
    reply_chat_id: &str,
) -> Option<Result<openbitfun_product_domains::fleet::BotChannelRunTurnResponse, String>> {
    use openbitfun_product_domains::fleet::{BotChannelRunTurnRequest, BotChannelRunTurnResponse};

    let target = forward.remote_target.as_ref()?;
    let image_contexts: Vec<Value> = forward
        .image_contexts
        .iter()
        .filter_map(|ctx| serde_json::to_value(ctx).ok())
        .collect();
    let request = BotChannelRunTurnRequest {
        session_id: forward.session_id.clone(),
        content: forward.content.clone(),
        turn_id: forward.turn_id.clone(),
        agent_type: (!forward.agent_type.trim().is_empty()).then(|| forward.agent_type.clone()),
        image_contexts,
        reply_bot_type: reply_bot_type.to_string(),
        reply_chat_id: reply_chat_id.to_string(),
    };
    let args = serde_json::json!({ "request": request });
    match port
        .call_fleet(&target.device_id, "bot_channel_run_turn", args)
        .await
    {
        Ok(value) => match serde_json::from_value::<BotChannelRunTurnResponse>(value) {
            Ok(resp) => Some(Ok(resp)),
            Err(err) => Some(Err(format!(
                "Invalid bot_channel_run_turn response from {}: {err}",
                target.device_name
            ))),
        },
        Err(err) if is_unsupported_push_turn_error(&err) => {
            info!(
                "Peer {} does not support bot_channel_run_turn yet; falling back to legacy remote poll: {err}",
                target.device_id
            );
            None
        }
        Err(err) => Some(Err(err)),
    }
}

type BlockedToolCallback = Arc<
    dyn Fn(
            openbitfun_services_integrations::remote_connect::RemoteToolStatus,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>
        + Send
        + Sync,
>;

fn tool_is_user_blocking(
    tool: &openbitfun_services_integrations::remote_connect::RemoteToolStatus,
) -> bool {
    if tool.status == "pending_confirmation" {
        return true;
    }
    tool.name == "AskUserQuestion"
        && tool.status == "running"
        && tool
            .tool_input
            .as_ref()
            .and_then(|input| input.get("questions"))
            .and_then(|value| serde_json::from_value::<Vec<BotQuestion>>(value.clone()).ok())
            .is_some()
}

async fn present_blocked_tools_via_callback(
    tools: &[openbitfun_services_integrations::remote_connect::RemoteToolStatus],
    interactions: &mut TurnInteractions,
    on_blocked_tool: Option<&BlockedToolCallback>,
) {
    let Some(callback) = on_blocked_tool else {
        return;
    };
    let mut blocked = Vec::new();
    for tool in tools {
        if !tool_is_user_blocking(tool) {
            continue;
        }
        blocked.push(tool.id.as_str());
        if !interactions.presentation_due(&tool.id) {
            continue;
        }
        callback(tool.clone()).await;
        interactions.record(&tool.id);
    }
    interactions.retain_blocked(&blocked);
}

async fn deliver_final_result_with_retry(
    port: &dyn super::BotFleetPort,
    request: openbitfun_product_domains::fleet::BotChannelDeliverRequest,
) {
    const RETRY_DELAYS_SECS: &[u64] = &[0, 1, 3, 5];
    for (attempt, delay_secs) in RETRY_DELAYS_SECS.iter().enumerate() {
        if *delay_secs > 0 {
            tokio::time::sleep(std::time::Duration::from_secs(*delay_secs)).await;
        }
        match port.deliver_to_channel(request.clone()).await {
            Ok(_) => return,
            Err(err) => {
                warn!(
                    "Failed to deliver pushed bot final result (attempt {}): bot_type={}, error={err}",
                    attempt + 1,
                    request.bot_type
                );
            }
        }
    }
}

/// Executes a bot turn natively on this runtime device (`bot_channel_run_turn`)
/// and pushes completed plain-text segments, blocking interactions, and the
/// final result directly to the account IM channel via `fleet_bot_deliver`.
pub async fn run_bot_channel_turn(
    request: openbitfun_product_domains::fleet::BotChannelRunTurnRequest,
) -> Result<openbitfun_product_domains::fleet::BotChannelRunTurnResponse, String> {
    use crate::service::remote_connect::remote_server::get_or_init_global_dispatcher;
    use openbitfun_product_domains::fleet::{
        BotChannelDeliverRequest, BotChannelDeliveryPayload, BotChannelRunTurnResponse,
    };
    use openbitfun_services_integrations::remote_connect::{
        RemoteConnectSubmissionSource, RemoteDialogSubmitOutcome,
    };

    super::super::device::require_remote_control().map_err(|err| err.to_string())?;
    let port = super::bot_fleet_port()
        .ok_or_else(|| "Fleet delivery port is unavailable on this device".to_string())?;

    let session_id = request.session_id.trim().to_string();
    if session_id.is_empty() {
        return Err("sessionId is required".to_string());
    }
    let reply_bot_type = request.reply_bot_type.trim().to_ascii_lowercase();
    if reply_bot_type.is_empty() {
        return Err("replyBotType is required".to_string());
    }
    let reply_chat_id = request.reply_chat_id.trim().to_string();
    let turn_id = if request.turn_id.trim().is_empty() {
        format!("turn_{}", uuid::Uuid::new_v4())
    } else {
        request.turn_id.trim().to_string()
    };

    let requested = request
        .agent_type
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let Some(agent_type) = crate::service_agent_runtime::CoreServiceAgentRuntime::bot_dialog_agent(
        &session_id,
        requested,
    )
    .await?
    else {
        return Err(strings_for(current_bot_language().await)
            .acp_chat_unsupported
            .into());
    };
    let mut image_contexts = Vec::with_capacity(request.image_contexts.len());
    for raw in request.image_contexts {
        let parsed: crate::agentic::image_analysis::ImageContextData = serde_json::from_value(raw)
            .map_err(|err| format!("Invalid image context payload: {err}"))?;
        image_contexts.push(parsed);
    }

    super::mark_bot_owned_turn(&turn_id);

    let dispatcher = get_or_init_global_dispatcher();
    let tracker = dispatcher.ensure_tracker(&session_id);
    let event_rx = tracker.subscribe();

    let submission = dispatcher
        .send_message(
            &session_id,
            request.content,
            Some(&agent_type),
            image_contexts,
            RemoteConnectSubmissionSource::Bot,
            Some(turn_id.clone()),
        )
        .await
        .map_err(|err| err.to_string())?;

    if matches!(submission, RemoteDialogSubmitOutcome::Steered { .. }) {
        return Ok(BotChannelRunTurnResponse {
            status: "steered".to_string(),
            turn_id,
        });
    }

    let source_device_id = port
        .local_device_id()
        .await
        .or_else(|| {
            crate::service::remote_connect::DeviceIdentity::from_current_machine()
                .ok()
                .map(|identity| identity.device_id)
        })
        .unwrap_or_default();
    let source_device_name = port
        .navigator()
        .await
        .and_then(|nav| {
            nav.devices
                .into_iter()
                .find(|device| device.is_client_device || device.device_id == source_device_id)
                .map(|device| device.name)
                .filter(|name| !name.trim().is_empty())
        })
        .or_else(|| {
            crate::service::remote_connect::DeviceIdentity::from_current_machine()
                .ok()
                .map(|identity| identity.device_name)
                .filter(|name| !name.trim().is_empty())
        })
        .unwrap_or_else(|| source_device_id.clone());

    let chat_id_opt = (!reply_chat_id.is_empty()).then_some(reply_chat_id);
    let spawned_turn_id = turn_id.clone();

    tokio::spawn(async move {
        let language = current_bot_language().await;
        let s = strings_for(language);

        let port_msg = port.clone();
        let bot_type_msg = reply_bot_type.clone();
        let chat_id_msg = chat_id_opt.clone();
        let turn_id_msg = spawned_turn_id.clone();
        let device_name_msg = source_device_name.clone();
        let message_sender: BotTurnMessageSender = Arc::new(move |msg: BotTurnMessage| {
            let port_msg = port_msg.clone();
            let bot_type_msg = bot_type_msg.clone();
            let chat_id_msg = chat_id_msg.clone();
            let turn_id_msg = turn_id_msg.clone();
            let device_name_msg = device_name_msg.clone();
            Box::pin(async move {
                let payload = match msg {
                    BotTurnMessage::TextSegment(text) => {
                        BotChannelDeliveryPayload::ProcessSegment {
                            turn_id: turn_id_msg,
                            text,
                        }
                    }
                    BotTurnMessage::SystemNotice(text) => {
                        let prefixed = if device_name_msg.trim().is_empty() {
                            text
                        } else {
                            format!("{device_name_msg} · {text}")
                        };
                        BotChannelDeliveryPayload::SystemNotice {
                            turn_id: turn_id_msg,
                            text: prefixed,
                        }
                    }
                };
                if let Err(err) = port_msg
                    .deliver_to_channel(BotChannelDeliverRequest {
                        bot_type: bot_type_msg.clone(),
                        chat_id: chat_id_msg,
                        payload,
                    })
                    .await
                {
                    warn!(
                        "Failed to push bot turn segment to account IM channel: bot_type={bot_type_msg}, error={err}"
                    );
                }
            })
        });

        let port_int = port.clone();
        let bot_type_int = reply_bot_type.clone();
        let chat_id_int = chat_id_opt.clone();
        let turn_id_int = spawned_turn_id.clone();
        let session_id_int = session_id.clone();
        let device_id_int = source_device_id.clone();
        let device_name_int = source_device_name.clone();
        let on_blocked_tool: BlockedToolCallback = Arc::new(move |tool| {
            let port_int = port_int.clone();
            let bot_type_int = bot_type_int.clone();
            let chat_id_int = chat_id_int.clone();
            let turn_id_int = turn_id_int.clone();
            let session_id_int = session_id_int.clone();
            let device_id_int = device_id_int.clone();
            let device_name_int = device_name_int.clone();
            Box::pin(async move {
                let req = BotChannelDeliverRequest {
                    bot_type: bot_type_int.clone(),
                    chat_id: chat_id_int,
                    payload: BotChannelDeliveryPayload::Interaction {
                        turn_id: turn_id_int,
                        session_id: session_id_int,
                        source_device_id: device_id_int,
                        source_device_name: device_name_int,
                        tool_id: tool.id,
                        tool_name: tool.name,
                        status: tool.status,
                        input_preview: tool.input_preview,
                        tool_input: tool.tool_input,
                    },
                };
                if let Err(err) = port_int.deliver_to_channel(req).await {
                    warn!(
                        "Failed to push bot interaction prompt to account IM channel: bot_type={bot_type_int}, error={err}"
                    );
                }
            })
        });

        let result = watch_local_turn_events(
            &dispatcher,
            tracker,
            event_rx,
            &session_id,
            &spawned_turn_id,
            || true,
            Some(on_blocked_tool),
            Some(message_sender),
            s,
        )
        .await;

        let final_req = BotChannelDeliverRequest {
            bot_type: reply_bot_type,
            chat_id: chat_id_opt,
            payload: BotChannelDeliveryPayload::FinalResult {
                turn_id: spawned_turn_id,
                session_id,
                source_device_id,
                display_text: result.display_text,
                full_text: result.full_text,
                completed_tool_ids: result.completed_remote_tools,
            },
        };
        deliver_final_result_with_retry(port.as_ref(), final_req).await;
    });

    Ok(BotChannelRunTurnResponse {
        status: "started".to_string(),
        turn_id,
    })
}

pub(crate) async fn execute_forwarded_turn(
    forward: ForwardRequest,
    interaction_handler: Option<BotInteractionHandler>,
    message_sender: Option<BotTurnMessageSender>,
    runtime_fence: &super::BotRuntimeFence,
    identity_epoch: u64,
) -> ForwardedTurnResult {
    execute_forwarded_turn_with_submission(
        forward,
        interaction_handler,
        message_sender,
        runtime_fence,
        identity_epoch,
        None,
    )
    .await
}

/// Notify an ingress queue after admission, without holding it for model output
/// or a user interaction. Dropping the sender also releases failed/cancelled input.
pub(crate) async fn execute_forwarded_turn_with_submission(
    forward: ForwardRequest,
    interaction_handler: Option<BotInteractionHandler>,
    message_sender: Option<BotTurnMessageSender>,
    runtime_fence: &super::BotRuntimeFence,
    identity_epoch: u64,
    submission_finished: Option<tokio::sync::oneshot::Sender<()>>,
) -> ForwardedTurnResult {
    if !runtime_fence.is_lifecycle_current() || runtime_fence.identity_epoch() != identity_epoch {
        return ForwardedTurnResult {
            completed_remote_tools: Vec::new(),
            display_text: String::new(),
            full_text: String::new(),
        };
    }
    if forward.remote_target.is_some() {
        return execute_remote_forward(
            forward,
            interaction_handler,
            message_sender,
            runtime_fence,
            identity_epoch,
            submission_finished,
        )
        .await;
    }
    use crate::service::remote_connect::remote_server::get_or_init_global_dispatcher;
    use openbitfun_services_integrations::remote_connect::RemoteConnectSubmissionSource;

    let language = current_bot_language().await;
    let s = strings_for(language);

    super::mark_bot_owned_turn(&forward.turn_id);

    let dispatcher = get_or_init_global_dispatcher();
    let tracker = dispatcher.ensure_tracker(&forward.session_id);
    let event_rx = tracker.subscribe();

    let target_turn_id = forward.turn_id.clone();

    let submission = dispatcher
        .send_message(
            &forward.session_id,
            forward.content,
            Some(&forward.agent_type),
            forward.image_contexts,
            RemoteConnectSubmissionSource::Bot,
            Some(forward.turn_id.clone()),
        )
        .await;
    drop(submission_finished);
    match submission {
        Err(e) => {
            let msg = format!("{}{e}", s.send_failed_prefix);
            return ForwardedTurnResult {
                completed_remote_tools: Vec::new(),
                display_text: msg.clone(),
                full_text: msg,
            };
        }
        // The message joined the running turn, whose own watcher reports the
        // result; watching it here too would deliver that answer twice.
        Ok(
            openbitfun_services_integrations::remote_connect::RemoteDialogSubmitOutcome::Steered {
                ..
            },
        ) => {
            return ForwardedTurnResult {
                completed_remote_tools: Vec::new(),
                display_text: s.message_steered.to_string(),
                full_text: String::new(),
            };
        }
        Ok(_) => {}
    }

    let on_blocked_tool = interaction_handler.map(|handler| -> BlockedToolCallback {
        Arc::new(move |tool| {
            let handler = handler.clone();
            Box::pin(async move {
                if let Some((view, pending_action)) = blocked_tool_interaction(&tool, s) {
                    handler(BotInteractiveRequest {
                        remote_target: None,
                        reply: view.render_text_block(),
                        actions: view.items.iter().cloned().map(BotAction::from).collect(),
                        menu: view,
                        pending_action,
                    })
                    .await;
                }
            })
        })
    });

    watch_local_turn_events(
        &dispatcher,
        tracker,
        event_rx,
        &forward.session_id,
        &target_turn_id,
        || runtime_fence.is_lifecycle_current() && runtime_fence.identity_epoch() == identity_epoch,
        on_blocked_tool,
        message_sender,
        s,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn watch_local_turn_events<F>(
    dispatcher: &crate::service::remote_connect::remote_server::RemoteExecutionDispatcher,
    tracker: Arc<openbitfun_services_integrations::remote_connect::RemoteSessionStateTracker>,
    mut event_rx: tokio::sync::broadcast::Receiver<
        crate::service::remote_connect::remote_server::TrackerEvent,
    >,
    session_id: &str,
    target_turn_id: &str,
    is_current: F,
    on_blocked_tool: Option<BlockedToolCallback>,
    message_sender: Option<BotTurnMessageSender>,
    s: &'static BotStrings,
) -> ForwardedTurnResult
where
    F: Fn() -> bool,
{
    use crate::service::remote_connect::remote_server::TrackerEvent;
    use openbitfun_services_integrations::remote_connect::bot::delivery::TurnSegmentAccumulator;

    // No wall-clock cap: a long turn keeps running on this host, so the chat
    // is told once that it is still running and receives the result when the
    // turn settles. The tick keeps the watcher fenced to the bot lifecycle,
    // surfaces blocked tools, and observes a settlement whose event was lost.
    let started = std::time::Instant::now();
    let mut still_running_sent = false;
    let mut interactions = TurnInteractions::default();
    let mut tick = tokio::time::interval(LOCAL_TURN_TICK);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_settle_probe = std::time::Instant::now();
    let mut settle_watch = LocalSettleWatch::default();
    let failed = |interactions: &TurnInteractions, error: &str| {
        let msg = format!("{}{}", s.error_prefix, error);
        ForwardedTurnResult {
            completed_remote_tools: interactions.tool_ids(),
            display_text: msg.clone(),
            full_text: msg,
        }
    };
    let cancelled = |interactions: &TurnInteractions| ForwardedTurnResult {
        completed_remote_tools: interactions.tool_ids(),
        display_text: s.task_cancelled.to_string(),
        full_text: s.task_cancelled.to_string(),
    };
    // The watcher stops without a turn result; `notice` tells the chat why.
    let ended = |interactions: &TurnInteractions, notice: &str| ForwardedTurnResult {
        completed_remote_tools: interactions.tool_ids(),
        display_text: notice.to_string(),
        full_text: String::new(),
    };

    let mut segments = TurnSegmentAccumulator::default();

    let streams_our_turn = || {
        tracker
            .snapshot_active_turn()
            .map(|st| st.turn_id == target_turn_id)
            .unwrap_or(false)
    };

    loop {
        let received = tokio::select! {
            received = event_rx.recv() => received,
            _ = tick.tick() => {
                if !is_current() {
                    return ForwardedTurnResult {
                        completed_remote_tools: Vec::new(),
                        display_text: String::new(),
                        full_text: String::new(),
                    };
                }
                let snapshot = tracker.snapshot_active_turn();
                let ours_active = snapshot
                    .as_ref()
                    .is_some_and(|turn| turn.turn_id == target_turn_id);
                let other_running = snapshot.as_ref().is_some_and(|turn| {
                    turn.turn_id != target_turn_id && turn.status == "active"
                });
                let settled = match snapshot.filter(|turn| turn.turn_id == target_turn_id) {
                    Some(turn) => {
                        present_blocked_tools_via_callback(
                            &turn.tools,
                            &mut interactions,
                            on_blocked_tool.as_ref(),
                        )
                        .await;
                        match turn.status.as_str() {
                            "failed" => {
                                return failed(&interactions, &turn.error.unwrap_or_default())
                            }
                            "cancelled" => return cancelled(&interactions),
                            "completed" => true,
                            _ => false,
                        }
                    }
                    // Another turn is running: ours is queued behind it or
                    // settled already, and is read once nothing runs.
                    None if other_running && local_session_busy_or_queued(session_id) => false,
                    None if last_settle_probe.elapsed() >= LOCAL_SETTLE_PROBE => {
                        last_settle_probe = std::time::Instant::now();
                        let probe =
                            probe_local_turn(dispatcher, session_id, target_turn_id).await;
                        // Without a wall-clock cap the watcher must end on
                        // facts instead of probing forever.
                        match settle_watch.observe(probe, local_session_busy_or_queued(session_id))
                        {
                            LocalSettleVerdict::Wait => false,
                            LocalSettleVerdict::Settled(turn) => match turn.status.as_str() {
                                "failed" | "error" => {
                                    return failed(
                                        &interactions,
                                        &turn.error.unwrap_or_default(),
                                    )
                                }
                                "cancelled" => return cancelled(&interactions),
                                _ => true,
                            },
                            LocalSettleVerdict::SessionUnavailable => {
                                warn!(
                                    "Bot turn watcher ended: session is no longer available on this host: session_id={}, turn_id={}",
                                    session_id, target_turn_id
                                );
                                // The turn was not cancelled; say what is known.
                                return ended(&interactions, s.session_unavailable_on_host);
                            }
                            LocalSettleVerdict::NotRun => {
                                warn!(
                                    "Bot turn watcher ended: turn is neither queued nor running on this host: session_id={}, turn_id={}",
                                    session_id, target_turn_id
                                );
                                return ended(&interactions, s.turn_not_run);
                            }
                        }
                    }
                    None => false,
                };
                if settled {
                    // Keep streamed text that is still queued behind the
                    // settlement observed here.
                    while let Ok(event) = event_rx.try_recv() {
                        if let TrackerEvent::TextChunk(text) = event {
                            if streams_our_turn() {
                                segments.push_chunk(&text);
                            }
                        }
                    }
                    break;
                }
                // Only a turn seen running is said to be still running; a
                // message still queued behind other work is not.
                if !still_running_sent
                    && ours_active
                    && started.elapsed() >= STILL_RUNNING_NOTICE_AFTER
                {
                    still_running_sent = true;
                    if let Some(sender) = message_sender.as_ref() {
                        sender(BotTurnMessage::SystemNotice(
                            s.turn_still_running.to_string(),
                        ))
                        .await;
                    }
                }
                continue;
            }
        };
        match received {
            Ok(event) => match event {
                TrackerEvent::ThinkingChunk(_) => {
                    if !streams_our_turn() {
                        continue;
                    }
                    // If the model emitted plain text and then began a new
                    // interleaved thinking block, that plain-text segment
                    // is complete and can be sent right away.
                    if let Some(seg) = segments.finish_in_progress_segment() {
                        if let Some(sender) = message_sender.as_ref() {
                            sender(BotTurnMessage::TextSegment(seg)).await;
                        }
                    }
                }
                TrackerEvent::ThinkingEnd => {
                    // Thinking summaries are intentionally not sent to IM
                    // chats; users receive each completed plain-text segment
                    // live instead.
                }
                TrackerEvent::TextChunk(t) => {
                    if !streams_our_turn() {
                        continue;
                    }
                    segments.push_chunk(&t);
                }
                TrackerEvent::ModelRoundAttemptSuperseded { turn_id } => {
                    if turn_id == target_turn_id {
                        segments.discard_current_attempt();
                    }
                }
                TrackerEvent::ModelRoundStarted { turn_id } => {
                    if turn_id == target_turn_id {
                        if let Some(seg) = segments.finish_in_progress_segment() {
                            if let Some(sender) = message_sender.as_ref() {
                                sender(BotTurnMessage::TextSegment(seg)).await;
                            }
                        }
                    }
                }
                TrackerEvent::ModelRoundCompleted {
                    turn_id,
                    has_tool_calls,
                } => {
                    if turn_id == target_turn_id && has_tool_calls {
                        if let Some(seg) = segments.finish_in_progress_segment() {
                            if let Some(sender) = message_sender.as_ref() {
                                sender(BotTurnMessage::TextSegment(seg)).await;
                            }
                        }
                    }
                }
                TrackerEvent::ToolStarted {
                    tool_id,
                    tool_name,
                    params,
                } => {
                    if !streams_our_turn() {
                        continue;
                    }
                    // Flush any plain-text segment preceding the tool call
                    // if ModelRoundCompleted was not emitted before ToolStarted.
                    if let Some(seg) = segments.finish_in_progress_segment() {
                        if let Some(sender) = message_sender.as_ref() {
                            sender(BotTurnMessage::TextSegment(seg)).await;
                        }
                    }
                    if tool_name == "AskUserQuestion" {
                        let tool =
                            openbitfun_services_integrations::remote_connect::RemoteToolStatus {
                                id: tool_id.clone(),
                                name: tool_name,
                                status: "running".to_string(),
                                duration_ms: None,
                                start_ms: None,
                                input_preview: None,
                                tool_input: params,
                                plan: None,
                            };
                        if tool_is_user_blocking(&tool) && interactions.presentation_due(&tool_id) {
                            if let Some(callback) = on_blocked_tool.as_ref() {
                                callback(tool).await;
                                interactions.record(&tool_id);
                            }
                        }
                    }
                }
                TrackerEvent::ToolCompleted { .. } => {}
                TrackerEvent::TurnCompleted { turn_id } => {
                    if turn_id == target_turn_id {
                        break;
                    }
                }
                TrackerEvent::TurnFailed { turn_id, error } => {
                    if turn_id == target_turn_id {
                        return failed(&interactions, &error);
                    }
                }
                TrackerEvent::TurnCancelled { turn_id } => {
                    if turn_id == target_turn_id {
                        return cancelled(&interactions);
                    }
                }
            },
            Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                log::warn!("Bot event receiver lagged by {n} events");
            }
            Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                break;
            }
        }
    }

    // Read the submitted turn by identity. Another controller may already
    // have started the next turn and replaced the tracker's text buffer.
    let observed = read_local_turn(dispatcher, session_id, target_turn_id).await;
    let finalized = segments.finalize(
        observed.as_ref().map(|turn| turn.text_segments.as_slice()),
        observed.as_ref().map(|turn| turn.text.as_str()),
    );

    let display_text = if !finalized.unsent_tail.is_empty() {
        finalized.unsent_tail
    } else if finalized.sent_live_count > 0 {
        String::new()
    } else {
        s.no_response.to_string()
    };

    ForwardedTurnResult {
        completed_remote_tools: interactions.tool_ids(),
        display_text,
        full_text: finalized.full_text,
    }
}

/// The persisted or live projection of one local turn, read by identity.
async fn read_local_turn(
    dispatcher: &crate::service::remote_connect::remote_server::RemoteExecutionDispatcher,
    session_id: &str,
    turn_id: &str,
) -> Option<openbitfun_services_integrations::remote_connect::bot::remote_turn::ObservedTurn> {
    probe_local_turn(dispatcher, session_id, turn_id)
        .await
        .observed()
}

/// What a read of a local turn established.
enum LocalTurnProbe {
    /// The host could not serve the session at all (deleted, or its storage
    /// is no longer available here).
    SessionUnavailable,
    /// The session answered but does not show this turn yet.
    NotObserved,
    Observed(openbitfun_services_integrations::remote_connect::bot::remote_turn::ObservedTurn),
}

impl LocalTurnProbe {
    fn observed(
        self,
    ) -> Option<openbitfun_services_integrations::remote_connect::bot::remote_turn::ObservedTurn>
    {
        match self {
            Self::Observed(turn) => Some(turn),
            _ => None,
        }
    }
}

/// What a local watcher concludes from a read of its turn while the tracker
/// does not show the turn running.
#[derive(Debug)]
enum LocalSettleVerdict {
    Wait,
    Settled(openbitfun_services_integrations::remote_connect::bot::remote_turn::ObservedTurn),
    /// The host can no longer serve the session (deleted or moved).
    SessionUnavailable,
    /// The turn is neither queued nor running, e.g. it was dropped from the
    /// queue after an earlier turn failed, and will never settle here.
    NotRun,
}

/// Consecutive reads behind a [`LocalSettleVerdict`]. Each conclusion that
/// ends the watch needs [`Self::CONFIRMATIONS`] reads in a row, ruling out a
/// transient read failure or the moment between dequeue and start.
#[derive(Debug, Default)]
struct LocalSettleWatch {
    unavailable: u8,
    absent: u8,
}

impl LocalSettleWatch {
    const CONFIRMATIONS: u8 = 2;

    /// `session_busy_or_queued` is the scheduler's view of the session read
    /// after `probe`; while it is busy, the turn may still be ahead.
    fn observe(
        &mut self,
        probe: LocalTurnProbe,
        session_busy_or_queued: bool,
    ) -> LocalSettleVerdict {
        match probe {
            LocalTurnProbe::SessionUnavailable => {
                self.absent = 0;
                self.unavailable = self.unavailable.saturating_add(1);
                if self.unavailable >= Self::CONFIRMATIONS {
                    LocalSettleVerdict::SessionUnavailable
                } else {
                    LocalSettleVerdict::Wait
                }
            }
            LocalTurnProbe::Observed(turn) if turn.terminal() => {
                *self = Self::default();
                LocalSettleVerdict::Settled(turn)
            }
            // Not persisted yet, or persisted without settling: only an idle
            // session proves the turn will not run or finish.
            LocalTurnProbe::NotObserved | LocalTurnProbe::Observed(_) => {
                self.unavailable = 0;
                if session_busy_or_queued {
                    self.absent = 0;
                    return LocalSettleVerdict::Wait;
                }
                self.absent = self.absent.saturating_add(1);
                if self.absent >= Self::CONFIRMATIONS {
                    LocalSettleVerdict::NotRun
                } else {
                    LocalSettleVerdict::Wait
                }
            }
        }
    }
}

/// Whether this host's scheduler is running or holds queued work for
/// `session_id`. Unknown (no scheduler) counts as busy, so the watcher keeps
/// waiting rather than ending on a guess.
fn local_session_busy_or_queued(session_id: &str) -> bool {
    crate::agentic::coordination::get_global_scheduler()
        .is_none_or(|scheduler| scheduler.is_session_busy_or_queued(session_id))
}

async fn probe_local_turn(
    dispatcher: &crate::service::remote_connect::remote_server::RemoteExecutionDispatcher,
    session_id: &str,
    turn_id: &str,
) -> LocalTurnProbe {
    let poll_host =
        crate::service_agent_runtime::CoreServiceAgentRuntime::remote_poll_host(dispatcher);
    let poll = openbitfun_services_integrations::remote_connect::handle_remote_poll_command(
        &poll_host,
        &openbitfun_services_integrations::remote_connect::RemoteCommand::PollSession {
            session_id: session_id.to_string(),
            since_version: 0,
            known_msg_count: 0,
            known_model_catalog_version: None,
        },
    )
    .await;
    if matches!(
        poll,
        openbitfun_services_integrations::remote_connect::RemoteResponse::Error { .. }
    ) {
        return LocalTurnProbe::SessionUnavailable;
    }
    serde_json::to_value(poll)
        .ok()
        .and_then(|poll| {
            openbitfun_services_integrations::remote_connect::bot::remote_turn::observe_turn(
                &poll, turn_id,
            )
        })
        .map_or(LocalTurnProbe::NotObserved, LocalTurnProbe::Observed)
}

/// The chat prompt for a tool that blocks its turn on the user, shared by
/// local and account-routed turns.
fn blocked_tool_interaction(
    tool: &openbitfun_services_integrations::remote_connect::RemoteToolStatus,
    s: &'static BotStrings,
) -> Option<(MenuView, PendingAction)> {
    if tool.status == "pending_confirmation" {
        let action_token = uuid::Uuid::new_v4().to_string();
        let description = format!(
            "{}\n{}",
            tool.name,
            tool.input_preview.clone().unwrap_or_default()
        );
        return Some((
            remote_tool_view(&action_token, &description, s),
            PendingAction::ConfirmRemoteTool {
                tool_id: tool.id.clone(),
                action_token,
                description,
            },
        ));
    }
    if tool.name == "AskUserQuestion" && tool.status == "running" {
        let questions = tool
            .tool_input
            .as_ref()
            .and_then(|input| input.get("questions"))
            .and_then(|value| serde_json::from_value::<Vec<BotQuestion>>(value.clone()).ok())?;
        return Some((
            build_question_view(s, &questions, 0, false),
            PendingAction::AskUserQuestion {
                tool_id: tool.id.clone(),
                questions,
                current_index: 0,
                answers: vec![],
                awaiting_custom_text: false,
                pending_answer: None,
            },
        ));
    }
    None
}

/// The prompts one turn presented to the chat.
#[derive(Debug, Default)]
struct TurnInteractions {
    /// Every tool presented during the turn. The chat retires these prompts
    /// when the turn ends, however the watcher ends.
    presented: Vec<String>,
    /// Tools still blocking the turn at its latest observation, with when each
    /// was last presented. Only these are re-presented.
    blocked: std::collections::HashMap<String, std::time::Instant>,
}

impl TurnInteractions {
    fn record(&mut self, tool_id: &str) {
        if !self.presented.iter().any(|id| id == tool_id) {
            self.presented.push(tool_id.to_string());
        }
        self.blocked
            .insert(tool_id.to_string(), std::time::Instant::now());
    }

    fn presentation_due(&self, tool_id: &str) -> bool {
        self.blocked
            .get(tool_id)
            .is_none_or(|at| at.elapsed().as_secs() >= INTERACTION_REPRESENT_SECS)
    }

    /// Whether a tool that still blocks the turn is due to be re-presented.
    fn representation_due(&self) -> bool {
        self.blocked
            .values()
            .any(|at| at.elapsed().as_secs() >= INTERACTION_REPRESENT_SECS)
    }

    /// Forget tools that no longer block the turn so they are never
    /// re-presented; they stay in [`Self::tool_ids`] for retirement.
    fn retain_blocked(&mut self, blocked: &[&str]) {
        self.blocked.retain(|id, _| blocked.contains(&id.as_str()));
    }

    fn tool_ids(&self) -> Vec<String> {
        self.presented.clone()
    }
}

/// Present every tool blocking a turn on the user. A prompt already shown is
/// re-presented after [`INTERACTION_REPRESENT_SECS`] while it still blocks the
/// turn, so it stays answerable past the menu TTL (and is re-sent if its
/// earlier delivery failed).
async fn present_blocked_tools(
    tools: &[openbitfun_services_integrations::remote_connect::RemoteToolStatus],
    target: Option<&RemoteBotTarget>,
    interactions: &mut TurnInteractions,
    interaction_handler: Option<&BotInteractionHandler>,
    s: &'static BotStrings,
) {
    let Some(handler) = interaction_handler else {
        return;
    };
    let mut blocked = Vec::new();
    for tool in tools {
        let Some((mut view, pending_action)) = blocked_tool_interaction(tool, s) else {
            continue;
        };
        blocked.push(tool.id.as_str());
        if !interactions.presentation_due(&tool.id) {
            continue;
        }
        if let Some(target) = target {
            view.title = format!(
                "{} · {} · {}",
                target.device_name, target.session_id, view.title
            );
        }
        handler(BotInteractiveRequest {
            remote_target: target.cloned(),
            reply: view.render_text_block(),
            actions: view.items.iter().cloned().map(BotAction::from).collect(),
            menu: view,
            pending_action,
        })
        .await;
        interactions.record(&tool.id);
    }
    interactions.retain_blocked(&blocked);
}

async fn execute_remote_forward(
    forward: ForwardRequest,
    interaction_handler: Option<BotInteractionHandler>,
    message_sender: Option<BotTurnMessageSender>,
    fence: &super::BotRuntimeFence,
    epoch: u64,
    submission_finished: Option<tokio::sync::oneshot::Sender<()>>,
) -> ForwardedTurnResult {
    use openbitfun_services_integrations::remote_connect::bot::remote_turn::observe_turn;
    let s = strings_for(current_bot_language().await);
    let target = forward.remote_target.as_ref().unwrap();
    let current = || fence.is_lifecycle_current() && fence.identity_epoch() == epoch;
    let empty = || ForwardedTurnResult {
        completed_remote_tools: Vec::new(),
        display_text: String::new(),
        full_text: String::new(),
    };
    if !current() {
        return empty();
    }
    // Submission is never retried blindly: older peers need not deduplicate.
    let sent = target
        .rpc(serde_json::json!({
            "cmd":"send_message", "session_id":target.session_id,
            "content":forward.content, "turn_id":forward.turn_id,
            "image_contexts":forward.image_contexts,
        }))
        .await;
    drop(submission_finished);
    if !current() {
        return empty();
    }
    let turn_id = match sent {
        Ok(reply)
            if reply["resp"] == "steering_accepted" && reply["session_id"] == target.session_id =>
        {
            return ForwardedTurnResult {
                completed_remote_tools: Vec::new(),
                display_text: s.message_steered.to_string(),
                full_text: String::new(),
            };
        }
        Ok(reply)
            if reply["resp"] == "message_sent" && reply["session_id"] == target.session_id =>
        {
            match reply["turn_id"].as_str().filter(|id| !id.is_empty()) {
                Some(id) => id.to_string(),
                None => {
                    return ForwardedTurnResult {
                        completed_remote_tools: Vec::new(),
                        display_text: format!("{}Missing remote turn ID", s.send_failed_prefix),
                        full_text: String::new(),
                    }
                }
            }
        }
        result => {
            return ForwardedTurnResult {
                completed_remote_tools: Vec::new(),
                display_text: format!(
                    "{}{}",
                    s.send_failed_prefix,
                    result
                        .err()
                        .unwrap_or_else(|| "Invalid remote submission response".into())
                ),
                full_text: String::new(),
            }
        }
    };
    // No wall-clock cap: the device keeps running a long turn, so the chat is
    // told once that it is still running and receives the result when the
    // turn settles. The lifecycle fence ends the watcher with the bot.
    let started = std::time::Instant::now();
    let mut still_running_sent = false;
    let mut version = 0;
    let mut interactions = TurnInteractions::default();
    let mut reachability = RemoteReachability::default();
    let mut delivered_remote_segments: usize = 0;
    let notify = |text: String| {
        let sender = message_sender.clone();
        let device_name = target.device_name.clone();
        async move {
            if let Some(sender) = sender {
                sender(BotTurnMessage::SystemNotice(format!(
                    "{device_name} · {text}"
                )))
                .await;
            }
        }
    };
    loop {
        if !current() {
            return empty();
        }
        // An unchanged session answers without its turn, so re-reading the
        // full projection is needed only to re-present a prompt that still
        // blocks the turn and is due.
        if interactions.representation_due() {
            version = 0;
        }
        let poll = target.poll(version).await;
        if !current() {
            return empty();
        }
        let mut wait = std::time::Duration::from_secs(2);
        match poll {
            Ok(poll) if poll["resp"] == "session_poll" => {
                let recovered_after = reachability.failed_polls;
                if reachability.on_success() {
                    notify(s.remote_host_recovered.to_string()).await;
                }
                if recovered_after >= REMOTE_OFFLINE_NOTICE_AFTER {
                    log::info!(
                        "Bot remote turn host is reachable again after {recovered_after} failed polls"
                    );
                }
                version = poll["version"].as_u64().unwrap_or(0);
                if let Some(turn) = observe_turn(&poll, &turn_id) {
                    if turn.terminal() {
                        let display_text = match turn.status.as_str() {
                            "failed" | "error" => {
                                format!("{}{}", s.error_prefix, turn.error.unwrap_or_default())
                            }
                            "cancelled" => s.task_cancelled.to_string(),
                            _ if delivered_remote_segments > 0
                                && turn.text_segments.len() >= delivered_remote_segments =>
                            {
                                turn.text_segments[delivered_remote_segments..].join("\n\n")
                            }
                            _ if turn.text.is_empty() => s.no_response.to_string(),
                            _ => turn.text.clone(),
                        };
                        return ForwardedTurnResult {
                            completed_remote_tools: interactions.tool_ids(),
                            display_text,
                            full_text: turn.text,
                        };
                    }
                    // Emit newly completed plain-text segments while the remote
                    // turn is still running (each segment followed by a tool or
                    // steering boundary in the remote active turn items).
                    while delivered_remote_segments < turn.completed_segment_count {
                        let seg = &turn.text_segments[delivered_remote_segments];
                        if !seg.is_empty() {
                            if let Some(sender) = message_sender.as_ref() {
                                sender(BotTurnMessage::TextSegment(seg.clone())).await;
                            }
                        }
                        delivered_remote_segments += 1;
                    }
                    present_blocked_tools(
                        &turn.tools,
                        Some(target),
                        &mut interactions,
                        interaction_handler.as_ref(),
                        s,
                    )
                    .await;
                }
            }
            // Ending the watch also retires the prompts it presented: the menu
            // TTL keeps host interactions, so nothing else would clear them.
            Ok(reply) => {
                return ForwardedTurnResult {
                    completed_remote_tools: interactions.tool_ids(),
                    display_text: format!(
                        "{}{}",
                        s.error_prefix,
                        reply["message"]
                            .as_str()
                            .unwrap_or("Invalid remote poll response")
                    ),
                    full_text: String::new(),
                }
            }
            Err(error) => {
                if crate::service::remote_connect::account::error_indicates_expired_token(&error)
                    || error.contains("HTTP 403")
                {
                    return ForwardedTurnResult {
                        completed_remote_tools: interactions.tool_ids(),
                        display_text: format!("{}{error}", s.error_prefix),
                        full_text: String::new(),
                    };
                }
                let (delay, announce_offline) = reachability.on_failure();
                if reachability.failed_polls == 1 {
                    log::warn!("Bot remote turn poll interrupted: {error}");
                }
                if reachability.failed_polls == REMOTE_OFFLINE_NOTICE_AFTER {
                    log::warn!(
                        "Bot remote turn host unreachable after {} polls; still checking: {error}",
                        reachability.failed_polls
                    );
                }
                if announce_offline {
                    notify(s.remote_host_offline.to_string()).await;
                }
                wait = delay;
                // Read-only replay after a disconnect, without another send.
                version = 0;
            }
        }
        if !still_running_sent && started.elapsed() >= STILL_RUNNING_NOTICE_AFTER {
            still_running_sent = true;
            notify(s.turn_still_running.to_string()).await;
        }
        tokio::time::sleep(wait).await;
    }
}

/// Consecutive poll failures of one remote turn's host, and whether the chat
/// was told it is unreachable. A turn has no wall-clock cap, so a flaky link
/// can drop many times: the chat is told about the first outage and its
/// recovery only, and later outages are logged.
#[derive(Debug, Default)]
struct RemoteReachability {
    failed_polls: u32,
    /// The chat was told about the outage in progress.
    offline_announced: bool,
    /// The chat was already told about an outage during this turn.
    outage_announced_for_turn: bool,
}

impl RemoteReachability {
    /// Record a failed poll. Returns the wait before the next poll and
    /// whether the chat should now be told the host is unreachable (at most
    /// once per turn).
    fn on_failure(&mut self) -> (std::time::Duration, bool) {
        self.failed_polls = self.failed_polls.saturating_add(1);
        let announce =
            self.failed_polls >= REMOTE_OFFLINE_NOTICE_AFTER && !self.outage_announced_for_turn;
        self.offline_announced |= announce;
        self.outage_announced_for_turn |= announce;
        (remote_poll_backoff(self.failed_polls), announce)
    }

    /// Record a successful poll. Returns whether the chat should be told the
    /// host is reachable again, which pairs with an announced outage.
    fn on_success(&mut self) -> bool {
        let recovered = self.offline_announced;
        self.failed_polls = 0;
        self.offline_announced = false;
        recovered
    }
}

/// Delay before the next poll of a remote host after `failed_polls`
/// consecutive failures: 2 s doubling up to [`REMOTE_POLL_MAX_BACKOFF`].
fn remote_poll_backoff(failed_polls: u32) -> std::time::Duration {
    let factor = 1u32
        .checked_shl(failed_polls.saturating_sub(1).min(16))
        .unwrap_or(u32::MAX);
    std::time::Duration::from_secs(2)
        .saturating_mul(factor)
        .min(REMOTE_POLL_MAX_BACKOFF)
}

fn remote_tool_view(tool_id: &str, description: &str, s: &'static BotStrings) -> MenuView {
    MenuView::plain(s.tool_approval_title)
        .with_body(description)
        .with_items(vec![
            MenuItem::primary(s.tool_approve, format!("approve-tool:{tool_id}")),
            MenuItem::default(s.tool_reject, format!("reject-tool:{tool_id}")),
        ])
}

// ── Tests ─────────────────────────────────────────────────────────

#[cfg(test)]
mod parse_command_tests {
    use super::*;

    #[tokio::test]
    async fn bot_partial_answer_stops_unattended_timeout() {
        use openbitfun_agent_runtime::user_questions::{
            get_user_input_manager, PendingUserQuestion,
        };
        let manager = get_user_input_manager();
        let (sender, mut receiver) = tokio::sync::oneshot::channel();
        let _registration = manager.register_question(
            PendingUserQuestion::new(
                "bot-timeout-question",
                "bot-timeout-session",
                None,
                None,
                serde_json::json!({}),
            ),
            sender,
        );
        let mut state = BotChatState::new("bot-timeout-chat".into());
        state.current_session_id = Some("bot-timeout-session".into());
        let questions = vec![
            BotQuestion {
                question: "Choose".into(),
                header: "Question".into(),
                multi_select: false,
                options: vec![BotQuestionOption {
                    label: "Yes".into(),
                    description: String::new()
                }],
            };
            2
        ];
        let s = strings_for(BotLanguage::EnUS);
        handle_question_reply(
            &mut state,
            "bot-timeout-question".into(),
            questions,
            0,
            vec![],
            false,
            None,
            "1",
            s,
        )
        .await;
        assert!(
            manager
                .pending_question_snapshot("bot-timeout-session")
                .questions[0]
                .interaction_started
        );
        assert!(matches!(
            receiver.try_recv(),
            Err(tokio::sync::oneshot::error::TryRecvError::Empty)
        ));
        assert!(matches!(
            state.pending_action,
            Some(PendingAction::AskUserQuestion {
                current_index: 1,
                ..
            })
        ));
    }

    #[test]
    fn remote_picker_prefers_opened_workspaces_and_keeps_bot_mode_separation() {
        let response = serde_json::json!({
            "resp": "recent_workspaces",
            "workspaces": [{"path": "/closed", "name": "Closed project"}],
            "opened_workspaces": [
                {"path": "/assistant/workspace", "name": "Mina", "workspace_kind": "assistant"},
                {"path": "/repo", "name": "Project A", "workspace_kind": "remote",
                 "remote_connection_id": "conn-a", "remote_ssh_host": "host-a"},
                {"path": "/repo", "name": "Project B", "workspace_kind": "remote",
                 "remote_connection_id": "conn-b", "remote_ssh_host": "host-b"}
            ]
        });
        let options = remote_workspace_choices(&response.to_string()).unwrap();
        assert_eq!(options.len(), 2);
        assert_eq!(
            options[0],
            BotWorkspaceChoice::new(
                "/repo",
                "Project A",
                Some("conn-a".into()),
                Some("host-a".into())
            )
        );
        assert_eq!(
            options[1],
            BotWorkspaceChoice::new(
                "/repo",
                "Project B",
                Some("conn-b".into()),
                Some("host-b".into())
            )
        );

        let selected = BotWorkspaceChoice::new(
            "/repo",
            "Old label",
            Some("conn-b".into()),
            Some("host-b".into()),
        );
        assert_eq!(
            current_workspace_choice(&options, &selected).unwrap().name,
            "Project B"
        );
        assert!(current_workspace_choice(&options[..1], &selected).is_none());
    }

    #[test]
    fn remote_picker_empty_opened_catalog_clears_stale_options_without_dropping_session() {
        let response = r#"{"resp":"recent_workspaces","workspaces":[{"path":"/closed","name":"Closed"}],"opened_workspaces":[]}"#;
        let options = remote_workspace_choices(response).unwrap();
        assert!(options.is_empty());
        let mut state = BotChatState::new("chat".into());
        state.current_workspace = Some(BotWorkspaceRef::local("/closed"));
        state.current_session_id = Some("retained-session".into());
        state.set_pending(PendingAction::SelectWorkspace {
            options: vec![BotWorkspaceChoice::new("/closed", "Closed", None, None)],
        });
        let strings = strings_for(BotLanguage::EnUS);
        let result = show_workspace_choices(&mut state, options, strings);
        assert_eq!(result.menu.title, strings.switch_no_workspaces);
        assert!(state.pending_action.is_none());
        assert_eq!(state.current_workspace_path(), Some("/closed"));
        assert_eq!(
            state.current_session_id.as_deref(),
            Some("retained-session")
        );
    }

    #[test]
    fn remote_picker_accepts_legacy_catalog_after_wire_round_trip() {
        use openbitfun_services_integrations::remote_connect::RemoteResponse;
        let legacy = serde_json::json!({
            "resp": "recent_workspaces",
            "workspaces": [{"path": "/legacy", "name": "Legacy project", "last_opened": ""}]
        });
        let decoded: RemoteResponse = serde_json::from_value(legacy.clone()).unwrap();
        assert_eq!(serde_json::to_value(&decoded).unwrap(), legacy);
        let options = remote_workspace_choices(&serde_json::to_string(&decoded).unwrap()).unwrap();
        assert_eq!(
            options,
            vec![BotWorkspaceChoice::new(
                "/legacy",
                "Legacy project",
                None,
                None
            )]
        );

        let mut null_catalog = legacy;
        null_catalog["opened_workspaces"] = Value::Null;
        assert_eq!(
            remote_workspace_choices(&null_catalog.to_string()).unwrap(),
            options
        );
    }

    #[test]
    fn remote_picker_does_not_hide_catalog_failures_as_empty_or_recent_rows() {
        for response in [
            r#"{"resp":"recent_workspaces","workspaces":[{"path":"/closed"}],"opened_workspaces":{}}"#,
            r#"{"resp":"recent_workspaces"}"#,
            r#"{"resp":"workspace_info","workspaces":[]}"#,
            "invalid json",
        ] {
            assert!(remote_workspace_choices(response).is_err(), "{response}");
        }
        assert_eq!(
            remote_workspace_choices(r#"{"resp":"error","message":"Peer offline"}"#).unwrap_err(),
            "Peer offline"
        );
    }

    #[tokio::test]
    async fn local_bot_identity_repairs_legacy_state_without_retargeting_remote_workspaces() {
        use crate::service::workspace::{WorkspaceKind, WorkspaceService};
        use openbitfun_runtime_ports::RemoteSessionWorkspaceIdentity;
        use openbitfun_services_integrations::remote_connect::{
            build_remote_session_create_request, RemoteConnectSubmissionSource,
        };
        let root = tempfile::tempdir().unwrap();
        let paths = Arc::new(
            crate::infrastructure::PathManager::with_user_root_for_tests(
                root.path().join("user-root"),
            ),
        );
        let service = WorkspaceService::new_for_test_path_manager(paths).await;
        let project_root = root.path().join("project");
        std::fs::create_dir_all(&project_root).unwrap();
        let project = service.open_workspace(project_root).await.unwrap();
        assert_eq!(
            project.metadata.get("sshHost").and_then(Value::as_str),
            Some("localhost")
        );
        let path = project.root_path.to_string_lossy().to_string();
        let choices = local_pro_workspace_choices(remote_opened_workspace_catalog(&service).await);
        assert_eq!(choices.len(), 1);
        assert!(choices[0].remote_ssh_host.is_none());
        // The identity captured after a successful open must agree with the picker.
        assert_eq!(
            bot_workspace_ref(&project),
            BotWorkspaceRef::local(&path).with_workspace_id(Some(project.id.clone()))
        );

        let legacy = serde_json::json!({
            "path": path, "remote_connection_id": null, "remote_ssh_host": "localhost"
        });
        let mut state = BotChatState::new("chat".into());
        state.current_workspace = Some(serde_json::from_value(legacy.clone()).unwrap());
        state.current_session_id = Some("keep-session".into());
        repair_local_bot_workspace_state(&mut state, &[project.clone()]);
        assert_eq!(
            state.current_workspace,
            Some(BotWorkspaceRef::local(&path).with_workspace_id(Some(project.id.clone())))
        );
        assert_eq!(state.current_session_id.as_deref(), Some("keep-session"));
        let serialized = serde_json::to_value(state.current_workspace.as_ref().unwrap()).unwrap();
        let restored: BotWorkspaceRef = serde_json::from_value(serialized).unwrap();
        assert_eq!(
            restored,
            BotWorkspaceRef::local(&path).with_workspace_id(Some(project.id.clone()))
        );
        let request = build_remote_session_create_request(
            "test",
            "Code",
            Some(path.clone()),
            RemoteSessionWorkspaceIdentity::new(
                restored.remote_connection_id,
                restored.remote_ssh_host,
            )
            .with_workspace_id(restored.workspace_id),
            RemoteConnectSubmissionSource::Bot,
        );
        assert_eq!(request.workspace_id.as_deref(), Some(project.id.as_str()));
        assert!(request.remote_connection_id.is_none());
        assert!(request.remote_ssh_host.is_none());

        let mut remote = project.clone();
        remote.id = "remote-workspace".into();
        remote.workspace_kind = WorkspaceKind::Remote;
        remote
            .metadata
            .insert("connectionId".into(), serde_json::json!("ssh-localhost"));
        let remote_ref = bot_workspace_ref(&remote);
        assert_eq!(
            remote_ref.remote_connection_id.as_deref(),
            Some("ssh-localhost")
        );
        assert_eq!(remote_ref.remote_ssh_host.as_deref(), Some("localhost"));
        state.current_workspace = Some(remote_ref.clone());
        repair_local_bot_workspace_state(&mut state, &[project.clone()]);
        assert_eq!(state.current_workspace, Some(remote_ref));

        state.current_workspace = Some(serde_json::from_value(legacy).unwrap());
        let before = state.current_workspace.clone();
        repair_local_bot_workspace_state(&mut state, &[project.clone(), remote]);
        assert_eq!(state.current_workspace, before);
        repair_local_bot_workspace_state(&mut state, &[]);
        assert_eq!(state.current_workspace, before);
        state.account_remote_context = true;
        repair_local_bot_workspace_state(&mut state, &[project.clone()]);
        assert_eq!(state.current_workspace, before);
        state.account_remote_context = false;
        state.active_remote_device = Some(RemoteDeviceTarget {
            device_id: "other-device".into(),
            device_name: "Other device".into(),
        });
        repair_local_bot_workspace_state(&mut state, &[project]);
        assert_eq!(state.current_workspace, before);
    }

    #[tokio::test]
    async fn local_bot_pickers_use_opened_rows_and_refresh_assistant_identity() {
        use crate::service::workspace::{WorkspaceCreateOptions, WorkspaceKind, WorkspaceService};
        let root = tempfile::tempdir().unwrap();
        let paths = Arc::new(
            crate::infrastructure::PathManager::with_user_root_for_tests(
                root.path().join("user-root"),
            ),
        );
        let service = WorkspaceService::new_for_test_path_manager(paths).await;
        let project_root = root.path().join("project");
        let assistant_root = root.path().join("workspace");
        std::fs::create_dir_all(&project_root).unwrap();
        std::fs::create_dir_all(&assistant_root).unwrap();
        std::fs::write(assistant_root.join("IDENTITY.md"), "---\nname: Mina\n---\n").unwrap();
        let project = service.open_workspace(project_root).await.unwrap();
        let assistant = service
            .open_workspace_with_options(
                assistant_root.clone(),
                WorkspaceCreateOptions {
                    workspace_kind: WorkspaceKind::Assistant,
                    display_name: Some("workspace".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        // Reproduce legacy records whose name still contains the directory
        // basename even though the identity already has the assistant's name.
        let mut exported = service.export_workspaces().await.unwrap();
        exported
            .workspaces
            .iter_mut()
            .find(|row| row.id == assistant.id)
            .unwrap()
            .name = "workspace".into();
        service.import_workspaces(exported, true).await.unwrap();
        let strings = strings_for(BotLanguage::EnUS);
        let mut state = BotChatState::new("chat".into());
        state.current_session_id = Some("keep-session".into());
        state.display_mode = BotDisplayMode::Pro;
        start_local_switch(&mut state, &service, strings).await;
        let Some(PendingAction::SelectWorkspace { options }) = state.pending_action.clone() else {
            panic!("expected workspace picker")
        };
        assert_eq!(options.len(), 1);
        assert_eq!(options[0].path, project.root_path.to_string_lossy());
        let stale_project = options[0].clone();

        state.display_mode = BotDisplayMode::Assistant;
        state.current_assistant = Some(assistant.root_path.to_string_lossy().to_string());
        state.current_assistant_name = Some("workspace".into());
        let result = start_local_switch(&mut state, &service, strings).await;
        assert!(result.menu.body.as_deref().unwrap().contains("Mina"));
        let Some(PendingAction::SelectAssistant { options }) = state.pending_action.as_ref() else {
            panic!("expected assistant picker")
        };
        assert_eq!(options.len(), 1);
        assert_eq!(options[0].1, "Mina");
        refresh_assistant_name_from_workspaces(
            &mut state,
            &service.get_assistant_workspaces().await,
        );
        assert_eq!(state.current_assistant_name.as_deref(), Some("Mina"));
        assert_eq!(
            state.current_assistant_id.as_deref(),
            Some(assistant.id.as_str())
        );
        let mut stale = state.clone();
        stale.current_assistant_id = Some("missing-assistant-id".into());
        stale.current_assistant_name = Some("Keep old label".into());
        refresh_assistant_name_from_workspaces(
            &mut stale,
            &service.get_assistant_workspaces().await,
        );
        assert_eq!(
            stale.current_assistant_id.as_deref(),
            Some("missing-assistant-id")
        );
        assert_eq!(
            stale.current_assistant_name.as_deref(),
            Some("Keep old label")
        );

        std::fs::write(assistant_root.join("IDENTITY.md"), "---\nname: Kira\n---\n").unwrap();
        service
            .refresh_workspace_identity(&assistant.id)
            .await
            .unwrap();
        refresh_assistant_name_from_workspaces(
            &mut state,
            &service.get_assistant_workspaces().await,
        );
        assert_eq!(state.current_assistant_name.as_deref(), Some("Kira"));
        assert!(ready_to_chat_body(&state, strings)
            .unwrap()
            .contains("Kira"));

        service.close_workspace(&project.id).await.unwrap();
        assert!(service
            .get_recent_workspaces()
            .await
            .iter()
            .any(|row| row.id == project.id));
        state.display_mode = BotDisplayMode::Pro;
        let result = select_local_workspace(&mut state, &service, &stale_project, strings).await;
        assert!(result.menu.title.contains(strings.workspace_list_changed));
        assert!(result.menu.title.contains(strings.switch_no_workspaces));
        assert!(state.pending_action.is_none());
        assert_eq!(
            service.get_opened_workspaces().await.len(),
            1,
            "stale choice must not reopen the project"
        );

        service.close_workspace(&assistant.id).await.unwrap();
        assert_eq!(
            service.get_assistant_workspaces().await.len(),
            1,
            "closed assistants remain tracked"
        );
        state.display_mode = BotDisplayMode::Assistant;
        let result = select_local_assistant(&mut state, &service, &assistant.id, strings).await;
        assert!(result.menu.title.contains(strings.workspace_list_changed));
        assert!(result.menu.title.contains(strings.switch_no_assistants));
        assert!(state.pending_action.is_none());
        assert!(service.get_opened_workspaces().await.is_empty());
        assert_eq!(state.current_session_id.as_deref(), Some("keep-session"));

        let reopened = service.open_workspace(project.root_path).await.unwrap();
        state.display_mode = BotDisplayMode::Pro;
        start_local_switch(&mut state, &service, strings).await;
        service.remove_workspace(&reopened.id).await.unwrap();
        let result = select_local_workspace(&mut state, &service, &stale_project, strings).await;
        assert!(result.menu.title.contains(strings.workspace_list_changed));
        assert!(state.pending_action.is_none());
        assert!(service.get_opened_workspaces().await.is_empty());
        assert_eq!(state.current_session_id.as_deref(), Some("keep-session"));
    }

    #[test]
    fn numeric_menu_with_trailing_dot() {
        assert!(matches!(
            parse_command("1."),
            BotCommand::NumberSelection(1)
        ));
        assert!(matches!(
            parse_command("2。"),
            BotCommand::NumberSelection(2)
        ));
    }

    #[test]
    fn fullwidth_digit_one() {
        assert!(matches!(
            parse_command("１"),
            BotCommand::NumberSelection(1)
        ));
    }

    #[test]
    fn zero_parsed_as_number_selection() {
        // `0` stays as a numeric selection so it can mean "next page" or
        // "back" depending on which pending action is active.  The
        // top-level "no pending" → main-menu fallback is implemented in
        // `handle_number`.
        assert!(matches!(parse_command("0"), BotCommand::NumberSelection(0)));
    }

    #[test]
    fn menu_aliases() {
        assert!(matches!(parse_command("/menu"), BotCommand::Menu));
        assert!(matches!(parse_command("/m"), BotCommand::Menu));
        assert!(matches!(parse_command("菜单"), BotCommand::Menu));
        assert!(matches!(parse_command("/start"), BotCommand::Menu));
    }

    #[test]
    fn settings_aliases() {
        assert!(matches!(parse_command("/settings"), BotCommand::Settings));
        assert!(matches!(parse_command("设置"), BotCommand::Settings));
    }

    #[test]
    fn verbose_concise_real_commands() {
        assert!(matches!(
            parse_command("/verbose"),
            BotCommand::SetVerbose(true)
        ));
        assert!(matches!(
            parse_command("/concise"),
            BotCommand::SetVerbose(false)
        ));
    }

    #[test]
    fn switch_aliases() {
        assert!(matches!(
            parse_command("/switch"),
            BotCommand::SwitchContext
        ));
        assert!(matches!(
            parse_command("/switch_workspace"),
            BotCommand::SwitchContext
        ));
        assert!(matches!(
            parse_command("/switch_assistant"),
            BotCommand::SwitchContext
        ));
        assert!(matches!(parse_command("切换"), BotCommand::SwitchContext));
    }

    #[test]
    fn new_session_aliases() {
        assert!(matches!(parse_command("/new"), BotCommand::NewSession));
        assert!(matches!(
            parse_command("/new_code_session"),
            BotCommand::NewCodeSession
        ));
        assert!(matches!(
            parse_command("/new_cowork_session"),
            BotCommand::NewCodeSession
        ));
        assert!(matches!(
            parse_command("/new_claw_session"),
            BotCommand::NewClawSession
        ));
    }

    #[test]
    fn resume_aliases() {
        assert!(matches!(
            parse_command("/resume"),
            BotCommand::ResumeSession
        ));
        assert!(matches!(parse_command("/r"), BotCommand::ResumeSession));
        assert!(matches!(
            parse_command("/resume_session"),
            BotCommand::ResumeSession
        ));
    }

    #[test]
    fn cancel_aliases() {
        assert!(matches!(
            parse_command("/stop"),
            BotCommand::CancelTask(None)
        ));
        match parse_command("/cancel_task turn_abc") {
            BotCommand::CancelTask(Some(id)) => assert_eq!(id, "turn_abc"),
            _ => panic!("expected cancel task with id"),
        }
    }

    #[test]
    fn pairing_code_detected() {
        match parse_command("123456") {
            BotCommand::PairingCode(c) => assert_eq!(c, "123456"),
            _ => panic!("expected pairing code"),
        }
    }

    #[test]
    fn chat_message_fallback() {
        assert!(matches!(
            parse_command("hello world"),
            BotCommand::ChatMessage(_)
        ));
    }
}

#[cfg(test)]
mod state_tests {
    use super::*;

    fn local_approval(tool_id: &str) -> BotInteractiveRequest {
        let s = strings_for(BotLanguage::EnUS);
        let view = remote_tool_view(tool_id, "Bash\nrm build", s);
        BotInteractiveRequest {
            remote_target: None,
            reply: view.render_text_block(),
            actions: vec![],
            menu: view,
            pending_action: PendingAction::ConfirmRemoteTool {
                tool_id: tool_id.into(),
                action_token: tool_id.into(),
                description: "Bash\nrm build".into(),
            },
        }
    }

    #[test]
    fn expired_host_interaction_keeps_its_queue_and_is_resent_after_a_failed_delivery() {
        let mut state = BotChatState::new("chat".into());
        let first = local_approval("approval-a");
        let second = local_approval("approval-b");
        assert!(apply_interactive_request(&mut state, &first));
        // The menu TTL elapsed while the host still waits on the approval.
        state.pending_expires_at = 0;
        assert!(!apply_interactive_request(&mut state, &second));
        assert_eq!(state.pending_interactions.len(), 1);
        assert!(matches!(
            state.pending_action,
            Some(PendingAction::ConfirmRemoteTool { ref tool_id, .. }) if tool_id == "approval-a"
        ));

        // Re-presentation refreshes the prompt without sending it again...
        assert!(!apply_interactive_request(&mut state, &first));
        assert!(!state.pending_expired());
        // ...unless the chat never received it.
        mark_interaction_undelivered(&mut state, &first);
        assert!(apply_interactive_request(&mut state, &first));
        assert!(!state.pending_presentation_failed);
        assert!(!apply_interactive_request(&mut state, &first));

        // A remote turn's completion never retires a local prompt.
        let remote = RemoteBotTarget {
            relay_url: "https://relay.invalid".into(),
            device_id: "device".into(),
            device_name: "device".into(),
            session_id: "session".into(),
            account: crate::service::remote_connect::AccountSession::new(
                "token".into(),
                String::new(),
                [5; 32],
            )
            .into(),
        };
        let ids = vec!["approval-a".to_string()];
        assert!(retire_completed_remote_tools(&mut state, Some(&remote), &ids).is_none());
        assert!(state.pending_action.is_some());
        // The settled local turn retires its prompt and promotes the queue.
        let next = retire_completed_remote_tools(&mut state, None, &ids).unwrap();
        assert!(matches!(
            next.pending_action,
            PendingAction::ConfirmRemoteTool { ref tool_id, .. } if tool_id == "approval-b"
        ));
    }

    #[tokio::test]
    async fn failed_local_approval_presents_the_next_queued_prompt() {
        let s = strings_for(BotLanguage::EnUS);
        let mut state = BotChatState::new("chat".into());
        assert!(apply_interactive_request(
            &mut state,
            &local_approval("approval-a")
        ));
        // Queued behind the first prompt, so it was never sent to the chat.
        assert!(!apply_interactive_request(
            &mut state,
            &local_approval("approval-b")
        ));
        let pending = state.pending_action.clone().unwrap();

        // No host turn owns `approval-a` here, as when it was answered
        // elsewhere or retired with its turn: the answer is refused.
        let result = route_pending(&mut state, pending, "approve-tool:approval-a", s).await;

        assert_eq!(result.menu.title, s.tool_approval_title);
        assert!(result
            .menu
            .body
            .as_deref()
            .is_some_and(|body| body.starts_with(s.answers_submit_failed_prefix)
                && body.contains("Bash\nrm build")));
        assert_eq!(
            result.menu.numeric_commands(),
            vec!["approve-tool:approval-b", "reject-tool:approval-b"]
        );
        assert_eq!(result.actions.len(), 2);
        assert!(matches!(
            state.pending_action,
            Some(PendingAction::ConfirmRemoteTool { ref tool_id, .. }) if tool_id == "approval-b"
        ));
        assert!(state.pending_interactions.is_empty());
        assert_eq!(state.last_menu_commands, result.menu.numeric_commands());

        // With nothing queued the failure is reported on its own.
        let pending = state.pending_action.clone().unwrap();
        let result = route_pending(&mut state, pending, "2", s).await;
        assert!(result.reply.starts_with(s.answers_submit_failed_prefix));
        assert!(result.actions.is_empty());
        assert!(state.pending_action.is_none());
    }

    #[tokio::test]
    async fn expired_host_interaction_survives_the_menu_ttl_but_menus_do_not() {
        let mut state = BotChatState::new("chat".into());
        state.paired = true;
        state.set_pending(local_approval("approval-a").pending_action);
        state.pending_expires_at = 0;
        handle_command(&mut state, BotCommand::Help, vec![]).await;
        assert!(state.pending_action.is_some());
        assert!(!state.pending_expired());

        state.clear_pending();
        state.set_pending(PendingAction::SelectModel {
            options: vec![("primary".into(), "Primary".into())],
            current_model_id: None,
        });
        state.pending_expires_at = 0;
        handle_command(&mut state, BotCommand::Help, vec![]).await;
        assert!(state.pending_action.is_none());
    }

    #[tokio::test]
    async fn blocked_tools_are_presented_and_represented_after_the_window() {
        let s = strings_for(BotLanguage::EnUS);
        let presented = Arc::new(std::sync::Mutex::new(Vec::<BotInteractiveRequest>::new()));
        let sink = presented.clone();
        let handler: BotInteractionHandler = Arc::new(move |request| {
            sink.lock().unwrap().push(request);
            Box::pin(async {})
        });
        let tools: Vec<openbitfun_services_integrations::remote_connect::RemoteToolStatus> =
            serde_json::from_value(serde_json::json!([
                {"id": "approval", "name": "Bash", "status": "pending_confirmation",
                    "input_preview": "rm build"},
                {"id": "question", "name": "AskUserQuestion", "status": "running",
                    "tool_input": {"questions": [{"question": "Format?",
                        "options": [{"label": "PNG"}]}]}},
                {"id": "reading", "name": "Read", "status": "running"}
            ]))
            .unwrap();
        let mut interactions = TurnInteractions::default();
        let overdue = || {
            std::time::Instant::now()
                - std::time::Duration::from_secs(INTERACTION_REPRESENT_SECS + 1)
        };

        present_blocked_tools(&tools, None, &mut interactions, Some(&handler), s).await;
        {
            let presented = presented.lock().unwrap();
            assert_eq!(presented.len(), 2);
            assert!(presented
                .iter()
                .all(|request| request.remote_target.is_none()));
            assert!(matches!(
                presented[0].pending_action,
                PendingAction::ConfirmRemoteTool { ref tool_id, ref description, .. }
                    if tool_id == "approval" && description.contains("rm build")
            ));
            assert!(matches!(
                presented[1].pending_action,
                PendingAction::AskUserQuestion { ref tool_id, .. } if tool_id == "question"
            ));
        }

        present_blocked_tools(&tools, None, &mut interactions, Some(&handler), s).await;
        assert_eq!(presented.lock().unwrap().len(), 2);
        assert!(!interactions.representation_due());

        interactions.blocked.insert("approval".into(), overdue());
        assert!(interactions.representation_due());
        present_blocked_tools(&tools, None, &mut interactions, Some(&handler), s).await;
        assert_eq!(presented.lock().unwrap().len(), 3);
        assert!(!interactions.representation_due());

        // Once answered, an overdue prompt neither forces a full re-read of the
        // turn nor is presented again, but the turn still retires it.
        let mut answered = tools.clone();
        answered[0].status = "confirmed".into();
        interactions.blocked.insert("approval".into(), overdue());
        present_blocked_tools(&answered, None, &mut interactions, Some(&handler), s).await;
        assert_eq!(presented.lock().unwrap().len(), 3);
        assert!(!interactions.blocked.contains_key("approval"));
        assert!(!interactions.representation_due());
        assert_eq!(interactions.tool_ids(), vec!["approval", "question"]);

        // A still-blocked prompt keeps its own schedule.
        interactions.blocked.insert("question".into(), overdue());
        assert!(interactions.representation_due());
        present_blocked_tools(&answered, None, &mut interactions, Some(&handler), s).await;
        assert_eq!(presented.lock().unwrap().len(), 4);
        assert!(!interactions.representation_due());
    }

    #[test]
    fn unreachable_remote_host_is_announced_once_with_backoff_and_recovery() {
        let mut reachability = RemoteReachability::default();
        let mut announced = 0;
        let mut waits = Vec::new();
        for _ in 0..8 {
            let (wait, announce) = reachability.on_failure();
            announced += usize::from(announce);
            waits.push(wait.as_secs());
        }
        assert_eq!(announced, 1);
        assert_eq!(waits[..5], [2, 4, 8, 16, 30]);
        assert_eq!(waits[7], REMOTE_POLL_MAX_BACKOFF.as_secs());
        assert!(reachability.on_success());
        assert!(!reachability.on_success());
        // A short blip below the threshold neither warns nor announces recovery.
        assert!(!reachability.on_failure().1);
        assert!(!reachability.on_success());
    }

    #[test]
    fn local_watch_ends_only_on_confirmed_absence_or_unavailability() {
        use openbitfun_services_integrations::remote_connect::bot::remote_turn::ObservedTurn;
        let observed = |status: &str| {
            LocalTurnProbe::Observed(ObservedTurn {
                status: status.into(),
                ..Default::default()
            })
        };
        let is_wait = |verdict: LocalSettleVerdict| matches!(verdict, LocalSettleVerdict::Wait);

        // Queued behind other work: never ends while the session is busy.
        let mut watch = LocalSettleWatch::default();
        for _ in 0..10 {
            assert!(is_wait(watch.observe(LocalTurnProbe::NotObserved, true)));
        }
        // Dropped from the queue: an idle session without the turn ends the
        // watch on the second read, not the first.
        assert!(is_wait(watch.observe(LocalTurnProbe::NotObserved, false)));
        assert!(matches!(
            watch.observe(LocalTurnProbe::NotObserved, false),
            LocalSettleVerdict::NotRun
        ));

        // The turn started between two reads: absence is not confirmed.
        let mut watch = LocalSettleWatch::default();
        assert!(is_wait(watch.observe(LocalTurnProbe::NotObserved, false)));
        assert!(is_wait(watch.observe(observed("running"), true)));
        assert!(is_wait(watch.observe(LocalTurnProbe::NotObserved, false)));

        // A persisted, unsettled turn with nothing running never finishes.
        let mut watch = LocalSettleWatch::default();
        assert!(is_wait(watch.observe(observed("running"), false)));
        assert!(matches!(
            watch.observe(observed("running"), false),
            LocalSettleVerdict::NotRun
        ));

        // A settlement whose event was lost is delivered at once.
        let mut watch = LocalSettleWatch::default();
        assert!(matches!(
            watch.observe(observed("completed"), false),
            LocalSettleVerdict::Settled(turn) if turn.status == "completed"
        ));

        // Unavailability needs two reads in a row.
        let mut watch = LocalSettleWatch::default();
        assert!(is_wait(
            watch.observe(LocalTurnProbe::SessionUnavailable, true)
        ));
        assert!(is_wait(watch.observe(LocalTurnProbe::NotObserved, true)));
        assert!(is_wait(
            watch.observe(LocalTurnProbe::SessionUnavailable, true)
        ));
        assert!(matches!(
            watch.observe(LocalTurnProbe::SessionUnavailable, true),
            LocalSettleVerdict::SessionUnavailable
        ));
    }

    #[test]
    fn repeated_outages_of_one_turn_are_announced_only_once() {
        let mut reachability = RemoteReachability::default();
        let mut notices = Vec::new();
        for _ in 0..5 {
            for _ in 0..(REMOTE_OFFLINE_NOTICE_AFTER + 2) {
                let (wait, announce) = reachability.on_failure();
                if announce {
                    notices.push("offline");
                }
                // Backoff still restarts with every outage.
                assert!(wait <= REMOTE_POLL_MAX_BACKOFF);
            }
            if reachability.on_success() {
                notices.push("recovered");
            }
            assert_eq!(reachability.failed_polls, 0);
        }
        assert_eq!(notices, ["offline", "recovered"]);
        assert_eq!(
            reachability.on_failure().0,
            std::time::Duration::from_secs(2)
        );
        // A new turn starts with fresh state and may announce again.
        let mut next_turn = RemoteReachability::default();
        let announced = (0..REMOTE_OFFLINE_NOTICE_AFTER)
            .map(|_| next_turn.on_failure().1)
            .filter(|announce| *announce)
            .count();
        assert_eq!(announced, 1);
    }

    #[test]
    fn pending_expires_after_ttl() {
        let mut state = BotChatState::new("c".into());
        state.set_pending(PendingAction::SelectWorkspace { options: vec![] });
        assert!(state.pending_action.is_some());
        assert!(!state.pending_expired());
        state.pending_expires_at = 0;
        assert!(state.pending_expired());
    }

    #[test]
    fn active_workspace_path_prefers_pro_workspace_then_assistant() {
        let mut state = BotChatState::new("c".into());
        assert_eq!(state.active_workspace_path(), None);

        state.current_assistant = Some("/tmp/assistant-ws".to_string());
        assert_eq!(
            state.active_workspace_path().as_deref(),
            Some("/tmp/assistant-ws"),
            "assistant path is the fallback when no Pro workspace is set"
        );

        state.current_workspace = Some(BotWorkspaceRef::local("/tmp/pro-ws"));
        assert_eq!(
            state.active_workspace_path().as_deref(),
            Some("/tmp/pro-ws"),
            "Pro workspace wins over the assistant path when both are set"
        );
    }

    #[test]
    fn clear_pending_resets_counters() {
        let mut state = BotChatState::new("c".into());
        state.set_pending(PendingAction::SelectWorkspace { options: vec![] });
        state.pending_invalid_count = 2;
        state.clear_pending();
        assert!(state.pending_action.is_none());
        assert_eq!(state.pending_invalid_count, 0);
        assert_eq!(state.pending_expires_at, 0);
    }
}

#[cfg(test)]
pub(super) mod mesh_fixture {
    //! A process-wide fake mesh route for bot tests: each test registers a
    //! device under a fresh id and answers its `RemoteCommand`s, so tests
    //! that run at the same time never share a device.
    use crate::service::remote_connect::mesh_route::{
        install_mesh_route, AccountDeviceMeshRoute, CAPABILITY_REMOTE_COMMAND_V1,
        OBP_REMOTE_COMMAND,
    };
    use serde_json::Value;
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex, Once, OnceLock};

    /// Answers one `RemoteCommand`; `Err` is a failed mesh call.
    pub(crate) type Responder = Arc<dyn Fn(&Value) -> Result<Value, String> + Send + Sync>;
    pub(crate) type Calls = Arc<Mutex<Vec<Value>>>;

    fn devices() -> &'static Mutex<HashMap<String, (Responder, Calls)>> {
        static DEVICES: OnceLock<Mutex<HashMap<String, (Responder, Calls)>>> = OnceLock::new();
        DEVICES.get_or_init(Default::default)
    }

    struct FixtureMesh;

    #[async_trait::async_trait]
    impl AccountDeviceMeshRoute for FixtureMesh {
        async fn call(
            &self,
            device_id: &str,
            required_capability: &str,
            command: &str,
            args: Value,
        ) -> Option<Result<Value, String>> {
            let (respond, calls) = devices().lock().unwrap().get(device_id).cloned()?;
            assert_eq!(required_capability, CAPABILITY_REMOTE_COMMAND_V1);
            assert_eq!(command, OBP_REMOTE_COMMAND);
            let command = args["command"].clone();
            calls.lock().unwrap().push(command.clone());
            Some(respond(&command))
        }
    }

    /// Registers a device answering with `respond`; returns its id and the
    /// commands it receives.
    pub(crate) fn register(respond: Responder) -> (String, Calls) {
        static INSTALL: Once = Once::new();
        INSTALL.call_once(|| install_mesh_route(Arc::new(FixtureMesh)));
        let device_id = format!("fixture-{}", uuid::Uuid::new_v4());
        let calls = Calls::default();
        devices()
            .lock()
            .unwrap()
            .insert(device_id.clone(), (respond, calls.clone()));
        (device_id, calls)
    }
}

#[cfg(test)]
mod menu_tests {
    use super::*;

    #[test]
    fn main_menu_lists_mode_switch_and_help_after_devices() {
        let mut state = BotChatState::new("c".into());
        let s = strings_for(BotLanguage::ZhCN);
        for (mode, new_session, switch, label) in [
            (
                BotDisplayMode::Pro,
                "/new_code_session",
                "/assistant",
                s.item_switch_to_assistant,
            ),
            (
                BotDisplayMode::Assistant,
                "/new",
                "/expert",
                s.item_switch_to_expert,
            ),
        ] {
            state.display_mode = mode;
            let view = main_menu_view(&state, s);
            assert_eq!(
                view.numeric_commands(),
                [
                    new_session,
                    "/resume",
                    "/switch",
                    "/model",
                    "/devices",
                    switch,
                    "/help"
                ]
            );
            let text = view.render_plain_text(BotLanguage::ZhCN);
            assert!(
                text.contains(&format!("5. 设备\n6. {label}\n7. 帮助")),
                "{text}"
            );
            assert!(!text.contains("设置"), "{text}");
        }
    }

    /// Main menu must NOT surface the random session UUID tail. The user
    /// only cares about the workspace / assistant name; the session ID is
    /// noise (see /resume for proper session management).
    #[test]
    fn main_menu_body_omits_session_id() {
        let mut state = BotChatState::new("c".into());
        state.current_assistant = Some("/tmp/my-assistant".to_string());
        state.current_assistant_name = Some("我的助理".to_string());
        state.current_session_id = Some("abcdef12-3456-7890-abcd-ef1234567890".to_string());
        let s = strings_for(BotLanguage::ZhCN);
        let view = main_menu_view(&state, s);
        let body = view.body.as_deref().unwrap_or("");
        assert!(
            !body.contains("567890") && !body.contains("ef1234567890"),
            "session UUID tail leaked into body: {body}"
        );
        assert!(body.contains("我的助理"), "assistant name missing: {body}");
    }

    /// Assistant mode must show the assistant's display name rather than
    /// the workspace directory's `file_name`. The directory is usually a
    /// generic "workspace" / "workspace-<uuid>" folder which is meaningless
    /// to the user.
    #[test]
    fn assistant_mode_body_uses_display_name_not_dir_name() {
        let mut state = BotChatState::new("c".into());
        state.current_assistant = Some("/tmp/openbitfun_assistants/workspace-abc123".to_string());
        state.current_assistant_name = Some("默认助理".to_string());
        let s = strings_for(BotLanguage::ZhCN);
        let view = main_menu_view(&state, s);
        let body = view.body.as_deref().unwrap_or("");
        assert!(
            body.contains("默认助理"),
            "expected assistant display name in body, got: {body}"
        );
        assert!(
            !body.contains("workspace-abc123"),
            "workspace directory name leaked into body: {body}"
        );
    }

    /// Expert mode keeps showing the workspace directory name (it IS the
    /// project name, which is what the user expects to see).
    #[test]
    fn expert_mode_body_still_uses_workspace_dir_name() {
        let mut state = BotChatState::new("c".into());
        state.display_mode = BotDisplayMode::Pro;
        state.current_workspace = Some(BotWorkspaceRef::local("/tmp/projects/MyApp"));
        // `current_assistant_name` should not affect Pro mode at all.
        state.current_assistant_name = Some("ignored".to_string());
        let s = strings_for(BotLanguage::ZhCN);
        let view = main_menu_view(&state, s);
        let body = view.body.as_deref().unwrap_or("");
        assert!(body.contains("MyApp"), "workspace name missing: {body}");
        assert!(
            !body.contains("ignored"),
            "assistant name leaked into Pro mode: {body}"
        );
    }

    /// When the cached assistant display name is missing (e.g. legacy
    /// persisted state), fall back to the path's last segment instead of
    /// rendering an empty label or panicking.
    #[test]
    fn assistant_mode_body_falls_back_to_path_when_name_missing() {
        let mut state = BotChatState::new("c".into());
        state.current_assistant = Some("/tmp/my-assistant-folder".to_string());
        state.current_assistant_name = None;
        let s = strings_for(BotLanguage::ZhCN);
        let view = main_menu_view(&state, s);
        let body = view.body.as_deref().unwrap_or("");
        assert!(
            body.contains("my-assistant-folder"),
            "expected fallback to path tail, got: {body}"
        );
    }

    #[test]
    fn main_menu_body_omits_session_label_text() {
        let mut state = BotChatState::new("c".into());
        state.current_assistant = Some("/tmp/my-assistant".to_string());
        state.current_session_id = Some("session-xyz".to_string());
        let s = strings_for(BotLanguage::ZhCN);
        let view = main_menu_view(&state, s);
        let body = view.body.as_deref().unwrap_or("");
        assert!(
            !body.contains(s.current_session_label),
            "current_session_label leaked into body: {body}"
        );
    }

    #[test]
    fn session_menu_plain_text_lists_each_choice_once() {
        let state = BotChatState::new("c".into());
        let s = strings_for(BotLanguage::ZhCN);
        let options = vec![
            ("session-a".to_string(), "会话甲".to_string()),
            ("session-b".to_string(), "会话乙".to_string()),
        ];

        let view = session_selection_view(&state, &options, 0, true, s);
        let text = view.render_plain_text(BotLanguage::ZhCN);

        assert_eq!(text.matches("会话甲").count(), 1, "{text}");
        assert_eq!(text.matches("会话乙").count(), 1, "{text}");
        assert!(!text.contains("3. 下一页"), "{text}");
        assert!(!text.contains("4. 返回"), "{text}");
        assert!(text.contains("发送 0 查看下一页"), "{text}");
        assert!(text.contains("/menu 返回"), "{text}");
    }

    #[test]
    fn question_menu_plain_text_does_not_repeat_button_choices() {
        let s = strings_for(BotLanguage::ZhCN);
        let questions = vec![BotQuestion {
            question: "请选择方案".to_string(),
            header: String::new(),
            options: vec![
                BotQuestionOption {
                    label: "方案甲".to_string(),
                    description: "快速".to_string(),
                },
                BotQuestionOption {
                    label: "方案乙".to_string(),
                    description: "稳妥".to_string(),
                },
            ],
            multi_select: false,
        }];

        let view = build_question_view(s, &questions, 0, false);
        let text = view.render_plain_text(BotLanguage::ZhCN);

        assert_eq!(text.matches("方案甲").count(), 1, "{text}");
        assert_eq!(text.matches("方案乙").count(), 1, "{text}");
        assert_eq!(text.matches("其他").count(), 1, "{text}");
        assert!(!text.contains("4. 返回"), "{text}");
    }

    #[test]
    fn confirmation_plain_text_uses_one_and_zero_semantics() {
        let s = strings_for(BotLanguage::ZhCN);
        let view = confirm_mode_switch_view(BotDisplayMode::Pro, s);
        let text = view.render_plain_text(BotLanguage::ZhCN);

        assert_eq!(text.matches(s.item_confirm_switch).count(), 1, "{text}");
        assert!(!text.contains("2. 返回"), "{text}");
        assert!(text.contains("0"), "{text}");
        assert!(text.contains("/menu"), "{text}");
    }

    #[test]
    fn device_menu_folds_this_host_into_the_local_entry() {
        let s = strings_for(BotLanguage::ZhCN);
        let device = |id: &str, name: &str, online: bool| {
            serde_json::from_value::<crate::service::remote_connect::account::DeviceInfo>(
                serde_json::json!({
                    "device_id": id,
                    "device_name": name,
                    "online": online,
                    "last_seen_at": 0,
                }),
            )
            .expect("device info")
        };
        let devices = vec![
            device("self-id", "ecs-openbitfun-personal-lwb", true),
            device("mac-id", "MacBook-Pro-2.local", true),
            device("offline-id", "old-laptop", false),
        ];

        let options = device_menu_options(Some("self-id"), devices.clone(), s);
        assert_eq!(
            options,
            vec![
                (
                    "local".to_string(),
                    format!("{} (ecs-openbitfun-personal-lwb)", s.devices_local)
                ),
                ("mac-id".to_string(), "MacBook-Pro-2.local".to_string()),
            ]
        );

        // Without a resolvable local id nothing is hidden.
        let options = device_menu_options(None, devices, s);
        assert_eq!(options.len(), 3);
        assert_eq!(
            options[0],
            ("local".to_string(), s.devices_local.to_string())
        );
    }

    #[test]
    fn device_menu_plain_text_is_reconstructable_without_ids_or_duplicates() {
        let mut state = BotChatState::new("c".into());
        state.select_remote_device(RemoteDeviceTarget {
            device_id: "opaque-device-id".to_string(),
            device_name: "办公室电脑".to_string(),
        });
        let s = strings_for(BotLanguage::ZhCN);
        let options = vec![
            ("local".to_string(), s.devices_local.to_string()),
            ("opaque-device-id".to_string(), "办公室电脑".to_string()),
        ];

        let view = device_selection_view(&state, &options, s);
        let text = view.render_plain_text(BotLanguage::ZhCN);

        assert_eq!(text.matches("办公室电脑").count(), 1, "{text}");
        assert!(text.contains(s.current_marker), "{text}");
        assert!(!text.contains("opaque-device-id"), "{text}");
        assert!(!text.contains("3. 返回"), "{text}");
        assert!(text.contains("发送 0 返回"), "{text}");
    }

    #[tokio::test]
    async fn main_menu_numbers_switch_both_ways_and_open_help_on_selected_device() {
        let mut state = BotChatState::new("c".into());
        state.paired = true;
        state.display_mode = BotDisplayMode::Pro;
        state.select_remote_device(RemoteDeviceTarget {
            device_id: "mac".into(),
            device_name: "MacBookPro".into(),
        });
        let s = strings_for(current_bot_language().await);
        let main = handle_command(&mut state, BotCommand::Menu, vec![]).await;
        assert_eq!(main.actions[5].command, "/assistant");
        assert_eq!(main.actions[6].command, "/help");

        let assistant = handle_command(&mut state, parse_command("6"), vec![]).await;
        assert_eq!(state.display_mode, BotDisplayMode::Assistant);
        assert_eq!(assistant.actions[5].command, "/expert");
        let help = handle_command(&mut state, parse_command("7"), vec![]).await;
        assert_eq!(help.menu.body.as_deref(), Some(s.help_body));
        assert_eq!(
            &help.menu.numeric_commands()[..6],
            &assistant.menu.numeric_commands()[..6]
        );
        assert_eq!(help.actions[6].command, "/menu");

        let back = handle_command(&mut state, parse_command("7"), vec![]).await;
        assert_eq!(back.menu.title, s.main_title_assistant);
        assert!(back.reply.contains("MacBookPro"));
        let expert = handle_command(&mut state, parse_command("6"), vec![]).await;
        assert_eq!(state.display_mode, BotDisplayMode::Pro);
        assert_eq!(expert.menu.numeric_commands(), main.menu.numeric_commands());
    }

    #[test]
    fn model_selection_buttons_use_numeric_commands_and_remote_context_shows_device_and_workspace()
    {
        let mut state = BotChatState::new("c".into());
        state.display_mode = BotDisplayMode::Pro;
        state.select_remote_device(RemoteDeviceTarget {
            device_id: "mac".into(),
            device_name: "MacBookPro".into(),
        });
        state.current_workspace = Some(BotWorkspaceRef::local("/work/OpenBitFun"));
        let s = strings_for(BotLanguage::ZhCN);
        let main = main_menu_view(&state, s);
        let body = main.body.as_deref().unwrap_or("");
        assert!(body.contains("MacBookPro"), "{body}");
        assert!(body.contains("OpenBitFun"), "{body}");

        let options = vec![
            ("primary".to_string(), "主力模型".to_string()),
            (
                "fleet:mac/gpt-5".to_string(),
                "gpt-5 (MacBookPro)".to_string(),
            ),
        ];
        let model_view = model_selection_view(&None, &options, s);
        assert_eq!(model_view.items[0].command, "1");
        assert_eq!(model_view.items[1].command, "2");
        assert_eq!(model_view.items[2].command, "/menu");
    }

    #[tokio::test]
    async fn non_blocking_pickers_escape_cleanly_and_enforce_retry_limit() {
        let mut state = BotChatState::new("c".into());
        state.paired = true;

        // 1. Out-of-range numeric replies increment pending_invalid_count and
        // auto-return to main menu after PENDING_INVALID_LIMIT retries.
        state.set_pending(PendingAction::SelectDevice {
            options: vec![("local".into(), "Local".into())],
        });
        handle_command(&mut state, BotCommand::NumberSelection(9), vec![]).await;
        assert_eq!(state.pending_invalid_count, 1);
        assert!(state.pending_action.is_some());
        handle_command(&mut state, BotCommand::NumberSelection(9), vec![]).await;
        assert_eq!(state.pending_invalid_count, 2);
        assert!(state.pending_action.is_some());
        handle_command(&mut state, BotCommand::NumberSelection(9), vec![]).await;
        assert!(
            state.pending_action.is_none(),
            "third invalid numeric reply must clear the picker and return to main menu"
        );

        // 2. Explicit command clears an active non-blocking picker cleanly.
        state.set_pending(PendingAction::SelectDevice {
            options: vec![("local".into(), "Local".into())],
        });
        let legacy = handle_command(&mut state, parse_command("/settings"), vec![]).await;
        assert!(state.pending_action.is_none());
        let s = strings_for(current_bot_language().await);
        assert_eq!(
            legacy.menu.numeric_commands(),
            main_menu_view(&state, s).numeric_commands()
        );

        // 3. Expired picker intercepts bare numbers, but lets explicit commands run.
        state.set_pending(PendingAction::SelectDevice {
            options: vec![("local".into(), "Local".into())],
        });
        state.pending_expires_at = 0;
        let expired_num = handle_command(&mut state, BotCommand::NumberSelection(1), vec![]).await;
        assert!(state.pending_action.is_none());
        assert!(expired_num.menu.items.iter().any(|i| i.command == "/model"));

        state.set_pending(PendingAction::SelectDevice {
            options: vec![("local".into(), "Local".into())],
        });
        state.pending_expires_at = 0;
        let direct_cmd = handle_command(&mut state, BotCommand::Help, vec![]).await;
        assert!(state.pending_action.is_none());
        assert_eq!(direct_cmd.menu.body.as_deref(), Some(s.help_body));

        // 4. Natural chat message escapes a non-blocking picker instead of
        // being discarded as invalid input.
        state.current_session_id = Some("session-1".into());
        state.set_pending(PendingAction::SelectDevice {
            options: vec![("local".into(), "Local".into())],
        });
        let chat = handle_command(
            &mut state,
            BotCommand::ChatMessage("Check the build status".into()),
            vec![],
        )
        .await;
        assert!(state.pending_action.is_none());
        assert!(
            chat.forward_to_session.is_some(),
            "chat message should escape a non-blocking picker and forward directly"
        );

        // 5. Legacy /verbose command does not mutate behavior and returns notice.
        let verbose_res = handle_command(&mut state, BotCommand::SetVerbose(true), vec![]).await;
        assert_eq!(
            verbose_res.menu.body.as_deref(),
            Some(s.stream_auto_mode_notice)
        );
        assert_eq!(
            verbose_res.menu.numeric_commands(),
            legacy.menu.numeric_commands()
        );
    }
}

#[cfg(test)]
mod handle_chat_tests {
    use super::*;

    #[tokio::test]
    async fn stale_approval_buttons_do_not_authorize_or_submit_chat_text() {
        let mut state = BotChatState::new("chat".into());
        state.set_pending(PendingAction::ConfirmRemoteTool {
            tool_id: "tool".into(),
            action_token: "new-request".into(),
            description: "render".into(),
        });
        let result = handle_chat(
            &mut state,
            "approve-tool:old-request",
            vec![],
            strings_for(BotLanguage::EnUS),
        )
        .await;
        assert!(result.forward_to_session.is_none());
        assert_eq!(state.pending_invalid_count, 0);
        assert!(state.pending_action.is_some());
    }

    #[tokio::test]
    async fn retired_identity_cannot_submit_a_captured_remote_turn() {
        let fence = super::super::BotRuntimeFence::standalone();
        let target = RemoteBotTarget {
            relay_url: "https://must-not-be-contacted.invalid".into(),
            device_id: "old-device".into(),
            device_name: "Old device".into(),
            session_id: "session".into(),
            account: crate::service::remote_connect::AccountSession::new(
                "old-token".into(),
                String::new(),
                [3; 32],
            )
            .into(),
        };
        let forward = ForwardRequest {
            remote_target: Some(target),
            session_id: "session".into(),
            content: "must not submit".into(),
            agent_type: String::new(),
            turn_id: "turn".into(),
            image_contexts: vec![],
        };
        let (submission_finished, admission) = tokio::sync::oneshot::channel();
        let result = execute_forwarded_turn_with_submission(
            forward,
            None,
            None,
            &fence,
            fence.identity_epoch() + 1,
            Some(submission_finished),
        )
        .await;
        assert!(
            tokio::time::timeout(std::time::Duration::from_secs(1), admission)
                .await
                .is_ok()
        );
        assert!(result.display_text.is_empty());
        assert!(result.full_text.is_empty());
    }

    #[test]
    fn interactions_queue_without_overwriting_answers_or_persisting_authority() {
        let s = strings_for(BotLanguage::EnUS);
        let make = |device: &str| {
            let action = PendingAction::ConfirmRemoteTool {
                tool_id: "same-tool-id".into(),
                action_token: device.into(),
                description: "render".into(),
            };
            let view = remote_tool_view(device, "render", s);
            BotInteractiveRequest {
                remote_target: Some(RemoteBotTarget {
                    relay_url: "https://relay.invalid".into(),
                    device_id: device.into(),
                    device_name: device.into(),
                    session_id: "session".into(),
                    account: crate::service::remote_connect::AccountSession::new(
                        "test-secret-token".into(),
                        String::new(),
                        [5; 32],
                    )
                    .into(),
                }),
                reply: view.render_text_block(),
                actions: vec![],
                menu: view,
                pending_action: action,
            }
        };
        let mut state = BotChatState::new("chat".into());
        let first = make("device-a");
        let next = make("device-b");
        assert!(apply_interactive_request(&mut state, &first));
        assert!(!apply_interactive_request(&mut state, &next));
        assert!(!apply_interactive_request(&mut state, &next));
        assert_eq!(state.pending_interactions.len(), 1);
        assert_eq!(
            state.pending_remote_target.as_ref().unwrap().device_id,
            "device-a"
        );
        let persisted = serde_json::to_string(&state).unwrap();
        assert!(!persisted.contains("test-secret-token"));
        assert!(!persisted.contains("device-a"));
        finish_bot_interaction(&mut state, s);
        assert_eq!(
            state.pending_remote_target.as_ref().unwrap().device_id,
            "device-b"
        );
        assert!(state.pending_interactions.is_empty());
        state.clear_delegated_identity();
        assert!(state.pending_remote_target.is_none());
        assert!(state.pending_action.is_none());
    }

    #[test]
    fn completed_remote_tools_retire_only_their_own_prompts_and_promote_the_queue() {
        let make = |device: &str| {
            let menu = remote_tool_view(device, "render", strings_for(BotLanguage::EnUS));
            BotInteractiveRequest {
                remote_target: Some(RemoteBotTarget {
                    relay_url: "https://relay.invalid".into(),
                    device_id: device.into(),
                    device_name: device.into(),
                    session_id: "session".into(),
                    account: crate::service::remote_connect::AccountSession::new(
                        "test".into(),
                        String::new(),
                        [5; 32],
                    )
                    .into(),
                }),
                reply: menu.render_text_block(),
                actions: vec![],
                menu,
                pending_action: PendingAction::ConfirmRemoteTool {
                    tool_id: "same-tool-id".into(),
                    action_token: device.into(),
                    description: "render".into(),
                },
            }
        };
        let mut state = BotChatState::new("chat".into());
        let first = make("device-a");
        let next = make("device-b");
        let ids = vec!["same-tool-id".to_string()];
        assert!(apply_interactive_request(&mut state, &first));
        assert!(!apply_interactive_request(&mut state, &next));
        assert!(
            retire_completed_remote_tools(&mut state, next.remote_target.as_ref(), &ids).is_none()
        );
        assert!(state.pending_interactions.is_empty());
        assert_eq!(
            state.pending_remote_target.as_ref().unwrap().device_id,
            "device-a"
        );
        assert!(!apply_interactive_request(&mut state, &next));
        let promoted =
            retire_completed_remote_tools(&mut state, first.remote_target.as_ref(), &ids).unwrap();
        assert!(state.pending_action.is_none());
        assert!(state.last_menu_commands.is_empty());
        assert!(apply_interactive_request(&mut state, &promoted));
        assert!(
            retire_completed_remote_tools(&mut state, first.remote_target.as_ref(), &ids).is_none()
        );
        assert_eq!(
            state.pending_remote_target.as_ref().unwrap().device_id,
            "device-b"
        );
    }

    #[tokio::test]
    async fn remote_turn_reconnects_delivers_interactions_and_reads_original_device_bytes() {
        for supports_interaction in [true, false] {
            assert_remote_question_round_trip(supports_interaction).await;
        }
    }

    async fn assert_remote_question_round_trip(supports_interaction: bool) {
        use std::sync::Arc;
        let polls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (device_id, calls) = super::mesh_fixture::register(Arc::new(move |command: &Value| {
            let response = match command["cmd"].as_str().unwrap() {
                "send_message" => {
                    assert_eq!(command["session_id"], "session-a");
                    assert_eq!(
                        command["image_contexts"][0]["data_url"],
                        "data:image/png;base64,AP8B"
                    );
                    assert_eq!(
                        command["content"]
                            .as_str()
                            .unwrap()
                            .contains("/remote/session-a/key.pem"),
                        supports_interaction
                    );
                    // Legacy hosts may select their own accepted turn ID.
                    serde_json::json!({"resp":"message_sent","session_id":"session-a","turn_id":"accepted-turn"})
                }
                "poll_session" => {
                    assert_eq!(command["session_id"], "session-a");
                    let polls = polls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                    if polls == 1 {
                        // Lost connection after submission.
                        return Err("mesh_unreachable: connection lost".into());
                    }
                    let tool = if polls == 2 {
                        serde_json::json!({"id":"question-a","name":"AskUserQuestion","status":"running",
                                    "tool_input":{"questions":[{"question":"Format?","options":[{"label":"PNG"}]}]}})
                    } else {
                        serde_json::json!({"id":"approval-a","name":"Bash","status":"pending_confirmation","input_preview":"render image"})
                    };
                    if polls <= 3 {
                        serde_json::json!({"resp":"session_poll","version":polls,"active_turn":{"turn_id":"accepted-turn","status":"active","text":"","tools":[tool]}})
                    } else {
                        serde_json::json!({"resp":"session_poll","version":polls,
                                    "active_turn":{"turn_id":"next-turn","status":"active","text":"do not send this"},
                                    "new_messages":[{"id":"accepted-turn_assistant","role":"assistant","status":"done","content":"![image](result.png)"}]})
                    }
                }
                "get_workspace_info" => serde_json::json!({"resp":"workspace_info", "capabilities":
                    if supports_interaction { vec!["user_question_interaction_v1", "session_attachments_v1"] } else { vec![] }
                }),
                "store_session_attachment" => {
                    assert!(supports_interaction);
                    assert_eq!(command["session_id"], "session-a");
                    assert_eq!(command["attachment"]["content_base64"], "AP8B");
                    assert!(uuid::Uuid::parse_str(
                        command["attachment"]["attachment_id"].as_str().unwrap()
                    )
                    .is_ok());
                    serde_json::json!({"resp":"session_attachment_stored","session_id":"session-a",
                                "attachment":{"attachment_id":command["attachment"]["attachment_id"],
                                    "name":"key.pem","path":"/remote/session-a/key.pem","size":3}})
                }
                "start_question_interaction" => {
                    assert!(supports_interaction);
                    assert_eq!(command["session_id"], "session-a");
                    assert_eq!(command["tool_id"], "question-a");
                    serde_json::json!({"resp":"interaction_accepted", "action":"start_question_interaction", "target_id":"question-a"})
                }
                "answer_question" => {
                    assert_eq!(command["tool_id"], "question-a");
                    assert_eq!(command["answers"]["0"], "PNG");
                    serde_json::json!({"resp":"answer_accepted"})
                }
                "confirm_tool" => {
                    assert_eq!(command["tool_id"], "approval-a");
                    serde_json::json!({"resp":"interaction_accepted","action":"confirm_tool","target_id":"approval-a"})
                }
                "read_file_chunk" => {
                    assert_eq!(command["session_id"], "session-a");
                    assert_eq!(command["path"], "result.png");
                    let offset = command["offset"].as_u64().unwrap();
                    assert!(command["limit"].as_u64().unwrap() <= 3 * 1024 * 1024);
                    let (count, encoded) = match offset {
                        0 => (1, "AA=="),
                        1 => (2, "/wE="),
                        other => panic!("Unexpected file offset: {other}"),
                    };
                    serde_json::json!({"resp":"file_chunk","name":"result.png","total_size":3,"offset":offset,"chunk_size":count,"mime_type":"image/png","chunk_base64":encoded,"revision":"3:1"})
                }
                other => panic!("Unexpected command: {other}"),
            };
            Ok(response)
        }));
        let mut state = BotChatState::new("chat".into());
        state.paired = true;
        state.relay_url = Some("https://directory.invalid".into());
        state.set_delegated_identity("test-token".into(), vec![7u8; 32]);
        state.active_remote_device = Some(RemoteDeviceTarget {
            device_id,
            device_name: "Device A".into(),
        });
        state.current_session_id = Some("session-a".into());
        let image = crate::agentic::image_analysis::ImageContextData {
            id: "image".into(),
            image_path: None,
            data_url: Some("data:image/png;base64,AP8B".into()),
            mime_type: "image/png".into(),
            metadata: None,
        };
        let mut forward = handle_chat(
            &mut state,
            "render",
            vec![image],
            strings_for(BotLanguage::EnUS),
        )
        .await
        .forward_to_session
        .unwrap();
        let target = forward.remote_target.clone().unwrap();
        state.select_local_device();
        state.current_session_id = Some("unrelated-local-session".into());
        let capable = target.require_session_attachments().await;
        if supports_interaction {
            capable.unwrap();
            let path = target.store_attachment(&openbitfun_services_integrations::remote_connect::bot::inbound_files::InboundFile {
                name: "key.pem".into(), bytes: vec![0, 255, 1],
            }).await.unwrap();
            assert_eq!(path, "/remote/session-a/key.pem");
            forward.content.push_str(&path);
        } else {
            assert!(capable.unwrap_err().contains("upgrade"));
            assert!(!calls
                .lock()
                .unwrap()
                .iter()
                .any(|call| call["cmd"] == "store_session_attachment"));
        }

        let handler: BotInteractionHandler = Arc::new(move |request| {
            Box::pin(async move {
                assert!(request.reply.contains("Device A"));
                let mut state = BotChatState::new("chat".into());
                state.current_session_id = Some("other-session".into());
                apply_interactive_request(&mut state, &request);
                let input = match &request.pending_action {
                    PendingAction::ConfirmRemoteTool { action_token, .. } => {
                        format!("approve-tool:{action_token}")
                    }
                    _ => "1".into(),
                };
                let result = route_pending(
                    &mut state,
                    request.pending_action,
                    &input,
                    strings_for(BotLanguage::EnUS),
                )
                .await;
                assert_eq!(
                    result.reply,
                    strings_for(BotLanguage::EnUS).answers_submitted
                );
                assert!(state.pending_remote_target.is_none());
            })
        });
        let fence = super::super::BotRuntimeFence::standalone();
        let (submission_finished, admission) = tokio::sync::oneshot::channel();
        let execution = execute_forwarded_turn_with_submission(
            forward,
            Some(handler),
            None,
            &fence,
            fence.identity_epoch(),
            Some(submission_finished),
        );
        tokio::pin!(execution);
        // Ingress is released after the encrypted submit ACK, while polling and
        // interactive replies continue independently (including reconnection).
        tokio::select! {
            _ = admission => {},
            _ = &mut execution => panic!("Turn completed before releasing ingress"),
        }
        let result = tokio::time::timeout(std::time::Duration::from_secs(20), &mut execution)
            .await
            .unwrap();
        assert_eq!(result.full_text, "![image](result.png)");
        assert_eq!(result.completed_remote_tools.len(), 2);
        assert!(result
            .completed_remote_tools
            .contains(&"question-a".to_string()));
        assert!(result
            .completed_remote_tools
            .contains(&"approval-a".to_string()));
        let file =
            super::super::read_output_file("session-a", Some(&target), "result.png", 1024, &|| {
                true
            })
            .await
            .unwrap();
        assert_eq!(file.bytes, vec![0, 255, 1]);
        assert_eq!(
            calls
                .lock()
                .unwrap()
                .iter()
                .filter(|v| v["cmd"] == "send_message")
                .count(),
            1
        );
        let observed = calls.lock().unwrap();
        let activity = observed
            .iter()
            .position(|call| call["cmd"] == "start_question_interaction");
        let answer = observed
            .iter()
            .position(|call| call["cmd"] == "answer_question")
            .unwrap();
        assert_eq!(activity.is_some(), supports_interaction);
        if let Some(activity) = activity {
            assert!(activity < answer);
        }
    }

    /// `handle_chat` must NOT push a "Processing… [Cancel Task]" interstitial
    /// to the user. The session manager queues new messages automatically;
    /// showing a cancel button just adds noise (and on WeChat costs a
    /// context_token slot per send).
    #[tokio::test]
    async fn chat_message_forwards_silently_without_processing_menu() {
        let mut state = BotChatState::new("peer".into());
        state.paired = true;
        state.current_assistant = Some("/tmp/a".into());
        state.current_session_id = Some("s1".into());
        let s = strings_for(BotLanguage::ZhCN);
        let result = handle_chat(&mut state, "hello openbitfun", vec![], s).await;

        assert!(
            result.forward_to_session.is_some(),
            "chat message must still be forwarded to the session"
        );
        assert!(
            result.menu.title.is_empty()
                && result.menu.items.is_empty()
                && result.menu.body.is_none()
                && result.menu.footer_hint.is_none(),
            "handle_chat must return an empty MenuView so adapters skip the send: {:?}",
            result.menu
        );
        assert!(
            !result.reply.contains(s.processing) && !result.reply.contains(s.queued),
            "processing/queued text must not be sent: {}",
            result.reply
        );
        assert!(
            !result.reply.contains(s.item_cancel_task),
            "cancel-task button must not be sent: {}",
            result.reply
        );
    }
}

#[cfg(test)]
mod remote_device_flow_tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    /// A device on the fake mesh answering with `respond`.
    fn spawn_device_fixture(
        respond: impl Fn(&Value) -> Value + Send + Sync + 'static,
    ) -> (String, super::mesh_fixture::Calls) {
        super::mesh_fixture::register(Arc::new(move |command: &Value| Ok(respond(command))))
    }

    fn remote_state(device_id: String, mode: BotDisplayMode) -> BotChatState {
        let mut state = BotChatState::new("chat".into());
        state.paired = true;
        state.display_mode = mode;
        // The signed-in account (directory); device calls go over the mesh.
        state.relay_url = Some("https://directory.invalid".into());
        state.set_delegated_identity("test-token".into(), vec![7u8; 32]);
        state.active_remote_device = Some(RemoteDeviceTarget {
            device_id,
            device_name: "Device A".into(),
        });
        state
    }

    fn assistants() -> Value {
        serde_json::json!({"resp":"assistant_list","assistants":[
            {"workspace_id":"ws-claw","path":"/home/a/claw","name":"Xiaofu","assistant_id":"a1"},
            {"workspace_id":"ws-other","path":"/home/a/other","name":"Other","assistant_id":"a2"}
        ]})
    }

    fn device_response(command: &Value) -> Value {
        match command["cmd"].as_str().unwrap() {
            "get_model_catalog" => {
                assert_eq!(command["session_id"], "remote-session");
                serde_json::json!({"resp":"model_catalog","catalog":{
                    "version":1,
                    "models":[
                        {"id":"m-a","name":"Provider A","provider":"openai","base_url":"https://a","model_name":"alpha","enabled":true,"capabilities":["text_chat"]},
                        {"id":"m-off","name":"Provider B","provider":"openai","base_url":"https://b","model_name":"off","enabled":false,"capabilities":["text_chat"]}
                    ],
                    "default_models":{"primary":"m-a","fast":null,"search":null,"image_understanding":null,"image_generation":null,"speech_recognition":null},
                    "session_model_id":"m-a"
                }})
            }
            "set_session_model" => serde_json::json!({"resp":"session_model_updated",
                "session_id":command["session_id"],"model_id":command["model_id"],"reasoning_preset":null}),
            "list_assistants" => assistants(),
            "list_sessions" => serde_json::json!({"resp":"session_list","sessions":[
                {"session_id":"s-old","name":"Earlier","agent_type":"Claw","message_count":2}
            ],"has_more":false}),
            "get_session_messages" => {
                serde_json::json!({"resp":"messages","session_id":"s-old","has_more":false,"messages":[
                    {"id":"u1","role":"user","content":"hello","timestamp":"0","metadata":null},
                    {"id":"a1","role":"assistant","content":"hi there","timestamp":"0","metadata":null}
                ]})
            }
            "create_session" => {
                serde_json::json!({"resp":"session_created","session_id":"s-new",
                "workspace_id":"ws-claw","workspace_path":"/home/a/claw"})
            }
            other => panic!("Unexpected command: {other}"),
        }
    }

    #[tokio::test]
    async fn refused_remote_poll_retires_the_prompts_the_watch_presented() {
        let polls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = polls.clone();
        let (device_id, _) = spawn_device_fixture(move |command| {
            match command["cmd"].as_str().unwrap() {
                "send_message" => serde_json::json!({"resp":"message_sent",
                    "session_id":"session-a","turn_id":"turn-a"}),
                "poll_session" => {
                    if counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                        serde_json::json!({"resp":"session_poll","version":1,
                            "active_turn":{"turn_id":"turn-a","status":"active","text":"",
                                "tools":[{"id":"approval-a","name":"Bash",
                                    "status":"pending_confirmation","input_preview":"rm build"}]}})
                    } else {
                        // The device no longer serves the session.
                        serde_json::json!({"resp":"error","message":"Session not found"})
                    }
                }
                other => panic!("Unexpected command: {other}"),
            }
        });
        let mut state = remote_state(device_id, BotDisplayMode::Assistant);
        state.current_session_id = Some("session-a".into());
        let forward = handle_chat(&mut state, "render", vec![], strings_for(BotLanguage::EnUS))
            .await
            .forward_to_session
            .unwrap();
        let target = forward.remote_target.clone();
        let chat = Arc::new(Mutex::new(state));
        let presented_to = chat.clone();
        let handler: BotInteractionHandler = Arc::new(move |request| {
            apply_interactive_request(&mut presented_to.lock().unwrap(), &request);
            Box::pin(async {})
        });
        let fence = super::super::BotRuntimeFence::standalone();
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            execute_forwarded_turn(forward, Some(handler), None, &fence, fence.identity_epoch()),
        )
        .await
        .unwrap();

        assert!(result.display_text.contains("Session not found"));
        assert_eq!(result.completed_remote_tools, vec!["approval-a"]);
        let mut state = chat.lock().unwrap();
        assert!(state.pending_action.is_some());
        assert!(retire_completed_remote_tools(
            &mut state,
            target.as_ref(),
            &result.completed_remote_tools
        )
        .is_none());
        // The dead prompt no longer captures the chat's next message.
        assert!(state.pending_action.is_none());
    }

    #[tokio::test]
    async fn remote_model_switch_reads_and_updates_the_device_session() {
        let (device_id, calls) = spawn_device_fixture(device_response);
        let s = strings_for(BotLanguage::EnUS);
        let mut state = remote_state(device_id, BotDisplayMode::Assistant);
        state.current_session_id = Some("remote-session".into());

        let result = start_switch_model(&mut state, s).await;
        let text = result.menu.render_plain_text(BotLanguage::EnUS);
        assert!(text.contains("alpha · Provider A"), "{text}");
        assert!(!text.contains("off · Provider B"), "{text}");
        assert!(
            text.contains("1. Primary model (alpha · Provider A)"),
            "the primary alias names the model it runs: {text}"
        );
        assert!(
            !text.contains("Fast model"),
            "unconfigured fast is hidden: {text}"
        );
        let Some(pending @ PendingAction::SelectModel { .. }) = state.pending_action.clone() else {
            panic!("expected a model selection");
        };

        let result = route_pending(&mut state, pending, "2", s).await;
        assert!(
            result.reply.contains(s.switch_model_applied_prefix),
            "{}",
            result.reply
        );

        let calls = calls.lock().unwrap();
        let update = calls
            .iter()
            .find(|call| call["cmd"] == "set_session_model")
            .unwrap();
        assert_eq!(update["model_id"], "m-a");
        // An explicit null would clear the session's reasoning preset.
        assert!(update.get("reasoning_preset").is_none(), "{update}");
    }

    fn catalog_with_defaults(
        primary: Option<&str>,
        fast: Option<&str>,
        session_model_id: Option<&str>,
    ) -> crate::service::remote_connect::remote_server::RemoteModelCatalog {
        serde_json::from_value(serde_json::json!({
            "version":1,
            "models":[
                {"id":"m-a","name":"Provider A","provider":"openai","base_url":"https://a","model_name":"alpha","enabled":true,"capabilities":["text_chat"]},
                {"id":"m-b","name":"Provider B","provider":"openai","base_url":"https://b","model_name":"beta","enabled":true,"capabilities":["text_chat"]}
            ],
            "default_models":{"primary":primary,"fast":fast,"search":null,"image_understanding":null,"image_generation":null,"speech_recognition":null},
            "session_model_id":session_model_id
        }))
        .unwrap()
    }

    #[test]
    fn model_menu_names_the_models_behind_primary_and_fast() {
        let s = strings_for(BotLanguage::ZhCN);
        let catalog = catalog_with_defaults(Some("m-a"), Some("m-b"), Some("fast"));
        let options = model_selection_options(&catalog, s);
        let view = model_selection_view(&catalog.session_model_id, &options, s);
        let text = view.render_plain_text(BotLanguage::ZhCN);
        assert!(
            text.contains("1. 主力模型（alpha · Provider A）\n"),
            "{text}"
        );
        assert!(
            text.contains(&format!(
                "2. 快速模型（beta · Provider B）{}",
                s.current_marker
            )),
            "{text}"
        );
        assert!(text.contains("3. alpha · Provider A\n"), "{text}");
        assert_eq!(options[1].0, "fast");
    }

    #[test]
    fn model_menu_flags_an_unconfigured_primary_model() {
        let s = strings_for(BotLanguage::EnUS);
        let catalog = catalog_with_defaults(None, None, None);
        let options = model_selection_options(&catalog, s);
        let text = model_selection_view(&catalog.session_model_id, &options, s)
            .render_plain_text(BotLanguage::EnUS);
        assert!(
            text.contains(&format!(
                "1. Primary model (not configured){}",
                s.current_marker
            )),
            "{text}"
        );
        assert_eq!(options.len(), 3, "no fast entry without a fast model");
    }

    #[tokio::test]
    async fn remote_assistant_mode_selects_resumes_and_creates_in_device_assistants() {
        let (device_id, calls) = spawn_device_fixture(device_response);
        let s = strings_for(BotLanguage::EnUS);
        let mut state = remote_state(device_id, BotDisplayMode::Assistant);

        // Creating with no selection lets the device pick its default
        // assistant, and the chat remembers where the session landed.
        let created = create_session(&mut state, "Claw").await;
        assert_eq!(
            state.current_session_id.as_deref(),
            Some("s-new"),
            "{}",
            created.reply
        );
        assert_eq!(state.current_assistant_id.as_deref(), Some("ws-claw"));
        assert_eq!(state.current_assistant_name.as_deref(), Some("Xiaofu"));

        // Switching lists the device's assistants instead of "none found".
        let switch = start_switch(&mut state, s).await;
        let text = switch.menu.render_plain_text(BotLanguage::EnUS);
        assert!(text.contains("Xiaofu") && text.contains("Other"), "{text}");
        let pending = state.pending_action.clone().unwrap();
        route_pending(&mut state, pending, "2", s).await;
        assert_eq!(state.current_assistant_id.as_deref(), Some("ws-other"));
        assert!(state.current_session_id.is_none());

        // Resume lists sessions in the selected assistant and previews the
        // device transcript.
        start_resume(&mut state, 0, s).await;
        let pending = state.pending_action.clone().unwrap();
        let resumed = route_pending(&mut state, pending, "1", s).await;
        assert_eq!(state.current_session_id.as_deref(), Some("s-old"));
        assert!(
            resumed.reply.contains("hello") && resumed.reply.contains("hi there"),
            "{}",
            resumed.reply
        );

        let calls = calls.lock().unwrap();
        let create = calls
            .iter()
            .find(|call| call["cmd"] == "create_session")
            .unwrap();
        assert!(create.get("workspace_id").is_none(), "{create}");
        assert!(create.get("workspace_path").is_none(), "{create}");
        // The device titles the session the same way as a client-created one.
        assert!(create.get("session_name").is_none(), "{create}");
        let list = calls
            .iter()
            .find(|call| call["cmd"] == "list_sessions")
            .unwrap();
        assert_eq!(list["workspace_id"], "ws-other");
        assert!(!calls.iter().any(|call| call["cmd"] == "device_query_info"));
        assert!(!calls.iter().any(|call| call["cmd"] == "set_assistant"));
    }

    /// An IM bot on this host drives a session on another account device
    /// on OpenBitFun Link (a desktop or a CLI host): every menu command goes
    /// through the `mesh_route` port (the fixture asserts `remote_command_v1`
    /// and `obp_remote_command`).
    #[tokio::test]
    async fn mesh_devices_answer_the_bot_router_over_obp() {
        let (device_id, calls) = spawn_device_fixture(device_response);
        let s = strings_for(BotLanguage::EnUS);
        let mut state = remote_state(device_id, BotDisplayMode::Assistant);

        let created = create_session(&mut state, "Claw").await;
        assert_eq!(
            state.current_session_id.as_deref(),
            Some("s-new"),
            "{}",
            created.reply
        );
        let switch = start_switch(&mut state, s).await;
        let text = switch.menu.render_plain_text(BotLanguage::EnUS);
        assert!(text.contains("Xiaofu") && text.contains("Other"), "{text}");
        let pending = state.pending_action.clone().unwrap();
        route_pending(&mut state, pending, "2", s).await;
        start_resume(&mut state, 0, s).await;
        let pending = state.pending_action.clone().unwrap();
        let resumed = route_pending(&mut state, pending, "1", s).await;
        assert_eq!(state.current_session_id.as_deref(), Some("s-old"));
        assert!(resumed.reply.contains("hi there"), "{}", resumed.reply);

        let calls = calls.lock().unwrap();
        let commands: Vec<&str> = calls
            .iter()
            .map(|command| command["cmd"].as_str().unwrap_or("-"))
            .collect();
        for expected in [
            "create_session",
            "list_assistants",
            "list_sessions",
            "get_session_messages",
        ] {
            assert!(
                commands.contains(&expected),
                "{expected} not routed: {commands:?}"
            );
        }
    }

    /// A device that is not on Link gets an explicit refusal, never a
    /// fallback.
    #[tokio::test]
    async fn devices_off_link_are_refused_explicitly() {
        let state = remote_state("not-on-link".into(), BotDisplayMode::Assistant);
        let error = exec_remote_rpc(&state, r#"{"cmd":"list_sessions"}"#)
            .await
            .unwrap_err();
        assert!(
            error.starts_with(crate::service::remote_connect::mesh_route::DEVICE_NOT_ON_LINK),
            "{error}"
        );
    }

    #[test]
    fn remote_error_replies_are_errors_not_empty_results() {
        assert_eq!(
            parse_remote_response(r#"{"resp":"error","message":"Session storage is unavailable"}"#)
                .unwrap_err(),
            "Session storage is unavailable"
        );
        assert!(parse_remote_response("not json").is_err());
    }
}

#[cfg(test)]
mod session_policy_tests {
    use super::*;

    fn paired_state() -> BotChatState {
        let mut state = BotChatState::new("session-policy-chat".into());
        state.paired = true;
        state.display_mode = BotDisplayMode::Assistant;
        state.current_session_id = Some("session-policy-missing".into());
        state
    }

    #[tokio::test]
    async fn local_bot_runs_session_commands_instead_of_forwarding_them_as_chat() {
        let strings = strings_for(BotLanguage::EnUS);
        let mut state = paired_state();
        let result = handle_chat(&mut state, "/compact", Vec::new(), strings).await;
        // The command reached the shared session-command owner (which refuses
        // the unknown session); it was not forwarded to the agent as a prompt.
        assert!(result.forward_to_session.is_none());
        assert!(
            result
                .reply
                .starts_with(strings.session_command_failed_prefix),
            "{}",
            result.reply
        );

        // Text that only starts like a command is still an ordinary message.
        let result = handle_chat(&mut state, "/compact now please", Vec::new(), strings).await;
        assert!(result.forward_to_session.is_some());
    }

    #[tokio::test]
    async fn remote_device_bot_refuses_session_commands_loudly() {
        let strings = strings_for(BotLanguage::EnUS);
        let mut state = paired_state();
        state.active_remote_device = Some(RemoteDeviceTarget {
            device_id: "other-device".into(),
            device_name: "Other device".into(),
        });
        let result = handle_chat(&mut state, "/reload skills", Vec::new(), strings).await;
        assert!(result.forward_to_session.is_none());
        assert!(result
            .reply
            .contains(strings.session_command_remote_unsupported));
    }
}

#[cfg(test)]
mod fleet_bot_router_tests {
    use super::*;
    use openbitfun_product_domains::fleet::{
        BotChannelDeliverRequest, BotChannelDeliverResponse, FleetBotsResponse, FleetDevice,
        FleetDeviceRoute, FleetDeviceState, FleetHostKind, FleetModel, FleetModelChoice,
        FleetModels, FleetModelsDevice, FleetNavigator, FleetRouteKind,
    };
    use std::sync::Mutex;

    #[test]
    fn fleet_device_menu_options_lists_local_first_and_formats_online_routes() {
        let s = strings_for(BotLanguage::EnUS);
        let nav = FleetNavigator {
            devices: vec![
                FleetDevice {
                    device_id: "ubuntu".into(),
                    name: "Ubuntu".into(),
                    host_kind: FleetHostKind::Cli,
                    state: FleetDeviceState::Online,
                    is_client_device: true,
                    ..FleetDevice::default()
                },
                FleetDevice {
                    device_id: "mac".into(),
                    name: "MacBookPro".into(),
                    host_kind: FleetHostKind::Desktop,
                    state: FleetDeviceState::Online,
                    route: Some(FleetDeviceRoute {
                        kind: FleetRouteKind::DirectLan,
                        latency_ms: Some(2),
                        ..FleetDeviceRoute::default()
                    }),
                    ..FleetDevice::default()
                },
                FleetDevice {
                    device_id: "win".into(),
                    name: "Win".into(),
                    host_kind: FleetHostKind::Desktop,
                    state: FleetDeviceState::Offline,
                    ..FleetDevice::default()
                },
                FleetDevice {
                    device_id: "cloud-1".into(),
                    name: "Super Agent".into(),
                    host_kind: FleetHostKind::Cloud,
                    state: FleetDeviceState::Online,
                    ..FleetDevice::default()
                },
            ],
            ..FleetNavigator::default()
        };

        let opts = fleet_device_menu_options(Some("ubuntu"), &nav, s);
        assert_eq!(opts.len(), 2);
        assert_eq!(opts[0].0, "local");
        assert!(opts[0].1.contains("Ubuntu"), "{}", opts[0].1);
        assert_eq!(opts[1].0, "mac");
        assert_eq!(opts[1].1, "MacBookPro · LAN 2ms");
    }

    #[test]
    fn merge_fleet_model_options_exposes_remote_models_when_local_is_empty() {
        let s = strings_for(BotLanguage::EnUS);
        let fleet = FleetModels {
            revision: 1,
            devices: vec![
                FleetModelsDevice {
                    device_id: "ubuntu".into(),
                    name: "Ubuntu".into(),
                    online: true,
                    is_this_device: true,
                    models: Vec::new(),
                    ..FleetModelsDevice::default()
                },
                FleetModelsDevice {
                    device_id: "mac".into(),
                    name: "MacBookPro".into(),
                    online: true,
                    is_this_device: false,
                    models: vec![FleetModelChoice {
                        model: FleetModel {
                            model_id: "m1".into(),
                            model_name: "claude-sonnet-4".into(),
                            display_name: "Anthropic".into(),
                            provider: "anthropic".into(),
                            label: "claude-sonnet-4".into(),
                            detail: "Anthropic".into(),
                            ..FleetModel::default()
                        },
                        model_ref: "fleet:mac/m1".into(),
                        selectable: true,
                    }],
                    ..FleetModelsDevice::default()
                },
            ],
        };

        let (opts, has_concrete) = merge_fleet_model_options(None, Some(&fleet), s);
        assert!(has_concrete);
        assert_eq!(opts.len(), 1);
        assert_eq!(opts[0].0, "fleet:mac/m1");
        assert_eq!(opts[0].1, "claude-sonnet-4 · Anthropic (MacBookPro)");
    }

    struct MockBotFleetPort {
        calls: Mutex<Vec<(String, String, Value)>>,
        reply: Mutex<Result<Value, String>>,
    }

    #[async_trait::async_trait]
    impl super::super::BotFleetPort for MockBotFleetPort {
        async fn local_device_id(&self) -> Option<String> {
            Some("ubuntu".into())
        }

        async fn navigator(&self) -> Option<FleetNavigator> {
            Some(FleetNavigator {
                devices: vec![FleetDevice {
                    device_id: "mac".into(),
                    name: "MacBookPro".into(),
                    host_kind: FleetHostKind::Desktop,
                    state: FleetDeviceState::Online,
                    ..FleetDevice::default()
                }],
                ..FleetNavigator::default()
            })
        }

        async fn models(&self, _device_id: Option<&str>) -> Option<FleetModels> {
            None
        }

        async fn bots(&self) -> Option<FleetBotsResponse> {
            None
        }

        async fn deliver_to_channel(
            &self,
            _request: BotChannelDeliverRequest,
        ) -> Result<BotChannelDeliverResponse, String> {
            Ok(BotChannelDeliverResponse {
                delivered: true,
                owner_device_id: Some("ubuntu".into()),
            })
        }

        async fn call_fleet(
            &self,
            target_device_id: &str,
            command: &str,
            args: Value,
        ) -> Result<Value, String> {
            self.calls.lock().unwrap().push((
                target_device_id.to_string(),
                command.to_string(),
                args,
            ));
            self.reply
                .lock()
                .unwrap()
                .clone()
                .map(|reply| reply.get(command).cloned().unwrap_or(reply))
        }
    }

    #[tokio::test]
    async fn prune_is_routed_to_the_selected_fleet_owner_after_capability_discovery() {
        let s = strings_for(BotLanguage::EnUS);
        let port = MockBotFleetPort {
            calls: Mutex::default(),
            reply: Mutex::new(Ok(serde_json::json!({
                "list_session_commands": [{"id":"prune","available":true}],
                "execute_session_command":{"outcome":"pruned","prune":{"recentTurns":1,"earlierUserMessages":2,"imagesReplaced":3,"exceedsWindow":false}}
            }))),
        };
        let reply = remote_prune(&port, "peer", "session-a", Some("1"), s)
            .await
            .unwrap();
        assert!(reply.contains("Images replaced: 3"), "{reply}");
        let calls = port.calls.lock().unwrap().clone();
        assert_eq!(calls.len(), 2);
        assert_eq!(
            calls[1],
            (
                "peer".into(),
                "execute_session_command".into(),
                serde_json::json!({
                    "request": {"sessionId":"session-a","id":"prune","arg":"1"}
                })
            )
        );
        *port.reply.lock().unwrap() = Ok(serde_json::json!([{"id":"compact"}]));
        assert_eq!(
            remote_prune(&port, "older", "session-b", None, s)
                .await
                .unwrap(),
            s.session_command_prune_unsupported
        );
        assert_eq!(port.calls.lock().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn try_start_remote_push_turn_invokes_native_push_and_falls_back_for_legacy_peers() {
        let forward = ForwardRequest {
            remote_target: Some(remote_target_for_pushed_device(
                "mac".into(),
                "MacBookPro".into(),
                "sess-mac".into(),
            )),
            session_id: "sess-mac".into(),
            content: "check build".into(),
            agent_type: String::new(),
            turn_id: "turn-push-1".into(),
            image_contexts: vec![],
        };

        // 1. Modern peer accepts `bot_channel_run_turn` and streams back via `fleet_bot_deliver`.
        let port = MockBotFleetPort {
            calls: Mutex::new(Vec::new()),
            reply: Mutex::new(Ok(serde_json::json!({
                "status": "started",
                "turnId": "turn-push-1"
            }))),
        };
        let started = try_start_remote_push_turn_with_port(&port, &forward, "weixin", "wx-peer-1")
            .await
            .expect("modern peer must not fall back")
            .expect("started response");
        assert_eq!(started.status, "started");
        assert_eq!(started.turn_id, "turn-push-1");
        let calls = port.calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "mac");
        assert_eq!(calls[0].1, "bot_channel_run_turn");
        assert_eq!(calls[0].2["request"]["replyBotType"], "weixin");
        assert_eq!(calls[0].2["request"]["replyChatId"], "wx-peer-1");
        assert_eq!(calls[0].2["request"]["sessionId"], "sess-mac");

        // 2. Older peer returning unknown command returns `None` to trigger legacy fallback.
        let legacy_port = MockBotFleetPort {
            calls: Mutex::new(Vec::new()),
            reply: Mutex::new(Err("unknown command: bot_channel_run_turn".into())),
        };
        assert!(try_start_remote_push_turn_with_port(
            &legacy_port,
            &forward,
            "weixin",
            "wx-peer-1"
        )
        .await
        .is_none());

        // 3. Pushed interaction attaches the source device target for reply routing.
        let pushed = build_pushed_interaction(
            "sess-mac",
            "mac",
            "MacBookPro",
            Some("ubuntu"),
            "tool-9".into(),
            "Bash".into(),
            "pending_confirmation".into(),
            Some("cargo test".into()),
            None,
            BotLanguage::EnUS,
        )
        .expect("approval interaction");
        assert!(pushed.menu.title.contains("MacBookPro"));
        assert_eq!(
            pushed
                .remote_target
                .as_ref()
                .map(|t| (t.device_id.as_str(), t.session_id.as_str())),
            Some(("mac", "sess-mac"))
        );
    }

    #[tokio::test]
    async fn remote_turn_streams_completed_segments_live_and_dedups_final_reply() {
        let poll_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let poll_counter = poll_count.clone();
        let (device_id, _calls) = mesh_fixture::register(Arc::new(move |cmd| {
            match cmd["cmd"].as_str().unwrap_or_default() {
                "send_message" => Ok(serde_json::json!({
                    "resp": "message_sent",
                    "session_id": cmd["session_id"],
                    "turn_id": "turn-stream-1",
                })),
                "poll_session" => {
                    let step = poll_counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    match step {
                        0 => Ok(serde_json::json!({
                            "resp": "session_poll",
                            "version": 1,
                            "active_turn": {
                                "turn_id": "turn-stream-1",
                                "status": "active",
                                "items": [
                                    {"type": "text", "content": "Segment 1: inspecting repo."},
                                    {"type": "tool", "tool": {"id": "t1", "name": "Read", "status": "running"}},
                                    {"type": "text", "content": "Segment 2 still writing..."}
                                ],
                                "tools": []
                            }
                        })),
                        1 => Ok(serde_json::json!({
                            "resp": "session_poll",
                            "version": 2,
                            "active_turn": {
                                "turn_id": "turn-stream-1",
                                "status": "active",
                                "items": [
                                    {"type": "text", "content": "Segment 1: inspecting repo."},
                                    {"type": "tool", "tool": {"id": "t1", "name": "Read", "status": "completed"}},
                                    {"type": "text", "content": "Segment 2: running tests."},
                                    {"type": "tool", "tool": {"id": "t2", "name": "Bash", "status": "running"}}
                                ],
                                "tools": []
                            }
                        })),
                        _ => Ok(serde_json::json!({
                            "resp": "session_poll",
                            "version": 3,
                            "active_turn": {
                                "turn_id": "turn-stream-1",
                                "status": "completed",
                                "items": [
                                    {"type": "text", "content": "Segment 1: inspecting repo."},
                                    {"type": "tool", "tool": {"id": "t1", "name": "Read", "status": "completed"}},
                                    {"type": "text", "content": "Segment 2: running tests."},
                                    {"type": "tool", "tool": {"id": "t2", "name": "Bash", "status": "completed"}},
                                    {"type": "text", "content": "Segment 3: all done."}
                                ],
                                "tools": []
                            }
                        })),
                    }
                }
                other => panic!("unexpected remote cmd: {other}"),
            }
        }));

        let forward = ForwardRequest {
            remote_target: Some(RemoteBotTarget {
                relay_url: "https://mesh.invalid".into(),
                device_id,
                device_name: "Ubuntu".into(),
                session_id: "session-stream".into(),
                account: crate::service::remote_connect::AccountSession::new(
                    "tok".into(),
                    String::new(),
                    [9; 32],
                )
                .into(),
            }),
            session_id: "session-stream".into(),
            content: "run check".into(),
            agent_type: String::new(),
            turn_id: "turn-stream-1".into(),
            image_contexts: vec![],
        };

        let streamed = Arc::new(std::sync::Mutex::new(Vec::<BotTurnMessage>::new()));
        let sink = streamed.clone();
        let sender: BotTurnMessageSender = Arc::new(move |msg| {
            sink.lock().unwrap().push(msg);
            Box::pin(async {})
        });
        let fence = super::super::BotRuntimeFence::standalone();
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(15),
            execute_forwarded_turn(forward, None, Some(sender), &fence, fence.identity_epoch()),
        )
        .await
        .expect("remote turn finished");

        assert_eq!(
            *streamed.lock().unwrap(),
            vec![
                BotTurnMessage::TextSegment("Segment 1: inspecting repo.".into()),
                BotTurnMessage::TextSegment("Segment 2: running tests.".into()),
            ]
        );
        assert_eq!(result.display_text, "Segment 3: all done.");
        assert_eq!(
            result.full_text,
            "Segment 1: inspecting repo.\n\nSegment 2: running tests.\n\nSegment 3: all done."
        );
    }
}

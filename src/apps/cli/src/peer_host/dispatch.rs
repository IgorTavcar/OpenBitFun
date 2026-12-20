//! OBP call dispatch for the CLI Peer Host.

use serde_json::Value;

use super::commands;
use super::state::peer_host_state;
use openbitfun_product_domains::remote_surface::{
    peer_host_verdict, PeerHostKind, PeerHostVerdict,
};

/// One OBP call on this host (an `account-device` connection over
/// OpenBitFun Link, `crate::obp_host`): the registry verdict for
/// `PeerHostKind::Cli`, arguments and results in the canonical agent-identity
/// dialect (what every OBP host answers), and the registry's refusal text for
/// a command this host does not run. There is no attach, detach or ping (the
/// connection is the attachment); the detached-dispatch target verbs run here.
pub(crate) async fn handle_obp_call(command: &str, args: Value) -> Result<Value, String> {
    match peer_host_verdict(command, PeerHostKind::Cli) {
        PeerHostVerdict::Refuse(refusal) => return Err(refusal.message(command)),
        PeerHostVerdict::HostControlPlane => {
            return match dispatch_target_verb(command) {
                Some(verb) => {
                    let workspace_path = args
                        .get("workspacePath")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    let answer = run_target_verb(command, verb, args)
                        .await
                        .map_err(|error| format!("{error:#}"))?;
                    // The runner is another process: tell this host's
                    // catalog and digest.
                    crate::fleet_host::dispatch_target_answered(command, workspace_path).await;
                    Ok(answer)
                }
                None => Err(format!(
                    "command '{command}' is a peer control-plane command; an OBP connection needs no attach or ping"
                )),
            };
        }
        PeerHostVerdict::Execute => {}
    }
    let state = peer_host_state()?;
    commands::dispatch(command, &args, state).await
}

/// One target verb on this host's runner. Two verbs need the host itself:
/// a provision from another device's job (`workspace_peer_import_v1`) is
/// pulled over this host's Link connection, and the probe gains that
/// capability when the runner can store the bundle.
async fn run_target_verb(command: &str, verb: &str, args: Value) -> anyhow::Result<Value> {
    use openbitfun_core::service::dispatch::{
        advertise_peer_import, is_peer_import_provision, peer_import_coordinator,
        MeshDeviceDispatchRpc,
    };
    if is_peer_import_provision(command, &args) {
        return peer_import_coordinator()
            .provision_source(
                std::sync::Arc::new(MeshDeviceDispatchRpc),
                std::sync::Arc::new(InProcessRunner),
                args,
            )
            .await;
    }
    let mut answer = crate::dispatch::run_dispatch_verb(verb, args).await?;
    if command == "dispatch_target_probe" {
        advertise_peer_import(&mut answer);
    }
    Ok(answer)
}

/// The dispatch runner of this process, for the peer import coordinator.
struct InProcessRunner;

#[async_trait::async_trait]
impl openbitfun_core::service::dispatch::PeerImportLocalRunner for InProcessRunner {
    async fn run(
        &self,
        verb: openbitfun_core::service::dispatch::PeerImportLocalVerb,
        args: Value,
    ) -> anyhow::Result<Value> {
        use openbitfun_core::service::dispatch::PeerImportLocalVerb as Verb;
        let verb = match verb {
            Verb::ProvisionSource => "workspace-provision-source",
            Verb::BundleBegin => "workspace-bundle-begin",
            Verb::BundleChunk => "workspace-bundle-chunk",
            Verb::PeerImportCommit => "peer-import-commit",
        };
        crate::dispatch::run_dispatch_verb(verb, args).await
    }
}

/// Whether `command` is a detached-dispatch target verb this host runs.
pub(crate) fn is_dispatch_target_command(command: &str) -> bool {
    dispatch_target_verb(command).is_some()
}

fn dispatch_target_verb(command: &str) -> Option<&'static str> {
    match command {
        "dispatch_target_probe" => Some("probe"),
        "dispatch_target_submit" => Some("submit"),
        "dispatch_target_status" => Some("status"),
        "dispatch_target_cancel" => Some("cancel"),
        "dispatch_target_list" => Some("list"),
        "dispatch_target_answer" => Some("answer"),
        "dispatch_target_append" => Some("append"),
        "dispatch_target_continue" => Some("continue"),
        "dispatch_target_query" => Some("query"),
        "dispatch_target_workspace_provision" => Some("workspace-provision"),
        "dispatch_target_workspace_provision_source" => Some("workspace-provision-source"),
        "dispatch_target_workspace_bundle_begin" => Some("workspace-bundle-begin"),
        "dispatch_target_workspace_bundle_chunk" => Some("workspace-bundle-chunk"),
        "dispatch_target_workspace_bundle_commit" => Some("workspace-bundle-commit"),
        "dispatch_target_workspace_sync" => Some("workspace-sync"),
        "dispatch_target_workspace_sync_chunk" => Some("workspace-sync-chunk"),
        "dispatch_target_workspace_publish" => Some("workspace-publish"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::super::deny::{is_cli_unsupported_command, is_local_only_command};
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn peer_control_plane_commands_are_not_obp_calls() {
        for command in [
            "peer_mode_ping",
            "peer_control_attach",
            "peer_control_detach",
        ] {
            assert!(
                handle_obp_call(command, json!({})).await.is_err(),
                "{command} must not run over OBP"
            );
        }
    }

    #[tokio::test]
    async fn local_only_commands_are_denied() {
        let err = handle_obp_call("account_logout", json!({}))
            .await
            .expect_err("account_logout stays on the controller");
        assert!(err.contains("local-only"), "{err}");
    }

    #[test]
    fn detached_dispatch_uses_a_distinct_target_command_family() {
        assert_eq!(
            dispatch_target_verb("dispatch_target_submit"),
            Some("submit")
        );
        assert_eq!(dispatch_target_verb("dispatch_submit"), None);
        assert_eq!(dispatch_target_verb("dispatch_target_unknown"), None);
    }

    /// The verb table must answer exactly the `dispatch_target_*` family the
    /// registry routes to the host control plane.
    #[test]
    fn dispatch_target_verbs_match_registry() {
        use openbitfun_product_domains::remote_surface::{operations, PeerStance};
        for op in operations() {
            let is_target = op.id.starts_with("dispatch_target_");
            assert_eq!(
                dispatch_target_verb(op.id).is_some(),
                is_target,
                "{} verb table disagrees with the registry",
                op.id
            );
            if is_target {
                assert_eq!(op.peer, PeerStance::HostControlPlane, "{}", op.id);
            }
        }
    }

    #[tokio::test]
    async fn cli_unsupported_commands_keep_the_legacy_prefix_and_add_a_reason() {
        let err = handle_obp_call("create_miniapp", json!({}))
            .await
            .expect_err("unsupported on the CLI");
        assert!(
            err.starts_with("command 'create_miniapp' is not supported on CLI peer host"),
            "{err}"
        );
        assert!(err.contains(": "), "reason must be appended: {err}");
    }

    #[tokio::test]
    async fn browser_control_is_unsupported_not_local_only_on_cli() {
        let err = handle_obp_call("browser_control_launch", json!({}))
            .await
            .expect_err("unsupported on the CLI");
        assert!(err.contains("is not supported on CLI peer host"), "{err}");
        assert!(!err.contains("local-only"), "{err}");
    }

    #[tokio::test]
    async fn unknown_command_reports_host_version_mismatch() {
        let err = handle_obp_call("not_an_openbitfun_command", json!({}))
            .await
            .expect_err("unknown command");
        assert!(
            err.contains("is unknown to this OpenBitFun CLI peer host version"),
            "{err}"
        );
        assert!(!err.contains("is not supported on CLI peer host"), "{err}");
    }

    /// `cancel_tool` and `get_all_tools_info` were previously unimplemented on
    /// the CLI peer host, so a controller rendering a CLI Peer session saw an
    /// ineffective Interrupt button and an empty tool list. They are now
    /// implemented in `commands::dialog::cancel_tool` and
    /// `commands::tools::get_all_tools_info`; this test pins that neither is
    /// refused by the local-only or CLI-unsupported gate before reaching the
    /// implemented handler. A future regression that removes the handler but
    /// leaves the command routable would land in the unsupported fallthrough
    /// branch, not here — that is caught by the capability advertisement +
    /// frontend gate instead.
    #[test]
    fn interactive_tools_and_tool_catalog_are_not_refused_before_dispatch() {
        for command in [
            "cancel_tool",
            "get_all_tools_info",
            "mark_session_seen",
            "submit_user_answers",
            "get_assistant_workspaces",
            "get_primary_assistant_workspace",
            "create_assistant_workspace",
            "set_assistant_identity",
            "set_primary_assistant_workspace",
            "delete_assistant_workspace",
            "reset_assistant_workspace",
            "reset_workspace_persona_files",
            "close_workspace",
            "update_workspace_info",
            "remove_recent_workspace",
            "list_cron_jobs",
            "create_cron_job",
            "update_cron_job",
            "delete_cron_job",
            "notify_cron_host_ready",
            "list_agent_tool_names",
            "get_custom_agent_detail",
            "create_custom_agent",
            "update_custom_agent",
            "delete_custom_agent",
            "reload_custom_agents",
            "get_subagent_detail",
            "create_subagent",
            "update_subagent",
            "delete_subagent",
            "reload_subagents",
            "update_subagent_config",
            "set_agent_profile_config",
            "reset_agent_profile_config",
            "set_global_skill_disabled",
            "validate_skill_path",
            "add_skill",
            "delete_skill",
            "replace_mode_skill_selection",
            "reset_mode_skill_selection",
            "submit_user_message",
            "stop_dialog_turn",
            "steer_dialog_turn",
            "list_session_commands",
            "execute_session_command",
            "update_session_title",
            "get_operation_diff",
            "export_session_transcript",
            "render_session_markdown",
            "get_mcp_servers",
            "start_mcp_server",
            "stop_mcp_server",
            "restart_mcp_server",
            "get_mcp_server_status",
            "load_mcp_json_config",
            "save_mcp_json_config",
            "delete_mcp_server",
            "list_mcp_prompts",
            "get_mcp_prompt",
            "list_mcp_resources",
            "read_mcp_resource",
            "update_mcp_remote_auth",
            "clear_mcp_remote_auth",
            "start_mcp_remote_oauth",
            "get_mcp_remote_oauth_session",
            "cancel_mcp_remote_oauth",
            "plan_external_mcp_import_command",
            "apply_external_mcp_import_command",
            "list_removed_external_sessions",
            "restore_removed_external_session",
            "get_memory_paths",
            "reset_memory",
            "export_config",
            "import_config",
            "get_app_version",
            "retry_file_watch",
        ] {
            assert!(
                !is_local_only_command(command),
                "{command} must be routable to the peer host"
            );
            assert!(
                !is_cli_unsupported_command(command),
                "{command} must reach its implemented handler, not the unsupported gate"
            );
        }
    }

    /// The file explorer controller reads the workspace through the
    /// `explorer_*` aliases, while the editor reads metadata, sync hashes and
    /// watch state. These rows used to be refused as "no remote-workspace UI
    /// surface", which broke the file tree, the `@` reference picker and the
    /// editor breadcrumb in every CLI Peer session even though this host
    /// already served the same reads under the historical names.
    #[test]
    fn file_explorer_surface_is_not_refused_before_dispatch() {
        for command in [
            "explorer_get_children",
            "explorer_get_children_paginated",
            "explorer_get_file_tree",
            "get_file_tree",
            "get_file_metadata",
            "get_file_editor_sync_hash",
            "create_file",
            "start_file_watch",
            "stop_file_watch",
            "get_watched_paths",
        ] {
            assert!(
                !is_local_only_command(command),
                "{command} must be routable to the peer host"
            );
            assert!(
                !is_cli_unsupported_command(command),
                "{command} must reach its implemented handler, not the unsupported gate"
            );
        }
    }
}

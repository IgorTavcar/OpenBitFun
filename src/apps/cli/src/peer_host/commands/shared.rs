//! Wire adapter for operations with identical typed requests on both hosts.
use super::super::{
    args::{get_string, request_value},
    state::PeerHostState,
};
use super::session::{ensure_session_workspace_runtime_ownership, resolved_session_storage_path};
use openbitfun_core::{
    agentic::{deep_review_policy, tools::implementations::skills::market},
    function_agents::commit_message,
};
use openbitfun_core::{
    agentic::{editor_ai, tools::image_context::upload, workspace_latex},
    infrastructure::ai::AIClientFactory,
    service::{
        config::get_global_config_service,
        filesystem::{local_copy, merge},
        review_platform::operations as review,
        snapshot::maintenance,
    },
};
use serde::Deserialize;
use serde_json::Value;

fn decode<'a, T: Deserialize<'a>>(request: &'a Value) -> Result<T, String> {
    T::deserialize(request).map_err(|error| format!("Invalid request: {error}"))
}

fn encode(response: impl serde::Serialize) -> Result<Value, String> {
    serde_json::to_value(response).map_err(|error| error.to_string())
}

pub(super) async fn dispatch(
    command: &str,
    args: &Value,
    state: &PeerHostState,
) -> Result<Value, String> {
    let request = request_value(args);
    match command {
        "device_records_overview" => {
            let config = get_global_config_service()
                .await
                .map_err(|e| e.to_string())?;
            encode(crate::account_records::overview(&config).await?)
        }
        "initialize_ai" => {
            // Headless consumers use the factory's cached primary client.
            let factory = AIClientFactory::get_global()
                .await
                .map_err(|e| e.to_string())?;
            let id = factory
                .resolve_model_id("primary")
                .await
                .map_err(|e| e.to_string())?;
            let config: openbitfun_core::service::config::GlobalConfig =
                get_global_config_service()
                    .await
                    .map_err(|e| e.to_string())?
                    .get_config(None)
                    .await
                    .map_err(|e| e.to_string())?;
            let model = config
                .ai
                .models
                .iter()
                .find(|model| model.id == id)
                .ok_or_else(|| format!("Primary model '{id}' does not exist"))?;
            factory
                .get_client_resolved(&id)
                .await
                .map_err(|e| e.to_string())?;
            Ok(Value::String(format!(
                "AI client initialized successfully: {}",
                model.name
            )))
        }
        "get_statistics" => Ok(super::system::statistics(state)),
        "get_app_state" => super::system::app_state(state).await,
        "get_default_review_team_definition" => {
            encode(deep_review_policy::default_review_team_definition())
        }
        "generate_commit_message" => encode(
            commit_message::generate_commit_message(
                AIClientFactory::get_global()
                    .await
                    .map_err(|e| e.to_string())?,
                decode(request)?,
            )
            .await?,
        ),
        "quick_commit_message" => encode(
            commit_message::quick_commit_message(
                AIClientFactory::get_global()
                    .await
                    .map_err(|e| e.to_string())?,
                decode(request)?,
            )
            .await?,
        ),
        "preview_commit_message" => encode(
            commit_message::preview_commit_message(
                AIClientFactory::get_global()
                    .await
                    .map_err(|e| e.to_string())?,
                decode(request)?,
            )
            .await?,
        ),
        "list_skill_market" => {
            let config = get_global_config_service()
                .await
                .map_err(|e| e.to_string())?;
            encode(market::list_skill_market(&config, decode(request)?).await?)
        }
        "search_skill_market" => {
            let config = get_global_config_service()
                .await
                .map_err(|e| e.to_string())?;
            encode(market::search_skill_market(&config, decode(request)?).await?)
        }
        "download_skill_market" => {
            let config = get_global_config_service()
                .await
                .map_err(|e| e.to_string())?;
            encode(market::download_skill_market(&config, decode(request)?).await?)
        }
        "editor_ai_stream" => {
            let factory = AIClientFactory::get_global()
                .await
                .map_err(|e| e.to_string())?;
            encode(
                editor_ai::editor_ai_stream(
                    super::btw::side_questions().clone(),
                    &factory,
                    |name, value| {
                        super::super::fanout::publish_host_event(name, &value);
                        Ok(())
                    },
                    decode(request)?,
                )
                .await?,
            )
        }
        "editor_ai_cancel" => encode(
            editor_ai::editor_ai_cancel(super::btw::side_questions(), decode(request)?).await?,
        ),
        "compile_workspace_latex" => {
            encode(workspace_latex::compile_workspace_latex(decode(request)?).await?)
        }
        "review_platform_get_workspace_snapshot" => {
            encode(review::review_platform_get_workspace_snapshot(decode(request)?).await?)
        }
        "review_platform_get_workspace_context" => {
            encode(review::review_platform_get_workspace_context(decode(request)?).await?)
        }
        "review_platform_get_pull_request_detail" => {
            encode(review::review_platform_get_pull_request_detail(decode(request)?).await?)
        }
        "review_platform_get_pull_request_review_target" => {
            encode(review::review_platform_get_pull_request_review_target(decode(request)?).await?)
        }
        "review_platform_get_issue" => {
            encode(review::review_platform_get_issue(decode(request)?).await?)
        }
        "review_platform_get_pull_request_review_target_by_identity" => encode(
            review::review_platform_get_pull_request_review_target_by_identity(decode(request)?)
                .await?,
        ),
        "review_platform_get_pull_request_detail_page" => {
            encode(review::review_platform_get_pull_request_detail_page(decode(request)?).await?)
        }
        "review_platform_get_pull_request_ci_log" => {
            encode(review::review_platform_get_pull_request_ci_log(decode(request)?).await?)
        }
        "review_platform_update_auth_token" => {
            encode(review::review_platform_update_auth_token(decode(request)?).await?)
        }
        "review_platform_clear_auth_token" => {
            encode(review::review_platform_clear_auth_token(decode(request)?).await?)
        }
        "compute_diff" => encode(merge::compute_diff(decode(request)?).await?),
        "apply_patch" => encode(merge::apply_patch(decode(request)?).await?),
        "save_merged_diff_content" => {
            encode(merge::save_merged_diff_content(decode(request)?).await?)
        }
        "paste_files" => encode(crate::fleet_host::paste_files_with_fleet(decode(request)?).await?),
        "export_local_file_to_path" => {
            encode(local_copy::export_local_file_to_path(decode(request)?).await?)
        }
        "upload_image_contexts" => encode(upload::upload_image_contexts(decode(request)?).await?),
        "save_cloud_speech_config" => {
            let config = get_global_config_service()
                .await
                .map_err(|e| e.to_string())?;
            let saved = config
                .save_cloud_speech_config(decode(request)?)
                .await
                .map_err(|e| e.to_string())?;
            if let Ok(factory) = AIClientFactory::get_global().await {
                factory.invalidate_cache();
            }
            encode(saved)
        }
        "inspect_snapshot_storage" => encode(
            maintenance::inspect(decode(&request["period"])?)
                .await
                .map_err(|e| e.to_string())?,
        ),
        "clean_snapshot_storage" => {
            let id = get_string(request, "workspaceId")?;
            let workspace = state
                .workspace_service
                .require_workspace(&id)
                .await
                .map_err(|e| e.to_string())?;
            super::snapshot::require_local_snapshot_workspace(&workspace)?;
            ensure_session_workspace_runtime_ownership(state, request).await?;
            encode(
                maintenance::clean(
                    &id,
                    decode(&request["period"])?,
                    decode(&request["candidates"])?,
                )
                .await
                .map_err(|e| e.to_string())?,
            )
        }
        "review_platform_list_pull_request_reviews" | "list_session_review_records" => {
            if get_string(request, "workspaceId")?.trim().is_empty() {
                return Err("workspaceId is required".into());
            }
            let path = resolved_session_storage_path(state, request).await?;
            let before: Option<_> = decode(&request["before"])?;
            if command == "list_session_review_records" {
                encode(
                    state
                        .compatibility
                        .list_session_review_records(
                            &path,
                            &get_string(request, "sessionId")?,
                            before.as_ref(),
                        )
                        .await
                        .map_err(|e| e.to_string())?,
                )
            } else {
                encode(
                    state
                        .compatibility
                        .pull_request_review_history(
                            &path,
                            &decode(&request["selection"])?,
                            before.as_ref(),
                        )
                        .await
                        .map_err(|e| e.to_string())?,
                )
            }
        }
        "scan_workspace_info" => {
            let workspace = super::snapshot::resolve_snapshot_workspace(state, request).await?;
            if workspace.filesystem_connection_id()?.is_some() {
                return Err("Workspace scanning requires a local workspace".into());
            }
            let info = state
                .workspace_service
                .rescan_workspace(&workspace.id)
                .await
                .map_err(|e| e.to_string())?;
            Ok(super::super::workspace_dto::workspace_info_to_json(&info))
        }
        _ => Err(format!("Unknown shared command: {command}")),
    }
}

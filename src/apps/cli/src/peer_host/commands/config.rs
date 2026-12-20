//! Config HostInvoke handlers for CLI Peer Host.

use std::collections::BTreeMap;

use serde_json::{json, Value};

use openbitfun_core::agentic::tools::openbitfun_control_config::global_shared_product_control_executor;
use openbitfun_core::service::config::get_global_config_service;
use openbitfun_core::util::errors::OpenBitFunError;

use crate::peer_host::args::{optional_bool, request_value};
use crate::peer_host::state::PeerHostState;

fn is_expected_config_path_not_found(error: &OpenBitFunError, path: Option<&str>) -> bool {
    match (error, path) {
        (OpenBitFunError::NotFound(message), Some(path)) => {
            message == &format!("Config path '{path}' not found")
        }
        _ => false,
    }
}

pub(crate) async fn get_config(args: &Value) -> Result<Value, String> {
    let request = request_value(args);
    let path = request
        .get("path")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty());
    let skip_retry_on_not_found = optional_bool(request, "skipRetryOnNotFound").unwrap_or(false);

    let config_service = get_global_config_service()
        .await
        .map_err(|e| format!("Failed to get config service: {e}"))?;

    if optional_bool(request, "modelApiSettings") == Some(true) {
        return config_service
            .model_api_settings(path.as_deref().unwrap_or_default())
            .await
            .map_err(|e| e.to_string());
    }

    match config_service.get_config::<Value>(path.as_deref()).await {
        Ok(config) => Ok(config),
        Err(e) => {
            if skip_retry_on_not_found && is_expected_config_path_not_found(&e, path.as_deref()) {
                return Err(format!("Failed to get config: {e}"));
            }
            tracing::error!("Failed to get config: path={path:?}, error={e}");
            Err(format!("Failed to get config: {e}"))
        }
    }
}

pub(crate) async fn get_configs(args: &Value) -> Result<Value, String> {
    let request = request_value(args);
    let paths = request
        .get("paths")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "Missing or invalid 'paths' field".to_string())?;
    let skip_retry_on_not_found = optional_bool(request, "skipRetryOnNotFound").unwrap_or(false);

    let config_service = get_global_config_service()
        .await
        .map_err(|e| format!("Failed to get config service: {e}"))?;

    let mut configs = BTreeMap::new();
    for path_value in paths {
        let path = path_value
            .as_str()
            .ok_or_else(|| "Invalid path entry in 'paths'".to_string())?
            .to_string();
        if configs.contains_key(&path) {
            continue;
        }
        match config_service
            .get_config::<Value>(Some(path.as_str()))
            .await
        {
            Ok(config) => {
                configs.insert(path, config);
            }
            Err(e) => {
                if skip_retry_on_not_found
                    && is_expected_config_path_not_found(&e, Some(path.as_str()))
                {
                    return Err(format!("Failed to get config: {e}"));
                }
                tracing::error!("Failed to get config: path={path}, error={e}");
                return Err(format!("Failed to get config: {e}"));
            }
        }
    }

    Ok(json!(configs))
}

pub(crate) async fn get_image_generation_providers() -> Result<Value, String> {
    serde_json::to_value(openbitfun_core::agentic::image_generation::image_provider_presets())
        .map_err(|error| error.to_string())
}

pub(crate) async fn test_image_generation_service(args: &Value) -> Result<Value, String> {
    let request = serde_json::from_value(request_value(args).clone())
        .map_err(|error| format!("Invalid image service test: {error}"))?;
    let result = openbitfun_core::agentic::image_generation::test_service_request(request).await;
    serde_json::to_value(result).map_err(|error| error.to_string())
}

pub(crate) async fn set_config(state: &PeerHostState, args: &Value) -> Result<Value, String> {
    let request = request_value(args);
    let path = request
        .get("path")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Missing or invalid 'path' field".to_string())?;
    let value = request
        .get("value")
        .cloned()
        .ok_or_else(|| "Missing 'value' field".to_string())?;

    let expected_media = request
        .get("expectedMedia")
        .filter(|value| !value.is_null())
        .cloned();
    if expected_media.is_some() && path != "media" {
        return Err("An image service snapshot requires the media path".into());
    }
    let outcome = global_shared_product_control_executor()
        .await?
        .configure_legacy_path_with_snapshot(&path, value, expected_media)
        .await
        .map_err(|error| {
            tracing::error!(
                "Failed to set config through ProductControl: path={path}, error={error}"
            );
            format!("Failed to set config: {error}")
        })?;

    // Config changed on this host via a peer controller — schedule the cloud
    // push so other same-account devices converge.

    Ok(outcome)
}

pub(crate) async fn get_web_search_credential_status(args: &Value) -> Result<Value, String> {
    let request = request_value(args);
    let provider = request
        .get("provider")
        .and_then(Value::as_str)
        .ok_or_else(|| "Missing or invalid 'provider' field".to_string())?;
    let status = openbitfun_core::service::web_search::get_web_search_credential_status(provider)
        .await
        .map_err(|error| format!("Failed to read WebSearch credential status: {error}"))?;
    serde_json::to_value(status)
        .map_err(|error| format!("Failed to serialize WebSearch credential status: {error}"))
}

pub(crate) async fn save_web_search_credential(args: &Value) -> Result<Value, String> {
    let request = serde_json::from_value(request_value(args).clone())
        .map_err(|error| format!("Invalid WebSearch credential request: {error}"))?;
    let status = openbitfun_core::service::web_search::save_web_search_credential(request)
        .await
        .map_err(|error| format!("Failed to save WebSearch credential: {error}"))?;
    serde_json::to_value(status)
        .map_err(|error| format!("Failed to serialize WebSearch credential status: {error}"))
}

pub(crate) async fn clear_web_search_credential(args: &Value) -> Result<Value, String> {
    let request = serde_json::from_value(request_value(args).clone())
        .map_err(|error| format!("Invalid WebSearch credential clear request: {error}"))?;
    let status = openbitfun_core::service::web_search::clear_web_search_credential(request)
        .await
        .map_err(|error| format!("Failed to clear WebSearch credential: {error}"))?;
    serde_json::to_value(status)
        .map_err(|error| format!("Failed to serialize WebSearch credential status: {error}"))
}

pub(crate) async fn get_decision_model_credential_status(_args: &Value) -> Result<Value, String> {
    let status = openbitfun_core::service::decision_model::get_credential_status()
        .await
        .map_err(|error| format!("Failed to read decision-model credential status: {error}"))?;
    serde_json::to_value(status)
        .map_err(|error| format!("Failed to serialize decision-model credential status: {error}"))
}

pub(crate) async fn save_decision_model_credential(args: &Value) -> Result<Value, String> {
    let request = serde_json::from_value(request_value(args).clone())
        .map_err(|error| format!("Invalid decision-model credential request: {error}"))?;
    let status = openbitfun_core::service::decision_model::save_credential(request)
        .await
        .map_err(|error| format!("Failed to save decision-model credential: {error}"))?;
    serde_json::to_value(status)
        .map_err(|error| format!("Failed to serialize decision-model credential status: {error}"))
}

pub(crate) async fn clear_decision_model_credential(_args: &Value) -> Result<Value, String> {
    let status = openbitfun_core::service::decision_model::clear_credential()
        .await
        .map_err(|error| format!("Failed to clear decision-model credential: {error}"))?;
    serde_json::to_value(status)
        .map_err(|error| format!("Failed to serialize decision-model credential status: {error}"))
}

pub(crate) async fn get_agent_profile_config(args: &Value) -> Result<Value, String> {
    // Desktop Tauri takes top-level `agentId` (not always under `request`).
    let agent_id = crate::peer_host::args::get_string(args, "agentId")
        .or_else(|_| crate::peer_host::args::get_string(request_value(args), "agentId"))?;

    let config =
        openbitfun_core::service::config::mode_config_canonicalizer::get_agent_profile_view(
            &agent_id,
        )
        .await
        .map_err(|e| format!("Failed to get agent profile config: {e}"))?;
    serde_json::to_value(config).map_err(|e| format!("Failed to serialize agent profile: {e}"))
}

pub(crate) async fn get_agent_profile_configs() -> Result<Value, String> {
    let configs =
        openbitfun_core::service::config::mode_config_canonicalizer::get_agent_profile_views()
            .await
            .map_err(|e| format!("Failed to get agent profile configs: {e}"))?;
    serde_json::to_value(configs)
        .map_err(|e| format!("Failed to serialize agent profile configs: {e}"))
}

pub(crate) async fn export_config() -> Result<Value, String> {
    let config_service = get_global_config_service()
        .await
        .map_err(|error| format!("Failed to get config service: {error}"))?;
    let export = config_service
        .export_config()
        .await
        .map_err(|error| format!("Failed to export config: {error}"))?;
    serde_json::to_value(export)
        .map_err(|error| format!("Failed to serialize config export: {error}"))
}

pub(crate) async fn import_config(args: &Value) -> Result<Value, String> {
    let request = request_value(args);
    let config_data = request
        .get("configData")
        .or_else(|| request.get("config_data"))
        .cloned()
        .ok_or_else(|| "Missing 'config_data' field".to_string())?;
    let export: openbitfun_core::service::config::ConfigExport =
        serde_json::from_value(config_data)
            .map_err(|error| format!("Failed to parse OpenBitFun config export: {error}"))?;
    let config_service = get_global_config_service()
        .await
        .map_err(|error| format!("Failed to get config service: {error}"))?;
    let result = config_service
        .import_config(export)
        .await
        .map_err(|error| format!("Failed to import config: {error}"))?;
    if result.success {
        if let Ok(factory) =
            openbitfun_core::infrastructure::ai::AIClientFactory::get_global().await
        {
            factory.invalidate_cache();
        }
    }
    serde_json::to_value(result)
        .map_err(|error| format!("Failed to serialize import result: {error}"))
}

pub(crate) async fn get_global_config_status() -> Result<Value, String> {
    Ok(json!(
        openbitfun_core::service::config::GlobalConfigManager::is_initialized()
    ))
}

pub(crate) async fn get_global_config_health() -> Result<Value, String> {
    Ok(json!(
        openbitfun_core::service::config::GlobalConfigManager::is_initialized()
    ))
}

pub(crate) async fn validate_config() -> Result<Value, String> {
    let config_service = get_global_config_service()
        .await
        .map_err(|error| format!("Failed to get config service: {error}"))?;
    let report = config_service
        .validate_config()
        .await
        .map_err(|error| format!("Failed to validate config: {error}"))?;
    serde_json::to_value(report)
        .map_err(|error| format!("Failed to serialize validation report: {error}"))
}

pub(crate) async fn reset_config(args: &Value) -> Result<Value, String> {
    let request = request_value(args);
    let path = request
        .get("path")
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|s| !s.is_empty());
    let config_service = get_global_config_service()
        .await
        .map_err(|error| format!("Failed to get config service: {error}"))?;
    config_service
        .reset_config(path.as_deref())
        .await
        .map_err(|error| format!("Failed to reset config: {error}"))?;
    let should_invalidate = path.as_deref().is_none_or(|p| p.starts_with("ai"));
    if should_invalidate {
        if let Ok(factory) =
            openbitfun_core::infrastructure::ai::AIClientFactory::get_global().await
        {
            factory.invalidate_cache();
        }
    }
    let message = match path {
        Some(path) => format!("Configuration '{path}' reset successfully"),
        None => "All configurations reset successfully".to_string(),
    };
    Ok(Value::String(message))
}

pub(crate) async fn canonicalize_agent_profile_configs() -> Result<Value, String> {
    let report =
        openbitfun_core::service::config::mode_config_canonicalizer::canonicalize_agent_profile_configs()
            .await
            .map_err(|error| format!("Failed to canonicalize agent profile configs: {error}"))?;
    serde_json::to_value(report)
        .map_err(|error| format!("Failed to serialize canonicalization report: {error}"))
}

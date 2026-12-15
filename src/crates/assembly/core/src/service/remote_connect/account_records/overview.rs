//! Read-only account and credential status for the executing device.
use super::{
    mcp, routines, skills, AccountRecordPort, RefusedItem, SKILLS_COLLECTION,
    SSH_PROFILES_COLLECTION,
};
use crate::service::{config::ConfigService, remote_ssh::SSHConnectionManager};
use serde::Serialize;
use serde_json::Value;
use std::sync::Arc;

/// An account entry that needs a secret on this device.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NeedsSecret {
    pub id: String,
    /// What is missing here (env or header names, `password`, `key`, `token`).
    pub missing: Vec<String>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountRecordsOverview {
    /// A replica is attached (signed in, device network on).
    pub attached: bool,
    /// The account's routines that run on another device.
    pub routines_elsewhere: Vec<Value>,
    pub mcp_needs_secrets: Vec<NeedsSecret>,
    pub ssh_needs_secrets: Vec<NeedsSecret>,
    pub skill_markets_need_token: Vec<String>,
    /// Items kept on this device because they hold a secret or exceed a budget.
    pub refused: Vec<RefusedItem>,
}

pub async fn device_records_overview(
    port: Option<Arc<dyn AccountRecordPort>>,
    config: &Arc<ConfigService>,
    ssh: Option<&SSHConnectionManager>,
) -> Result<AccountRecordsOverview, String> {
    let Some(port) = port else {
        return Ok(AccountRecordsOverview::default());
    };
    let mut overview = AccountRecordsOverview {
        attached: true,
        routines_elsewhere: routines::account_routines_elsewhere(port.as_ref()),
        refused: super::engine()
            .map(|engine| engine.status().refused)
            .unwrap_or_default(),
        ..AccountRecordsOverview::default()
    };
    match mcp::servers_needing_secrets(port.as_ref(), Arc::clone(config)).await {
        Ok(servers) => {
            overview.mcp_needs_secrets = servers
                .into_iter()
                .map(|(id, missing)| NeedsSecret { id, missing })
                .collect()
        }
        Err(error) => log::debug!("MCP secret needs not read: {error:#}"),
    }
    if let Some(manager) = ssh {
        overview.ssh_needs_secrets = profiles_needing_secrets(port.as_ref(), manager).await;
    }
    let market: Vec<crate::service::config::types::SkillMarketSource> = config
        .get_config::<Value>(Some("app.skill_market.sources"))
        .await
        .ok()
        .and_then(|value| serde_json::from_value(value).ok())
        .unwrap_or_default();
    if let Some(record) = port
        .records(SKILLS_COLLECTION)
        .into_iter()
        .find(|record| record.id == "settings:market")
        .and_then(|record| record.value)
    {
        overview.skill_markets_need_token = skills::market_sources_needing_token(&record, &market);
    }
    Ok(overview)
}

/// The account's profiles that still need a password or a key here.
pub async fn profiles_needing_secrets(
    port: &dyn AccountRecordPort,
    manager: &SSHConnectionManager,
) -> Vec<NeedsSecret> {
    let saved = manager.get_saved_connections().await;
    let mut needing = Vec::new();
    for record in port.records(SSH_PROFILES_COLLECTION) {
        if record.value.is_none() {
            continue;
        }
        let Some(profile) = saved.iter().find(|profile| profile.id == record.id) else {
            continue;
        };
        if profile.uses_local_process() {
            continue;
        }
        let auth = serde_json::to_value(&profile.auth_type).unwrap_or(Value::Null);
        let missing = match auth["type"].as_str() {
            Some("Password") if !manager.has_stored_password(&profile.id).await => "password",
            Some("PrivateKey") if auth["keyPath"].as_str().is_none_or(str::is_empty) => "key",
            _ => continue,
        };
        needing.push(NeedsSecret {
            id: profile.id.clone(),
            missing: vec![missing.to_string()],
        });
    }
    needing
}

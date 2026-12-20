//! The legacy top-level fields always describe the last admitted agent. An
//! older host can keep writing those fields without invalidating other agents.
//! Only turn admission swaps a binding into that position. Attaching an agent
//! to inspect its commands or models can only update its own saved state.

use super::*;
use serde_json::Map;

const INACTIVE: &str = "acpInactiveClients";
const INITIAL: &str = "acpInitialClientId";
const PER_CLIENT: &[&str] = &[
    CUSTOM_METADATA_REMOTE_SESSION_ID_KEY,
    CUSTOM_METADATA_RESUME_STRATEGY_KEY,
    CUSTOM_METADATA_LAST_RESUME_ERROR_KEY,
    RESTORE_REQUIRED_KEY,
    "acpContinuationFromExternal",
    "acpSessionOptions",
];

pub(in crate::client) fn active_client(record: &SessionMetadata) -> Option<&str> {
    record
        .custom_metadata
        .as_ref()
        .and_then(|fields| fields.get(CUSTOM_METADATA_CLIENT_ID_KEY)?.as_str())
        .filter(|id| !id.is_empty())
        .or_else(|| record.agent_type.strip_prefix("acp:"))
}

/// Turns persisted by legacy views may predate per-turn attribution.
pub(in crate::client) fn turn_client<'a>(
    record: &'a SessionMetadata,
    turn: &'a DialogTurnData,
) -> Option<&'a str> {
    turn.agent_type
        .as_deref()
        .and_then(|agent| agent.strip_prefix("acp:"))
        .or_else(|| record.custom_metadata.as_ref()?.get(INITIAL)?.as_str())
        .or_else(|| active_client(record))
}

pub(in crate::client) fn turn_belongs_to(
    record: &SessionMetadata,
    turn: &DialogTurnData,
    client: &str,
) -> bool {
    turn_client(record, turn) == Some(client)
}

fn invalid_binding() -> OpenBitFunError {
    OpenBitFunError::session(
        "The saved ACP agent binding is unreadable. Its session was left unchanged.",
    )
}

pub(in crate::client) fn client_binding<'a>(
    record: &'a SessionMetadata,
    client: &str,
) -> OpenBitFunResult<&'a Value> {
    let fields = record.custom_metadata.as_ref().unwrap_or(&Value::Null);
    if active_client(record) == Some(client) {
        return Ok(fields);
    }
    let Some(all) = fields.get(INACTIVE) else {
        return Ok(&Value::Null);
    };
    match all.as_object().ok_or_else(invalid_binding)?.get(client) {
        Some(binding) if binding.is_object() => Ok(binding),
        Some(_) => Err(invalid_binding()),
        None => Ok(&Value::Null),
    }
}

fn inactive_fields<'a>(
    fields: &'a mut Map<String, Value>,
    client: &str,
) -> OpenBitFunResult<&'a mut Map<String, Value>> {
    fields
        .entry(INACTIVE)
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(invalid_binding)?
        .entry(client)
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(invalid_binding)
}

pub(super) fn client_fields<'a>(
    record: &'a mut SessionMetadata,
    client: &str,
) -> OpenBitFunResult<&'a mut Map<String, Value>> {
    if active_client(record) == Some(client) {
        Ok(custom_fields(record))
    } else {
        inactive_fields(custom_fields(record), client)
    }
}

pub(super) fn saved_model<'a>(
    record: &'a SessionMetadata,
    client: &str,
    binding: &'a Value,
) -> Option<&'a str> {
    if active_client(record) == Some(client) {
        Some(&record.model_name)
    } else {
        binding.get("modelName")?.as_str()
    }
}

pub(super) fn activate(record: &mut SessionMetadata, client: &str) -> OpenBitFunResult<()> {
    let previous = active_client(record).ok_or_else(invalid_binding)?;
    if previous == client {
        return Ok(());
    }
    let custom = record.custom_metadata.as_ref().unwrap_or(&Value::Null);
    if AcpSessionPersistence::has_history_gap(record)
        || read_remote_binding(custom).1
        || custom.get(PENDING_TURN_KEY).is_some()
    {
        return Err(OpenBitFunError::session(format!(
            "Restore the unfinished conversation with {previous} before switching ACP agents."
        )));
    }
    let previous = previous.to_owned();
    let old_model = std::mem::take(&mut record.model_name);
    let fields = custom_fields(record);
    fields.entry(INITIAL).or_insert_with(|| json!(previous));
    let mut saved = Map::new();
    saved.insert("modelName".into(), Value::String(old_model));
    for &key in PER_CLIENT {
        if let Some(value) = fields.remove(key) {
            saved.insert(key.into(), value);
        }
    }
    inactive_fields(fields, &previous)?.extend(saved);
    let next = inactive_fields(fields, client)?;
    let model = next.remove("modelName").unwrap_or_else(|| json!("primary"));
    let restored: Map<_, _> = PER_CLIENT
        .iter()
        .filter_map(|&key| Some((key.to_owned(), next.remove(key)?)))
        .collect();
    fields.extend(restored);
    fields.insert(CUSTOM_METADATA_CLIENT_ID_KEY.into(), json!(client));
    record.model_name = model.as_str().ok_or_else(invalid_binding)?.to_owned();
    record.agent_type = format!("acp:{client}");
    Ok(())
}

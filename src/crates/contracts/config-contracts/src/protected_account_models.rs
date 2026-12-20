//! Storage protection for API models with explicit channel routing. Retired
//! subscription records are recognized only to exclude them from model use.

use crate::{
    AIModelConfig, AuthConfig, ConfigDiagnostic, ConfigDiagnosticRecoverability,
    ConfigDiagnosticSeverity,
};
use serde_json::{json, Map, Value};
use std::collections::HashMap;

pub const ACCOUNT_MODEL_GUARD_KEY: &str = "openbitfun_subscription_account_binding";
pub const ACCOUNT_MODEL_GUARD_URL: &str = "https://subscription-accounts.openbitfun.invalid";
const GUARD_API_KEY: &str = "requires-subscription-accounts-v1";

fn model_id_counts(value: &Value) -> HashMap<String, usize> {
    let mut counts = HashMap::new();
    for id in value
        .pointer("/ai/models")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|model| model.get("id").and_then(Value::as_str))
    {
        *counts.entry(id.to_string()).or_default() += 1;
    }
    counts
}

/// Opaque compatible-source fields survive new-version settings writes too.
/// The manager retains only these model records, not a second config document.
pub fn account_guard_sources(value: &Value) -> HashMap<String, Value> {
    value
        .pointer("/ai/models")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|model| !is_retired_subscription_model(model))
        .filter_map(|model| {
            Some((
                model.get("id")?.as_str()?.to_string(),
                guard_entry(model)
                    .filter(|entry| entry["version"] == 3)?
                    .clone(),
            ))
        })
        .collect()
}

pub fn preserve_account_guard_sources(value: &mut Value, sources: &HashMap<String, Value>) {
    if sources.is_empty() {
        return;
    }
    let id_counts = model_id_counts(value);
    let Some(models) = value
        .pointer_mut("/ai/models")
        .and_then(Value::as_array_mut)
    else {
        return;
    };
    let mut known_model_fields: std::collections::HashSet<String> =
        serde_json::to_value(AIModelConfig::default())
            .unwrap()
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect();
    known_model_fields.insert("reasoning".into());
    known_model_fields.insert("channel_routing".into());
    for model in models {
        let Some(source) = model
            .get("id")
            .and_then(Value::as_str)
            .and_then(|id| sources.get(id))
        else {
            continue;
        };
        // Ambiguous IDs remain wrapped instead of being decoded, so each row
        // already retains its complete opaque record. Never merge a source
        // indexed by ID into another row with the same ID.
        if model
            .get("id")
            .and_then(Value::as_str)
            .and_then(|id| id_counts.get(id))
            .is_some_and(|count| *count > 1)
        {
            continue;
        }
        let Some(current) = model
            .get_mut("metadata")
            .and_then(|metadata| metadata.get_mut(ACCOUNT_MODEL_GUARD_KEY))
            .and_then(Value::as_object_mut)
        else {
            continue;
        };
        if current.get("version").and_then(Value::as_u64) != Some(3)
            || current.get("version") != source.get("version")
        {
            continue;
        }
        if let Some(fields) = source.as_object() {
            for (key, data) in fields {
                if key != "version" && key != "model" {
                    current.insert(key.clone(), data.clone());
                }
            }
        }
        if let Some(original) = source.get("model").and_then(Value::as_object) {
            if let Some(updated) = current.get_mut("model").and_then(Value::as_object_mut) {
                for (key, data) in original {
                    if !known_model_fields.contains(key) {
                        updated.insert(key.clone(), data.clone());
                    }
                }
                if let Some(auth) = updated.get_mut("auth").and_then(Value::as_object_mut) {
                    for (key, data) in original
                        .get("auth")
                        .and_then(Value::as_object)
                        .into_iter()
                        .flatten()
                    {
                        if key != "type" {
                            auth.insert(key.clone(), data.clone());
                        }
                    }
                }
                if let Some(route) = updated
                    .get_mut("channel_routing")
                    .and_then(Value::as_object_mut)
                {
                    for (key, data) in original
                        .get("channel_routing")
                        .and_then(Value::as_object)
                        .into_iter()
                        .flatten()
                    {
                        if !["version", "fallback_model_ids", "manual_channel"]
                            .contains(&key.as_str())
                        {
                            route.entry(key.clone()).or_insert_with(|| data.clone());
                        }
                    }
                }
            }
        }
    }
}

fn channel_model(model: &Value) -> bool {
    !has_subscription_binding(model)
        && model
            .get("channel_routing")
            .is_some_and(|route| !route.is_null())
}

fn guard_entry(model: &Value) -> Option<&Value> {
    model.get("metadata")?.get(ACCOUNT_MODEL_GUARD_KEY)
}

fn has_subscription_binding(model: &Value) -> bool {
    matches!(
        model.pointer("/auth/type").and_then(Value::as_str),
        Some("subscription" | "subscription_pool")
    ) || model["provider"]
        .as_str()
        .is_some_and(openbitfun_core_types::ai::is_retired_subscription_format)
}

pub(crate) fn guarded_subscription(entry: &Value) -> bool {
    matches!(entry["version"].as_u64(), Some(1 | 2))
        || entry.get("model").is_some_and(has_subscription_binding)
}

pub fn is_retired_subscription_model(model: &Value) -> bool {
    has_subscription_binding(model) || guard_entry(model).is_some_and(guarded_subscription)
}

/// Reject these records at runtime if their payload cannot be restored. A
/// protected export must not accidentally become a working API-key model.
pub fn is_guarded_account_model(model: &AIModelConfig) -> bool {
    model
        .metadata
        .as_ref()
        .and_then(|metadata| metadata.get(ACCOUNT_MODEL_GUARD_KEY))
        .is_some()
        && model.auth == AuthConfig::ApiKey
        && (model.api_key == GUARD_API_KEY || model.base_url == ACCOUNT_MODEL_GUARD_URL)
}

fn make_projection(model: &mut Value, entry: Value) {
    let Some(fields) = model.as_object_mut() else {
        return;
    };
    let metadata = fields
        .entry("metadata")
        .or_insert_with(|| Value::Object(Map::new()));
    if !metadata.is_object() {
        *metadata = Value::Object(Map::new());
    }
    metadata
        .as_object_mut()
        .unwrap()
        .insert(ACCOUNT_MODEL_GUARD_KEY.into(), entry);
    fields.insert("auth".into(), json!({"type":"api_key"}));
    fields.insert("api_key".into(), GUARD_API_KEY.into());
    fields.insert("base_url".into(), ACCOUNT_MODEL_GUARD_URL.into());
    fields.insert(
        "request_url".into(),
        format!("{ACCOUNT_MODEL_GUARD_URL}/requires-newer-openbitfun").into(),
    );
    fields.insert("custom_headers".into(), Value::Null);
    fields.insert("custom_request_body".into(), Value::Null);
    fields.remove("channel_routing");
    // Preserve enabled and capability facts so legacy reference reconciliation
    // cannot replace an explicitly routed model with another model.
    let name = fields
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("Model");
    let suffix = " [requires channel-capable OpenBitFun]";
    if !name.ends_with(suffix) {
        fields.insert("name".into(), format!("{name}{suffix}").into());
    }
}

/// Protects persisted/exported model values without changing the live DTO or
/// its approved runtime binding fingerprint. No second file or vault mutation.
pub fn protect_account_models(value: &mut Value) {
    let Some(models) = value
        .pointer_mut("/ai/models")
        .and_then(Value::as_array_mut)
    else {
        return;
    };
    for model in models {
        if is_retired_subscription_model(model) {
            continue;
        }
        if channel_model(model) {
            let entry = json!({"version":3,"model":model});
            make_projection(model, entry);
        } else if let Some(entry) = guard_entry(model).cloned() {
            // Unknown versions remain raw and unusable even after unrelated
            // settings writes. Never replace their retained source payload.
            if model.get("api_key").and_then(Value::as_str) == Some(GUARD_API_KEY)
                || model.get("base_url").and_then(Value::as_str) == Some(ACCOUNT_MODEL_GUARD_URL)
            {
                make_projection(model, entry);
            }
        }
    }
}

/// Restores supported API-key channel records. Unsupported or
/// malformed source data stays in metadata behind the safe projection.
pub fn restore_account_models(value: &mut Value) -> Vec<ConfigDiagnostic> {
    let id_counts = model_id_counts(value);
    let Some(models) = value
        .pointer_mut("/ai/models")
        .and_then(Value::as_array_mut)
    else {
        return vec![];
    };
    let mut diagnostics = Vec::new();
    for (index, model) in models.iter_mut().enumerate() {
        if is_retired_subscription_model(model) {
            continue;
        }
        let Some(entry) = guard_entry(model).cloned() else {
            continue;
        };
        if model.get("api_key").and_then(Value::as_str) != Some(GUARD_API_KEY)
            && model.get("base_url").and_then(Value::as_str) != Some(ACCOUNT_MODEL_GUARD_URL)
        {
            continue;
        }
        let source = entry.get("model");
        let ambiguous = model
            .get("id")
            .and_then(Value::as_str)
            .and_then(|id| id_counts.get(id))
            .is_some_and(|count| *count > 1);
        let version_matches = match entry.get("version").and_then(Value::as_u64) {
            Some(3) => source
                .and_then(|model| model.get("channel_routing"))
                .is_some_and(|route| {
                    serde_json::from_value::<crate::channel_routing::ModelChannelRouting>(
                        route.clone(),
                    )
                    .is_ok_and(|route| route.version == 1)
                }),
            _ => false,
        };
        let restorable = !ambiguous
            && version_matches
            && source.is_some_and(|source| {
                source.get("id") == model.get("id")
                    && channel_model(source)
                    && serde_json::from_value::<AIModelConfig>(source.clone()).is_ok()
            });
        if restorable {
            *model = source.unwrap().clone();
        } else {
            make_projection(model, entry);
            diagnostics.push(ConfigDiagnostic {
                path: format!("ai.models[{index}]"),
                message: if ambiguous {
                    "Multiple routed models share this configuration ID. Check the model configuration.".into()
                } else {
                    "The saved model channel configuration cannot be read. Check the model configuration.".into()
                },
                code: "MODEL_CHANNEL_BINDING_UNSUPPORTED".into(),
                severity: ConfigDiagnosticSeverity::Warning,
                recoverability: ConfigDiagnosticRecoverability::None,
            });
        }
    }
    diagnostics
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::GlobalConfig;

    fn config() -> Value {
        let mut config = GlobalConfig::default();
        config.ai.models = vec![AIModelConfig {
            id: "named-model".into(),
            name: "Named model".into(),
            provider: "responses".into(),
            model_name: "fixture-model".into(),
            capabilities: vec![crate::ModelCapability::TextChat],
            enabled: true,
            base_url: "https://api.example.test/v1".into(),
            channel_routing: Some(crate::channel_routing::ModelChannelRouting::default()),
            metadata: Some(json!({"provider_instance_id":"seat-two","future_field":{"keep":true}})),
            custom_headers: Some(std::collections::HashMap::from([(
                "Authorization".into(),
                "saved-inline-header".into(),
            )])),
            custom_request_body: Some("{\"extra\":true}".into()),
            ..AIModelConfig::default()
        }];
        config.ai.default_models.primary = Some("named-model".into());
        serde_json::to_value(config).unwrap()
    }

    #[test]
    fn channel_guards_prevent_legacy_primary_substitution_and_keep_unknown_fields_on_edit() {
        let mut original = config();
        original["ai"]["models"][0]["auth"] = json!({"type":"api_key"});
        original["ai"]["models"][0]["api_key"] = json!("synthetic-primary-key");
        let mut backup = original["ai"]["models"][0].clone();
        backup["id"] = json!("backup");
        backup["api_key"] = json!("synthetic-backup-key");
        original["ai"]["models"]
            .as_array_mut()
            .unwrap()
            .push(backup);
        original["ai"]["models"][0]["channel_routing"] = json!({"version":1,"fallback_model_ids":["backup"],"manual_channel":"backup","future_option":{"keep":true}});
        let mut protected = original.clone();
        protect_account_models(&mut protected);
        let outer = &protected["ai"]["models"][0];
        assert_eq!(outer["metadata"][ACCOUNT_MODEL_GUARD_KEY]["version"], 3);
        assert!(outer.get("channel_routing").is_none());
        assert_eq!(outer["auth"], json!({"type":"api_key"}));
        assert_eq!(outer["base_url"], ACCOUNT_MODEL_GUARD_URL);
        assert_eq!(outer["api_key"], GUARD_API_KEY);
        let sources = account_guard_sources(&protected);
        assert!(restore_account_models(&mut protected).is_empty());
        assert_eq!(protected, original);
        let mut typed: GlobalConfig = serde_json::from_value(protected).unwrap();
        typed.ai.models[0]
            .channel_routing
            .as_mut()
            .unwrap()
            .manual_channel = Some("named-model".into());
        let mut changed = serde_json::to_value(typed).unwrap();
        protect_account_models(&mut changed);
        preserve_account_guard_sources(&mut changed, &sources);
        let retained = &changed["ai"]["models"][0]["metadata"][ACCOUNT_MODEL_GUARD_KEY]["model"]
            ["channel_routing"];
        assert_eq!(retained["manual_channel"], "named-model");
        assert_eq!(retained["future_option"], json!({"keep":true}));
        let source = &mut changed["ai"]["models"][0]["metadata"][ACCOUNT_MODEL_GUARD_KEY]["model"];
        source["channel_routing"]["version"] = json!(99);
        let unknown = source.clone();
        assert_eq!(restore_account_models(&mut changed).len(), 1);
        assert_eq!(
            changed["ai"]["models"][0]["metadata"][ACCOUNT_MODEL_GUARD_KEY]["model"],
            unknown
        );
        assert_eq!(
            changed["ai"]["models"][0]["base_url"],
            ACCOUNT_MODEL_GUARD_URL
        );
    }

    #[test]
    fn unsupported_and_corrupt_guards_preserve_source_and_remain_unusable() {
        for source in [
            json!({"version":99,"model":{"future":"keep"}}),
            json!({"version":3,"model":{"id":"wrong"}}),
        ] {
            let mut value = config();
            protect_account_models(&mut value);
            value["ai"]["models"][0]["metadata"][ACCOUNT_MODEL_GUARD_KEY] = source.clone();
            let diagnostics = restore_account_models(&mut value);
            assert_eq!(diagnostics[0].code, "MODEL_CHANNEL_BINDING_UNSUPPORTED");
            protect_account_models(&mut value);
            assert_eq!(
                value["ai"]["models"][0]["metadata"][ACCOUNT_MODEL_GUARD_KEY],
                source
            );
            let model: AIModelConfig =
                serde_json::from_value(value["ai"]["models"][0].clone()).unwrap();
            assert!(is_guarded_account_model(&model));
            assert!(crate::conversion::AIConfig::try_from(model)
                .unwrap_err()
                .contains("could not be restored"));
        }
    }

    #[test]
    fn ambiguous_model_ids_never_merge_or_discard_distinct_source_records() {
        let mut value = config();
        let mut duplicate = value["ai"]["models"][0].clone();
        duplicate["name"] = json!("Different model with same ID");
        value["ai"]["models"]
            .as_array_mut()
            .unwrap()
            .push(duplicate);
        protect_account_models(&mut value);
        for (index, model) in value["ai"]["models"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .enumerate()
        {
            model["metadata"][ACCOUNT_MODEL_GUARD_KEY]["future"] = json!(index);
        }
        let sources = account_guard_sources(&value);
        let before: Vec<_> = value["ai"]["models"]
            .as_array()
            .unwrap()
            .iter()
            .map(|model| guard_entry(model).unwrap().clone())
            .collect();
        assert_eq!(restore_account_models(&mut value).len(), 2);
        let typed: GlobalConfig = serde_json::from_value(value).unwrap();
        let mut rewritten = serde_json::to_value(typed).unwrap();
        protect_account_models(&mut rewritten);
        preserve_account_guard_sources(&mut rewritten, &sources);
        for (index, model) in rewritten["ai"]["models"]
            .as_array()
            .unwrap()
            .iter()
            .enumerate()
        {
            assert_eq!(guard_entry(model).unwrap(), &before[index]);
        }
    }

    #[test]
    fn plain_subscription_records_are_never_encoded_for_other_versions() {
        let mut value = config();
        value["ai"]["models"][0]["auth"] =
            json!({"type":"subscription_pool","provider":"codex","accounts":["test"]});
        let original = value.clone();
        protect_account_models(&mut value);
        assert_eq!(value, original);
        assert!(restore_account_models(&mut value).is_empty());
        assert_eq!(value, original);
    }
}

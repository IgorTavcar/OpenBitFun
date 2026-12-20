//! Provider settings are materialized on the model records so older runtimes can
//! still execute them. Resolve membership and inherit the connection under the
//! host's config write lock. Model-specific limits and routing stay on each model.
use super::*;
use std::collections::BTreeMap;
use std::sync::LazyLock;

// The add-model form reads the same template, including when driving an older host.
static NEW_MODEL_DEFAULTS: LazyLock<AiModelUpsertRequest> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../../../shared/ai-provider-catalog/new-model-defaults.json"
    ))
    .expect("valid built-in model creation defaults")
});

const INSTANCE: &str = "provider_instance_id";
const CONNECTION_FIELDS: &[&str] = &[
    "provider",
    "base_url",
    "api_key",
    "auth",
    "custom_headers",
    "custom_headers_mode",
    "custom_request_body",
    "custom_request_body_mode",
    "skip_ssl_verify",
    "responses_defaults",
];

fn display_name(model: &Value) -> &str {
    let name = model["name"].as_str().unwrap_or_default().trim();
    let model_name = model["model_name"].as_str().unwrap_or_default().trim();
    let clean = openbitfun_product_domains::fleet::configured_provider_name(name, model_name);
    if instance(model).is_none() && clean.eq_ignore_ascii_case(model_name) {
        ""
    } else {
        clean
    }
}

fn instance(model: &Value) -> Option<&str> {
    model["metadata"][INSTANCE]
        .as_str()
        .map(str::trim)
        .filter(|id| !id.is_empty())
}

// Legacy records have no instance id. Group only equivalent connections with the
// same configured name. Neither secrets nor a credential fingerprint leave here.
fn connection_key(model: &Value) -> Value {
    let mut key: Vec<_> = CONNECTION_FIELDS
        .iter()
        .map(|field| model[*field].clone())
        .collect();
    let derived = stored_request_url(
        model["base_url"].as_str().unwrap_or_default(),
        model["provider"].as_str().unwrap_or_default(),
    );
    key.push(json!(model["request_url"]
        .as_str()
        .filter(|url| !url.is_empty() && *url != derived)));
    key.push(json!(instance(model)));
    key.push(model["metadata"]["model_source"].clone());
    if instance(model).is_none() {
        key.push(json!(display_name(model)));
    }
    Value::Array(key)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProviderGroup<'a> {
    source_id: &'a str,
    name: &'a str,
    enabled_count: usize,
    model_ids: Vec<&'a str>,
}

fn unavailable_reason(model: &Value) -> Option<&'static str> {
    if crate::protected_account_models::is_retired_subscription_model(model) {
        return Some(openbitfun_core_types::ai::UNSUPPORTED_MODEL_AUTH);
    }
    if model["metadata"]
        .get(crate::protected_account_models::ACCOUNT_MODEL_GUARD_KEY)
        .is_some()
        || model["auth"]["type"]
            .as_str()
            .is_some_and(|kind| kind != "api_key")
    {
        return Some("The saved model binding could not be restored. Check its configuration before using this model.");
    }
    None
}

pub fn settings_view(models: &Value, media: &crate::types::MediaConfig) -> Result<Value, String> {
    let entries = models
        .as_array()
        .ok_or("The stored model list is not an array")?;
    let mut projected: Vec<_> = entries
        .iter()
        .filter(|model| !crate::protected_account_models::is_retired_subscription_model(model))
        .cloned()
        .collect();
    let mut groups: Vec<ProviderGroup<'_>> = Vec::new();
    let mut indices = BTreeMap::<String, usize>::new();
    let mut image_service_conflicts = Vec::new();
    for model in &mut projected {
        let reason = unavailable_reason(model).or_else(|| {
            let config = serde_json::from_value::<AIModelConfig>(model.clone()).ok()?;
            if !media.is_image_service_model(&config) {
                return None;
            }
            let name = config.model_name.trim();
            if !image_service_conflicts.iter().any(|known| known == name) {
                image_service_conflicts.push(name.to_owned());
            }
            Some(IMAGE_SERVICE_MODEL_REASON)
        });
        if let Some(reason) = reason {
            model["enabled"] = json!(false);
            model["unavailableReason"] = json!(reason);
        }
    }
    for model in &projected {
        let Some(id) = model["id"].as_str() else {
            continue;
        };
        let index = *indices
            .entry(connection_key(model).to_string())
            .or_insert_with(|| {
                let index = groups.len();
                groups.push(ProviderGroup {
                    source_id: id,
                    name: display_name(model),
                    enabled_count: 0,
                    model_ids: vec![],
                });
                index
            });
        groups[index].model_ids.push(id);
        groups[index].enabled_count += usize::from(model["enabled"].as_bool() != Some(false));
    }
    Ok(json!({
        "models": projected,
        "providers": groups,
        "supportsCustomRequestBody": true,
        "imageServiceConflicts": image_service_conflicts,
    }))
}

/// Both provider-level and individual model saves publish the committed view.
pub fn saved_view(
    models: &Value,
    media: &crate::types::MediaConfig,
    ids: Vec<String>,
    clamped_ids: Vec<String>,
) -> Result<Value, String> {
    let mut view = settings_view(models, media)?;
    view["ids"] = json!(ids);
    view["clampedIds"] = json!(clamped_ids);
    Ok(view)
}

/// Why a stored model cannot run a session when a media service owns its route.
pub const IMAGE_SERVICE_MODEL_REASON: &str =
    "This model is configured as an image service and cannot run a session";

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProviderPatch {
    name: Option<String>,
    provider: Option<String>,
    base_url: Option<String>,
    api_key: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    custom_headers: Option<Option<Map<String, Value>>>,
    #[serde(default, deserialize_with = "double_option")]
    custom_headers_mode: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    custom_request_body: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    custom_request_body_mode: Option<Option<String>>,
    skip_ssl_verify: Option<bool>,
}

impl ProviderPatch {
    fn as_request(&self) -> AiModelUpsertRequest {
        AiModelUpsertRequest {
            name: self.name.clone(),
            provider: self.provider.clone(),
            base_url: self.base_url.clone(),
            api_key: self.api_key.clone(),
            custom_headers: self.custom_headers.clone(),
            custom_headers_mode: self.custom_headers_mode.clone(),
            custom_request_body: self.custom_request_body.clone(),
            custom_request_body_mode: self.custom_request_body_mode.clone(),
            skip_ssl_verify: self.skip_ssl_verify,
            ..Default::default()
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProviderModel {
    model_name: String,
    #[serde(default, deserialize_with = "double_option")]
    context_window: Option<Option<u32>>,
    #[serde(default, deserialize_with = "double_option")]
    max_tokens: Option<Option<u32>>,
    category: Option<String>,
    capabilities: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ProviderChange {
    Create {
        connection: ProviderPatch,
        models: Vec<ProviderModel>,
    },
    Update {
        source_id: String,
        connection: ProviderPatch,
    },
    AddModels {
        source_id: String,
        models: Vec<ProviderModel>,
    },
}

fn source_model<'a>(entries: &'a [Value], id: &str) -> Result<&'a Value, String> {
    let source = entries
        .iter()
        .find(|model| model["id"].as_str() == Some(id))
        .ok_or_else(|| format!("Provider model '{id}' was removed; reload"))?;
    if let Some(reason) = unavailable_reason(source) {
        return Err(reason.to_owned());
    }
    Ok(source)
}

pub fn update_provider(
    current: &Value,
    change: &ProviderChange,
    mint_id: &mut dyn FnMut() -> String,
) -> Result<AiModelUpsertOutcome, String> {
    let entries = current
        .as_array()
        .ok_or("The stored model list is not an array")?;
    let (source, patch, additions) = match change {
        ProviderChange::Update {
            source_id,
            connection,
        } => {
            let source = source_model(entries, source_id)?;
            let key = connection_key(source);
            let patches = entries
                .iter()
                .filter(|entry| connection_key(entry) == key)
                .map(|entry| {
                    let id = entry["id"]
                        .as_str()
                        .filter(|id| !id.trim().is_empty())
                        .ok_or("A provider member has no model id")?;
                    Ok::<_, String>(AiModelUpsertRequest {
                        id: Some(id.to_string()),
                        ..connection.as_request()
                    })
                })
                .collect::<Result<Vec<_>, _>>()?;
            let mut result = upsert_ai_models(current, &patches, mint_id)?;
            if connection.name.is_some() {
                identify_members(entries, &mut result.models, source)?;
            }
            return Ok(result);
        }
        ProviderChange::Create { connection, models } => (None, connection.as_request(), models),
        ProviderChange::AddModels { source_id, models } => {
            let source = source_model(entries, source_id)?;
            let name = display_name(source);
            let patch = AiModelUpsertRequest {
                name: Some(name.to_string()),
                provider: source["provider"].as_str().map(str::to_owned),
                base_url: source["base_url"].as_str().map(str::to_owned),
                ..Default::default()
            };
            (Some(source), patch, models)
        }
    };
    let mut existing = std::collections::HashSet::new();
    if let Some(source) = source {
        let key = connection_key(source);
        for model in entries.iter().filter(|model| connection_key(model) == key) {
            existing.insert(model["model_name"].as_str().unwrap_or_default().trim());
        }
    }
    let mut requests = Vec::with_capacity(additions.len());
    for model in additions {
        if !existing.insert(model.model_name.trim()) {
            return Err(format!(
                "Model '{}' already exists in this provider",
                model.model_name.trim()
            ));
        }
        requests.push(AiModelUpsertRequest {
            name: if source.is_some() && patch.name.as_deref() == Some("") {
                Some(model.model_name.trim().to_owned())
            } else {
                patch.name.clone()
            },
            model_name: Some(model.model_name.clone()),
            context_window: model.context_window.or(NEW_MODEL_DEFAULTS.context_window),
            max_tokens: model.max_tokens.or(NEW_MODEL_DEFAULTS.max_tokens),
            category: model
                .category
                .clone()
                .or_else(|| NEW_MODEL_DEFAULTS.category.clone()),
            capabilities: model.capabilities.clone(),
            ..patch.clone()
        });
    }
    let mut result = upsert_ai_models(current, &requests, mint_id)?;
    let created = &mut result.models.as_array_mut().unwrap()[entries.len()..];
    // Keep existing legacy groups readable without rewriting their model records.
    let instance_id = match source {
        Some(model) => instance(model),
        None => result.ids.first().map(String::as_str),
    };
    for model in created {
        if let Some(source) = source {
            for &field in CONNECTION_FIELDS {
                if let Some(value) = source.get(field) {
                    model[field] = value.clone();
                } else {
                    model.as_object_mut().unwrap().remove(field);
                }
            }
            if let Some(url) = source["request_url"].as_str().filter(|v| !v.is_empty()) {
                model["request_url"] = json!(url);
            }
            if let Some(value) = source["metadata"].get("model_source") {
                model["metadata"]["model_source"] = value.clone();
            }
        }
        if let Some(id) = instance_id {
            model["metadata"][INSTANCE] = json!(id);
        }
    }
    Ok(result)
}

// Stamp only the original members, before a rename or credential edit could
// make the group's legacy identity coincide with another connection.
fn identify_members(before: &[Value], after: &mut Value, source: &Value) -> Result<(), String> {
    if instance(source).is_some() {
        return Ok(());
    }
    let key = connection_key(source);
    for (original, member) in before.iter().zip(after.as_array_mut().unwrap()) {
        if connection_key(original) != key {
            continue;
        }
        if !member["metadata"].is_null() && !member["metadata"].is_object() {
            return Err("Model metadata cannot store a provider instance".into());
        }
        member["metadata"][INSTANCE] = source["id"].clone();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn change(current: &Value, request: Value) -> Result<Value, String> {
        let mut id = 0;
        let request = serde_json::from_value(request).unwrap();
        update_provider(current, &request, &mut || {
            id += 1;
            format!("model-{id}")
        })
        .map(|out| out.models)
    }

    #[test]
    fn legacy_labels_and_connections_remain_distinct_after_rename_and_add() {
        let mut first = json!({"id":"a","model_name":"alpha","name":"csi - alpha","provider":"openai",
            "base_url":"http://gateway.test/v1","api_key":"key-one","custom_headers":{"X-Team":"team"},
            "skip_ssl_verify":true,"max_tokens":4096,"metadata":{"model_source":"example","future":"keep"}});
        let mut second = first.clone();
        second["id"] = json!("b");
        second["model_name"] = json!("beta");
        second["name"] = json!("csi/beta");
        second["enabled"] = json!(false);
        let mut other = first.clone();
        other["id"] = json!("other");
        other["api_key"] = json!("key-two");
        first["request_url"] = json!("http://gateway.test/v1/chat/completions");
        let old = json!([first, second, other]);
        let groups = settings_view(&old, &Default::default()).unwrap()["providers"].clone();
        assert_eq!(
            groups[0],
            json!({"sourceId":"a","name":"csi","modelIds":["a","b"],"enabledCount":1})
        );
        assert_eq!(groups.as_array().unwrap().len(), 2);
        let updated = change(
            &old,
            json!({"kind":"update","sourceId":"a","connection":{"name":"Work","apiKey":"rotated"}}),
        )
        .unwrap();
        for i in 0..2 {
            assert_eq!(updated[i]["name"], "Work");
            assert_eq!(updated[i]["api_key"], "rotated");
            assert_eq!(updated[i]["metadata"]["future"], "keep");
        }
        assert_eq!(updated[2], old[2]);
        let add = json!({"kind":"addModels","sourceId":"a","models":[{"modelName":"gamma"},{"modelName":"delta"}]});
        let added = change(&updated, add.clone()).unwrap();
        assert!(change(&added, add).is_err());
        for i in 3..5 {
            let entry = &added[i];
            assert_eq!(entry["name"], "Work");
            assert_eq!(entry["api_key"], "rotated");
            assert_eq!(entry["custom_headers"], updated[0]["custom_headers"]);
            assert_eq!(entry["skip_ssl_verify"], true);
            assert_eq!(entry["metadata"]["model_source"], "example");
            assert_eq!(entry["context_window"], 300_000);
            assert!(entry["max_tokens"].is_null());
            assert_eq!(entry["category"], "multimodal");
            assert_eq!(
                entry["capabilities"],
                json!(["text_chat", "image_understanding"])
            );
            assert!(entry["metadata"]["future"].is_null());
            let _: AIModelConfig = serde_json::from_value(entry.clone()).unwrap();
        }
        let groups = settings_view(&added, &Default::default()).unwrap();
        assert_eq!(
            groups["providers"][0]["modelIds"].as_array().unwrap().len(),
            4
        );
    }

    #[test]
    fn new_provider_model_options_respect_explicit_values_and_cleared_limits() {
        let models = change(
            &json!([]),
            json!({"kind":"create", "connection":{"name":"Lab","provider":"openai","baseUrl":"https://gateway.test/v1"},
                "models":[{"modelName":"alpha","contextWindow":null},
                    {"modelName":"beta","contextWindow":200000,"maxTokens":8192,"category":"general_chat"}]}),
        ).unwrap();
        assert!(models[0]["context_window"].is_null());
        assert_eq!(models[0]["category"], "multimodal");
        assert_eq!(models[1]["context_window"], 200_000);
        assert_eq!(models[1]["max_tokens"], 8192);
        assert_eq!(models[1]["capabilities"], json!(["text_chat"]));
    }

    #[test]
    fn provider_request_body_patches_members_and_is_inherited_by_new_models() {
        let current = change(
            &json!([]),
            json!({"kind":"create", "connection":{"name":"Lab","baseUrl":"https://gateway.test/v1",
                "customRequestBody":"{\"temperature\":0.2}","customRequestBodyMode":"merge"},
                "models":[{"modelName":"alpha"},{"modelName":"beta"}]}),
        )
        .unwrap();
        let mut current = current.as_array().unwrap().clone();
        current[1]["enabled"] = json!(false);
        let mut other = current[0].clone();
        other["id"] = json!("other");
        other["metadata"][INSTANCE] = json!("other");
        current.push(other.clone());
        let current = json!(current);

        let update = |connection: Value| json!({"kind":"update","sourceId":"model-1","connection":connection});
        let body = r#"{"temperature":0.4}"#;
        let updated = change(&current, update(json!({"customRequestBody":body}))).unwrap();
        let trimmed = change(&updated, update(json!({"customRequestBodyMode":"trim"}))).unwrap();
        let added = change(
            &trimmed,
            json!({"kind":"addModels","sourceId":"model-1","models":[{"modelName":"gamma"}]}),
        )
        .unwrap();
        assert_eq!(added[2], other);
        for index in [0, 1, 3] {
            assert_eq!(added[index]["custom_request_body"], body);
            assert_eq!(added[index]["custom_request_body_mode"], "trim");
        }
        assert_eq!(added[1]["enabled"], false);

        for invalid_body in ["{", "[]", "null"] {
            let error =
                change(&added, update(json!({"customRequestBody":invalid_body}))).unwrap_err();
            assert_eq!(error, "Custom request body must be a valid JSON object");
        }
        let cleared = change(&added, update(json!({"customRequestBody":null}))).unwrap();
        assert_eq!(cleared[2], other);
        for index in [0, 1, 3] {
            assert!(cleared[index]["custom_request_body"].is_null());
            assert!(cleared[index]["custom_request_body_mode"].is_null());
        }
    }

    #[test]
    fn creating_a_provider_gives_it_a_separate_identity_even_with_the_same_endpoint() {
        let request = json!({"kind":"create", "connection":{"name":"Lab","provider":"openai","baseUrl":"https://gateway.test/v1"},
            "models":[{"modelName":"alpha"},{"modelName":"beta"}]});
        let first = change(&json!([]), request.clone()).unwrap();
        let second = change(&first, request).unwrap();
        let view = settings_view(&second, &Default::default()).unwrap();
        assert_eq!(view["providers"].as_array().unwrap().len(), 2);
        assert_ne!(
            first[0]["metadata"][INSTANCE],
            second[2]["metadata"][INSTANCE]
        );
        assert!(change(
            &first,
            json!({"kind":"addModels","sourceId":"gone","models":[{"modelName":"x"}]})
        )
        .is_err());
    }

    #[test]
    fn adding_to_unnamed_legacy_connection_preserves_existing_model_records() {
        let current = json!([{"id":"old","name":"alpha","model_name":"alpha","provider":"openai","base_url":"https://gateway.test/v1","metadata":{"keep":true}}]);
        let added = change(
            &current,
            json!({"kind":"addModels","sourceId":"old","models":[{"modelName":"beta"}]}),
        )
        .unwrap();
        assert_eq!(added[0], current[0]);
        let view = settings_view(&added, &Default::default()).unwrap();
        assert_eq!(view["providers"].as_array().unwrap().len(), 1);
        assert_eq!(view["providers"][0]["name"], "");
    }

    #[test]
    fn mixed_settings_show_only_api_models_and_keep_unrelated_protected_records() {
        let guard = crate::protected_account_models::ACCOUNT_MODEL_GUARD_KEY;
        let saved = json!([
            {"id":"api","name":"API","provider":"openai","enabled":true},
            {"id":"direct","auth":{"type":"subscription"}},
            {"id":"pool","auth":{"type":"subscription_pool"}},
            {"id":"protocol","provider":"Gemini_Code_Assist"},
            {"id":"guarded","metadata":{(guard):{"model":{"auth":{"type":"subscription"}}}}},
            {"id":"other","metadata":{(guard):{"model":{"auth":{"type":"api_key"}}}}}
        ]);
        let view = settings_view(&saved, &Default::default()).unwrap();
        assert_eq!(view["models"].as_array().unwrap().len(), 2);
        assert_eq!(view["models"][0], saved[0]);
        assert_eq!(view["models"][1]["id"], "other");
        assert_eq!(view["models"][1]["enabled"], false);
        assert_eq!(view["providers"].as_array().unwrap().len(), 2);
        assert_eq!(view["providers"][0]["modelIds"], json!(["api"]));
    }

    #[test]
    fn retired_subscription_cannot_create_another_model() {
        let current = json!([{"id":"sub","name":"Work","model_name":"a","provider":"responses","base_url":"https://gateway.test",
            "request_url":"https://gateway.test/custom","auth":{"type":"subscription","provider":"codex","account_id":"work"},
            "metadata":{"provider_instance_id":"work"},"custom_request_body":"{}"}]);
        let error = change(
            &current,
            json!({"kind":"addModels","sourceId":"sub","models":[{"modelName":"b"}]}),
        )
        .unwrap_err();
        let view = settings_view(&current, &Default::default()).unwrap();
        assert_eq!(
            view,
            json!({"models": [], "providers": [], "supportsCustomRequestBody": true, "imageServiceConflicts": []})
        );
        assert_eq!(current[0]["auth"]["type"], "subscription");
        assert!(error.contains("unsupported authentication method"));
    }

    #[test]
    fn deleting_an_unrelated_model_keeps_the_image_conflict_in_settings() {
        let models = json!([
            {"id":"image","provider":"openai","model_name":"deployment","base_url":"https://gateway.test/team/v1/chat/completions","enabled":true},
            {"id":"other-gateway","provider":"openai","model_name":"deployment","base_url":"https://other.test/team/v1","enabled":true},
            {"id":"other-team","provider":"openai","model_name":"deployment","base_url":"https://gateway.test/other/v1","enabled":true},
            {"id":"unrelated","provider":"openai","model_name":"chat","base_url":"https://gateway.test/team/v1","enabled":true}
        ]);
        let media = serde_json::from_value(json!({"image_services": [
            {"id":"image","dialect":"openai_images","model_name":"deployment","base_url":"https://gateway.test/team/v1","enabled":true}
        ]})).unwrap();
        let remaining = delete_ai_model(&models, "unrelated").unwrap();
        let view = settings_view(&remaining, &media).unwrap();
        assert_eq!(view["imageServiceConflicts"], json!(["deployment"]));
        assert_eq!(
            view["models"][0]["unavailableReason"],
            IMAGE_SERVICE_MODEL_REASON
        );
        assert_eq!(view["models"][0]["enabled"], false);
        assert_eq!(view["models"][1]["enabled"], true);
        assert_eq!(view["models"][2]["enabled"], true);
        assert_eq!(view["providers"][0]["enabledCount"], 0);
        assert_eq!(remaining[0]["enabled"], true);
    }
}

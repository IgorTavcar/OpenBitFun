//! The device side of the account-wide model catalog: what a device
//! publishes, the runtime entries it mirrors for other devices' models, and
//! a session round run end to end through a real `ModelRelay` on a fake
//! owner device (and refused at once when the owner is offline).

use std::sync::{Arc, Mutex};

use futures::StreamExt;
use openbitfun_ai_adapters::client::relay_transport::RelayStreamRequest;
use openbitfun_ai_adapters::{UnifiedResponse, UnifiedToolCall};
use openbitfun_product_domains::fleet::{FleetModelChoice, FleetModelsDevice};
use serde_json::{json, Value};

use super::*;
use crate::service::config::types::AIConfig as ConfigAIConfig;
use crate::service::superagent_relay::{
    BoxFuture, ModelProvider, ModelRelay, ModelUsageSink, ProviderRequest, ProviderStream,
    RelayError, RelayLimits, RelayUsage,
};

fn configured(id: &str, name: &str, provider: &str, caps: Vec<ModelCapability>) -> AIModelConfig {
    AIModelConfig {
        id: id.into(),
        name: name.into(),
        provider: provider.into(),
        model_name: format!("{id}-upstream"),
        base_url: "https://example.invalid/v1".into(),
        api_key: "fixture-secret".into(),
        enabled: true,
        capabilities: caps,
        context_window: Some(128_000),
        ..AIModelConfig::default()
    }
}

#[test]
fn a_device_publishes_its_enabled_chat_models_without_relay_entries_or_secrets() {
    let mut ai = ConfigAIConfig::default();
    ai.models = vec![
        configured(
            "m-chat",
            "GPT",
            "openai",
            vec![
                ModelCapability::TextChat,
                ModelCapability::ImageUnderstanding,
            ],
        ),
        configured(
            "m-embed",
            "Embed",
            "openai",
            vec![ModelCapability::Embedding],
        ),
        configured(
            "fleet:desk-2/x",
            "Remote",
            FLEET_RELAY_PROVIDER,
            vec![ModelCapability::TextChat],
        ),
        AIModelConfig {
            enabled: false,
            ..configured("m-off", "Off", "anthropic", vec![ModelCapability::TextChat])
        },
        configured("m-fast", "", "anthropic", vec![ModelCapability::TextChat]),
    ];
    ai.default_models.primary = Some("m-fast".into());
    let catalog = catalog_of(&ai);
    let ids: Vec<&str> = catalog.iter().map(|m| m.model_id.as_str()).collect();
    assert_eq!(ids, ["m-chat", "m-fast"]);
    assert_eq!(
        catalog[0].capabilities,
        ["text_chat", "image_understanding"]
    );
    assert_eq!(catalog[0].context_window, Some(128_000));
    assert!(!catalog[0].primary);
    assert!(catalog[1].primary);
    // An unnamed model shows its upstream name.
    assert_eq!(catalog[1].display_name, "m-fast-upstream");
    // Every list leads with the model and follows with its provider.
    assert_eq!(
        (catalog[0].label.as_str(), catalog[0].detail.as_str()),
        ("m-chat-upstream", "GPT")
    );
    assert_eq!(
        (catalog[1].label.as_str(), catalog[1].detail.as_str()),
        ("m-fast-upstream", "anthropic")
    );
    let wire = serde_json::to_string(&catalog).unwrap();
    assert!(!wire.contains("fixture-secret") && !wire.contains("example.invalid"));
}

#[test]
fn a_model_an_image_service_generates_with_is_not_published_as_a_chat_model() {
    let mut ai = ConfigAIConfig::default();
    ai.models = vec![
        AIModelConfig {
            model_name: "gemini-nano-banana-2.1".into(),
            base_url: "https://generativelanguage.googleapis.com".into(),
            ..configured(
                "m-image",
                "Gemini",
                "gemini",
                vec![ModelCapability::TextChat],
            )
        },
        AIModelConfig {
            model_name: "gpt-5".into(),
            ..configured("m-chat", "GPT", "openai", vec![ModelCapability::TextChat])
        },
    ];
    assert_eq!(catalog_of(&ai).len(), 2);
    let media: crate::service::config::types::MediaConfig =
        serde_json::from_value(serde_json::json!({
            "image_services": [{
                "id": "gemini-images",
                "provider": {"id": "gemini"},
                "model_name": "gemini-nano-banana-2.1",
                "enabled": true
            }]
        }))
        .unwrap();
    media.disable_image_service_models(&mut ai);
    let catalog = catalog_of(&ai);
    let ids: Vec<&str> = catalog
        .iter()
        .map(|model| model.model_id.as_str())
        .collect();
    assert_eq!(ids, ["m-chat"]);
}

fn choice(device: &str, model: &str, this: bool) -> FleetModelChoice {
    FleetModelChoice {
        model: FleetModel {
            model_id: model.into(),
            display_name: model.to_uppercase(),
            provider: "openai".into(),
            capabilities: vec!["image_understanding".into()],
            context_window: Some(64_000),
            ..FleetModel::default()
        },
        model_ref: if this {
            model.into()
        } else {
            device_model_ref(device, model)
        },
        selectable: true,
    }
}

#[test]
fn other_devices_models_become_credential_free_runtime_entries() {
    let view = FleetModels {
        revision: 1,
        devices: vec![
            FleetModelsDevice {
                device_id: "desk-1".into(),
                name: "Studio".into(),
                is_this_device: true,
                models: vec![choice("desk-1", "local", true)],
                ..FleetModelsDevice::default()
            },
            FleetModelsDevice {
                device_id: "desk-2".into(),
                name: "Laptop".into(),
                models: vec![choice("desk-2", "big", false)],
                ..FleetModelsDevice::default()
            },
            FleetModelsDevice {
                device_id: "cli-1".into(),
                name: "Box".into(),
                online: false,
                models: vec![choice("cli-1", "srv", false)],
                ..FleetModelsDevice::default()
            },
        ],
    };
    let wanted = wanted_entries(&view);
    let ids: Vec<&str> = wanted.keys().map(String::as_str).collect();
    // Offline devices too: a stored reference resolves and fails fast.
    assert_eq!(ids, ["fleet:cli-1/srv", "fleet:desk-2/big"]);
    let entry = &wanted["fleet:desk-2/big"];
    assert_eq!(entry.provider, FLEET_RELAY_PROVIDER);
    // Named by the label rule: its provider, then its device.
    assert_eq!(entry.name, "openai (Laptop)");
    assert!(entry.api_key.is_empty());
    assert_eq!(entry.request_url.as_deref(), Some("fleet:desk-2/big"));
    assert_eq!(
        entry.capabilities,
        [
            ModelCapability::TextChat,
            ModelCapability::ImageUnderstanding
        ]
    );
    // It converts into a client config like any configured model.
    let runtime = openbitfun_ai_adapters::AIConfig::try_from(entry.clone()).unwrap();
    assert_eq!(runtime.format, FLEET_RELAY_PROVIDER);
    assert_eq!(runtime.request_url, "fleet:desk-2/big");
    assert_eq!(runtime.context_window, 64_000);
}

#[test]
fn catalog_of_publishes_image_understanding_for_multimodal_category_models() {
    let mut ai = ConfigAIConfig::default();
    let mut multimodal = configured("m-vision", "GLM", "openai", vec![ModelCapability::TextChat]);
    multimodal.category = crate::service::config::types::ModelCategory::Multimodal;
    ai.models = vec![multimodal];

    let catalog = catalog_of(&ai);
    assert_eq!(catalog.len(), 1);
    assert!(
        catalog[0]
            .capabilities
            .iter()
            .any(|cap| cap == "image_understanding"),
        "multimodal category must advertise image_understanding: {:?}",
        catalog[0].capabilities
    );
    let entry = runtime_entry("desk-2", "Win", &catalog[0]);
    assert!(entry.supports_image_understanding());
}

#[test]
fn a_round_is_relayed_with_tool_image_attachments_after_contiguous_tool_batch() {
    let assistant = Message::assistant_with_tools(vec![
        crate::util::types::ToolCall {
            id: "call-1".into(),
            name: "view_image".into(),
            arguments: json!({"path": "shot.png"}),
            raw_arguments: None,
        },
        crate::util::types::ToolCall {
            id: "call-2".into(),
            name: "Read".into(),
            arguments: json!({"file_path": "a.rs"}),
            raw_arguments: None,
        },
    ]);
    let mut tool_img = Message::user("Image attached for model vision (10x10): shot.png".into());
    tool_img.role = "tool".into();
    tool_img.tool_call_id = Some("call-1".into());
    tool_img.name = Some("view_image".into());
    tool_img.is_error = Some(false);
    tool_img.tool_image_attachments = Some(vec![crate::util::types::ToolImageAttachment {
        mime_type: "image/png".into(),
        data_base64: "iVBORw0KGgo=".into(),
    }]);

    let mut tool_text = Message::user("fn main() {}".into());
    tool_text.role = "tool".into();
    tool_text.tool_call_id = Some("call-2".into());
    tool_text.name = Some("Read".into());
    tool_text.is_error = Some(false);

    let messages = vec![
        Message::user("Inspect shot.png and a.rs".into()),
        assistant,
        tool_img,
        tool_text,
    ];
    let start = relay_start_request("dev-img", "big", &messages, None, None);
    let request = &start["request"];
    let parsed: crate::service::superagent_relay::FleetModelStartRequest =
        serde_json::from_value(request.clone())
            .expect("strict v1 relay parser accepts tool images");
    let roles: Vec<&str> = parsed.messages.iter().map(|m| m.role.as_str()).collect();
    assert_eq!(roles, ["user", "assistant", "tool", "tool", "user"]);
    assert!(!parsed.messages[2].content.contains("omitted"));
    let parts: Vec<Value> = serde_json::from_str(&parsed.messages[4].content).unwrap();
    assert_eq!(parts.len(), 2);
    assert!(parts[0]["text"]
        .as_str()
        .unwrap()
        .contains("view_image (tool_call_id: call-1)"));
    assert_eq!(
        parts[1]["image_url"]["url"].as_str(),
        Some("data:image/png;base64,iVBORw0KGgo=")
    );
}

#[test]
fn a_round_is_relayed_with_system_tools_and_tool_results() {
    let mut assistant = Message::assistant_with_tools(vec![crate::util::types::ToolCall {
        id: "call-1".into(),
        name: "Read".into(),
        arguments: json!({"path": "a.rs"}),
        raw_arguments: None,
    }]);
    assistant.content = Some("Reading.".into());
    let mut tool = Message::user("fn main() {}".into());
    tool.role = "tool".into();
    tool.tool_call_id = Some("call-1".into());
    tool.name = Some("Read".into());
    tool.is_error = Some(false);
    let messages = vec![
        Message::system("You are helpful.".into()),
        Message::user("Read a.rs".into()),
        assistant,
        tool,
    ];
    let tools = vec![ToolDefinition {
        name: "Read".into(),
        description: "Read a file".into(),
        parameters: json!({"type": "object"}),
    }];
    let start = relay_start_request("dev-1", "big", &messages, Some(&tools), Some(500_000));
    let request = &start["request"];
    assert_eq!(request["model"], "big");
    assert_eq!(request["system"], "You are helpful.");
    assert_eq!(request["maxOutputTokens"], 128_000);
    let roles: Vec<&str> = request["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["role"].as_str().unwrap())
        .collect();
    assert_eq!(roles, ["user", "assistant", "tool"]);
    assert_eq!(
        request["messages"][1]["toolCalls"][0]["arguments"],
        "{\"path\":\"a.rs\"}"
    );
    assert_eq!(request["messages"][2]["toolCallId"], "call-1");
    assert_eq!(request["tools"][0]["name"], "Read");
    // The relay's own strict parser reads it.
    let parsed: crate::service::superagent_relay::FleetModelStartRequest =
        serde_json::from_value(request.clone()).unwrap();
    assert_eq!(parsed.messages.len(), 3);

    let error = finish_response(RelayResult {
        error: Some(RelayError::new("fleet_model_busy", "busy")),
        ..RelayResult::default()
    })
    .unwrap_err();
    let provider = error.downcast_ref::<AiProviderError>().unwrap();
    assert_eq!(provider.category, ErrorCategory::RateLimit);
    let done = finish_response(RelayResult {
        tool_calls: vec![RelayToolCall {
            id: "c".into(),
            name: "Read".into(),
            arguments: "{}".into(),
        }],
        model: "upstream".into(),
        ..RelayResult::default()
    })
    .unwrap();
    assert_eq!(done.finish_reason.as_deref(), Some("tool_calls"));
    assert_eq!(
        done.tool_call_completion,
        Some(ToolCallCompletion::NormalToolUse)
    );
}

// ---------------------------------------------------------------------------
// End to end over a fake owner
// ---------------------------------------------------------------------------

struct Scripted;

impl ModelProvider for Scripted {
    fn open(&self, request: ProviderRequest) -> BoxFuture<Result<ProviderStream, RelayError>> {
        Box::pin(async move {
            assert_eq!(request.model.as_deref(), Some("big"));
            let items: Vec<Result<UnifiedResponse, String>> = vec![
                Ok(UnifiedResponse {
                    text: Some("Hello ".into()),
                    ..UnifiedResponse::default()
                }),
                Ok(UnifiedResponse {
                    text: Some("from the laptop".into()),
                    ..UnifiedResponse::default()
                }),
                Ok(UnifiedResponse {
                    tool_call: Some(UnifiedToolCall {
                        tool_call_index: Some(0),
                        id: Some("call-9".into()),
                        name: Some("Read".into()),
                        arguments: Some("{\"path\":".into()),
                        arguments_is_snapshot: false,
                    }),
                    ..UnifiedResponse::default()
                }),
                Ok(UnifiedResponse {
                    tool_call: Some(UnifiedToolCall {
                        tool_call_index: Some(0),
                        id: None,
                        name: None,
                        arguments: Some("\"a.rs\"}".into()),
                        arguments_is_snapshot: false,
                    }),
                    finish_reason: Some("tool_calls".into()),
                    ..UnifiedResponse::default()
                }),
            ];
            Ok(ProviderStream {
                model_id: "big".into(),
                model_name: "big-upstream".into(),
                stream: futures::stream::iter(items).boxed(),
            })
        })
    }
}

struct NoUsage;

impl ModelUsageSink for NoUsage {
    fn record(&self, _: String, _: String, _: String, _: RelayUsage) -> BoxFuture<()> {
        Box::pin(async {})
    }
}

struct FakePeers {
    online: bool,
    relay: Arc<ModelRelay>,
    calls: Mutex<Vec<String>>,
}

impl FleetModelPeers for FakePeers {
    fn self_device_id(&self) -> String {
        "desk-1".into()
    }

    fn owner(&self, device_id: &str) -> Option<ModelOwner> {
        (device_id == "desk-2").then(|| ModelOwner {
            name: "Laptop".into(),
            online: self.online,
            models: Some(vec![FleetModel {
                model_id: "big".into(),
                display_name: "Big model".into(),
                ..FleetModel::default()
            }]),
        })
    }

    fn call<'a>(
        &'a self,
        device_id: &'a str,
        command: &'a str,
        args: Value,
    ) -> PeersFuture<'a, Result<Value, String>> {
        assert_eq!(device_id, "desk-2");
        self.calls.lock().unwrap().push(command.to_string());
        Box::pin(async move { self.relay.handle(command, args).await })
    }
}

fn round_request() -> RelayStreamRequest {
    let entry = runtime_entry(
        "desk-2",
        "Laptop",
        &FleetModel {
            model_id: "big".into(),
            display_name: "Big model".into(),
            ..FleetModel::default()
        },
    );
    RelayStreamRequest {
        config: openbitfun_ai_adapters::AIConfig::try_from(entry).unwrap(),
        messages: vec![Message::user("hi".into())],
        tools: None,
    }
}

/// One test owns the process-wide peers (tests run in parallel).
#[tokio::test]
async fn a_session_round_runs_on_the_owner_and_fails_at_once_when_it_is_offline() {
    let relay = ModelRelay::new(
        Arc::new(Scripted),
        Arc::new(NoUsage),
        RelayLimits::default(),
    );
    let peers = Arc::new(FakePeers {
        online: true,
        relay: Arc::clone(&relay),
        calls: Mutex::new(Vec::new()),
    });
    install_peers(Arc::clone(&peers) as Arc<dyn FleetModelPeers>);

    // A self-qualified reference reads as the plain local model.
    assert_eq!(local_model_ref("fleet:desk-1/local"), "local");
    assert_eq!(local_model_ref("fleet:desk-2/big"), "fleet:desk-2/big");
    assert_eq!(unresolved_model_error("local"), None);

    let response = FleetRelayTransport.open(round_request()).await.unwrap();
    let items: Vec<UnifiedResponse> = response.stream.map(|item| item.unwrap()).collect().await;
    let text: String = items.iter().filter_map(|i| i.text.clone()).collect();
    assert_eq!(text, "Hello from the laptop");
    let arguments: String = items
        .iter()
        .filter_map(|i| i.tool_call.as_ref().and_then(|c| c.arguments.clone()))
        .collect();
    assert_eq!(arguments, "{\"path\":\"a.rs\"}");
    let last = items.last().unwrap();
    assert_eq!(last.finish_reason.as_deref(), Some("tool_calls"));
    assert_eq!(last.response_model.as_deref(), Some("big-upstream"));
    let calls = peers.calls.lock().unwrap().clone();
    assert_eq!(calls[0], FLEET_MODEL_START);
    assert!(calls[1..].iter().all(|c| c == FLEET_MODEL_POLL));

    // Offline owner: refused before any call, never retried.
    let offline = Arc::new(FakePeers {
        online: false,
        relay,
        calls: Mutex::new(Vec::new()),
    });
    install_peers(Arc::clone(&offline) as Arc<dyn FleetModelPeers>);
    let error = FleetRelayTransport
        .open(round_request())
        .await
        .err()
        .unwrap();
    let provider = error.downcast_ref::<AiProviderError>().unwrap();
    assert_eq!(
        provider.message,
        "fleet_model_device_offline: Big model lives on Laptop, which is offline"
    );
    assert_eq!(provider.category, ErrorCategory::InvalidRequest);
    assert!(!openbitfun_agent_stream::retry::should_retry_error(
        provider
    ));
    assert!(offline.calls.lock().unwrap().is_empty());
    assert_eq!(
        unresolved_model_error("fleet:desk-2/gone").as_deref(),
        Some("fleet_model_device_offline: gone lives on Laptop, which is offline")
    );

    // Through the AI client, exactly as a session turn sends.
    let client = openbitfun_ai_adapters::AIClient::new(round_request().config);
    let error = client
        .send_message_stream(vec![Message::user("hi".into())], None, None)
        .await
        .err()
        .unwrap();
    assert!(error.to_string().contains("lives on Laptop"), "{error}");

    clear_peers();
    let error = FleetRelayTransport
        .open(round_request())
        .await
        .err()
        .unwrap();
    assert!(error
        .to_string()
        .contains("not on the account's device network"));
}

#[test]
fn two_models_that_read_the_same_are_numbered_in_the_published_catalog() {
    let mut ai = ConfigAIConfig::default();
    let twin = |id: &str| AIModelConfig {
        model_name: "gpt-5".into(),
        ..configured(id, "OpenAI", "openai", vec![ModelCapability::TextChat])
    };
    ai.models = vec![
        twin("a"),
        AIModelConfig {
            enabled: false,
            ..twin("b")
        },
        twin("c"),
    ];
    let catalog = catalog_of(&ai);
    let shown: Vec<(&str, &str)> = catalog
        .iter()
        .map(|m| (m.label.as_str(), m.detail.as_str()))
        .collect();
    // Numbered in the configuration's order, as the device's own list reads
    // them (the disabled twin keeps its number there).
    assert_eq!(shown, [("gpt-5", "OpenAI #1"), ("gpt-5", "OpenAI #3")]);
    // Another device's model is named so the rule reads it back with its
    // provider and device.
    let entry = runtime_entry("desk-2", "Laptop", &catalog[1]);
    assert_eq!(entry.name, "OpenAI #3 (Laptop)");
    assert_eq!(entry.model_name, "gpt-5");
}

#[cfg(feature = "agent-runtime")]
#[tokio::test]
async fn fleet_model_image_turn() {
    use crate::agentic::coordination::coordinator::test_support::test_coordinator;
    use crate::agentic::core::SessionConfig;
    use crate::agentic::image_analysis::attachments::test_image;
    use crate::service::config::{get_global_config_service, initialize_global_config};
    use openbitfun_runtime_ports::{DialogSubmissionPolicy, DialogTriggerSource};

    // Give this host its own config, client factory and fleet peers.
    const FIXTURE_WORKSPACE: &str = "OPENBITFUN_TEST_FLEET_IMAGE_WORKSPACE";
    let Some(workspace) = std::env::var_os(FIXTURE_WORKSPACE).map(std::path::PathBuf::from) else {
        let root = tempfile::tempdir().unwrap();
        let workspace = root.path().join("workspace");
        std::fs::create_dir(&workspace).unwrap();
        let output = openbitfun_services_core::process_manager::create_command(
            std::env::current_exe().unwrap(),
        )
        .args([
            "--exact",
            "service::fleet::models::tests::fleet_model_image_turn",
            "--nocapture",
        ])
        .env(FIXTURE_WORKSPACE, workspace)
        .env("OPENBITFUN_USER_ROOT", root.path().join("user"))
        .env("OPENBITFUN_HOME", root.path().join("home"))
        .env("RUST_MIN_STACK", "16777216")
        .output()
        .unwrap();
        assert!(
            output.status.success(),
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        return;
    };

    struct ImageModel;
    impl ModelProvider for ImageModel {
        fn open(&self, request: ProviderRequest) -> BoxFuture<Result<ProviderStream, RelayError>> {
            Box::pin(async move {
                assert_eq!(request.model.as_deref(), Some("big"));
                let image = test_image().data_url.unwrap();
                let saw_image = request
                    .messages
                    .iter()
                    .filter(|message| message.role == "user")
                    .filter_map(|message| {
                        serde_json::from_str::<Vec<Value>>(message.content.as_deref()?).ok()
                    })
                    .flatten()
                    .any(|part| part["image_url"]["url"].as_str() == Some(&image));
                let text = if saw_image {
                    "Received image"
                } else {
                    "Missing image"
                };
                Ok(ProviderStream {
                    model_id: "big".into(),
                    model_name: "big".into(),
                    stream: futures::stream::once(async move {
                        Ok(UnifiedResponse {
                            text: Some(text.into()),
                            finish_reason: Some("stop".into()),
                            ..Default::default()
                        })
                    })
                    .boxed(),
                })
            })
        }
    }

    initialize_global_config().await.unwrap();
    crate::infrastructure::ai::AIClientFactory::initialize_global()
        .await
        .unwrap();
    let config = get_global_config_service().await.unwrap();
    let entry = runtime_entry("desk-2", "Laptop", &choice("desk-2", "big", false).model);
    config
        .install_runtime_ai_model(AIModelConfig {
            capabilities: vec![ModelCapability::TextChat],
            ..entry.clone()
        })
        .await
        .unwrap();
    install_peers(Arc::new(FakePeers {
        online: true,
        relay: ModelRelay::new(
            Arc::new(ImageModel),
            Arc::new(NoUsage),
            RelayLimits::default(),
        ),
        calls: Mutex::new(Vec::new()),
    }));
    let (coordinator, manager) = test_coordinator();
    let record =
        crate::service::workspace::legacy_compat::register_local_fixture(&workspace, None).await;
    let session = manager
        .create_session(
            "Fleet image".into(),
            "Standard".into(),
            SessionConfig {
                workspace_id: Some(record.id),
                workspace_path: Some(workspace.to_string_lossy().into_owned()),
                model_id: Some(entry.id.clone()),
                enable_tools: false,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let submit_image = |turn_id: &str| {
        coordinator.start_dialog_turn_with_image_contexts(
            session.session_id.clone(),
            "Describe this image".into(),
            None,
            vec![test_image()],
            Some(turn_id.into()),
            "Standard".into(),
            None,
            None,
            None,
            DialogSubmissionPolicy::for_source(DialogTriggerSource::DesktopUi),
            None,
        )
    };
    let error = submit_image("text-only-turn")
        .await
        .expect_err("tools are off and this model cannot read images");
    assert!(error.to_string().contains("cannot read images"), "{error}");
    config.install_runtime_ai_model(entry).await.unwrap();
    let turn_id = "image-turn";
    submit_image(turn_id)
        .await
        .expect("admit an image turn with a runtime-only vision model");
    coordinator
        .wait_for_turn_settlement(&session.session_id, turn_id, Duration::from_secs(10))
        .await
        .unwrap();
    let result = manager
        .turn_settlement_result(&session.session_id, turn_id)
        .expect("settled image turn");
    assert_eq!(
        result.final_response.as_deref(),
        Some("Received image"),
        "{result:?}"
    );
}

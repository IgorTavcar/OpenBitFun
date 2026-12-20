use super::super::test_support::test_coordinator;
use super::super::{
    apply_primary_agent_model_default, normalize_model_selection, resolve_subagent_model_selection,
    runtime_session_summary, snapshot_normal_session_model, ConversationCoordinator,
    SubagentExecutionRequest, TEST_AGENT_MODEL_DEFAULTS,
};
use crate::agentic::agents::ExternalSubagentModelBinding;
use crate::agentic::core::{
    Message, SessionConfig, SessionContinuationPolicy, SessionKind, SessionModelBindingPolicy,
};
use crate::agentic::session::TEST_MODEL_RESOLUTION_AI_CONFIG;
use crate::agentic::tools::pipeline::SubagentParentInfo;
use crate::service::config::types::{model_runtime_binding_fingerprint, AIConfig, AIModelConfig};
use crate::service::config::SubagentModelSelection;
use openbitfun_config_contracts::model_pool::{AgentModelSelection, AgentModelSelections};
use openbitfun_core_types::model_pool::ModelSelection;
use openbitfun_runtime_ports::{DelegationPolicy, PermissionRuntimeCeiling, SubagentContextMode};
use std::collections::HashMap;

async fn pool_config(
    root: &std::path::Path,
) -> std::sync::Arc<crate::service::config::ConfigService> {
    use crate::infrastructure::PathManager;
    use crate::service::config::{manager::ConfigManagerSettings, ConfigService};
    use serde_json::json;
    use std::sync::Arc;

    let service = ConfigService::with_settings(ConfigManagerSettings {
        path_manager: Some(Arc::new(PathManager::with_user_root_for_tests(
            root.to_owned(),
        ))),
        auto_save: true,
        backup_count: 0,
    })
    .await
    .unwrap();
    let mut ai: AIConfig = service.get_config(Some("ai")).await.unwrap();
    ai.models = ["fixed", "member"]
        .into_iter()
        .map(|id| AIModelConfig {
            id: id.into(),
            name: id.into(),
            provider: "openai".into(),
            capabilities: vec![
                crate::service::config::types::ModelCapability::TextChat,
                crate::service::config::types::ModelCapability::FunctionCalling,
            ],
            base_url: "http://127.0.0.1:1/v1".into(),
            api_key: "test-key".into(),
            model_name: id.into(),
            enabled: true,
            ..Default::default()
        })
        .collect();
    ai.default_models.primary = Some("fixed".into());
    ai.task_models.session_title = crate::service::config::types::TaskModelSelection::Inherit;
    ai.model_pools.pools =
        vec![json!({"id":"pool","name":"Pool","strategy":"ordered","member_model_ids":["member"]})];
    ai.set_model_selections(AgentModelSelections {
        mode: ModelSelection::Pool {
            pool_id: "pool".into(),
        },
        ..Default::default()
    })
    .unwrap();
    service.set_config("ai", ai).await.unwrap();
    Arc::new(service)
}

#[tokio::test]
async fn pool_default_keeps_fixed_model_for_remote_submission() {
    use super::super::{DialogSubmissionPolicy, DialogTriggerSource};
    use crate::agentic::session::INTERRUPTED_TURN_RESOLVED_MODEL_ID_METADATA_KEY;
    use crate::service::config::global::TEST_CONFIG_SERVICE;

    let workspace = tempfile::tempdir().unwrap();
    let record =
        crate::service::workspace::legacy_compat::register_local_fixture_blocking(workspace.path());
    let (coordinator, manager) = test_coordinator();
    let session = manager
        .create_session(
            "Fixed model".into(),
            "Standard".into(),
            SessionConfig {
                workspace_id: Some(record.id),
                workspace_path: Some(workspace.path().to_string_lossy().into()),
                model_id: Some("fixed".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let config_dir = tempfile::tempdir().unwrap();
    TEST_CONFIG_SERVICE
        .scope(pool_config(config_dir.path()).await, async {
            coordinator
                .start_dialog_turn(
                    session.session_id.clone(),
                    "hello".into(),
                    None,
                    Some("remote-turn".into()),
                    "Standard".into(),
                    session.config.workspace_path.clone(),
                    None,
                    None,
                    DialogSubmissionPolicy::for_source(DialogTriggerSource::RemoteRelay),
                    None,
                )
                .await
                .expect(
                    "remote submission must admit the host's fixed selection under a pool default",
                );
            let selected = manager
                .with_transient_session_turns(&session.session_id, |turns| {
                    turns[0].user_message.metadata.as_ref().unwrap()
                        [INTERRUPTED_TURN_RESOLVED_MODEL_ID_METADATA_KEY]
                        .clone()
                })
                .unwrap();
            assert_eq!(selected, "fixed");
            let _ = coordinator
                .cancel_dialog_turn(&session.session_id, "remote-turn")
                .await;
        })
        .await;
}

#[tokio::test]
async fn legacy_model_selection_projects_then_persists_pool_on_first_use() {
    use super::super::test_support::test_persistent_coordinator;
    use crate::agentic::core::Session;
    use crate::agentic::image_analysis::image_processing::ImageInputRequirement;
    use crate::agentic::session::read_session_model_target;
    use crate::service::config::global::TEST_CONFIG_SERVICE;

    let workspace = tempfile::tempdir().unwrap();
    let record =
        crate::service::workspace::legacy_compat::register_local_fixture_blocking(workspace.path());
    let (coordinator, manager) = test_persistent_coordinator();
    let config_dir = tempfile::tempdir().unwrap();
    let service = pool_config(config_dir.path()).await;
    TEST_CONFIG_SERVICE
        .scope(service.clone(), async {
            let session = manager
                .create_session(
                    "Legacy".into(),
                    "Standard".into(),
                    SessionConfig {
                        workspace_id: Some(record.id),
                        workspace_path: Some(workspace.path().to_string_lossy().into()),
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
            let storage = manager
                .effective_session_storage_path(&session.session_id)
                .await
                .unwrap();
            let persistence = manager.persistence_manager();
            let read_header = || persistence.load_session_header(&storage, &session.session_id);
            let header: Session = read_header().await.unwrap();
            assert!(header.config.model_id.is_none());
            let target = read_session_model_target(header).await.unwrap();
            assert_eq!(
                target.selection,
                ModelSelection::Pool {
                    pool_id: "pool".into()
                }
            );
            assert!(read_header().await.unwrap().config.model_pool_id.is_none());
            manager.evict_loaded_session_for_test(&session.session_id);
            // Exercise the same cold restore + admission used by the desktop host.
            coordinator
                .start_dialog_turn(
                    session.session_id.clone(),
                    "hello".into(),
                    None,
                    Some("legacy-turn".into()),
                    "Standard".into(),
                    session.config.workspace_path.clone(),
                    None,
                    None,
                    super::super::DialogSubmissionPolicy::for_source(
                        super::super::DialogTriggerSource::DesktopUi,
                    ),
                    None,
                )
                .await
                .unwrap();
            let turn = persistence
                .load_dialog_turn(&storage, &session.session_id, 0)
                .await
                .unwrap()
                .unwrap();
            let metadata = turn.user_message.metadata.unwrap();
            assert_eq!(
                metadata[crate::agentic::execution::model_pool::POOL_CONTEXT_KEY],
                "pool"
            );
            assert_eq!(
                metadata[crate::agentic::session::INTERRUPTED_TURN_RESOLVED_MODEL_ID_METADATA_KEY],
                "member"
            );
            let _ = coordinator
                .cancel_dialog_turn(&session.session_id, "legacy-turn")
                .await;
            let bound = manager.get_session(&session.session_id).unwrap();
            assert_eq!(
                bound.config.model_binding_policy,
                SessionModelBindingPolicy::Pool
            );
            assert!(bound.config.model_id.is_none());
            assert_eq!(bound.config.model_pool_selection_revision, 1);
            assert_eq!(
                read_header().await.unwrap().config.model_pool_id.as_deref(),
                Some("pool")
            );

            service
                .set_config(
                    "ai.agent_model_selections.mode",
                    serde_json::json!({"kind":"model","model_ref":"fixed"}),
                )
                .await
                .unwrap();
            manager.evict_loaded_session_for_test(&session.session_id);
            let restored = manager
                .restore_session_from_storage_path(&storage, &session.session_id)
                .await
                .unwrap();
            let bound = manager.bind_legacy_model_for_turn(restored).await.unwrap();
            assert_eq!(bound.config.model_pool_selection_revision, 1);
            let (member, fingerprint) = coordinator
                .execution_engine
                .resolve_model_id_for_turn(&bound, 0, None, None, ImageInputRequirement::None)
                .await
                .unwrap();
            assert_eq!(member, "member");
            let ai = service.get_effective_ai_config().await.unwrap();
            let factory = crate::infrastructure::ai::AIClientFactory::new_for_test(service.clone());
            let expected = factory.get_client_by_id("member").await.unwrap();
            let title_client = manager
                .session_title_client(&bound, &ai, None, &factory)
                .await
                .unwrap();
            assert!(std::sync::Arc::ptr_eq(&title_client, &expected));

            let fixed = manager
                .update_session_model_target(
                    &session.session_id,
                    &ModelSelection::Model {
                        model_ref: "fixed".into(),
                    },
                )
                .await
                .unwrap();
            let title_client = manager
                .session_title_client(&fixed, &ai, Some((&member, &fingerprint)), &factory)
                .await
                .unwrap();
            assert!(std::sync::Arc::ptr_eq(&title_client, &expected));
            assert!(manager
                .bind_legacy_model_for_turn(session.clone())
                .await
                .is_err());
            assert_eq!(
                read_header().await.unwrap().config.model_id.as_deref(),
                Some("fixed")
            );
            service
                .set_config(
                    "ai.agent_model_selections.mode",
                    serde_json::json!({"kind":"pool","pool_id":"pool"}),
                )
                .await
                .unwrap();
            manager.evict_loaded_session_for_test(&session.session_id);
            let restored = manager
                .restore_session_from_storage_path(&storage, &session.session_id)
                .await
                .unwrap();
            let (id, _) = coordinator
                .execution_engine
                .resolve_model_id_for_turn(&restored, 1, None, None, ImageInputRequirement::None)
                .await
                .unwrap();
            assert_eq!(id, "fixed");
        })
        .await;
}

#[test]
fn external_command_delegation_uses_the_resolved_primary_binding() {
    let source = include_str!("../../coordinator.rs").replace("\r\n", "\n");
    let delegation = source
        .split_once("pub(crate) fn start_external_subagent_delegation_turn(")
        .expect("external command delegation entry")
        .1
        .split_once("pub async fn start_dialog_turn_with_prepended_messages(")
        .expect("external command delegation boundary")
        .0;

    assert!(delegation.contains("Self::resolve_session_agent_for_turn("));
    assert!(delegation.contains("Some(&primary_runtime_agent_key)"));
    assert!(delegation.contains(".update_session_agent_binding("));
    assert!(!delegation.contains(".update_session_agent_type("));
    assert!(delegation
        .contains("let _primary_agent_generation_lease = primary_agent_generation_lease;"));
}

#[test]
fn external_primary_fixed_model_is_only_a_creation_default() {
    let fixed = ExternalSubagentModelBinding::Fixed {
        model_id: "provider/profile-model".to_string(),
        configuration_fingerprint: "fingerprint".to_string(),
    };

    let mut omitted = SessionConfig::default();
    apply_primary_agent_model_default(&mut omitted, Some(&fixed));
    assert_eq!(omitted.model_id.as_deref(), Some("provider/profile-model"));

    let mut defaulted = SessionConfig {
        tool_presentation_mode: Default::default(),
        model_id: Some("default".to_string()),
        ..SessionConfig::default()
    };
    apply_primary_agent_model_default(&mut defaulted, Some(&fixed));
    assert_eq!(
        defaulted.model_id.as_deref(),
        Some("provider/profile-model")
    );

    let mut legacy_auto = SessionConfig {
        tool_presentation_mode: Default::default(),
        model_id: Some("auto".to_string()),
        ..SessionConfig::default()
    };
    apply_primary_agent_model_default(&mut legacy_auto, Some(&fixed));
    assert_eq!(
        legacy_auto.model_id.as_deref(),
        Some("provider/profile-model")
    );

    let mut explicit = SessionConfig {
        tool_presentation_mode: Default::default(),
        model_id: Some("provider/user-model".to_string()),
        ..SessionConfig::default()
    };
    apply_primary_agent_model_default(&mut explicit, Some(&fixed));
    assert_eq!(explicit.model_id.as_deref(), Some("provider/user-model"));

    let mut inherited = SessionConfig::default();
    apply_primary_agent_model_default(
        &mut inherited,
        Some(&ExternalSubagentModelBinding::InheritParent),
    );
    assert_eq!(inherited.model_id, None);
}

#[tokio::test]
async fn retired_auto_model_input_is_canonicalized_to_primary() {
    assert_eq!(
        normalize_model_selection(" auto ")
            .await
            .expect("legacy selector should remain upgrade-compatible"),
        "primary"
    );
}

#[test]
fn model_pool_default_snapshot_and_subagent_inheritance_keep_intent() {
    use openbitfun_config_contracts::model_pool::AgentModelSelection;
    use openbitfun_core_types::model_pool::ModelSelection;
    let pool = ModelSelection::Pool {
        pool_id: "workers".into(),
    };
    let mut defaults = AgentModelSelections::default();
    defaults.mode = pool.clone();
    let mut config = SessionConfig::default();
    snapshot_normal_session_model(&mut config, &defaults).unwrap();
    assert_eq!(config.model_pool_id.as_deref(), Some("workers"));
    assert!(config.model_id.is_none());
    let target = super::super::resolve_subagent_model_target(
        None,
        &AgentModelSelection::Inherit,
        Some(pool.clone()),
    )
    .unwrap();
    assert_eq!(target, pool);
    super::super::apply_session_model_target(&mut config, target);
    assert!(
        config.model_pool_binding.is_none(),
        "a child must acquire its own binding"
    );
    let fixed = super::super::resolve_subagent_model_target(
        Some("a"),
        &AgentModelSelection::Pool {
            pool_id: "workers".into(),
        },
        Some(pool),
    )
    .unwrap();
    super::super::apply_session_model_target(&mut config, fixed);
    assert_eq!(config.model_id.as_deref(), Some("a"));
    assert!(config.model_pool_id.is_none());
}

#[test]
fn retired_auto_model_input_is_not_snapshotted_into_new_sessions() {
    let mut config = SessionConfig {
        tool_presentation_mode: Default::default(),
        model_id: Some("auto".to_string()),
        ..SessionConfig::default()
    };
    let defaults = AgentModelSelections {
        mode: openbitfun_core_types::model_pool::ModelSelection::Model {
            model_ref: "configured-default".into(),
        },
        ..AgentModelSelections::default()
    };

    snapshot_normal_session_model(&mut config, &defaults).unwrap();

    assert_eq!(config.model_id.as_deref(), Some("configured-default"));
}

#[test]
fn runtime_session_list_preserves_the_runtime_owned_model_selector() {
    let summary = runtime_session_summary(openbitfun_agent_runtime::session::SessionSummary {
        session_id: "session".to_string(),
        session_name: "Session".to_string(),
        agent_type: "Standard".to_string(),
        model_id: Some("fast".to_string()),
        reasoning_preset: Some("high".to_string()),
        last_user_dialog_agent_type: None,
        last_submitted_agent_type: None,
        created_by: None,
        kind: SessionKind::Standard,
        turn_count: 0,
        created_at: std::time::UNIX_EPOCH,
        last_activity_at: std::time::UNIX_EPOCH,
        state: openbitfun_agent_runtime::session_state::SessionState::Idle,
    });

    assert_eq!(summary.model_id.as_deref(), Some("fast"));
}

#[tokio::test]
async fn normal_sessions_keep_the_mode_default_snapshotted_at_creation() {
    let (coordinator, session_manager) = test_coordinator();
    let workspace_path = std::env::temp_dir().join(format!(
        "openbitfun-normal-session-model-snapshot-test-{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&workspace_path).expect("workspace dir should exist");
    crate::service::workspace::legacy_compat::register_local_fixture_blocking(&workspace_path);
    let workspace_path_string = workspace_path.to_string_lossy().into_owned();

    let first = TEST_AGENT_MODEL_DEFAULTS
        .scope(
            AgentModelSelections {
                mode: openbitfun_core_types::model_pool::ModelSelection::Model {
                    model_ref: "model-a".into(),
                },
                ..Default::default()
            },
            coordinator.create_session_with_workspace(
                None,
                "First".to_string(),
                "Standard".to_string(),
                SessionConfig {
                    tool_presentation_mode: Default::default(),
                    workspace_path: Some(workspace_path_string.clone()),
                    ..Default::default()
                },
                workspace_path_string.clone(),
            ),
        )
        .await
        .expect("first normal session should be created");

    let second = TEST_AGENT_MODEL_DEFAULTS
        .scope(
            AgentModelSelections {
                mode: openbitfun_core_types::model_pool::ModelSelection::Model {
                    model_ref: "model-b".into(),
                },
                ..Default::default()
            },
            coordinator.create_session_with_workspace(
                None,
                "Second".to_string(),
                "Standard".to_string(),
                SessionConfig {
                    tool_presentation_mode: Default::default(),
                    workspace_path: Some(workspace_path_string.clone()),
                    ..Default::default()
                },
                workspace_path_string.clone(),
            ),
        )
        .await
        .expect("second normal session should be created");

    assert_eq!(
        session_manager
            .get_session(&first.session_id)
            .and_then(|session| session.config.model_id.clone())
            .as_deref(),
        Some("model-a")
    );
    assert_eq!(
        session_manager
            .get_session(&second.session_id)
            .and_then(|session| session.config.model_id.clone())
            .as_deref(),
        Some("model-b")
    );

    let explicit = TEST_AGENT_MODEL_DEFAULTS
        .scope(
            AgentModelSelections {
                mode: openbitfun_core_types::model_pool::ModelSelection::Model {
                    model_ref: "model-c".into(),
                },
                ..Default::default()
            },
            coordinator.create_session_with_workspace(
                None,
                "Explicit".to_string(),
                "Standard".to_string(),
                SessionConfig {
                    tool_presentation_mode: Default::default(),
                    workspace_path: Some(workspace_path_string.clone()),
                    model_id: Some("explicit-model".to_string()),
                    ..Default::default()
                },
                workspace_path_string,
            ),
        )
        .await
        .expect("explicit-model normal session should be created");
    assert_eq!(explicit.config.model_id.as_deref(), Some("explicit-model"));

    let _ = std::fs::remove_dir_all(workspace_path);
}

fn subagent_request(parent_id: &str, fork: bool) -> SubagentExecutionRequest {
    SubagentExecutionRequest {
        task_description: "Inspect files".into(),
        requested_agent_id: None,
        context_mode: if fork {
            SubagentContextMode::Fork
        } else {
            SubagentContextMode::Fresh
        },
        target_session_id: None,
        subagent_type: if fork { None } else { Some("Explore".into()) },
        logical_subagent_type: None,
        continuation_policy: SessionContinuationPolicy::Reusable,
        model_binding_policy: SessionModelBindingPolicy::Mutable,
        workspace_path: None,
        model_id: None,
        inherit_parent_model: false,
        subagent_parent_info: SubagentParentInfo {
            session_id: parent_id.into(),
            dialog_turn_id: "turn".into(),
            tool_call_id: "task".into(),
        },
        context: HashMap::new(),
        permission_runtime_ceiling: PermissionRuntimeCeiling::default(),
        delegation_policy: DelegationPolicy::top_level().spawn_child(),
        external_generation_lease: None,
    }
}

#[tokio::test]
async fn subagent_model_uses_session_choice_only_when_both_default_roles_are_unset() {
    use crate::agentic::image_analysis::image_processing::ImageInputRequirement;

    let (coordinator, manager) = test_coordinator();
    let workspace = tempfile::tempdir().unwrap();
    let record =
        crate::service::workspace::legacy_compat::register_local_fixture(workspace.path(), None)
            .await;
    let parent = manager
        .create_session(
            "Parent".into(),
            "Standard".into(),
            SessionConfig {
                workspace_id: Some(record.id),
                workspace_path: Some(workspace.path().to_string_lossy().into_owned()),
                model_id: Some("chat".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let mut ai = AIConfig::default();
    ai.models = ["chat", "main", "worker"]
        .into_iter()
        .map(|id| AIModelConfig {
            id: id.into(),
            enabled: true,
            ..Default::default()
        })
        .collect();
    for (fast, primary, expected) in [
        (None, None, "chat"),
        (None, Some("main"), "main"),
        (Some("worker"), None, "worker"),
        (Some("worker"), Some("main"), "worker"),
    ] {
        ai.default_models.fast = fast.map(str::to_owned);
        ai.default_models.primary = primary.map(str::to_owned);
        TEST_MODEL_RESOLUTION_AI_CONFIG
            .scope(ai.clone(), async {
                TEST_AGENT_MODEL_DEFAULTS
                    .scope(AgentModelSelections::default(), async {
                        let request = coordinator
                            .resolve_hidden_subagent_execution_request(subagent_request(
                                &parent.session_id,
                                false,
                            ))
                            .await
                            .unwrap();
                        let child = manager
                            .create_transient_session_with_id_and_details(
                                None,
                                "Child".into(),
                                "Explore".into(),
                                request.session_config,
                                Some(format!("session-{}", parent.session_id)),
                                SessionKind::Subagent,
                            )
                            .await
                            .unwrap();
                        let (actual, _) = coordinator
                            .execution_engine
                            .resolve_model_id_for_turn(
                                &child,
                                0,
                                None,
                                None,
                                ImageInputRequirement::None,
                            )
                            .await
                            .unwrap();
                        assert_eq!(actual, expected);
                        if fast.is_none() && primary.is_none() {
                            let nested = coordinator
                                .resolve_hidden_subagent_execution_request(subagent_request(
                                    &child.session_id,
                                    false,
                                ))
                                .await
                                .unwrap();
                            assert_eq!(nested.session_config.model_id.as_deref(), Some("chat"));
                        }
                    })
                    .await;
            })
            .await;
    }
}

#[tokio::test]
async fn subagent_model_policy_is_unchanged_by_smart_routing_or_legacy_role_settings() {
    let (coordinator, manager) = test_coordinator();
    let workspace = tempfile::tempdir().unwrap();
    let record =
        crate::service::workspace::legacy_compat::register_local_fixture(workspace.path(), None)
            .await;
    let parent = manager
        .create_session(
            "Parent".into(),
            "Standard".into(),
            SessionConfig {
                model_id: Some("primary".into()),
                model_routing: Some("smart".into()),
                workspace_id: Some(record.id),
                workspace_path: Some(workspace.path().to_string_lossy().into_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    manager
        .replace_context_messages(
            &parent.session_id,
            vec![Message::user("Inspect the workspace".into())],
        )
        .await;
    let mut manual_config = parent.config.clone();
    manual_config.model_routing = Some("manual".into());
    let manual = manager
        .create_session("Manual".into(), "Standard".into(), manual_config)
        .await
        .unwrap();
    manager
        .replace_context_messages(
            &manual.session_id,
            vec![Message::user("Inspect the workspace".into())],
        )
        .await;
    let mut ai = AIConfig::default();
    // Previously saved smart-role values must not override existing defaults,
    // require an economy model, or change fresh/fork/nested delegation.
    ai.model_routing.subagent_model = "economy".into();
    TEST_MODEL_RESOLUTION_AI_CONFIG
        .scope(ai, async {
            for parent in [&parent, &manual] {
                TEST_AGENT_MODEL_DEFAULTS
                    .scope(AgentModelSelections::default(), async {
                        let fresh = coordinator
                            .resolve_hidden_subagent_execution_request(subagent_request(
                                &parent.session_id,
                                false,
                            ))
                            .await
                            .unwrap();
                        assert_eq!(fresh.session_config.model_id.as_deref(), Some("fast"));
                        let forked = coordinator
                            .resolve_hidden_subagent_execution_request(subagent_request(
                                &parent.session_id,
                                true,
                            ))
                            .await
                            .unwrap();
                        assert_eq!(forked.session_config.model_id.as_deref(), Some("primary"));
                        let mut nested_config = fresh.session_config;
                        nested_config.delegation_model_routing = Some("smart".into());
                        let nested_parent = manager
                            .create_transient_session_with_id_and_details(
                                None,
                                "Nested parent".into(),
                                "Explore".into(),
                                nested_config,
                                Some(format!("session-{}", parent.session_id)),
                                SessionKind::Subagent,
                            )
                            .await
                            .unwrap();
                        let nested = coordinator
                            .resolve_hidden_subagent_execution_request(subagent_request(
                                &nested_parent.session_id,
                                false,
                            ))
                            .await
                            .unwrap();
                        assert_eq!(nested.session_config.model_id.as_deref(), Some("fast"));
                    })
                    .await;
                let mut defaults = AgentModelSelections::default();
                defaults.subagents.builtin.insert(
                    "Explore".into(),
                    AgentModelSelection::Model {
                        model_ref: "primary".into(),
                    },
                );
                defaults.subagents.fork = AgentModelSelection::Model {
                    model_ref: "fast".into(),
                };
                TEST_AGENT_MODEL_DEFAULTS
                    .scope(defaults, async {
                        let configured =
                            ConversationCoordinator::resolve_fresh_subagent_model_target(
                                None,
                                false,
                                "Explore",
                                &parent.config,
                            )
                            .await
                            .unwrap();
                        assert_eq!(
                            configured,
                            ModelSelection::Model {
                                model_ref: "primary".into()
                            }
                        );
                        let explicit =
                            ConversationCoordinator::resolve_fresh_subagent_model_target(
                                Some("fast"),
                                false,
                                "Explore",
                                &parent.config,
                            )
                            .await
                            .unwrap();
                        assert_eq!(
                            explicit,
                            ModelSelection::Model {
                                model_ref: "fast".into()
                            }
                        );
                        let inherited =
                            ConversationCoordinator::resolve_fresh_subagent_model_target(
                                None,
                                true,
                                "Explore",
                                &parent.config,
                            )
                            .await
                            .unwrap();
                        assert_eq!(
                            inherited,
                            ModelSelection::Model {
                                model_ref: "primary".into()
                            }
                        );
                        let forked = coordinator
                            .resolve_hidden_subagent_execution_request(subagent_request(
                                &parent.session_id,
                                true,
                            ))
                            .await
                            .unwrap();
                        assert_eq!(forked.session_config.model_id.as_deref(), Some("fast"));
                    })
                    .await;
            }
        })
        .await;
}

#[tokio::test]
async fn fresh_subagent_request_can_explicitly_inherit_parent_model() {
    let parent = SessionConfig {
        model_id: Some("primary".into()),
        ..Default::default()
    };
    let target = ConversationCoordinator::resolve_fresh_subagent_model_target(
        None, true, "Explore", &parent,
    )
    .await
    .unwrap();
    assert_eq!(
        target,
        ModelSelection::Model {
            model_ref: "primary".into()
        }
    );
}

#[tokio::test]
async fn subagent_model_fallback_preserves_parent_pool_and_explicit_choices() {
    use crate::service::config::global::TEST_CONFIG_SERVICE;

    let root = tempfile::tempdir().unwrap();
    let service = pool_config(root.path()).await;
    let mut ai = service.get_effective_ai_config().await.unwrap();
    ai.default_models = Default::default();
    let parent = SessionConfig {
        model_pool_id: Some("pool".into()),
        model_binding_policy: SessionModelBindingPolicy::Pool,
        ..Default::default()
    };
    TEST_CONFIG_SERVICE
        .scope(service, async {
            TEST_MODEL_RESOLUTION_AI_CONFIG
                .scope(ai, async {
                    let resolve = |explicit| {
                        ConversationCoordinator::resolve_fresh_subagent_model_target(
                            explicit, false, "Explore", &parent,
                        )
                    };
                    assert_eq!(
                        resolve(None).await.unwrap(),
                        ModelSelection::Pool {
                            pool_id: "pool".into()
                        }
                    );
                    let fast = ModelSelection::Model {
                        model_ref: "fast".into(),
                    };
                    assert_eq!(resolve(Some("fast")).await.unwrap(), fast);
                    let mut unavailable = AIConfig::default();
                    unavailable.default_models.primary = Some("disabled".into());
                    assert_eq!(
                        TEST_MODEL_RESOLUTION_AI_CONFIG
                            .scope(unavailable, resolve(None))
                            .await
                            .unwrap(),
                        fast
                    );
                    let mut defaults = AgentModelSelections::default();
                    defaults
                        .subagents
                        .builtin
                        .insert("Explore".into(), defaults.subagents.default.clone());
                    assert_eq!(
                        TEST_AGENT_MODEL_DEFAULTS
                            .scope(defaults, resolve(None))
                            .await
                            .unwrap(),
                        fast
                    );
                })
                .await;
        })
        .await;
}

#[test]
fn approved_external_inherit_resolves_parent_once_to_a_concrete_runtime_fingerprint() {
    let model = AIModelConfig {
        id: "model-primary".to_string(),
        name: "Provider".to_string(),
        provider: "provider".to_string(),
        model_name: "model-name".to_string(),
        enabled: true,
        ..AIModelConfig::default()
    };
    let mut config = AIConfig {
        models: vec![model.clone()],
        ..AIConfig::default()
    };
    config.default_models.primary = Some(model.id.clone());

    let resolved = super::super::resolve_approved_immutable_model_binding(
        &ExternalSubagentModelBinding::InheritParent,
        Some("primary"),
        &config,
    )
    .expect("inherit should materialize the current parent selection");
    assert_eq!(resolved.0, "model-primary");
    assert_eq!(resolved.1, model_runtime_binding_fingerprint(&model));

    config.models[0].enabled = false;
    assert!(super::super::resolve_approved_immutable_model_binding(
        &ExternalSubagentModelBinding::InheritParent,
        Some("primary"),
        &config,
    )
    .is_err());
}

#[test]
fn approved_external_fixed_binding_rejects_changed_runtime_configuration() {
    let mut model = AIModelConfig {
        id: "model-review".to_string(),
        name: "Provider".to_string(),
        provider: "provider".to_string(),
        model_name: "model-name".to_string(),
        enabled: true,
        ..AIModelConfig::default()
    };
    let fingerprint = model_runtime_binding_fingerprint(&model);
    let binding = ExternalSubagentModelBinding::Fixed {
        model_id: model.id.clone(),
        configuration_fingerprint: fingerprint.clone(),
    };
    let mut config = AIConfig {
        models: vec![model.clone()],
        ..AIConfig::default()
    };

    assert_eq!(
        super::super::resolve_approved_immutable_model_binding(&binding, None, &config).unwrap(),
        ("model-review".to_string(), fingerprint)
    );

    model.base_url = "https://changed.example/v1".to_string();
    config.models[0] = model;
    assert!(
        super::super::resolve_approved_immutable_model_binding(&binding, None, &config).is_err()
    );
}

#[test]
fn subagent_model_resolution_prioritizes_explicit_fixed_and_inherited_values() {
    assert_eq!(
        resolve_subagent_model_selection(
            Some("explicit-model"),
            &SubagentModelSelection::fixed("configured-model"),
            Some("parent-model"),
        )
        .expect("explicit model should win"),
        "explicit-model"
    );
    assert_eq!(
        resolve_subagent_model_selection(
            None,
            &SubagentModelSelection::fixed("configured-model"),
            Some("parent-model"),
        )
        .expect("configured model should win"),
        "configured-model"
    );
    assert_eq!(
        resolve_subagent_model_selection(None, &SubagentModelSelection::Inherit, Some("primary"),)
            .expect("inherit should preserve the parent selector"),
        "primary"
    );
    assert!(
        resolve_subagent_model_selection(None, &SubagentModelSelection::Inherit, None,).is_err()
    );
}

#[test]
fn new_session_follows_last_used_model_or_falls_back_to_primary() {
    use openbitfun_config_contracts::LastSessionModelSelection;
    let stale_legacy_defaults = AgentModelSelections {
        mode: ModelSelection::Model {
            model_ref: "stale-legacy-mode-model".into(),
        },
        ..Default::default()
    };

    // Without a last-used selection, production creation ignores stale legacy non-pool
    // `mode` overrides and defaults directly to the workspace device's `"primary"` model.
    let mut primary_fallback = SessionConfig::default();
    super::super::snapshot_normal_session_model_with_last(
        &mut primary_fallback,
        &stale_legacy_defaults,
        None,
        true,
    )
    .unwrap();
    assert_eq!(primary_fallback.model_id.as_deref(), Some("primary"));
    assert_eq!(primary_fallback.model_pool_id, None);

    // With a last-used selection (including cross-device `fleet:` ref, reasoning & context),
    // the new session inherits all three cleanly.
    let last_used = LastSessionModelSelection {
        model_id: Some("fleet:peer-b/claude-sonnet".into()),
        model_pool_id: None,
        reasoning_preset: Some("high".into()),
        context_window_override: Some(300_000),
    };
    let mut followed = SessionConfig::default();
    super::super::snapshot_normal_session_model_with_last(
        &mut followed,
        &stale_legacy_defaults,
        Some(&last_used),
        true,
    )
    .unwrap();
    assert_eq!(
        followed.model_id.as_deref(),
        Some("fleet:peer-b/claude-sonnet")
    );
    assert_eq!(followed.reasoning_preset.as_deref(), Some("high"));
    assert_eq!(followed.context_window_override, Some(300_000));

    // An explicit caller model always beats last-used.
    let mut explicit = SessionConfig {
        model_id: Some("explicit-model".into()),
        ..Default::default()
    };
    super::super::snapshot_normal_session_model_with_last(
        &mut explicit,
        &stale_legacy_defaults,
        Some(&last_used),
        true,
    )
    .unwrap();
    assert_eq!(explicit.model_id.as_deref(), Some("explicit-model"));
    assert_eq!(explicit.reasoning_preset, None);
    assert_eq!(explicit.context_window_override, None);

    // A last-used model pool is inherited as a pool selection.
    let last_pool = LastSessionModelSelection {
        model_id: None,
        model_pool_id: Some("pool-a".into()),
        reasoning_preset: None,
        context_window_override: Some(256_000),
    };
    let mut followed_pool = SessionConfig::default();
    super::super::snapshot_normal_session_model_with_last(
        &mut followed_pool,
        &stale_legacy_defaults,
        Some(&last_pool),
        true,
    )
    .unwrap();
    assert_eq!(followed_pool.model_pool_id.as_deref(), Some("pool-a"));
    assert_eq!(followed_pool.model_id, None);
    assert_eq!(followed_pool.context_window_override, Some(256_000));
}

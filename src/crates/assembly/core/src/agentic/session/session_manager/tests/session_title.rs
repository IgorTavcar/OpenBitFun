use super::super::SessionManager;
use super::support::{test_manager, TestWorkspace};
use crate::agentic::core::SessionConfig;
use crate::agentic::persistence::PersistenceManager;
use crate::util::errors::OpenBitFunError;
use std::sync::Arc;

#[tokio::test]
async fn background_title_update_cannot_recreate_storage_during_deletion() {
    let workspace = TestWorkspace::new();
    let persistence_manager =
        Arc::new(PersistenceManager::new(workspace.path_manager()).expect("persistence manager"));
    let sessions_dir = persistence_manager
        .path_manager()
        .project_sessions_dir(workspace.path());
    let manager = Arc::new(test_manager(persistence_manager.clone()));
    let session = manager
        .create_session(
            "Original".to_string(),
            "Standard".to_string(),
            SessionConfig {
                tool_presentation_mode: Default::default(),
                workspace_path: Some(workspace.path().to_string_lossy().to_string()),
                ..Default::default()
            },
        )
        .await
        .expect("session should create");
    let session_id = session.session_id.clone();
    let deletion_guard = manager
        .acquire_session_mutation(&session_id)
        .await
        .expect("deletion mutation guard");

    let title_manager = manager.clone();
    let title_session_id = session_id.clone();
    let title_update = tokio::spawn(async move {
        title_manager
            .update_session_title_if_current(&title_session_id, "Original", "Generated title")
            .await
    });
    tokio::task::yield_now().await;
    assert!(
        !title_update.is_finished(),
        "title persistence must wait for the deletion mutation boundary"
    );

    persistence_manager
        .delete_session(&sessions_dir, &session_id)
        .await
        .expect("persistence deletion");
    manager.evict_loaded_session_for_test(&session_id);
    manager.session_storage_path_index.remove(&session_id);
    drop(deletion_guard);

    let error = title_update
        .await
        .expect("title task should not panic")
        .expect_err("deleted session title update must fail");
    assert!(error.to_string().contains("not found"));
    assert!(!sessions_dir.join(&session_id).exists());
}

#[tokio::test]
async fn manual_title_equal_to_default_blocks_delayed_generation_after_restore() {
    let workspace = TestWorkspace::new();
    let persistence_manager = Arc::new(PersistenceManager::new(workspace.path_manager()).unwrap());
    let manager = test_manager(persistence_manager);
    let session = manager
        .create_session(
            "New Session".into(),
            "Claw".into(),
            SessionConfig {
                tool_presentation_mode: Default::default(),
                workspace_path: Some(workspace.path().to_string_lossy().into_owned()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    manager
        .update_session_title(&session.session_id, "New Session")
        .await
        .unwrap();
    assert!(!manager
        .update_session_title_if_current(&session.session_id, "New Session", "Generated topic")
        .await
        .unwrap());
    manager.evict_loaded_session_for_test(&session.session_id);
    let restored = manager
        .restore_session(workspace.path(), &session.session_id)
        .await
        .unwrap();
    assert_eq!(restored.session_name, "New Session");
    assert!(!manager
        .update_session_title_if_current(&session.session_id, "New Session", "Another topic")
        .await
        .unwrap());
}

#[tokio::test]
async fn failed_title_persistence_does_not_publish_the_new_name_in_memory() {
    let workspace = TestWorkspace::new();
    let persistence_manager =
        Arc::new(PersistenceManager::new(workspace.path_manager()).expect("persistence manager"));
    let manager = test_manager(persistence_manager.clone());
    let session = manager
        .create_session(
            "Original".to_string(),
            "Standard".to_string(),
            SessionConfig {
                tool_presentation_mode: Default::default(),
                workspace_path: Some(workspace.path().to_string_lossy().to_string()),
                ..Default::default()
            },
        )
        .await
        .expect("session should create");

    persistence_manager.fail_next_session_metadata_write_for_test(&session.session_id);

    manager
        .update_session_title(&session.session_id, "Not persisted")
        .await
        .expect_err("failed metadata persistence must reject the title update");

    let loaded = manager
        .get_session(&session.session_id)
        .expect("session must remain loaded");
    assert_eq!(loaded.session_name, "Original");
}

#[tokio::test]
async fn session_title_update_does_not_rewrite_the_runtime_state_file() {
    let workspace = TestWorkspace::new();
    let persistence_manager =
        Arc::new(PersistenceManager::new(workspace.path_manager()).expect("persistence manager"));
    let manager = test_manager(persistence_manager.clone());
    let session = manager
        .create_session(
            "Original".to_string(),
            "Standard".to_string(),
            SessionConfig {
                tool_presentation_mode: Default::default(),
                workspace_path: Some(workspace.path().to_string_lossy().into_owned()),
                ..Default::default()
            },
        )
        .await
        .expect("session should create");
    persistence_manager.fail_next_session_state_write_for_test(&session.session_id);

    manager
        .update_session_title(&session.session_id, "Renamed")
        .await
        .expect("title update must not rewrite runtime state");
    manager.evict_loaded_session_for_test(&session.session_id);

    let restored = manager
        .restore_session(workspace.path(), &session.session_id)
        .await
        .expect("metadata-only title update should remain restorable");
    assert_eq!(restored.session_name, "Renamed");
}

#[tokio::test]
async fn failed_title_index_update_rolls_back_persisted_metadata() {
    let workspace = TestWorkspace::new();
    let persistence_manager =
        Arc::new(PersistenceManager::new(workspace.path_manager()).expect("persistence manager"));
    let manager = test_manager(persistence_manager.clone());
    let session = manager
        .create_session(
            "Original".to_string(),
            "Standard".to_string(),
            SessionConfig {
                tool_presentation_mode: Default::default(),
                workspace_path: Some(workspace.path().to_string_lossy().into_owned()),
                ..Default::default()
            },
        )
        .await
        .expect("session should create");
    let sessions_dir = persistence_manager
        .path_manager()
        .project_sessions_dir(workspace.path());
    let index_path = sessions_dir.join("index.json");
    std::fs::remove_file(&index_path).expect("replace index file");
    std::fs::create_dir(&index_path).expect("create invalid index directory");

    manager
        .update_session_title(&session.session_id, "Renamed")
        .await
        .expect_err("index failure must reject the title update");

    assert_eq!(
        manager
            .get_session(&session.session_id)
            .expect("session remains loaded")
            .session_name,
        "Original"
    );
    let metadata = persistence_manager
        .load_session_metadata(&sessions_dir, &session.session_id)
        .await
        .expect("metadata should remain readable")
        .expect("metadata should exist");
    assert_eq!(metadata.session_name, "Original");
}

#[tokio::test]
async fn failed_title_rollback_reports_an_unknown_outcome() {
    let workspace = TestWorkspace::new();
    let persistence_manager =
        Arc::new(PersistenceManager::new(workspace.path_manager()).expect("persistence manager"));
    let manager = test_manager(persistence_manager.clone());
    let session = manager
        .create_session(
            "Original".to_string(),
            "Standard".to_string(),
            SessionConfig {
                tool_presentation_mode: Default::default(),
                workspace_path: Some(workspace.path().to_string_lossy().into_owned()),
                ..Default::default()
            },
        )
        .await
        .expect("session should create");
    let sessions_dir = persistence_manager
        .path_manager()
        .project_sessions_dir(workspace.path());
    let index_path = sessions_dir.join("index.json");
    std::fs::remove_file(&index_path).expect("replace index file");
    std::fs::create_dir(&index_path).expect("create invalid index directory");
    persistence_manager.fail_next_session_metadata_rollback_for_test(&session.session_id);

    let error = manager
        .update_session_title(&session.session_id, "Renamed")
        .await
        .expect_err("failed rollback must not report a definite failure");

    assert!(matches!(error, OpenBitFunError::OutcomeUnknown(_)));
    let metadata = persistence_manager
        .load_session_metadata(&sessions_dir, &session.session_id)
        .await
        .expect("metadata should remain readable")
        .expect("metadata should exist");
    assert_eq!(metadata.session_name, "Renamed");
}

#[test]
fn fallback_session_title_uses_sentence_break_when_available() {
    let title = SessionManager::fallback_session_title(
        "Fix the flaky integration test. Add logging for retries.",
        20,
    );

    assert_eq!(title, "Fix the flaky...");
}

#[test]
fn fallback_session_title_appends_ellipsis_when_truncated_without_sentence_break() {
    let title =
        SessionManager::fallback_session_title("Implement session title generation fallback", 12);

    assert_eq!(title, "Implement...");
}

#[test]
fn fallback_session_title_uses_default_for_blank_input() {
    let title = SessionManager::fallback_session_title("   ", 20);

    assert_eq!(title, "New Session");
}

#[test]
fn fallback_session_title_ignores_leading_paper_urls() {
    for (url, question) in [
        (
            "https://proceedings.mlr.press/v119/guu20a.html",
            "帮我去调研近几个月这个方向的科研工作，并且把相关的工作做成图谱",
        ),
        (
            "https://arxiv.org/abs/2506.00054",
            "调研这个方向的文章，并形成一个文献架构图，画在白板上",
        ),
    ] {
        assert_eq!(
            SessionManager::fallback_session_title(&format!("{url}\n{question}"), 20),
            SessionManager::fallback_session_title(question, 20),
        );
    }
}

#[test]
fn fallback_session_title_does_not_use_an_url_without_a_question() {
    for input in [
        "https://arxiv.org/abs/2506.00054",
        "<https://proceedings.mlr.press/v119/guu20a.html>",
        "www.example.org/paper",
    ] {
        assert_eq!(
            SessionManager::fallback_session_title(input, 20),
            "New Session"
        );
    }
}

#[test]
fn fallback_session_title_preserves_markdown_link_labels() {
    assert_eq!(
        SessionManager::fallback_session_title(
            "[REALM 论文](https://proceedings.mlr.press/v119/guu20a.html) 的研究进展",
            40
        ),
        "REALM 论文 的研究进展",
    );
}

#[tokio::test]
async fn title_model_failover_uses_the_session_binding_and_does_not_repeat_models() {
    use crate::agentic::session::TEST_MODEL_RESOLUTION_AI_CONFIG;
    use crate::infrastructure::{ai::AIClientFactory, PathManager};
    use crate::service::config::{
        global::TEST_CONFIG_SERVICE, types::model_runtime_binding_fingerprint, AIConfig,
        AIModelConfig, ConfigManagerSettings, ConfigService, TaskModelSelection,
    };
    use serde_json::{json, Value};
    use std::{sync::Mutex, time::Duration};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    for case in [
        "aux_error",
        "aux_empty",
        "aux_success",
        "aux_missing",
        "same_model",
        "inherit",
        "both_error",
        "admitted",
        "stale_binding",
    ] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!(
            "http://{}/v1/chat/completions",
            listener.local_addr().unwrap()
        );
        let requests = Arc::new(Mutex::new(Vec::<String>::new()));
        let captured = requests.clone();
        let server = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut raw = Vec::new();
                let mut buf = [0; 4096];
                let request: Value = loop {
                    let count = stream.read(&mut buf).await.unwrap();
                    if count == 0 {
                        return;
                    }
                    raw.extend_from_slice(&buf[..count]);
                    if let Some(end) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        let header = String::from_utf8_lossy(&raw[..end]);
                        let length: usize = header
                            .lines()
                            .find_map(|s| {
                                s.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .map(|n| n.trim().parse().unwrap())
                            })
                            .unwrap();
                        if raw.len() >= end + 4 + length {
                            break serde_json::from_slice(&raw[end + 4..end + 4 + length]).unwrap();
                        }
                    }
                };
                let model = request["model"].as_str().unwrap();
                captured.lock().unwrap().push(model.to_string());
                let fails = if model == "aux" {
                    case != "aux_success" && case != "aux_empty"
                } else {
                    matches!(case, "same_model" | "inherit" | "both_error")
                };
                let (status, content_type, body) = if fails {
                    (
                        "502 Bad Gateway",
                        "application/json",
                        r#"{"error":{"message":"fixture unavailable"}}"#.to_string(),
                    )
                } else {
                    let text = if case == "aux_empty" && model == "aux" {
                        ""
                    } else {
                        "研究进展与论文图谱"
                    };
                    let chunk = json!({"id":"title","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":text},"finish_reason":null}]});
                    let done = json!({"id":"title","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]});
                    (
                        "200 OK",
                        "text/event-stream",
                        format!("data: {chunk}\n\ndata: {done}\n\ndata: [DONE]\n\n"),
                    )
                };
                let response = format!("HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                stream.write_all(response.as_bytes()).await.unwrap();
            }
        });
        let workspace = TestWorkspace::new();
        let persistence = Arc::new(PersistenceManager::new(workspace.path_manager()).unwrap());
        let manager = test_manager(persistence);
        let service = Arc::new(
            ConfigService::with_settings(ConfigManagerSettings {
                path_manager: Some(Arc::new(PathManager::with_user_root_for_tests(
                    workspace.path().join("title-config"),
                ))),
                auto_save: false,
                backup_count: 0,
            })
            .await
            .unwrap(),
        );
        let mut ai = AIConfig::default();
        ai.models = ["aux", "selected", "admitted", "global-primary"]
            .into_iter()
            .map(|id| AIModelConfig {
                id: id.into(),
                name: id.into(),
                model_name: id.into(),
                provider: "openai".into(),
                base_url: endpoint.clone(),
                request_url: Some(endpoint.clone()),
                api_key: "fixture-key".into(),
                enabled: true,
                ..Default::default()
            })
            .collect();
        ai.default_models.primary = Some("global-primary".into());
        ai.task_models.session_title = TaskModelSelection::Fixed {
            model_id: "aux".into(),
        };
        service.set_config("ai", ai.clone()).await.unwrap();
        ai = service.get_effective_ai_config().await.unwrap();
        ai.task_models.session_title = match case {
            "same_model" => TaskModelSelection::Fixed {
                model_id: "selected".into(),
            },
            "inherit" => TaskModelSelection::Inherit,
            "aux_missing" => TaskModelSelection::Fixed {
                model_id: "missing".into(),
            },
            _ => ai.task_models.session_title.clone(),
        };
        let fingerprint = if case == "stale_binding" {
            "stale".to_string()
        } else {
            model_runtime_binding_fingerprint(
                ai.models.iter().find(|m| m.id == "admitted").unwrap(),
            )
        };
        let admitted = matches!(case, "admitted" | "stale_binding")
            .then_some(("admitted", fingerprint.as_str()));
        let factory = AIClientFactory::new_for_test(service.clone());
        TEST_CONFIG_SERVICE
            .scope(
                service,
                TEST_MODEL_RESOLUTION_AI_CONFIG.scope(ai, async {
                    let session = manager
                        .create_session(
                            "Original".into(),
                            "Standard".into(),
                            SessionConfig {
                                workspace_path: Some(
                                    workspace.path().to_string_lossy().into_owned(),
                                ),
                                model_id: Some("selected".into()),
                                ..Default::default()
                            },
                        )
                        .await
                        .unwrap();
                    let before = serde_json::to_value(&session.config).unwrap();
                    let result = tokio::time::timeout(
                        Duration::from_secs(5),
                        manager.try_generate_session_title_with_factory(
                            &session.session_id,
                            "调研论文并绘制图谱",
                            20,
                            admitted,
                            &factory,
                        ),
                    )
                    .await
                    .expect("one failing auxiliary attempt must promptly try the session model");
                    let expected: &[&str] = match case {
                        "aux_success" => &["aux"],
                        "aux_missing" | "same_model" | "inherit" => &["selected"],
                        "admitted" => &["aux", "admitted"],
                        "stale_binding" => &["aux"],
                        _ => &["aux", "selected"],
                    };
                    assert_eq!(*requests.lock().unwrap(), expected, "{case}");
                    if matches!(
                        case,
                        "same_model" | "inherit" | "both_error" | "stale_binding"
                    ) {
                        assert!(result.is_err(), "{case}");
                    } else {
                        assert_eq!(
                            result.unwrap().as_deref(),
                            Some("研究进展与论文图谱"),
                            "{case}"
                        );
                    }
                    assert_eq!(
                        serde_json::to_value(
                            &manager.get_session(&session.session_id).unwrap().config
                        )
                        .unwrap(),
                        before,
                        "{case}"
                    );
                }),
            )
            .await;
        server.abort();
    }
}

use super::*;
use crate::client::execution::tests::Journal;
use openbitfun_core::agentic::{
    coordination::{set_global_scheduler, ConversationCoordinator},
    events::{EventQueue, EventRouter},
    execution::model_requests::ProductModelRequests,
    persistence::PersistenceManager,
    session::{SessionContextStore, SessionManager},
    system::assemble_agentic_system,
    tools::{registry::ToolRegistry, ToolPipeline, ToolStateManager},
};
use openbitfun_core::runtime_ownership::CoreRuntimeOwnership;
use openbitfun_core::service::{
    config::ConfigManagerSettings, token_usage::TokenUsageService, workspace,
};

#[tokio::test]
async fn binding_requires_local_http_and_active_turn() {
    let bridge = Bridge::default();
    let config: AcpClientConfig = serde_json::from_value(json!({"command":"test"})).unwrap();
    let mut client = AcpClientConnection::new("a".into(), "a".into(), config);
    assert!(!client.supports_delegation(false));
    client.remote = true;
    assert!(!client.supports_delegation(true));
    client.remote = false;
    client.config.readonly = true;
    assert!(!client.supports_delegation(true));
    client.config.readonly = false;
    assert!(client.supports_delegation(true));
    let binding = bridge.bind().await.unwrap();
    assert!(bridge.sessions.contains_key(&binding.key));
    let request = |headers| {
        handle(
            State(bridge.sessions.clone()),
            headers,
            Json(json!({
                "jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"ListAvailableAgents"}
            })),
        )
    };
    let mut headers = HeaderMap::new();
    assert_eq!(
        request(headers.clone()).await.status(),
        StatusCode::FORBIDDEN
    );
    headers.insert(HEADER, binding.key.parse().unwrap());
    let body = axum::body::to_bytes(request(headers.clone()).await.into_body(), 4096)
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["result"]["isError"],
        true
    );
    headers.insert("origin", "https://example.org".parse().unwrap());
    assert_eq!(
        request(headers.clone()).await.status(),
        StatusCode::FORBIDDEN
    );
    headers.remove("origin");
    drop(binding);
    assert_eq!(request(headers).await.status(), StatusCode::FORBIDDEN);
    assert!(bridge.sessions.is_empty());
}

#[test]
fn builtin_agents_discover_peers_without_model_or_delegation_settings() {
    use crate::client::builtin_clients::default_config_for_builtin_client;
    let mut configs = HashMap::new();
    configs.insert(
        "claude-code".into(),
        default_config_for_builtin_client("claude-code").unwrap(),
    );
    assert!(!has_targets(&configs, "claude-code"));
    configs.insert(
        "codex".into(),
        default_config_for_builtin_client("codex").unwrap(),
    );
    for (caller, target) in [("claude-code", "codex"), ("codex", "claude-code")] {
        assert!(configs[caller].env.is_empty());
        assert!(has_targets(&configs, caller));
        assert!(authorized(&configs, &[caller.into()], target).is_some());
        assert!(authorized(&configs, &[caller.into(), target.into()], caller).is_none());
    }
    configs.get_mut("codex").unwrap().subagent.delegate_to = Some(vec![]);
    assert!(!has_targets(&configs, "codex"));
    assert!(has_targets(&configs, "claude-code"));
}

#[test]
fn automatic_delegation_filters_disabled_and_incompatible_peers() {
    let mut configs: HashMap<String, AcpClientConfig> = serde_json::from_value(json!({
        "a":{"command":"a"},
        "off":{"command":"b","enabled":false},
        "private":{"command":"c","subagent":{"enabled":false}},
        "unsafe":{"command":"d","permissionMode":"allow_once"}
    }))
    .unwrap();
    for caller in ["a", "off", "private", "missing"] {
        assert!(!has_targets(&configs, caller));
    }
    configs.insert(
        "b".into(),
        serde_json::from_value(json!({"command":"b"})).unwrap(),
    );
    assert!(has_targets(&configs, "a"));
    configs.get_mut("a").unwrap().readonly = true;
    assert!(!has_targets(&configs, "a"));
    configs.get_mut("a").unwrap().readonly = false;
    configs.get_mut("a").unwrap().permission_mode = AcpClientPermissionMode::RejectOnce;
    assert!(!has_targets(&configs, "a"));
    configs.get_mut("b").unwrap().permission_mode = AcpClientPermissionMode::RejectOnce;
    assert!(has_targets(&configs, "a"));
}

#[test]
fn caller_and_target_authorization_are_independent() {
    let mut configs: HashMap<String, AcpClientConfig> = serde_json::from_value(json!({
        "parent":{"command":"p","subagent":{"enabled":false,"delegateTo":["worker","disabled","unsafe","parent"]}},
        "worker":{"command":"w"},
        "other":{"command":"o"},
        "disabled":{"command":"d","subagent":{"enabled":false}},
        "unsafe":{"command":"x","permissionMode":"allow_once"}
    })).unwrap();
    let chain = vec!["parent".into()];
    assert!(authorized(&configs, &chain, "worker").is_some());
    for id in ["other", "disabled", "parent", "unsafe", "missing"] {
        assert!(authorized(&configs, &chain, id).is_none());
    }
    assert!(authorized(&configs, &["worker".into(), "parent".into()], "worker").is_none());
    configs.get_mut("parent").unwrap().permission_mode = AcpClientPermissionMode::RejectOnce;
    assert!(authorized(&configs, &chain, "worker").is_none());
    configs.get_mut("worker").unwrap().permission_mode = AcpClientPermissionMode::RejectOnce;
    assert!(authorized(&configs, &chain, "worker").is_some());
    let input = json!({"turn_ref":"t","agent_id":"a","agent_type":"acp:worker","prompt":"do it","workspace_path":"/"});
    assert!(serde_json::from_value::<Spawn>(input).is_err());
}

// Providers can prepend progress updates or append gateway notices.
fn verification_word(answer: &str) -> Option<&str> {
    answer
        .lines()
        .map(|line| line.trim().trim_matches('`'))
        .find(|line| line.len() >= 8 && line.bytes().all(|b| b.is_ascii_lowercase()))
}

#[test]
fn verification_ignores_progress_and_gateway_notices() {
    assert_eq!(
        verification_word("Starting work.\n\nqorvelnist\n\n> **Warning:** check gateway billing"),
        Some("qorvelnist")
    );
    assert_eq!(verification_word("No word, just a notification"), None);
}

// Run separately: the production scheduler and workspace registrations are process-global.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "starts explicitly selected ACP programs and uses their configured models"]
async fn live_acp_delegation() -> OpenBitFunResult<()> {
    let adapter = |name: &str| {
        if Path::new(name).is_absolute() {
            json!({"command":name})
        } else {
            let preset = crate::client::builtin_clients::default_config_for_builtin_client(name)
                .expect("provide a built-in ACP client ID or an absolute adapter path");
            json!(preset)
        }
    };
    let parent = adapter(&std::env::var("OBF_TEST_ACP_PARENT").expect("set parent adapter"));
    let child = adapter(&std::env::var("OBF_TEST_ACP_CHILD").expect("set child adapter"));
    let root = tempfile::tempdir()?;
    let user = root.path().join("user");
    let workspace_dir = root.path().join("empty");
    tokio::fs::create_dir(&workspace_dir).await?;
    let ws = Arc::new(workspace::WorkspaceService::new_isolated_for_tests(user.clone()).await);
    workspace::set_global_workspace_service(ws.clone());
    ws.register_local_workspace_record(workspace_dir.clone())
        .await?;
    let paths = Arc::new(PathManager::with_user_root_for_tests(user));
    let config = ConfigService::with_settings(ConfigManagerSettings {
        path_manager: Some(paths.clone()),
        ..Default::default()
    })
    .await?;
    let leaf = std::env::var("OBF_TEST_ACP_LEAF").ok();
    let natural = std::env::var("OBF_TEST_ACP_NATURAL").ok();
    let worker = if natural.is_some() { "codex" } else { "worker" };
    let mut clients = json!({"parent":parent,(worker):child});
    clients[worker]["permissionMode"] = json!("reject_once");
    if let Some(path) = &leaf {
        clients["leaf"] = adapter(path);
        clients["leaf"]["permissionMode"] = json!("reject_once");
    }
    config
        .set_config(CONFIG_PATH, json!({"acpClients":clients}))
        .await?;
    let service = AcpClientService::new(Arc::new(config), paths.clone())?;
    service
        .configure_execution_journal(Arc::new(Journal::default()))
        .map_err(OpenBitFunError::service)?;
    let sessions = Arc::new(SessionManager::new(
        Arc::new(SessionContextStore::new()),
        Arc::new(PersistenceManager::new(paths.clone())?),
        Default::default(),
    ));
    let events = Arc::new(EventQueue::new(Default::default()));
    let pipeline = Arc::new(ToolPipeline::new(
        Arc::new(RwLock::new(ToolRegistry::new())),
        Arc::new(ToolStateManager::new(events.clone())),
        None,
    ));
    let system = assemble_agentic_system(
        sessions,
        pipeline,
        events,
        Arc::new(EventRouter::new()),
        Arc::new(CoreRuntimeOwnership::embedded(&paths, "test")),
        Arc::new(ProductModelRequests),
        Arc::new(TokenUsageService::new(paths).await?),
    )
    .await;
    ConversationCoordinator::set_global(system.coordinator.clone());
    set_global_scheduler(system.scheduler.clone());

    let task =
        "Invent a random 10-letter lowercase word and return only that word. Do not use tools.";
    let delegate = |target: &str, id: &str, task: &str| {
        format!(
            "Use only the three openbitfun MCP tools. First call ListAvailableAgents. \
             Then call AgentSpawn with agent_type acp:{target}, agent_id {id} and prompt <task>{task}</task>. \
             Call AgentWait on the returned bg_task_id. Copy turn_ref exactly from the list. \
             If still pending wait again. Output only the worker word. No other tools."
        )
    };
    let task = if leaf.is_some() {
        delegate("leaf", "inner", task)
    } else {
        task.to_owned()
    };
    let prompt = natural
        .clone()
        .unwrap_or_else(|| delegate("worker", "verify", &task));
    let response = if std::env::var_os("OBF_TEST_ACP_NATIVE_TOOL").is_some() {
        assert!(leaf.is_none(), "a native parent already adds one level");
        use openbitfun_core::agentic::{tools::framework::ToolUseContext, WorkspaceBinding};
        let mut ctx = ToolUseContext::for_direct_execution(
            Some(WorkspaceBinding::new(None, workspace_dir.clone())),
            None,
            None,
            None,
        );
        ctx.session_id = Some("native-parent".into());
        ctx.dialog_turn_id = Some("native-turn".into());
        ctx.tool_call_id = Some("native-tool".into());
        service
            .run_delegating_tool(&ctx, "parent", prompt, Some(180))
            .await?
    } else {
        service
            .admit_dialog_turn(
                "parent-session",
                "turn",
                "parent",
                &prompt,
                &prompt,
                None,
                None,
            )
            .await
            .map_err(OpenBitFunError::service)?;
        let mut response = String::new();
        let steer = std::env::var_os("OBF_TEST_ACP_STEER").is_some();
        let (spawned, mut ready) = tokio::sync::watch::channel(false);
        let marker = Uuid::new_v4().simple().to_string()[..10].to_owned();
        let prompt_stream = service.prompt_agent_stream(
            "parent",
            prompt,
            Some(workspace_dir.display().to_string()),
            None,
            "parent-session".into(),
            Some("turn"),
            None,
            Some(180),
            |event| {
                match event {
                    AcpClientStreamEvent::AgentText(text) => response.push_str(&text),
                    AcpClientStreamEvent::ToolEvent(tool) => {
                        let name = tool.wire_tool_name();
                        if name == "AgentSpawn" {
                            spawned.send_replace(true);
                        }
                        eprintln!("ACP tool: {}", name)
                    }
                    _ => {}
                }
                Ok(())
            },
        );
        let result = if steer {
            use openbitfun_core::service::config::types::ChatInputSendDuringTurn;
            let (result, ()) = tokio::join!(prompt_stream, async {
                tokio::time::timeout(Duration::from_secs(90), ready.changed())
                    .await
                    .unwrap()
                    .unwrap();
                let text = format!("请继续完成刚才的委派任务，最终回复末尾加上校验码 {marker}");
                let (turn, event) = service
                    .steer_if_running(
                        "parent-session",
                        "parent",
                        "followup",
                        &text,
                        None,
                        Some(ChatInputSendDuringTurn::Immediate),
                        false,
                    )
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(turn, "turn");
                assert!(event.is_some());
            });
            assert!(
                response.contains(&marker),
                "live steering marker was not returned"
            );
            eprintln!("Verified steering during delegation on the original turn");
            result
        } else {
            prompt_stream.await
        };
        service.release_openbitfun_session("parent-session").await;
        result?;
        response
    };
    let outcomes = service.delegation.outcomes.lock().unwrap();
    let results: Vec<_> = outcomes
        .iter()
        .flat_map(|value| value["results"].as_array().unwrap())
        .collect();
    assert_eq!(results.len(), if leaf.is_some() { 2 } else { 1 });
    if natural.is_some() {
        assert_eq!(results[0]["status"], "completed");
        assert!(results[0]["content"]
            .as_str()
            .is_some_and(|s| !s.trim().is_empty()));
        assert!(!response.trim().is_empty());
        eprintln!(
            "Verified natural language delegation and collection of {}",
            results[0]["bg_task_id"]
        );
        return Ok(());
    }
    // Only the innermost worker knows the word before the first wait.
    let word = verification_word(
        results[0]["content"]
            .as_str()
            .expect("missing worker answer"),
    )
    .expect("invalid verification word");
    assert!(response.contains(word), "missing worker answer at root");
    for (result, expected) in results.iter().rev().zip(["verify", "inner"]) {
        assert_eq!(result["agent_id"], expected);
        assert_eq!(result["status"], "completed", "child did not complete");
        assert!(
            result["content"].as_str().unwrap().contains(word),
            "missing worker answer in transit"
        );
        eprintln!(
            "Verified task {} and matching parent response",
            result["bg_task_id"]
        );
    }
    Ok(())
}

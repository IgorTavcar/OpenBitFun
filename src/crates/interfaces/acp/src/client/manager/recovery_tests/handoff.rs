use super::*;
use crate::client::transcript;

impl TestSession {
    async fn handoff(
        &self,
        turn: &str,
        from: &str,
        to: &str,
    ) -> Result<Option<serde_json::Value>, String> {
        let metadata = json!({
            "acpClientId":"untrusted",
            "acpHandoff":{"fromClientId":from,"toClientId":to,"turnIds":[]}
        });
        self.service
            .admit_dialog_turn(
                CHAT,
                turn,
                to,
                &format!("design notes\n{turn}"),
                turn,
                Some(metadata),
                Some(self.root.path()),
            )
            .await
    }

    async fn send_handoff(&self, turn: &str, client: &str) -> OpenBitFunResult<()> {
        let path = self.root.path();
        self.service
            .prompt_agent_stream(
                client,
                format!("design notes\n{turn}"),
                Some(path.display().to_string()),
                None,
                CHAT.into(),
                Some(turn),
                Some(path.into()),
                None,
                |_| Ok(()),
            )
            .await
    }

    async fn complete(&self, turn: &str) -> OpenBitFunResult<()> {
        self.service
            .finish_dialog_turn(
                CHAT,
                Some(self.root.path()),
                "agentic://dialog-turn-completed",
                &mut json!({"sessionId":CHAT,"turnId":turn}),
            )
            .await
    }

    async fn metadata(&self) -> SessionMetadata {
        self.storage
            .load_session_metadata(self.root.path(), CHAT)
            .await
            .unwrap()
            .unwrap()
    }
}

#[tokio::test]
async fn only_selected_exchanges_reach_the_wire_without_changing_the_visible_input(
) -> OpenBitFunResult<()> {
    let session = TestSession::new().await?;
    let path = session.root.path();
    let service = &session.service;
    service
        .ensure_flow_session_record(path, "workspace", "/repo", CHAT, "opencode", None)
        .await?;
    for (index, (id, question, answer)) in [
        ("design", "Design checkout", "Use a separate receipt page"),
        ("private", "Private question", "Private answer"),
    ]
    .into_iter()
    .enumerate()
    {
        let mut turn = transcript::start_turn(CHAT, id, index, "opencode", question, None);
        transcript::start_round(&mut turn, id, 0, 1);
        transcript::append_text(&mut turn.model_rounds[0], "Hidden reasoning", true, 2);
        transcript::append_text(&mut turn.model_rounds[0], answer, false, 3);
        turn.model_rounds[0].status = "completed".into();
        turn.status = TurnStatus::Completed;
        session.storage.save_dialog_turn(path, &turn).await?;
    }
    let options = service
        .handoff_options(path, "workspace", CHAT, "opencode", "second")
        .await
        .unwrap();
    assert_eq!(options.handoff_excerpts.unwrap().len(), 2);
    assert!(service.clients.is_empty());

    // Both host entrypoints ensure the record before a legacy submission.
    // A legacy request must not be able to change the owner in that step.
    assert!(service
        .ensure_flow_session_record(path, "different", "/wrong", CHAT, "second", None)
        .await
        .is_err());
    service
        .ensure_flow_session_record(path, "workspace", "/repo", CHAT, "second", None)
        .await?;
    assert!(service
        .admit_dialog_turn(
            CHAT,
            "verify",
            "second",
            "verify",
            "verify",
            None,
            Some(path)
        )
        .await
        .is_err());
    assert_eq!(session.metadata().await.agent_type, "acp:opencode");
    let selection = json!({"acpHandoff":{
        "fromClientId":"opencode", "toClientId":"second",
        "turnIds":["design"], "revision":options.handoff_revision.unwrap()
    }});
    assert!(service
        .admit_dialog_turn(
            CHAT,
            "verify",
            "second",
            "verify",
            "verify",
            Some(selection.clone()),
            None
        )
        .await
        .is_err());
    assert!(service
        .validate_handoff_scope(path, "different", CHAT)
        .await
        .is_err());
    service
        .validate_handoff_scope(path, "workspace", CHAT)
        .await?;
    let started = service
        .admit_dialog_turn(
            CHAT,
            "verify",
            "second",
            "verify",
            "verify",
            Some(selection),
            Some(path),
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(started["userInput"], "verify");
    assert!(started["userMessageMetadata"]
        .get("acpPromptText")
        .is_none());
    let mut second = session.connect_as("second", None).await;
    let (result, sent) = tokio::join!(
        service.prompt_agent_stream(
            "second",
            "verify".into(),
            Some(path.display().to_string()),
            None,
            CHAT.into(),
            Some("verify"),
            Some(path.into()),
            None,
            |_| Ok(()),
        ),
        async {
            second
                .reply("session/new", json!({"result":{"sessionId":"verifier"}}))
                .await;
            second.finish_with_text("Verified", "end_turn").await
        },
    );
    result?;
    let wire = sent["prompt"][0]["text"].as_str().unwrap();
    assert!(wire.contains("Design checkout") && wire.contains("Use a separate receipt page"));
    assert!(!wire.contains("Private") && !wire.contains("Hidden reasoning"));
    assert!(wire.ends_with("verify"));
    session.complete("verify").await?;
    let saved = session
        .storage
        .load_dialog_turn(path, CHAT, 2)
        .await?
        .unwrap();
    assert_eq!(saved.user_message.content, "verify");
    assert_eq!(transcript::prompt_text(&saved), wire);
    Ok(())
}

#[tokio::test]
async fn preview_handoff_and_return_after_restart_use_distinct_agent_bindings(
) -> OpenBitFunResult<()> {
    let mut session = TestSession::new().await?;
    let path = session.root.path().to_owned();
    session
        .save_history(json!({
            "provider":"acp", "acpRemoteSessionId":"original",
            "acpSessionOptions":{"currentModelId":"first"},
            "unrelated":true,
        }))
        .await?;
    let observe = |client| {
        session
            .service
            .observe_session_options(client, CHAT, path.to_str(), Some(&path))
    };
    let old = observe("opencode").await?;
    assert!(old.supports_agent_handoff);
    assert_eq!(old.current_model_id.as_deref(), Some("first"));
    let cold = observe("second").await?;
    assert!(cold.needs_initial_options && cold.supports_agent_handoff);
    assert!(cold.current_model_id.is_none());

    let mut second = session.connect_as("second", None).await;
    let (options, request) = tokio::join!(
        session.service.get_session_options("second", Some(path.display().to_string()), None, Some(path.clone()), CHAT.into()),
        second.reply("session/new", json!({"result":{"sessionId":"second-id",
            "models":{"currentModelId":"other","availableModels":[{"modelId":"other","name":"Other"}]}}})),
    );
    assert!(request.get("sessionId").is_none());
    assert!(serde_json::to_value(options?)?["supportsAgentHandoff"] == true);
    let preflight = session.metadata().await;
    assert_eq!(preflight.agent_type, "acp:opencode");
    assert_eq!(
        preflight.custom_metadata.unwrap()["acpRemoteSessionId"],
        "original"
    );
    assert!(session
        .service
        .admit_dialog_turn(
            CHAT,
            "review",
            "second",
            "review",
            "review",
            None,
            Some(&path)
        )
        .await
        .is_err());
    assert!(session.handoff("review", "stale", "second").await.is_err());
    let receipt = session
        .handoff("review", "opencode", "second")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(receipt["agentType"], "acp:second");
    assert_eq!(receipt["userMessageMetadata"]["acpClientId"], "second");
    let active = session.metadata().await;
    assert_eq!(active.agent_type, "acp:second");
    assert_eq!(active.model_name, "other");
    let fields = active.custom_metadata.unwrap();
    assert_eq!(fields["acpRemoteSessionId"], "second-id");
    assert_eq!(fields["acpClientId"], "second");
    assert_eq!(fields["unrelated"], true);
    assert!(session
        .handoff("early", "second", "opencode")
        .await
        .is_err());

    let (result, sent) = tokio::join!(
        session.send_handoff("review", "second"),
        second.finish_with_text("verified", "end_turn")
    );
    result?;
    assert_eq!(sent["sessionId"], "second-id");
    assert_eq!(sent["prompt"][0]["text"], "design notes\nreview");
    session.complete("review").await?;
    let saved = session
        .storage
        .load_dialog_turn(&path, CHAT, 0)
        .await?
        .unwrap();
    assert_eq!(saved.agent_type.as_deref(), Some("acp:second"));
    assert_eq!(saved.user_message.content, "review");
    // A third agent starts without a preview. Its first prompt cannot inherit
    // either prior remote ID or the second agent's model.
    let mut third = session.connect_as("third", None).await;
    session
        .handoff("implement", "second", "third")
        .await
        .unwrap()
        .unwrap();
    let new = session.metadata().await;
    assert_eq!(new.model_name, "primary");
    assert!(new.custom_metadata.unwrap()["acpRemoteSessionId"].is_null());
    let (result, ()) = tokio::join!(session.send_handoff("implement", "third"), async {
        third
            .reply("session/new", json!({"result":{"sessionId":"third-id"}}))
            .await;
        let sent = third.finish_with_text("implemented", "end_turn").await;
        assert_eq!(sent["sessionId"], "third-id");
        assert_eq!(sent["prompt"][0]["text"], "design notes\nimplement");
    });
    result?;
    session.complete("implement").await?;
    session.restart()?;
    let restored = session
        .service
        .observe_session_options("opencode", CHAT, path.to_str(), Some(&path))
        .await?;
    assert!(restored.agent_disconnected && restored.supports_agent_handoff);
    assert_eq!(restored.current_model_id.as_deref(), Some("first"));
    assert!(session.admit("review", "review").await.is_err());
    assert!(session.admit("stale", "hello").await.is_err());
    assert!(session
        .handoff("back", "third", "opencode")
        .await
        .unwrap()
        .is_some());
    let mut first = session.connect(None).await;
    let (result, ()) = tokio::join!(session.send_handoff("back", "opencode"), async {
        let resumed = first.reply("session/resume", json!({"result":{}})).await;
        assert_eq!(resumed["sessionId"], "original");
        let prompt = first.finish_with_text("done", "end_turn").await;
        assert_eq!(prompt["sessionId"], "original");
    });
    result?;
    let inactive = session
        .service
        .observe_session_options("second", CHAT, path.to_str(), Some(&path))
        .await?;
    assert_eq!(inactive.current_model_id.as_deref(), Some("other"));
    assert_eq!(session.metadata().await.agent_type, "acp:opencode");
    Ok(())
}

#[tokio::test]
async fn a_reused_remote_id_does_not_route_permissions_or_stop_to_the_previous_agent(
) -> OpenBitFunResult<()> {
    let session = TestSession::new().await?;
    let path = session.root.path();
    session
        .save_history(json!({"acpRemoteSessionId":"original"}))
        .await?;
    let mut first = session.connect(None).await;
    session.open_with(&mut first, "session/resume", &[]).await?;
    let mut second = session.connect_as("second", None).await;
    session
        .handoff("review", "opencode", "second")
        .await
        .unwrap()
        .unwrap();
    let stream = session.send_handoff("review", "second");
    let (result, ()) = tokio::join!(stream, async {
        second
            .reply("session/new", json!({"result":{"sessionId":"original"}}))
            .await;
        let prompt = second.request().await;
        assert_eq!(prompt["method"], "session/prompt");

        let old = session
            .service
            .clients
            .get(&session_client_connection_id("opencode", CHAT))
            .unwrap()
            .clone();
        let request = serde_json::from_value(json!({
            "sessionId":"original", "toolCall":{"toolCallId":"same-call"}, "options":[]
        }))
        .unwrap();
        let response = tokio::time::timeout(
            Duration::from_secs(1),
            session
                .service
                .clone()
                .handle_permission_request(request, &old.id),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(matches!(
            response.outcome,
            RequestPermissionOutcome::Cancelled
        ));
        assert!(session.service.pending_permissions.is_empty());
        assert!(session
            .service
            .cancel_agent_session(
                "opencode",
                Some(path.display().to_string()),
                CHAT.into(),
                Some("review")
            )
            .await
            .is_err());
        assert!(session
            .service
            .cancel_openbitfun_session(CHAT)
            .await
            .unwrap());
        assert_eq!(second.request().await["method"], "session/cancel");
        second
            .send(json!({"jsonrpc":"2.0","id":prompt["id"],"result":{"stopReason":"cancelled"}}))
            .await;
    });
    result
}

#[tokio::test]
async fn replay_only_repairs_the_active_agents_turns_when_prompts_and_ids_collide(
) -> OpenBitFunResult<()> {
    let session = TestSession::new().await?;
    session
        .save_history(json!({
            "acpRemoteSessionId":"original", "acpHistoryGap":true, "acpInitialClientId":"other",
        }))
        .await?;
    let path = session.root.path();
    for (index, client) in ["other", "opencode"].into_iter().enumerate() {
        let mut turn = transcript::start_turn(
            CHAT,
            &format!("turn-{index}"),
            index,
            client,
            "repeat",
            None,
        );
        if index == 0 {
            // Older views did not record the initial agent on every turn.
            turn.agent_type = None;
        }
        turn.user_message.id = "shared-id".into();
        turn.status = TurnStatus::Error;
        turn.finish_reason = Some("acp_outcome_unknown".into());
        session.storage.save_dialog_turn(path, &turn).await?;
    }
    let mut agent = session.connect(None).await;
    session
        .open_with(
            &mut agent,
            "session/load",
            &[
                ("user_message_chunk", "repeat", Some("shared-id")),
                ("agent_message_chunk", "repaired", None),
            ],
        )
        .await?;
    let turns = session
        .storage
        .load_visible_session_turns(path, CHAT)
        .await?;
    assert_eq!(turns.len(), 2);
    assert!(turns[0].model_rounds.is_empty());
    assert_eq!(turns[1].model_rounds[0].text_items[0].content, "repaired");
    assert!(!session.needs_history().await?);
    Ok(())
}

#[tokio::test]
async fn unresolved_history_or_invalid_state_preserves_the_previous_agent() -> OpenBitFunResult<()>
{
    for custom in [
        json!({"acpRemoteSessionId":"original","acpHistoryGap":true}),
        json!({"acpRemoteSessionId":"original","acpRestoreRequired":true}),
        json!({"acpRemoteSessionId":"original","acpInactiveClients":{"second":"unreadable"}}),
    ] {
        let session = TestSession::new().await?;
        session.save_history(custom.clone()).await?;
        assert!(session
            .handoff("review", "opencode", "second")
            .await
            .is_err());
        let record = session.metadata().await;
        assert_eq!(record.agent_type, "acp:opencode");
        assert_eq!(record.custom_metadata, Some(custom));
        assert_eq!(record.turn_count, 0);
    }
    Ok(())
}

use super::super::{SessionManager, SessionManagerConfig};
use super::support::{
    in_memory_test_manager, test_manager, test_manager_with_config, TestWorkspace,
};
use crate::agentic::core::{ProcessingPhase, Session, SessionConfig, SessionState};
use crate::agentic::persistence::PersistenceManager;
use crate::agentic::session::PromptCachePolicy;
use crate::service::session::SessionKind;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

fn capacity_fixture(workspace: &TestWorkspace, capacity: usize) -> (SessionManager, SessionConfig) {
    let records = Arc::new(PersistenceManager::new(workspace.path_manager()).unwrap());
    let manager = test_manager_with_config(
        records,
        SessionManagerConfig {
            max_active_sessions: capacity,
            ..Default::default()
        },
    );
    let config = SessionConfig {
        workspace_path: Some(workspace.path().to_string_lossy().into_owned()),
        ..Default::default()
    };
    (manager, config)
}

#[tokio::test]
async fn idle_eviction_uses_kind_deadlines_and_rechecks_activity() {
    let workspace = TestWorkspace::new();
    let (manager, config) = capacity_fixture(&workspace, 3);
    let parent = manager
        .create_session("Parent".into(), "Standard".into(), config.clone())
        .await
        .unwrap();
    let child = manager
        .create_session_with_id_and_details(
            None,
            "Child".into(),
            "Standard".into(),
            config.clone(),
            None,
            SessionKind::Subagent,
        )
        .await
        .unwrap();
    let transient = manager
        .create_transient_session_with_id_and_details(
            None,
            "Transient".into(),
            "Standard".into(),
            config,
            None,
            SessionKind::Standard,
        )
        .await
        .unwrap();
    let now = SystemTime::now();
    let sweep =
        |minutes: u64| manager.eviction_candidates(Some(now + Duration::from_secs(minutes * 60)));
    assert!(sweep(4).is_empty());
    let candidates = sweep(5);
    assert_eq!(candidates.len(), 1);
    assert_eq!(candidates[0].session_id, child.session_id);
    assert_eq!(sweep(14).len(), 1);
    assert_eq!(sweep(15).len(), 2);
    manager.sessions.get_mut(&child.session_id).unwrap().state = SessionState::Processing {
        current_turn_id: "pending-permission".into(),
        phase: ProcessingPhase::ToolConfirming,
    };
    manager.try_evict_idle_session(&candidates[0]).await;
    assert!(manager.get_session(&child.session_id).is_some());
    let candidates = manager.eviction_candidates(None);
    assert_eq!(candidates.len(), 1);
    assert_eq!(candidates[0].session_id, parent.session_id);
    manager
        .sessions
        .get_mut(&parent.session_id)
        .unwrap()
        .last_activity_at = now + Duration::from_secs(1);
    manager.try_evict_idle_session(&candidates[0]).await;
    assert!(manager.get_session(&parent.session_id).is_some());
    assert!(manager.get_session(&transient.session_id).is_some());
}

#[tokio::test]
async fn pressure_evicts_only_oldest_idle_and_preserves_persisted_history() {
    let workspace = TestWorkspace::new();
    let (manager, config) = capacity_fixture(&workspace, 2);
    let first = manager
        .create_session("First".into(), "Standard".into(), config.clone())
        .await
        .unwrap();
    let second = manager
        .create_session("Second".into(), "Standard".into(), config.clone())
        .await
        .unwrap();
    manager
        .append_voice_exchange(
            &second.session_id,
            "exchange-1",
            "Remember this message".into(),
            "Acknowledged".into(),
        )
        .await
        .unwrap();
    manager
        .sessions
        .get_mut(&second.session_id)
        .unwrap()
        .last_activity_at = SystemTime::now() - Duration::from_secs(30);
    let third = manager
        .create_session("Third".into(), "Standard".into(), config)
        .await
        .unwrap();
    assert!(manager.get_session(&first.session_id).is_some());
    assert!(manager.get_session(&second.session_id).is_none());
    assert!(!manager.residency.has_writer(&second.session_id));
    assert!(!manager.context_store.has_session(&second.session_id));
    assert!(manager.get_session(&third.session_id).is_some());
    assert_eq!(manager.residency.resident_count(), 2);
    let (restored, turns) = manager
        .restore_session_with_turns(workspace.path(), &second.session_id)
        .await
        .unwrap();
    assert_eq!(restored.session_name, "Second");
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0].turn_id, "exchange-1");
    assert_eq!(turns[0].user_message.content, "Remember this message");
    assert_eq!(manager.residency.resident_count(), 2);
    assert_eq!(
        manager.eviction_candidates(None).last().unwrap().session_id,
        second.session_id
    );
}

#[tokio::test]
async fn pressure_skips_locked_sessions_and_preserves_failed_saves() {
    let workspace = TestWorkspace::new();
    let (manager, config) = capacity_fixture(&workspace, 2);
    let first = manager
        .create_session("First".into(), "Standard".into(), config.clone())
        .await
        .unwrap();
    let second = manager
        .create_session("Second".into(), "Standard".into(), config.clone())
        .await
        .unwrap();
    let lock = manager
        .acquire_session_mutation(&first.session_id)
        .await
        .unwrap();
    manager
        .persistence_manager
        .fail_next_session_state_write_for_test(&second.session_id);
    let result = tokio::time::timeout(
        Duration::from_secs(5),
        manager.create_session("Blocked".into(), "Standard".into(), config.clone()),
    )
    .await
    .unwrap();
    assert!(result.unwrap_err().to_string().contains("safely unloaded"));
    assert!(manager.residency.has_writer(&second.session_id));
    assert!(manager.context_store.has_session(&second.session_id));
    assert_eq!(manager.residency.resident_count(), 2);
    manager
        .create_session("Retry".into(), "Standard".into(), config)
        .await
        .unwrap();
    assert!(manager.get_session(&first.session_id).is_some());
    assert!(manager.get_session(&second.session_id).is_none());
    drop(lock);
}

#[tokio::test]
async fn capacity_never_discards_nonpersistent_or_host_owned_sessions() {
    let workspace = TestWorkspace::new();
    for (enable_persistence, session_idle_timeout) in
        [(false, Duration::from_secs(900)), (true, Duration::MAX)]
    {
        let manager = test_manager_with_config(
            Arc::new(PersistenceManager::new(workspace.path_manager()).unwrap()),
            SessionManagerConfig {
                max_active_sessions: 1,
                enable_persistence,
                session_idle_timeout,
                ..Default::default()
            },
        );
        let config = SessionConfig {
            workspace_path: Some(workspace.path().to_string_lossy().into_owned()),
            ..Default::default()
        };
        let session = manager
            .create_session("Host owned".into(), "Standard".into(), config.clone())
            .await
            .unwrap();
        assert!(manager
            .create_session("Other".into(), "Standard".into(), config)
            .await
            .is_err());
        assert!(manager.get_session(&session.session_id).is_some());
    }
}

#[tokio::test]
async fn unloading_a_session_releases_capacity_without_deleting_persistence() {
    let workspace = TestWorkspace::new();
    let persistence_manager =
        Arc::new(PersistenceManager::new(workspace.path_manager()).expect("persistence manager"));
    let manager = test_manager_with_config(
        persistence_manager.clone(),
        SessionManagerConfig {
            max_active_sessions: 1,
            session_idle_timeout: Duration::from_secs(3600),
            auto_save_interval: Duration::from_secs(300),
            enable_persistence: true,
            prompt_cache_policy: PromptCachePolicy::default(),
        },
    );
    let config = SessionConfig {
        tool_presentation_mode: Default::default(),
        workspace_path: Some(workspace.path().to_string_lossy().to_string()),
        ..Default::default()
    };
    let first = manager
        .create_session(
            "First loaded session".to_string(),
            "Standard".to_string(),
            config.clone(),
        )
        .await
        .expect("first session should be created");

    assert!(manager
        .unload_session_from_memory(&first.session_id)
        .await
        .expect("session should unload"));
    assert!(manager.get_session(&first.session_id).is_none());
    assert!(
        persistence_manager
            .load_session_metadata(workspace.path(), &first.session_id)
            .await
            .expect("metadata should load")
            .is_some(),
        "unload must preserve persisted history"
    );

    let second = manager
        .create_session(
            "Second loaded session".to_string(),
            "Standard".to_string(),
            config,
        )
        .await
        .expect("unload should release the active-session slot");
    assert_ne!(first.session_id, second.session_id);
}

#[tokio::test]
async fn transient_session_cannot_bypass_owned_discard_through_unload() {
    let workspace = TestWorkspace::new();
    let manager = in_memory_test_manager();
    let session = manager
        .create_transient_session_with_id_and_details(
            None,
            "Connection Session".to_string(),
            "Standard".to_string(),
            SessionConfig {
                tool_presentation_mode: Default::default(),
                workspace_path: Some(workspace.path().to_string_lossy().to_string()),
                ..Default::default()
            },
            None,
            SessionKind::Standard,
        )
        .await
        .expect("transient session should create");

    let error = manager
        .unload_session_from_memory(&session.session_id)
        .await
        .expect_err("transient session must use owned discard");
    assert!(error.to_string().contains("transient session"));
    assert!(manager.get_session(&session.session_id).is_some());
    assert!(manager.is_transient_session(&session.session_id));
}

#[tokio::test]
async fn internal_delete_compensation_clears_transient_identity() {
    let workspace = TestWorkspace::new();
    let manager = in_memory_test_manager();
    let session = manager
        .create_transient_session_with_id_and_details(
            None,
            "Prepared Subagent".to_string(),
            "Standard".to_string(),
            SessionConfig {
                tool_presentation_mode: Default::default(),
                workspace_path: Some(workspace.path().to_string_lossy().to_string()),
                ..Default::default()
            },
            None,
            SessionKind::Subagent,
        )
        .await
        .expect("transient subagent should create");

    manager
        .delete_session_by_id(&session.session_id)
        .await
        .expect("internal compensation should delete prepared subagent");

    assert!(manager.get_session(&session.session_id).is_none());
    assert!(!manager.is_transient_session(&session.session_id));
}

#[tokio::test]
async fn restores_share_the_same_exact_active_session_capacity_as_creates() {
    let workspace = TestWorkspace::new();
    let persistence_manager =
        Arc::new(PersistenceManager::new(workspace.path_manager()).expect("persistence manager"));
    let config = SessionConfig {
        tool_presentation_mode: Default::default(),
        workspace_path: Some(workspace.path().to_string_lossy().to_string()),
        ..Default::default()
    };
    let first = Session::new(
        "First persisted".to_string(),
        "Standard".to_string(),
        config.clone(),
    );
    let second = Session::new(
        "Second persisted".to_string(),
        "Standard".to_string(),
        config,
    );
    persistence_manager
        .save_session(workspace.path(), &first)
        .await
        .expect("first fixture should persist");
    persistence_manager
        .save_session(workspace.path(), &second)
        .await
        .expect("second fixture should persist");
    let manager = test_manager_with_config(
        persistence_manager,
        SessionManagerConfig {
            max_active_sessions: 1,
            enable_persistence: true,
            ..Default::default()
        },
    );

    manager
        .restore_session(workspace.path(), &first.session_id)
        .await
        .expect("first restore should reserve the only slot");
    manager.sessions.get_mut(&first.session_id).unwrap().state = SessionState::Processing {
        current_turn_id: "active".into(),
        phase: ProcessingPhase::Thinking,
    };
    let error = manager
        .restore_session(workspace.path(), &second.session_id)
        .await
        .expect_err("second restore must respect active-session capacity");
    assert!(error.to_string().contains("maximum session limit"));

    manager.sessions.get_mut(&first.session_id).unwrap().state = SessionState::Idle;
    manager
        .restore_session(workspace.path(), &second.session_id)
        .await
        .expect("restore should reclaim the idle slot");
    assert!(manager.get_session(&first.session_id).is_none());
}

#[tokio::test]
async fn concurrent_creates_cannot_overbook_active_session_capacity() {
    let workspace = TestWorkspace::new();
    let persistence_manager =
        Arc::new(PersistenceManager::new(workspace.path_manager()).expect("persistence manager"));
    let manager = Arc::new(test_manager_with_config(
        persistence_manager,
        SessionManagerConfig {
            max_active_sessions: 1,
            // Pin the winner so both creates cannot succeed through serial eviction.
            session_idle_timeout: Duration::MAX,
            enable_persistence: true,
            ..Default::default()
        },
    ));
    let config = SessionConfig {
        tool_presentation_mode: Default::default(),
        workspace_path: Some(workspace.path().to_string_lossy().to_string()),
        ..Default::default()
    };

    let first = {
        let manager = manager.clone();
        let config = config.clone();
        tokio::spawn(async move {
            manager
                .create_session_with_id(
                    Some("capacity-first".to_string()),
                    "First".to_string(),
                    "Standard".to_string(),
                    config,
                )
                .await
        })
    };
    let second = {
        let manager = manager.clone();
        tokio::spawn(async move {
            manager
                .create_session_with_id(
                    Some("capacity-second".to_string()),
                    "Second".to_string(),
                    "Standard".to_string(),
                    config,
                )
                .await
        })
    };
    let first = first.await.expect("first create task should join");
    let second = second.await.expect("second create task should join");

    assert_eq!(usize::from(first.is_ok()) + usize::from(second.is_ok()), 1);
    assert_eq!(manager.sessions.len(), 1);
    assert_eq!(manager.residency.resident_count(), 1);
}

#[tokio::test]
async fn failed_unavailable_mode_migration_does_not_publish_the_restored_session() {
    let workspace = TestWorkspace::new();
    let persistence_manager =
        Arc::new(PersistenceManager::new(workspace.path_manager()).expect("persistence manager"));
    let session_id = uuid::Uuid::new_v4().to_string();
    let session = Session::new_with_id(
        session_id.clone(),
        "Unavailable mode".to_string(),
        "removed-mode-that-cannot-exist".to_string(),
        SessionConfig {
            tool_presentation_mode: Default::default(),
            workspace_path: Some(workspace.path().to_string_lossy().to_string()),
            ..Default::default()
        },
    );
    persistence_manager
        .save_session(workspace.path(), &session)
        .await
        .expect("invalid historical mode fixture should persist");
    persistence_manager.fail_next_session_metadata_write_for_test(&session_id);
    let manager = test_manager_with_config(
        persistence_manager,
        SessionManagerConfig {
            enable_persistence: true,
            ..Default::default()
        },
    );

    let error = manager
        .restore_session(workspace.path(), &session_id)
        .await
        .expect_err("mode migration write failure must fail restore");

    assert!(error.to_string().contains("Injected session metadata"));
    assert!(
        manager.get_session(&session_id).is_none(),
        "failed migration must not consume active-session capacity"
    );
    assert_eq!(manager.residency.resident_count(), 0);
    assert!(manager
        .session_storage_path_index
        .path(&session_id)
        .is_none());
}

#[tokio::test]
async fn failed_restore_state_write_does_not_publish_context_or_capacity() {
    let workspace = TestWorkspace::new();
    let persistence_manager =
        Arc::new(PersistenceManager::new(workspace.path_manager()).expect("persistence manager"));
    let session_id = uuid::Uuid::new_v4().to_string();
    let session = Session::new_with_id(
        session_id.clone(),
        "Unavailable mode".to_string(),
        "removed-mode-that-cannot-exist".to_string(),
        SessionConfig {
            tool_presentation_mode: Default::default(),
            workspace_path: Some(workspace.path().to_string_lossy().to_string()),
            ..Default::default()
        },
    );
    persistence_manager
        .save_session(workspace.path(), &session)
        .await
        .expect("historical session fixture should persist");
    persistence_manager.fail_next_session_state_write_for_test(&session_id);
    let manager = test_manager(persistence_manager);

    let error = manager
        .restore_session(workspace.path(), &session_id)
        .await
        .expect_err("state migration write failure must fail restore");

    assert!(error.to_string().contains("Injected session state"));
    assert!(manager.get_session(&session_id).is_none());
    assert_eq!(manager.residency.resident_count(), 0);
    assert!(manager
        .session_storage_path_index
        .path(&session_id)
        .is_none());
    assert!(!manager.context_store.has_session(&session_id));
}

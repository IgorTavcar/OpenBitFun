//! Session-owned storage and history operations for personal whiteboards.
use crate::agentic::core::SessionState;
use crate::agentic::session::session_manager::SessionManager;
use openbitfun_services_core::json_store::JsonFileStore;
use std::{collections::HashSet, path::Path};

/// Fence against a stale view clearing turns submitted after its confirmation.
pub async fn clear_history(
    manager: &SessionManager,
    session_id: &str,
    seen: &[String],
) -> Result<(), String> {
    let _guard = manager
        .acquire_session_mutation(session_id)
        .await
        .map_err(|e| e.to_string())?;
    let session = manager
        .get_session(session_id)
        .ok_or("Unknown whiteboard session")?;
    if !matches!(
        session.state,
        SessionState::Idle | SessionState::Error { .. }
    ) {
        return Err("The whiteboard session is busy".into());
    }
    let known: HashSet<_> = seen.iter().collect();
    if !session.dialog_turn_ids.iter().all(|id| known.contains(id)) {
        return Err("Whiteboard history changed; reopen the board before clearing it".into());
    }
    let root = manager
        .require_session_storage_path(session_id)
        .await
        .map_err(|e| e.to_string())?;
    manager
        .rollback_context_to_turn_start_locked(&root, session_id, 0)
        .await
        .map_err(|e| e.to_string())
}

/// The runtime persists both applied and skipped maintenance turns as completed.
pub async fn compaction_applied(
    manager: &SessionManager,
    session_id: &str,
    turn_id: &str,
) -> Result<Option<bool>, String> {
    let root = manager
        .require_session_storage_path(session_id)
        .await
        .map_err(|e| e.to_string())?;
    let turn = manager
        .persistence_manager()
        .load_visible_session_turn(&root, session_id, turn_id)
        .await
        .map_err(|e| e.to_string())?;
    Ok(turn.and_then(|turn| {
        turn.model_rounds
            .into_iter()
            .flat_map(|round| round.tool_items)
            .find(|tool| tool.tool_name == "ContextCompression")?
            .tool_result?
            .result
            .get("applied")?
            .as_bool()
    }))
}

pub async fn record_applied_mermaid(
    manager: &SessionManager,
    session_id: &str,
    turn_id: &str,
    source: &str,
) -> Result<(), String> {
    let turn = uuid::Uuid::parse_str(turn_id).map_err(|_| "Invalid whiteboard diagram turn ID")?;
    let root = manager
        .require_session_storage_path(session_id)
        .await
        .map_err(|e| e.to_string())?;
    let session_dir = manager
        .persistence_manager()
        .session_layout(&root)
        .session_dir(session_id);
    store_source(&session_dir, turn, source).await
}

async fn store_source(session: &Path, turn: uuid::Uuid, source: &str) -> Result<(), String> {
    if source.trim().is_empty() {
        return Err("Missing applied Mermaid source".into());
    }
    let base = tokio::fs::canonicalize(session)
        .await
        .map_err(|e| e.to_string())?;
    let parent = tokio::fs::canonicalize(session.parent().ok_or("Missing sessions directory")?)
        .await
        .map_err(|e| e.to_string())?;
    if parent.join(session.file_name().ok_or("Missing session ID")?) != base {
        return Err("Invalid whiteboard session directory".into());
    }
    let mut directory = base;
    for name in ["artifacts", "whiteboard"] {
        directory.push(name);
        match tokio::fs::create_dir(&directory).await {
            Ok(()) => (),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
            Err(e) => return Err(e.to_string()),
        }
        if tokio::fs::canonicalize(&directory)
            .await
            .map_err(|e| e.to_string())?
            != directory
        {
            return Err("Invalid whiteboard artifact directory".into());
        }
    }
    let path = directory.join(format!("{turn}.mmd"));
    match JsonFileStore
        .write_text_atomic_create_new(&path, source)
        .await
    {
        Ok(()) => Ok(()),
        Err(error) => {
            if tokio::fs::symlink_metadata(&path)
                .await
                .is_ok_and(|m| m.is_file() && m.len() == source.len() as u64)
                && tokio::fs::read(&path)
                    .await
                    .is_ok_and(|bytes| bytes == source.as_bytes())
            {
                return Ok(());
            }
            Err(format!("Could not record applied Mermaid: {error}"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn applied_mermaid_is_idempotent_and_keeps_the_original_source() {
        let root = tempfile::tempdir().unwrap();
        let turn = uuid::Uuid::new_v4();
        let source = "flowchart LR\n A --> B";
        store_source(root.path(), turn, source).await.unwrap();
        store_source(root.path(), turn, source).await.unwrap();
        assert!(store_source(root.path(), turn, "changed").await.is_err());
        let artifact = root.path().join(format!("artifacts/whiteboard/{turn}.mmd"));
        assert_eq!(tokio::fs::read_to_string(artifact).await.unwrap(), source);
    }
}

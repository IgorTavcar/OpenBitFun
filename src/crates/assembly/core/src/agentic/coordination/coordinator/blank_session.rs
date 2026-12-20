use super::ConversationCoordinator;
use crate::agentic::core::SessionConfig;
use crate::service::session::{SessionMetadata, SessionStatus};
use crate::service::workspace::WorkspaceKind;
use crate::{OpenBitFunError, OpenBitFunResult};
use openbitfun_core_types::SessionExecutionTargetKind;
use openbitfun_runtime_ports::{AgentSessionCreateResult, BlankSessionPreference};
use openbitfun_services_core::session::naming::is_default_title;
use std::collections::HashSet;

fn is_blank_candidate(row: &SessionMetadata, workspace_id: &str, agent_type: &str) -> bool {
    row.workspace_id.as_deref() == Some(workspace_id)
        && row.agent_type == agent_type
        && row.status == SessionStatus::Active
        && row.is_standard()
        && row.created_by.is_none()
        && row.relationship.is_none()
        && row.deep_review_run_manifest.is_none()
        && row.review_target_evidence.is_none()
        && row
            .execution_target
            .as_ref()
            .is_none_or(|target| target.kind == SessionExecutionTargetKind::Local)
        && row.message_count == 0
        && row.tool_call_count == 0
        && row.last_turn.is_none()
        && row.last_submitted_agent_type.is_none()
        && row.last_finished_at.is_none()
        && is_default_title(row)
}

use crate::agentic::workspace::whiteboard_filename;

impl ConversationCoordinator {
    /// A saved drawing may be the only work in a session. Probe exact paths on
    /// the workspace provider, without listing or reading the user's board history.
    async fn first_writable_blank_session(
        &self,
        config: &SessionConfig,
        root: &str,
        storage: &std::path::Path,
        candidates: impl Iterator<Item = AgentSessionCreateResult>,
    ) -> anyhow::Result<Option<AgentSessionCreateResult>> {
        let binding = self.session_manager.build_workspace_binding(config).await;
        let services = Self::build_workspace_services(&binding)
            .await?
            .ok_or_else(|| anyhow::anyhow!("Workspace filesystem unavailable"))?;
        for candidate in candidates {
            let file = whiteboard_filename(&candidate.session_id);
            let path = services
                .fs
                .join_path(root, &[".openbitfun", "whiteboards", &file]);
            if services.fs.metadata(&path, false).await?.is_some() {
                continue;
            }
            // Another desktop or CLI may own a pristine session in this index.
            // Claim cold candidates through normal restore before promising reuse.
            if !self
                .session_manager
                .is_session_loaded_from_storage_path(storage, &candidate.session_id)?
            {
                match self
                    .restore_internal_session_from_storage_path(storage, &candidate.session_id)
                    .await
                {
                    Ok(_) => {}
                    Err(OpenBitFunError::SessionInUse { .. } | OpenBitFunError::NotFound(_)) => {
                        continue
                    }
                    Err(error) => return Err(error.into()),
                }
            }
            if self
                .session_manager
                .resident_allows_blank_reuse(&candidate.session_id, &candidate.agent_type)
            {
                return Ok(Some(candidate));
            }
        }
        Ok(None)
    }

    /// Open a pristine ordinary session on its owning runtime. Hold the workspace
    /// lock until a newly created session is discoverable by the next click.
    pub async fn open_blank_workspace_session(
        &self,
        name: String,
        agent_type: String,
        mut config: SessionConfig,
        preference: BlankSessionPreference,
    ) -> OpenBitFunResult<AgentSessionCreateResult> {
        self.session_manager
            .storage
            .normalize_workspace(&mut config)
            .await?;
        let workspace_id = config.workspace_id.as_deref().ok_or_else(|| {
            OpenBitFunError::validation("Workspace ID is required to open a blank session")
        })?;
        let path = config.workspace_path.as_deref().ok_or_else(|| {
            OpenBitFunError::validation("Workspace path is required to open a blank session")
        })?;
        let storage = self
            .session_storage_for_reference(
                Some(workspace_id),
                path,
                config.remote_connection_id.as_deref(),
                config.remote_ssh_host.as_deref(),
            )
            .await?;
        let _guard = self.blank_session_operations.lock(workspace_id).await;
        let agent_type = crate::agentic::session_policy::resolve_session_agent_type_for_workspace(
            &Self::normalize_agent_type(&agent_type),
            config.workspace_kind == Some(WorkspaceKind::Assistant),
        );
        let excluded: HashSet<&str> = preference
            .excluded_session_ids
            .iter()
            .map(String::as_str)
            .collect();
        let scheduler = self.dialog_scheduler();
        let mut candidates = self
            .session_manager
            .persistence_manager()
            .project_indexed_session_metadata(&storage, |row| {
                if !is_blank_candidate(row, workspace_id, &agent_type)
                    || excluded.contains(row.session_id.as_str())
                    || scheduler
                        .as_ref()
                        .is_some_and(|s| s.is_session_busy_or_queued(&row.session_id))
                    || !self
                        .session_manager
                        .resident_allows_blank_reuse(&row.session_id, &agent_type)
                {
                    return None;
                }
                let mut result = AgentSessionCreateResult::new(
                    &row.session_id,
                    &row.session_name,
                    &row.agent_type,
                );
                result.reused = true;
                result.model_id = (!row.model_name.is_empty()).then(|| row.model_name.clone());
                result.workspace_id = row.workspace_id.clone();
                result.workspace_path = row.workspace_path.clone();
                result.project_workspace_path = row.project_workspace_path.clone();
                result.execution_target = row.execution_target.clone();
                Some((row.last_active_at, result))
            })
            .await?;
        if !candidates.is_empty() {
            candidates.sort_by_key(|(updated, result)| {
                (
                    preference.preferred_session_id.as_ref() == Some(&result.session_id),
                    *updated,
                )
            });
            let ordered = candidates.into_iter().rev().map(|(_, result)| result);
            match self
                .first_writable_blank_session(&config, path, &storage, ordered)
                .await
            {
                Ok(Some(result)) => return Ok(result),
                Ok(None) => {}
                Err(error) => log::warn!(
                    "Skipping blank session reuse: cannot claim a writable blank session: {error}"
                ),
            }
        }

        let session = self.create_session(name, agent_type, config).await?;
        let title = serde_json::json!({
            "titleSource": "i18n", "titleKey": "flow-chat:session.new",
            "titleParams": { "defaultTitleText": session.session_name }
        });
        if let Err(error) = self
            .session_manager
            .merge_session_custom_metadata(&session.session_id, title)
            .await
        {
            // Creation already committed. Return its ID even if it cannot be reused later.
            log::warn!(
                "Failed to record default blank session title: session_id={} error={error}",
                session.session_id
            );
        }
        Ok(session.into())
    }
}

#[cfg(test)]
mod tests {
    use super::whiteboard_filename;

    #[test]
    fn whiteboard_filenames_match_existing_client_documents() {
        assert_eq!(whiteboard_filename("CON.test"), "@CON.test.excalidraw");
        assert_eq!(whiteboard_filename("com10"), "com10.excalidraw");
        assert_eq!(
            whiteboard_filename("图/!(a)*%"),
            "%E5%9B%BE%2F!(a)%2A%25.excalidraw"
        );
    }
}

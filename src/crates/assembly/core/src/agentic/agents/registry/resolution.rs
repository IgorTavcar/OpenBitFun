use super::builtin::default_model_id_for_builtin_agent;
use super::types::AgentCategory;
use super::AgentRegistry;
use crate::service::config::SubagentModelSelection;
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use log::{debug, error};

impl AgentRegistry {
    /// Returns a source-neutral explicit model selection for a delegated
    /// subagent. Callers apply product defaults only when this returns `None`.
    pub fn get_explicit_subagent_model_selection(
        &self,
        agent_type: &str,
        workspace_id: Option<&str>,
    ) -> Option<SubagentModelSelection> {
        let config = self
            .find_agent_entry(agent_type, workspace_id)?
            .custom_config?;
        if !config.model_is_explicit {
            return None;
        }
        let model = config.model.trim();
        if model.is_empty() {
            None
        } else if model == "inherit" {
            Some(SubagentModelSelection::Inherit)
        } else {
            Some(SubagentModelSelection::fixed(model))
        }
    }

    /// Legacy sessions without a selection use the Agent's own model preference.
    /// A built-in mode delegates its default to the session's project configuration.
    pub(crate) fn model_preference_for_agent(
        &self,
        agent_type: &str,
        workspace_id: Option<&str>,
    ) -> OpenBitFunResult<Option<String>> {
        let externally_owned = workspace_id
            .is_some_and(|workspace| self.is_external_subagent_route(agent_type, Some(workspace)));
        let entry = if externally_owned {
            workspace_id.and_then(|workspace| self.find_external_route_entry(agent_type, workspace))
        } else {
            self.find_agent_entry(agent_type, workspace_id)
        };
        let entry = entry.ok_or_else(|| {
            error!("[AgentRegistry] Agent not found: {}", agent_type);
            OpenBitFunError::agent(format!("[AgentRegistry] Agent not found: {}", agent_type))
        })?;

        if let Some(config) = entry.custom_config {
            let model = config.model.trim();
            if !model.is_empty() && model != "inherit" {
                debug!(
                    "[AgentRegistry] Custom agent '{}' using model from cache: {}",
                    agent_type, model
                );
                return Ok(Some(model.to_string()));
            }

            debug!(
                "[AgentRegistry] Custom agent '{}' has no standalone model, using fallback default",
                agent_type
            );
            return Ok(Some("fast".to_string()));
        }

        if entry.category == AgentCategory::Mode {
            return Ok(None);
        }
        Ok(Some(default_model_id_for_builtin_agent(agent_type).into()))
    }

    pub fn default_agent_type(&self) -> &str {
        "Standard"
    }
}

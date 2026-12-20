//! Claw Mode

use crate::agentic::agents::{Agent, UserContextPolicy};
use async_trait::async_trait;
pub struct ClawMode {
    default_tools: Vec<String>,
}

impl Default for ClawMode {
    fn default() -> Self {
        Self::new()
    }
}

impl ClawMode {
    pub fn new() -> Self {
        Self {
            default_tools: [
                "AskUserQuestion",
                "AgentSpawn",
                "AgentFork",
                "AgentSendInput",
                "AgentControl",
                "AgentList",
                "AgentWait",
                "Read",
                "view_image",
                "generate_image",
                "Write",
                "Edit",
                "Delete",
                "GenOfficeFile",
                "ExecCommand",
                "WriteStdin",
                "ExecControl",
                "Grep",
                "Glob",
                "WebSearch",
                "WebFetch",
                "get_goal",
                "create_goal",
                "update_goal",
                "FindSkill",
                "Skill",
                "ListWorkspaces",
                "SessionControl",
                "SessionMessage",
                "SessionHistory",
                "Cron",
                "DesktopCard",
                // Browser, terminal, and routing metadata live under ControlHub.
                // Desktop control runs directly through its own native tool.
                "ControlHub",
                "ComputerUse",
                "MiniAppBrowser",
                "OpenBitFunControl",
                "PageManage",
            ]
            .into_iter()
            .chain(
                openbitfun_tool_packs::WHITEBOARD_SCENE_TOOLS
                    .iter()
                    .copied(),
            )
            .map(str::to_string)
            .collect(),
        }
    }
}

#[async_trait]
impl Agent for ClawMode {
    fn as_any(&self) -> &dyn std::any::Any {
        self
    }

    fn id(&self) -> &str {
        "Claw"
    }

    fn name(&self) -> &str {
        "Claw"
    }

    fn description(&self) -> &str {
        "Personal assistant for daily tasks"
    }

    fn prompt_template_name(&self, _model_name: Option<&str>) -> &str {
        "claw_mode"
    }

    fn default_tools(&self) -> Vec<String> {
        self.default_tools.clone()
    }

    fn user_context_policy(&self) -> UserContextPolicy {
        UserContextPolicy::empty()
            .with_workspace_context()
            .with_workspace_instructions()
            .with_memory_summary()
    }

    fn is_readonly(&self) -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::ClawMode;
    use crate::agentic::agents::{Agent, PromptBuilderContext};
    use openbitfun_agent_runtime::prompt::UserContextSection;

    #[test]
    fn claw_mode_excludes_creation_only_tools_from_defaults() {
        let tools = ClawMode::new().default_tools();
        assert!(!tools.contains(&"InitMiniApp".to_string()));
        assert!(!tools.contains(&"FinalizeMiniApp".to_string()));
        assert!(!tools.contains(&"PublishMiniApp".to_string()));
        assert!(!tools.contains(&"FrontendWorkbench".to_string()));
        assert!(!tools.contains(&"ListModels".to_string()));
        assert!(!tools.contains(&"PortForward".to_string()));
        assert!(!tools.contains(&"Playbook".to_string()));
        assert!(tools.contains(&"AgentFork".to_string()));
        assert!(tools.contains(&"ListWorkspaces".to_string()));
        assert!(tools.contains(&"DesktopCard".to_string()));
        assert!(tools.contains(&"AskUserQuestion".to_string()));
    }

    #[test]
    fn claw_mode_user_context_policy_includes_memory_summary() {
        assert!(ClawMode::new()
            .user_context_policy()
            .includes(UserContextSection::MemorySummary));
    }

    #[tokio::test]
    async fn claw_prompt_conditions_optional_control_and_session_tools() {
        let prompt = ClawMode::new()
            .get_system_prompt(Some(&PromptBuilderContext::new("/workspace", None, None)))
            .await
            .expect("Claw prompt");

        assert!(prompt.contains("Use only tools in the current tool list"));
        assert!(prompt.contains("only when ControlHub reports an authorized connection"));
        assert!(prompt.contains("only when both tools appear in your current tool list"));
    }
}

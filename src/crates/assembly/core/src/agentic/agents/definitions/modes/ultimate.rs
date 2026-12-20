use crate::agentic::agents::{Agent, AgentToolPolicyOverrides, UserContextPolicy};
use crate::agentic::tools::framework::ToolExposure;
use async_trait::async_trait;

/// The user-facing entry point for the Swarm planner.
pub struct UltimateHarness {
    default_tools: Vec<String>,
    tool_exposure_overrides: AgentToolPolicyOverrides,
}

impl Default for UltimateHarness {
    fn default() -> Self {
        Self::new()
    }
}

impl UltimateHarness {
    pub fn new() -> Self {
        let mut tool_exposure_overrides = AgentToolPolicyOverrides::default();
        for tool in ["AgentControl", "AgentList"] {
            tool_exposure_overrides.insert(tool.to_string(), ToolExposure::Direct);
        }
        Self {
            default_tools: [
                "AgentSpawn",
                "AgentFork",
                "AgentSendInput",
                "AgentControl",
                "AgentList",
                "AgentWait",
                "Read",
                "view_image",
                "Edit",
                "Write",
                "Delete",
                "GetFileDiff",
                "Grep",
                "Glob",
                "AskUserQuestion",
                "ExecCommand",
                "WriteStdin",
                "ExecControl",
                "PortForward",
                "WebSearch",
                "WebFetch",
                "get_goal",
                "create_goal",
                "update_goal",
                "ListModels",
                "ListWorkspaces",
                "SessionControl",
                "SessionMessage",
                "SessionHistory",
                "ReviewPlatform",
                "Worktree",
                "OpenBitFunControl",
                "ControlHub",
                "Cron",
                "PageManage",
                "FindSkill",
                "Skill",
            ]
            .into_iter()
            .chain(
                openbitfun_tool_packs::WHITEBOARD_SCENE_TOOLS
                    .iter()
                    .copied(),
            )
            .map(str::to_string)
            .collect(),
            tool_exposure_overrides,
        }
    }
}

#[async_trait]
impl Agent for UltimateHarness {
    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
    fn id(&self) -> &str {
        "Ultimate"
    }
    fn name(&self) -> &str {
        "Ultimate"
    }
    fn description(&self) -> &str {
        "Ultimate Harness for decomposing complex work into coordinated worker and review tasks. It may issue many model requests concurrently, increasing API cost and provider rate-limit pressure."
    }
    fn prompt_template_name(&self, _model_name: Option<&str>) -> &str {
        "ultimate_mode"
    }
    fn default_tools(&self) -> Vec<String> {
        self.default_tools.clone()
    }
    fn tool_exposure_overrides(&self) -> &AgentToolPolicyOverrides {
        &self.tool_exposure_overrides
    }
    fn user_context_policy(&self) -> UserContextPolicy {
        UserContextPolicy::empty()
            .with_workspace_context()
            .with_workspace_instructions()
    }
    fn is_readonly(&self) -> bool {
        false
    }
}

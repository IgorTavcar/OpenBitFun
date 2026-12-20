use crate::agentic::agents::{Agent, AgentToolPolicyOverrides, UserContextPolicy};
use crate::agentic::tools::framework::ToolExposure;
use async_trait::async_trait;
use std::sync::LazyLock;

static PAPER_WRITING_OVERRIDES: LazyLock<AgentToolPolicyOverrides> = LazyLock::new(|| {
    let mut overrides = AgentToolPolicyOverrides::default();
    overrides.insert("WebSearch".to_string(), ToolExposure::Direct);
    overrides.insert("WebFetch".to_string(), ToolExposure::Direct);
    overrides
});

pub(crate) struct PaperWritingAgent;

#[async_trait]
impl Agent for PaperWritingAgent {
    fn as_any(&self) -> &dyn std::any::Any {
        self
    }

    fn id(&self) -> &str {
        "PaperWriting"
    }

    fn name(&self) -> &str {
        "Paper Writing"
    }

    fn description(&self) -> &str {
        "Draft and revise academic papers in a LaTeX workspace, with sources, bibliography, figures, and a compiled PDF."
    }

    fn prompt_template_name(&self, _model_name: Option<&str>) -> &str {
        "paper_writing_agent"
    }

    fn default_tools(&self) -> Vec<String> {
        [
            "Glob",
            "Grep",
            "Read",
            "view_image",
            "Edit",
            "Write",
            "Delete",
            "WebSearch",
            "WebFetch",
            "ExecCommand",
            "ExecControl",
            "WriteStdin",
            "AskUserQuestion",
            // Every standard primary mode defaults to the thread-goal
            // lifecycle, and the Desktop composer gates its goal affordance on
            // the complete set.
            "get_goal",
            "create_goal",
            "update_goal",
        ]
        .into_iter()
        .chain(
            openbitfun_tool_packs::WHITEBOARD_SCENE_TOOLS
                .iter()
                .copied(),
        )
        .map(String::from)
        .collect()
    }

    fn tool_exposure_overrides(&self) -> &AgentToolPolicyOverrides {
        &PAPER_WRITING_OVERRIDES
    }

    fn include_dynamic_mcp_tools(&self) -> bool {
        false
    }

    fn user_context_policy(&self) -> UserContextPolicy {
        UserContextPolicy::empty()
            .with_workspace_context()
            .with_workspace_instructions()
    }
}

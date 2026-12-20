use crate::agentic::agents::{Agent, AgentToolPolicyOverrides, UserContextPolicy};
use crate::agentic::tools::framework::ToolExposure;
use async_trait::async_trait;
use std::sync::LazyLock;

const TOOLS: [&str; 3] = ["Read", "Grep", "ProposeWhiteboardChanges"];
static EXPOSURE: LazyLock<AgentToolPolicyOverrides> = LazyLock::new(|| {
    ["Read", "Grep"]
        .iter()
        .map(|name| (name.to_string(), ToolExposure::Direct))
        .collect()
});

pub struct PersonalWhiteboardAgent;

#[async_trait]
impl Agent for PersonalWhiteboardAgent {
    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
    fn id(&self) -> &str {
        "PersonalWhiteboard"
    }
    fn name(&self) -> &str {
        "Whiteboard AI"
    }
    fn description(&self) -> &str {
        "Review and propose changes to a personal whiteboard"
    }
    fn prompt_template_name(&self, _: Option<&str>) -> &str {
        "personal_whiteboard"
    }
    fn default_tools(&self) -> Vec<String> {
        TOOLS.iter().map(|name| name.to_string()).collect()
    }
    fn tool_exposure_overrides(&self) -> &AgentToolPolicyOverrides {
        &EXPOSURE
    }
    fn user_context_policy(&self) -> UserContextPolicy {
        UserContextPolicy::empty()
    }
    fn is_readonly(&self) -> bool {
        true
    }
}

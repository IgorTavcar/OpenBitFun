use crate::agentic::agents::{Agent, AgentToolPolicyOverrides, UserContextPolicy};
use crate::agentic::tools::framework::ToolExposure;
use async_trait::async_trait;
use std::sync::LazyLock;

static OPENBITFUN_AGENT_OVERRIDES: LazyLock<AgentToolPolicyOverrides> = LazyLock::new(|| {
    let mut overrides = AgentToolPolicyOverrides::default();
    overrides.insert("OpenBitFunControl".to_string(), ToolExposure::Direct);
    overrides
});

pub struct OpenBitFunAgent;

#[async_trait]
impl Agent for OpenBitFunAgent {
    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
    fn id(&self) -> &str {
        "OpenBitFun"
    }
    fn name(&self) -> &str {
        "OpenBitFun"
    }
    fn description(&self) -> &str {
        "The persistent OpenBitFun product-control assistant"
    }
    fn prompt_template_name(&self, _model_name: Option<&str>) -> &str {
        "openbitfun_agent"
    }
    fn default_tools(&self) -> Vec<String> {
        vec![
            "OpenBitFunControl".into(),
            "AskUserQuestion".into(),
            "ListWorkspaces".into(),
            "ListModels".into(),
            "SessionControl".into(),
            "SessionMessage".into(),
            "SessionHistory".into(),
            "Worktree".into(),
            "Cron".into(),
            "ControlHub".into(),
        ]
    }
    fn tool_exposure_overrides(&self) -> &AgentToolPolicyOverrides {
        &OPENBITFUN_AGENT_OVERRIDES
    }
    fn user_context_policy(&self) -> UserContextPolicy {
        UserContextPolicy::empty()
    }
    fn is_readonly(&self) -> bool {
        false
    }
}

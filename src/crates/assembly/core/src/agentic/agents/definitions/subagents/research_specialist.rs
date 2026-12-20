use crate::agentic::agents::AgentToolPolicyOverrides;
use crate::agentic::tools::framework::ToolExposure;
use crate::define_readonly_subagent_with_overrides;

fn research_specialist_overrides() -> AgentToolPolicyOverrides {
    let mut overrides = AgentToolPolicyOverrides::default();
    overrides.insert("WebSearch".to_string(), ToolExposure::Direct);
    overrides.insert("WebFetch".to_string(), ToolExposure::Direct);
    overrides
}

define_readonly_subagent_with_overrides!(
    ResearchSpecialistAgent,
    "ResearchSpecialist",
    "Research Specialist",
    r#"Read-only subagent for **web research** with `WebSearch`, `WebFetch`, and `Read`. Delegate one focused research role (primary sources, news/timeline, expert analysis, counter-evidence, or competitor profile) so multiple roles run in parallel without polluting parent context. Runs targeted searches, fetches relevant pages, and returns a structured markdown report with claim / URL / direct-quote / authority; the parent owns any file writes."#,
    "research_specialist_agent",
    &["WebSearch", "WebFetch", "Read"],
    research_specialist_overrides()
);

#[cfg(test)]
mod tests {
    use super::ResearchSpecialistAgent;
    use crate::agentic::agents::Agent;

    #[test]
    fn has_web_research_tools() {
        let agent = ResearchSpecialistAgent::new();
        let tools = agent.default_tools();
        assert!(tools.contains(&"WebSearch".to_string()));
        assert!(tools.contains(&"WebFetch".to_string()));
        assert!(tools.contains(&"Read".to_string()));
    }

    #[test]
    fn is_readonly_for_concurrent_dispatch() {
        let agent = ResearchSpecialistAgent::new();
        assert!(
            agent.is_readonly(),
            "ResearchSpecialist must be readonly so multiple specialists can run in parallel via AgentSpawn"
        );
    }

    #[test]
    fn always_uses_default_prompt_template() {
        let agent = ResearchSpecialistAgent::new();
        assert_eq!(
            agent.prompt_template_name(Some("gpt-5.1")),
            "research_specialist_agent"
        );
        assert_eq!(
            agent.prompt_template_name(None),
            "research_specialist_agent"
        );
    }
}

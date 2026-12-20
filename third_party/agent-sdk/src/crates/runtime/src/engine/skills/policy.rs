use super::catalog::{builtin_skill_spec, BuiltinSkillGroup, BuiltinSkillSpec};
use crate::engine::agents::{resolve_mode_config_profile_id, STANDARD_HARNESS_CONFIG_ID};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SkillModeId {
    CodingShared,
    Claw,
    Creative,
    ComputerUse,
    DeepResearch,
    Ultra,
    SwarmWorker,
    Other,
}

impl SkillModeId {
    fn parse(mode_id: &str) -> Self {
        match mode_id.trim() {
            STANDARD_HARNESS_CONFIG_ID => Self::CodingShared,
            "Claw" => Self::Claw,
            "Creative" => Self::Creative,
            "ComputerUse" => Self::ComputerUse,
            "DeepResearch" => Self::DeepResearch,
            "Ultimate" => Self::Ultra,
            "SwarmWorker" => Self::SwarmWorker,
            _ => Self::Other,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PolicyEffect {
    Enable,
    Disable,
}

impl PolicyEffect {
    fn is_enabled(self) -> bool {
        matches!(self, Self::Enable)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SkillSelector {
    Group(BuiltinSkillGroup),
    DirName(&'static str),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SkillPolicyRule {
    selector: SkillSelector,
    effect: PolicyEffect,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ModeSkillPolicy {
    builtin_default: PolicyEffect,
    rules: &'static [SkillPolicyRule],
}

const DISABLE_OFFICE: SkillPolicyRule = SkillPolicyRule {
    selector: SkillSelector::Group(BuiltinSkillGroup::Office),
    effect: PolicyEffect::Disable,
};

const DISABLE_MINIAPP: SkillPolicyRule = SkillPolicyRule {
    selector: SkillSelector::Group(BuiltinSkillGroup::MiniApp),
    effect: PolicyEffect::Disable,
};

const DISABLE_CREATION: SkillPolicyRule = SkillPolicyRule {
    selector: SkillSelector::Group(BuiltinSkillGroup::Creation),
    effect: PolicyEffect::Disable,
};

const DISABLE_DEBUGGING: SkillPolicyRule = SkillPolicyRule {
    selector: SkillSelector::Group(BuiltinSkillGroup::Debugging),
    effect: PolicyEffect::Disable,
};

const DISABLE_COORDINATION: SkillPolicyRule = SkillPolicyRule {
    selector: SkillSelector::Group(BuiltinSkillGroup::Coordination),
    effect: PolicyEffect::Disable,
};

const DISABLE_COMMIT_PUSH_PR: SkillPolicyRule = SkillPolicyRule {
    selector: SkillSelector::DirName("commit-push-pr"),
    effect: PolicyEffect::Disable,
};

// ControlHub's browser domain is the default browser-automation path for modes
// that carry it. SwarmWorker does not, so its narrow policy below exposes
// agent-browser instead.
const DISABLE_COMPUTER_USE: SkillPolicyRule = SkillPolicyRule {
    selector: SkillSelector::Group(BuiltinSkillGroup::ComputerUse),
    effect: PolicyEffect::Disable,
};

const ENABLE_META: SkillPolicyRule = SkillPolicyRule {
    selector: SkillSelector::Group(BuiltinSkillGroup::Meta),
    effect: PolicyEffect::Enable,
};

const ENABLE_COORDINATION: SkillPolicyRule = SkillPolicyRule {
    selector: SkillSelector::Group(BuiltinSkillGroup::Coordination),
    effect: PolicyEffect::Enable,
};

const ENABLE_AGENT_BROWSER: SkillPolicyRule = SkillPolicyRule {
    selector: SkillSelector::DirName("agent-browser"),
    effect: PolicyEffect::Enable,
};

const ENABLE_IM_SEND_MESSAGE: SkillPolicyRule = SkillPolicyRule {
    selector: SkillSelector::DirName("im-send-message"),
    effect: PolicyEffect::Enable,
};

const ENABLE_VISUALIZE: SkillPolicyRule = SkillPolicyRule {
    selector: SkillSelector::DirName("visualize"),
    effect: PolicyEffect::Enable,
};

const ENABLE_WHITEBOARD: SkillPolicyRule = SkillPolicyRule {
    selector: SkillSelector::DirName("whiteboard"),
    effect: PolicyEffect::Enable,
};

const ENABLE_GENERATE_IMAGE: SkillPolicyRule = SkillPolicyRule {
    selector: SkillSelector::DirName("generate-image"),
    effect: PolicyEffect::Enable,
};

const OPEN_META_ONLY_POLICY: ModeSkillPolicy = ModeSkillPolicy {
    builtin_default: PolicyEffect::Disable,
    rules: &[ENABLE_META],
};

const AGENTIC_POLICY: ModeSkillPolicy = ModeSkillPolicy {
    builtin_default: PolicyEffect::Enable,
    rules: &[
        DISABLE_OFFICE,
        DISABLE_COMPUTER_USE,
        DISABLE_MINIAPP,
        DISABLE_CREATION,
        ENABLE_IM_SEND_MESSAGE,
        ENABLE_VISUALIZE,
        ENABLE_WHITEBOARD,
    ],
};

const CLAW_POLICY: ModeSkillPolicy = ModeSkillPolicy {
    builtin_default: PolicyEffect::Enable,
    rules: &[
        DISABLE_COMPUTER_USE,
        DISABLE_MINIAPP,
        DISABLE_CREATION,
        DISABLE_DEBUGGING,
        DISABLE_COMMIT_PUSH_PR,
        ENABLE_IM_SEND_MESSAGE,
        ENABLE_GENERATE_IMAGE,
        ENABLE_VISUALIZE,
        ENABLE_WHITEBOARD,
    ],
};

const DISABLE_SKIN_DESIGNER: SkillPolicyRule = SkillPolicyRule {
    selector: SkillSelector::DirName("openbitfun-skin-designer"),
    effect: PolicyEffect::Disable,
};

const CREATIVE_POLICY: ModeSkillPolicy = ModeSkillPolicy {
    builtin_default: PolicyEffect::Enable,
    rules: &[
        DISABLE_OFFICE,
        DISABLE_COMPUTER_USE,
        DISABLE_DEBUGGING,
        DISABLE_SKIN_DESIGNER,
    ],
};

const COMPUTER_USE_POLICY: ModeSkillPolicy = ModeSkillPolicy {
    builtin_default: PolicyEffect::Disable,
    rules: &[ENABLE_IM_SEND_MESSAGE],
};

const DEEP_RESEARCH_POLICY: ModeSkillPolicy = ModeSkillPolicy {
    builtin_default: PolicyEffect::Disable,
    rules: &[ENABLE_META, ENABLE_COORDINATION, ENABLE_GENERATE_IMAGE],
};

const ULTRA_POLICY: ModeSkillPolicy = ModeSkillPolicy {
    builtin_default: PolicyEffect::Enable,
    rules: &[
        DISABLE_OFFICE,
        DISABLE_COORDINATION,
        DISABLE_COMPUTER_USE,
        DISABLE_MINIAPP,
        DISABLE_CREATION,
        ENABLE_VISUALIZE,
        ENABLE_WHITEBOARD,
    ],
};

const SWARM_WORKER_POLICY: ModeSkillPolicy = ModeSkillPolicy {
    builtin_default: PolicyEffect::Disable,
    rules: &[ENABLE_AGENT_BROWSER],
};

fn policy_for_mode(mode_id: &str) -> ModeSkillPolicy {
    let policy_scope = resolve_mode_config_profile_id(mode_id);
    match SkillModeId::parse(policy_scope.as_ref()) {
        SkillModeId::CodingShared => AGENTIC_POLICY,
        SkillModeId::Claw => CLAW_POLICY,
        SkillModeId::Creative => CREATIVE_POLICY,
        SkillModeId::DeepResearch => DEEP_RESEARCH_POLICY,
        SkillModeId::Ultra => ULTRA_POLICY,
        SkillModeId::SwarmWorker => SWARM_WORKER_POLICY,
        SkillModeId::ComputerUse => COMPUTER_USE_POLICY,
        SkillModeId::Other => OPEN_META_ONLY_POLICY,
    }
}

fn selector_matches(selector: SkillSelector, spec: &BuiltinSkillSpec) -> bool {
    match selector {
        SkillSelector::Group(group) => spec.group == group,
        SkillSelector::DirName(dir_name) => spec.dir_name == dir_name,
    }
}

fn resolve_builtin_default_effect(spec: &BuiltinSkillSpec, mode_id: &str) -> PolicyEffect {
    let policy = policy_for_mode(mode_id);
    let mut current = policy.builtin_default;

    for rule in policy.rules {
        if selector_matches(rule.selector, spec) {
            current = rule.effect;
        }
    }

    current
}

pub fn resolve_builtin_default_enabled(dir_name: &str, mode_id: &str) -> Option<bool> {
    builtin_skill_spec(dir_name)
        .map(|spec| resolve_builtin_default_effect(spec, mode_id).is_enabled())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::agents::{STANDARD_HARNESS_CONFIG_ID, STANDARD_HARNESS_CONFIG_MEMBERS};
    use crate::engine::skills::catalog::BUILTIN_SKILL_SPECS;

    #[test]
    fn visualize_defaults_to_conversational_workflows() {
        for mode in ["Standard", "Ultimate", "Creative", "Claw"] {
            assert_eq!(
                resolve_builtin_default_enabled("visualize", mode),
                Some(true)
            );
        }
        for mode in ["SwarmWorker", "DeepResearch", "ComputerUse"] {
            assert_eq!(
                resolve_builtin_default_enabled("visualize", mode),
                Some(false)
            );
        }
    }

    #[test]
    fn image_generation_defaults_on_in_media_capable_workflows_and_remains_opt_in_for_coding_modes()
    {
        for mode in ["Claw", "Creative", "DeepResearch"] {
            assert_eq!(
                resolve_builtin_default_enabled("generate-image", mode),
                Some(true)
            );
        }
        for mode in [
            "Standard",
            "Ultimate",
            "SwarmWorker",
            "ComputerUse",
            "SomeUnknownMode",
        ] {
            assert_eq!(
                resolve_builtin_default_enabled("generate-image", mode),
                Some(false)
            );
        }
    }

    #[test]
    fn im_send_message_defaults_on_only_for_computer_use_capable_modes() {
        for mode in ["Standard", "Claw", "ComputerUse"] {
            assert_eq!(
                resolve_builtin_default_enabled("im-send-message", mode),
                Some(true),
                "im-send-message should be available in {mode}"
            );
        }
        for mode in [
            "Ultimate",
            "Creative",
            "DeepResearch",
            "SwarmWorker",
            "SomeUnknownMode",
        ] {
            assert_eq!(
                resolve_builtin_default_enabled("im-send-message", mode),
                Some(false),
                "im-send-message should default off in {mode}"
            );
        }
    }

    #[test]
    fn agent_browser_defaults_on_only_for_swarm_worker() {
        for mode_id in [
            "Standard",
            "Claw",
            "Ultimate",
            "Creative",
            "ComputerUse",
            "DeepResearch",
            "Team",
            "SwarmPlanner",
            "SwarmReviewer",
            "SomeUnknownMode",
        ] {
            assert_eq!(
                resolve_builtin_default_enabled("agent-browser", mode_id),
                Some(false),
                "agent-browser should default off for mode {mode_id}"
            );
        }

        assert_eq!(
            resolve_builtin_default_enabled("agent-browser", "SwarmWorker"),
            Some(true),
            "agent-browser should be available in SwarmWorker"
        );
    }

    #[test]
    fn swarm_agents_expose_only_their_requested_builtin_skills_by_default() {
        for spec in BUILTIN_SKILL_SPECS {
            assert_eq!(
                resolve_builtin_default_enabled(spec.dir_name, "Ultimate"),
                Some(matches!(
                    spec.dir_name,
                    "plan"
                        | "debug"
                        | "commit-push-pr"
                        | "find-skills"
                        | "writing-skills"
                        | "create-agent"
                        | "visualize"
                        | "whiteboard"
                )),
                "Ultimate has unexpected default exposure for {}",
                spec.dir_name
            );
            assert_eq!(
                resolve_builtin_default_enabled(spec.dir_name, "SwarmWorker"),
                Some(spec.dir_name == "agent-browser"),
                "SwarmWorker has unexpected default exposure for {}",
                spec.dir_name
            );
        }
    }

    #[test]
    fn claw_and_standard_expose_expected_builtin_skills_by_default() {
        for spec in BUILTIN_SKILL_SPECS {
            assert_eq!(
                resolve_builtin_default_enabled(spec.dir_name, "Standard"),
                Some(matches!(
                    spec.dir_name,
                    "plan"
                        | "multitask"
                        | "debug"
                        | "commit-push-pr"
                        | "find-skills"
                        | "writing-skills"
                        | "create-agent"
                        | "im-send-message"
                        | "visualize"
                        | "whiteboard"
                )),
                "Standard has unexpected default exposure for {}",
                spec.dir_name
            );
            assert_eq!(
                resolve_builtin_default_enabled(spec.dir_name, "Claw"),
                Some(matches!(
                    spec.dir_name,
                    "plan"
                        | "multitask"
                        | "find-skills"
                        | "writing-skills"
                        | "create-agent"
                        | "im-send-message"
                        | "generate-image"
                        | "visualize"
                        | "whiteboard"
                        | "ppt-design"
                )),
                "Claw has unexpected default exposure for {}",
                spec.dir_name
            );
        }
    }

    #[test]
    fn shared_coding_modes_use_their_profile_builtin_skill_defaults() {
        for spec in BUILTIN_SKILL_SPECS {
            let expected =
                resolve_builtin_default_enabled(spec.dir_name, STANDARD_HARNESS_CONFIG_ID);
            for mode_id in STANDARD_HARNESS_CONFIG_MEMBERS {
                assert_eq!(
                    resolve_builtin_default_enabled(spec.dir_name, mode_id),
                    expected,
                    "builtin skill {} differs for shared coding mode {}",
                    spec.dir_name,
                    mode_id
                );
            }
        }
    }

    #[test]
    fn debug_skill_defaults_on_only_in_coding_modes() {
        for mode_id in ["Standard", "Ultimate"] {
            assert_eq!(
                resolve_builtin_default_enabled("debug", mode_id),
                Some(true),
                "debug should default on for coding mode {mode_id}"
            );
        }

        for mode_id in [
            "Claw",
            "Creative",
            "ComputerUse",
            "DeepResearch",
            "SwarmWorker",
            "Team",
            "SomeUnknownMode",
        ] {
            assert_eq!(
                resolve_builtin_default_enabled("debug", mode_id),
                Some(false),
                "debug should default off outside Standard/Ultimate: {mode_id}"
            );
        }
    }

    #[test]
    fn multitask_skill_replaces_multitask_mode_in_non_swarm_workflows() {
        for mode_id in ["Standard", "Claw", "Creative", "DeepResearch"] {
            assert_eq!(
                resolve_builtin_default_enabled("multitask", mode_id),
                Some(true),
                "multitask should be available in {mode_id}"
            );
        }

        for mode_id in ["ComputerUse", "Ultimate", "SwarmWorker", "SomeUnknownMode"] {
            assert_eq!(
                resolve_builtin_default_enabled("multitask", mode_id),
                Some(false),
                "multitask should remain opt-in in {mode_id}"
            );
        }
    }

    #[test]
    fn plan_skill_defaults_on_for_planning_capable_workflows() {
        for mode_id in ["Standard", "Claw", "Creative", "Ultimate"] {
            assert_eq!(
                resolve_builtin_default_enabled("plan", mode_id),
                Some(true),
                "plan should be available in {mode_id}"
            );
        }

        for mode_id in [
            "ComputerUse",
            "DeepResearch",
            "SwarmWorker",
            "SwarmPlanner",
            "SwarmReviewer",
            "SomeUnknownMode",
        ] {
            assert_eq!(
                resolve_builtin_default_enabled("plan", mode_id),
                Some(false),
                "plan should remain opt-in or unavailable in {mode_id}"
            );
        }
    }

    #[test]
    fn product_creation_skills_default_only_in_creative_mode() {
        for skill in ["miniapp-dev", "openbitfun-frontend-dev"] {
            for mode_id in [
                "Standard",
                "Claw",
                "Creative",
                "ComputerUse",
                "DeepResearch",
                "Ultimate",
                "SwarmWorker",
                "SomeUnknownMode",
            ] {
                assert_eq!(
                    resolve_builtin_default_enabled(skill, mode_id),
                    Some(mode_id == "Creative"),
                    "creation skill {skill} has unexpected default exposure in {mode_id}"
                );
            }
        }
    }
}

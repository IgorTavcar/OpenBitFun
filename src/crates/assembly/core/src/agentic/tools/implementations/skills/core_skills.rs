//! Short, always-discoverable entries when FindSkill replaces the full catalog.
//! Keep them in the same snapshot as other listings, including after compaction.
use super::mode_overrides::{load_globally_disabled_user_skills, load_user_mode_skill_overrides};
use super::policy::resolve_builtin_default_enabled;
use crate::agentic::agents::{get_agent_registry, get_embedded_prompt};
use crate::agentic::tools::framework::ToolUseContext;
use crate::agentic::tools::manifest_resolver::resolve_visible_tools;
use crate::agentic::tools::product_runtime::GetToolSpecTool;
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use openbitfun_agent_runtime::skill_agent_snapshot::SkillSnapshotEntry;
use openbitfun_agent_tools::GetToolSpecDeferredToolSummary;
use openbitfun_tool_packs::WHITEBOARD_SCENE_TOOLS;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};

pub(crate) const WHITEBOARD_KEY: &str = "user::openbitfun-system::whiteboard";

pub(crate) struct SkillInstructions {
    start: &'static str,
    end: &'static str,
}

pub(crate) const WHITEBOARD_INSTRUCTIONS: SkillInstructions = SkillInstructions {
    start: "<whiteboard_instructions>\n",
    end: "\n</whiteboard_instructions>",
};
pub(crate) const VISUALIZE_INSTRUCTIONS: SkillInstructions = SkillInstructions {
    start: "<visualize_instructions>\n",
    end: "\n</visualize_instructions>",
};

/// Rebuilt from the actual model request, never persisted as a session flag.
/// Clones share successful loads within this one tool batch.
#[derive(Clone, Debug, Default)]
pub(crate) struct VisibleSkillContents(Arc<Mutex<HashSet<[u8; 32]>>>);

tokio::task_local! {
    pub(crate) static VISIBLE_SKILLS: VisibleSkillContents;
}

impl VisibleSkillContents {
    pub(crate) fn from_messages(messages: &[crate::util::types::Message]) -> Self {
        // RunCode can print the Skill payload's content without the native
        // Skill wrapper. Only the instructions actually printed count.
        let mut digests = HashSet::new();
        for text in messages
            .iter()
            .filter(|m| {
                m.role == "tool"
                    && matches!(m.name.as_deref(), Some("Skill" | "RunCode"))
                    && m.is_error != Some(true)
            })
            .filter_map(|m| m.content.as_deref())
        {
            for instructions in [WHITEBOARD_INSTRUCTIONS, VISUALIZE_INSTRUCTIONS] {
                for body in text.split(instructions.start).skip(1) {
                    if let Some((content, _)) = body.split_once(instructions.end) {
                        digests.insert(instructions.digest(content));
                    }
                }
            }
        }
        Self(Arc::new(Mutex::new(digests)))
    }
}

impl SkillInstructions {
    fn digest(&self, content: &str) -> [u8; 32] {
        Sha256::new()
            .chain_update(self.start)
            .chain_update(content)
            .finalize()
            .into()
    }

    /// Only reuse a complete, identical body. A truncated result or a change
    /// in the permitted tool catalog must allow a fresh load.
    pub(crate) fn reuse_or_wrap(&self, content: &mut String) -> bool {
        let reused = VISIBLE_SKILLS
            .try_with(|visible| {
                let digest = self.digest(content);
                visible
                    .0
                    .lock()
                    .is_ok_and(|mut loaded| !loaded.insert(digest))
            })
            .unwrap_or(false);
        if !reused {
            content.insert_str(0, self.start);
            content.push_str(self.end);
        }
        reused
    }
}

/// Use the same contextual catalog as GetToolSpec, including runtime restrictions.
/// Loading instructions never grants access to a board or to a tool.
pub(crate) async fn whiteboard_catalog(context: &ToolUseContext) -> Option<String> {
    if !context.custom_data.contains_key("whiteboardContext") {
        return None;
    }
    let mode = context.agent_type.as_deref()?;
    let policy = get_agent_registry()
        .get_agent_tool_policy(mode, context.workspace_id())
        .await;
    let visible =
        resolve_visible_tools(&policy.allowed_tools, &policy.exposure_overrides, context).await;
    let summaries: Vec<_> = visible
        .deferred_tools
        .iter()
        .filter(|tool| WHITEBOARD_SCENE_TOOLS.contains(&tool.name()))
        .map(|tool| GetToolSpecDeferredToolSummary {
            name: tool.name().to_owned(),
            short_description: Some(tool.short_description()),
        })
        .collect();
    GetToolSpecTool::build_deferred_tools_context_section(&summaries)
}

pub(crate) async fn append_whiteboard_guidance(
    content: &mut String,
    context: &ToolUseContext,
) -> OpenBitFunResult<()> {
    let catalog = whiteboard_catalog(context).await.ok_or_else(|| OpenBitFunError::tool("No whiteboard tools are available for deferred loading in this session and workspace. Use directly available tools if listed."))?;
    let prompt = get_embedded_prompt("session_whiteboard")
        .ok_or_else(|| OpenBitFunError::tool("Missing built-in whiteboard instructions"))?;
    content.push_str("\n\n");
    content.push_str(prompt.trim());
    content.push_str("\n\nLoad each needed schema with GetToolSpec before using CallDeferredTool. In code mode use the corresponding deferred APIs in the tool guide.\n");
    content.push_str(&catalog);
    Ok(())
}

/// Resolve only this built-in entry. Scanning the workspace on each model request
/// would defeat on-demand discovery.
pub(crate) async fn whiteboard_entry(mode: &str) -> Option<SkillSnapshotEntry> {
    if !matches!(mode, "Standard" | "Creative" | "Claw" | "Ultimate")
        || resolve_builtin_default_enabled("whiteboard", mode) != Some(true)
    {
        return None;
    }
    let disabled = load_globally_disabled_user_skills()
        .await
        .unwrap_or_default();
    let overrides = load_user_mode_skill_overrides(mode)
        .await
        .unwrap_or_default();
    if disabled
        .iter()
        .chain(&overrides.disabled_skills)
        .any(|s| s == WHITEBOARD_KEY)
    {
        return None;
    }
    Some(SkillSnapshotEntry {
        name: "whiteboard".into(),
        description: format!(
            r#"Create or revise editable diagrams, Mermaid, notes, charts and slides on this conversation's whiteboard. Load with Skill(command: "{WHITEBOARD_KEY}") unless its instructions are still visible."#
        ),
        location: WHITEBOARD_KEY.into(),
    })
}

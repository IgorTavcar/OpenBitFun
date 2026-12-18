//! FindSkill tool — on-demand discovery of installed skills without packing all
//! skill descriptions into the initial prompt.

use crate::agentic::tools::framework::{
    Tool, ToolExposure, ToolRenderOptions, ToolResult, ToolUseContext, ValidationResult,
};
use crate::util::errors::OpenBitFunResult;
use async_trait::async_trait;
use serde_json::{json, Value};

use super::skills::core_skills::{whiteboard_catalog, WHITEBOARD_KEY};
use super::skills::{get_skill_registry, SkillInfo, SkillLocation};

pub const FIND_SKILL_TOOL_NAME: &str = "FindSkill";
const DEFAULT_LIMIT: usize = 15;
const MAX_LIMIT: usize = 50;

pub struct FindSkillTool;

impl FindSkillTool {
    pub fn new() -> Self {
        Self
    }

    fn render_description() -> String {
        r#"Search or list installed skills (project, user, and built-in) for this workspace and mode.

Call this before specialized workflows (planning, debugging, PR/commit, diagrams/visualizations, presentations, MiniApps, skill/agent authoring, or domain-specific tasks) when a reusable skill may apply. Omit `query` (or pass `""`) to list available skills.
If the user already named a skill (e.g. `[$SkillName]` or `/skill`), call `Skill` directly instead of searching first.
Returns ranked skill metadata; call `Skill` with the returned `name` (or `key`) to load its instructions."#
            .to_string()
    }
}

impl Default for FindSkillTool {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl Tool for FindSkillTool {
    fn name(&self) -> &str {
        FIND_SKILL_TOOL_NAME
    }

    async fn description(&self) -> OpenBitFunResult<String> {
        Ok(Self::render_description())
    }

    fn short_description(&self) -> String {
        "Search or list installed skills available to load with Skill.".to_string()
    }

    fn default_exposure(&self) -> ToolExposure {
        ToolExposure::Direct
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "x-property-order": ["query", "limit"],
            "properties": {
                "query": {
                    "type": "string",
                    "description": "Keywords or brief task description to match against skill names and descriptions. Omit or leave empty to list available skills."
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 50,
                    "description": "Maximum number of matching skills to return (default 15, max 50)."
                }
            },
            "additionalProperties": false
        })
    }

    fn output_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "query": { "type": "string" },
                "total_available": { "type": "integer" },
                "returned": { "type": "integer" },
                "skills": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "name": { "type": "string" },
                            "key": { "type": "string" },
                            "level": { "type": "string" },
                            "description": { "type": "string" },
                            "argument_hint": { "type": "string" }
                        },
                        "required": ["name", "key", "level", "description"]
                    }
                },
                "note": { "type": "string" }
            },
            "required": ["query", "total_available", "returned", "skills"],
            "additionalProperties": false
        })
    }

    fn is_readonly(&self) -> bool {
        true
    }

    fn is_concurrency_safe(&self, _input: Option<&Value>) -> bool {
        true
    }

    fn invalidates_tool_preflight(&self) -> bool {
        false
    }

    async fn validate_input(
        &self,
        input: &Value,
        _context: Option<&ToolUseContext>,
    ) -> ValidationResult {
        if let Some(query) = input.get("query") {
            if !query.is_string() {
                return ValidationResult {
                    result: false,
                    message: Some("query must be a string".to_string()),
                    error_code: Some(400),
                    meta: None,
                };
            }
        }
        if let Some(limit) = input.get("limit") {
            let valid = limit
                .as_u64()
                .is_some_and(|n| (1..=MAX_LIMIT as u64).contains(&n));
            if !valid {
                return ValidationResult {
                    result: false,
                    message: Some(format!(
                        "limit must be an integer between 1 and {MAX_LIMIT}"
                    )),
                    error_code: Some(400),
                    meta: None,
                };
            }
        }
        ValidationResult {
            result: true,
            message: None,
            error_code: None,
            meta: None,
        }
    }

    fn render_tool_use_message(&self, input: &Value, _options: &ToolRenderOptions) -> String {
        let query = input
            .get("query")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if query.is_empty() {
            "Listing installed skills...".to_string()
        } else {
            format!("Searching installed skills for \"{query}\"...")
        }
    }

    async fn call_impl(
        &self,
        input: &Value,
        context: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<ToolResult>> {
        let query = input
            .get("query")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let limit = input
            .get("limit")
            .and_then(Value::as_u64)
            .map(|n| (n as usize).clamp(1, MAX_LIMIT))
            .unwrap_or(DEFAULT_LIMIT);

        let registry = get_skill_registry();
        let remote_without_fs = context.is_remote() && context.ws_fs().is_none();
        let mut skills = if context.is_remote() {
            if let Some(fs) = context.ws_fs() {
                let root = context
                    .workspace
                    .as_ref()
                    .map(|w| w.root_path_string())
                    .unwrap_or_default();
                registry
                    .get_implicitly_invocable_skills_for_remote_workspace(
                        fs,
                        &root,
                        context.agent_type.as_deref(),
                    )
                    .await
            } else {
                registry
                    .get_implicitly_invocable_skills_for_workspace(
                        None,
                        context.agent_type.as_deref(),
                    )
                    .await
            }
        } else {
            registry
                .get_implicitly_invocable_skills_for_workspace(
                    context.workspace.as_ref(),
                    context.agent_type.as_deref(),
                )
                .await
        };

        if skills.iter().any(|skill| skill.key == WHITEBOARD_KEY)
            && whiteboard_catalog(context).await.is_none()
        {
            skills.retain(|skill| skill.key != WHITEBOARD_KEY);
        }
        let total_available = skills.len();
        let matched = rank_skills(skills, query, limit);
        let returned = matched.len();

        let skill_entries: Vec<Value> = matched
            .iter()
            .map(|skill| {
                let mut obj = json!({
                    "name": skill.name,
                    "key": skill.key,
                    "level": skill_level_label(skill.level),
                    "description": compact_description(&skill.description),
                });
                if let Some(hint) = skill
                    .argument_hint
                    .as_deref()
                    .map(str::trim)
                    .filter(|h| !h.is_empty())
                {
                    obj["argument_hint"] = Value::String(hint.to_string());
                }
                obj
            })
            .collect();

        let note = remote_without_fs.then(|| {
            "Project-level skills on the remote host could not be indexed because workspace I/O is unavailable; only user-level and built-in skills are shown.".to_string()
        });

        let assistant_text =
            render_find_skill_assistant_text(query, total_available, &matched, note.as_deref());

        let mut data = json!({
            "query": query,
            "total_available": total_available,
            "returned": returned,
            "skills": skill_entries,
        });
        if let Some(note_text) = note {
            data["note"] = Value::String(note_text);
        }

        Ok(vec![ToolResult::Result {
            data,
            result_for_assistant: Some(assistant_text),
            image_attachments: None,
        }])
    }
}

fn skill_level_label(level: SkillLocation) -> &'static str {
    level.as_str()
}

fn compact_description(description: &str) -> String {
    let normalized = description.split_whitespace().collect::<Vec<_>>().join(" ");
    const MAX_CHARS: usize = 360;
    if normalized.chars().count() <= MAX_CHARS {
        return normalized;
    }
    let truncated: String = normalized.chars().take(MAX_CHARS - 1).collect();
    format!("{}…", truncated.trim_end())
}

fn rank_skills(skills: Vec<SkillInfo>, query: &str, limit: usize) -> Vec<SkillInfo> {
    if query.is_empty() {
        return skills.into_iter().take(limit).collect();
    }

    let query_lower = query.to_lowercase();
    let tokens = tokenize_query(&query_lower);

    let mut scored: Vec<(i32, SkillInfo)> = skills
        .into_iter()
        .filter_map(|skill| {
            let score = score_skill(&skill, &query_lower, &tokens);
            (score > 0).then_some((score, skill))
        })
        .collect();

    // Stable deterministic tie-breaking: score desc, project before user, name asc, key asc.
    scored.sort_by(|(score_a, a), (score_b, b)| {
        score_b
            .cmp(score_a)
            .then_with(|| level_rank(a.level).cmp(&level_rank(b.level)))
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.key.cmp(&b.key))
    });

    scored
        .into_iter()
        .take(limit)
        .map(|(_, skill)| skill)
        .collect()
}

fn level_rank(level: SkillLocation) -> u8 {
    match level {
        SkillLocation::Project => 0,
        SkillLocation::User => 1,
    }
}

fn tokenize_query(query_lower: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut ascii_buf = String::new();
    let mut cjk_buf = String::new();

    let flush_ascii = |buf: &mut String, out: &mut Vec<String>| {
        if !buf.is_empty() {
            out.push(std::mem::take(buf));
        }
    };
    let flush_cjk = |buf: &mut String, out: &mut Vec<String>| {
        if !buf.is_empty() {
            let s = std::mem::take(buf);
            let chars: Vec<char> = s.chars().collect();
            if chars.len() <= 2 {
                out.push(s);
            } else {
                out.push(s);
                for win in chars.windows(2) {
                    out.push(win.iter().collect());
                }
            }
        }
    };

    for ch in query_lower.chars() {
        if ch.is_ascii_alphanumeric() {
            flush_cjk(&mut cjk_buf, &mut tokens);
            ascii_buf.push(ch);
        } else if is_cjk(ch) {
            flush_ascii(&mut ascii_buf, &mut tokens);
            cjk_buf.push(ch);
        } else {
            flush_ascii(&mut ascii_buf, &mut tokens);
            flush_cjk(&mut cjk_buf, &mut tokens);
        }
    }
    flush_ascii(&mut ascii_buf, &mut tokens);
    flush_cjk(&mut cjk_buf, &mut tokens);
    tokens.sort();
    tokens.dedup();
    tokens
}

fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0x3040..=0x30FF | 0xAC00..=0xD7AF
    )
}

fn score_skill(skill: &SkillInfo, query_lower: &str, tokens: &[String]) -> i32 {
    let name_lower = skill.name.to_lowercase();
    let key_lower = skill.key.to_lowercase();
    let desc_lower = skill.description.to_lowercase();

    let mut score = 0;
    if name_lower == query_lower || key_lower == query_lower {
        score += 1000;
    } else if name_lower.starts_with(query_lower) {
        score += 500;
    } else if name_lower.contains(query_lower) {
        score += 300;
    }
    if desc_lower.contains(query_lower) {
        score += 180;
    }

    let name_words: Vec<&str> = name_lower
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();

    for token in tokens {
        if token.chars().count() < 2 && !is_cjk(token.chars().next().unwrap_or(' ')) {
            continue;
        }
        if name_words.iter().any(|w| *w == token) {
            score += 120;
        } else if name_lower.contains(token.as_str()) {
            score += 80;
        } else if key_lower.contains(token.as_str()) {
            score += 40;
        }
        if desc_lower.contains(token.as_str()) {
            score += 35;
        }
    }

    score
}

fn render_find_skill_assistant_text(
    query: &str,
    total_available: usize,
    skills: &[SkillInfo],
    note: Option<&str>,
) -> String {
    let mut out = String::new();
    if skills.is_empty() {
        if query.is_empty() {
            out.push_str("No installed skills are enabled for this workspace and mode.");
        } else {
            out.push_str(&format!(
                "No installed skills matched \"{query}\" ({total_available} available; call FindSkill with empty query to list all)."
            ));
        }
    } else {
        if query.is_empty() {
            out.push_str(&format!(
                "Available skills ({} of {}):\n",
                skills.len(),
                total_available
            ));
        } else {
            out.push_str(&format!(
                "Matching skills for \"{query}\" ({} of {} available):\n",
                skills.len(),
                total_available
            ));
        }
        for skill in skills {
            let desc = compact_description(&skill.description);
            let level = skill_level_label(skill.level);
            if let Some(hint) = skill
                .argument_hint
                .as_deref()
                .map(str::trim)
                .filter(|h| !h.is_empty())
            {
                out.push_str(&format!(
                    "- {} [{}] (args: {}): {}\n",
                    skill.name, level, hint, desc
                ));
            } else {
                out.push_str(&format!("- {} [{}]: {}\n", skill.name, level, desc));
            }
        }
        out.push_str("Use `Skill` with `command: \"<name>\"` to load a skill's full instructions.");
    }
    if let Some(note) = note {
        out.push_str("\n\nNote: ");
        out.push_str(note);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agentic::WorkspaceBinding;
    use std::fs;
    use std::path::PathBuf;

    fn local_context(root: PathBuf, agent_type: Option<&str>) -> ToolUseContext {
        ToolUseContext {
            tool_call_id: None,
            agent_type: agent_type.map(str::to_string),
            session_id: None,
            dialog_turn_id: None,
            workspace: Some(WorkspaceBinding::new(None, root)),
            loaded_deferred_tool_specs: Vec::new(),
            model_client: None,
            primary_model_facts: tool_runtime::context::PrimaryModelFacts::default(),
            custom_data: Default::default(),
            computer_use_host: None,
            runtime_tool_restrictions: Default::default(),
            runtime_handles: openbitfun_runtime_ports::ToolRuntimeHandles::new(None, None),
        }
    }

    #[tokio::test]
    async fn whiteboard_discovery_requires_the_current_sessions_board() {
        let temp = tempfile::tempdir().unwrap();
        let mut ctx = local_context(temp.path().into(), Some("Standard"));
        ctx.workspace = Some(WorkspaceBinding::new(Some("ws".into()), temp.path().into()));
        ctx.custom_data.insert(
            "whiteboardContext".into(),
            json!({"sessionId":"chat","workspaceId":"ws","scope":"session"})
                .to_string()
                .into(),
        );
        for (session, expected) in [("other", false), ("chat", true)] {
            ctx.session_id = Some(session.into());
            let res = FindSkillTool::new()
                .call_impl(&json!({ "query": "whiteboard" }), &ctx)
                .await
                .unwrap();
            let ToolResult::Result { data, .. } = &res[0] else {
                panic!("missing search results")
            };
            assert_eq!(
                data["skills"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|s| s["key"] == WHITEBOARD_KEY),
                expected
            );
        }
    }

    #[tokio::test]
    async fn find_skill_lists_and_searches_project_and_builtin_skills() {
        let temp = tempfile::tempdir().unwrap();
        let skill_dir = temp.path().join(".openbitfun/skills/release-checklist");
        fs::create_dir_all(&skill_dir).unwrap();
        fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: release-checklist\ndescription: Run pre-release changelog and tag verification steps.\n---\nBody.",
        )
        .unwrap();

        let tool = FindSkillTool::new();
        assert!(tool.is_readonly());
        assert!(tool.is_concurrency_safe(None));
        assert!(!tool.invalidates_tool_preflight());

        let ctx = local_context(temp.path().to_path_buf(), Some("Standard"));
        let res = tool
            .call_impl(&json!({ "query": "changelog release" }), &ctx)
            .await
            .unwrap();
        let ToolResult::Result {
            data,
            result_for_assistant,
            ..
        } = &res[0]
        else {
            panic!("expected tool result");
        };
        let skills = data["skills"].as_array().unwrap();
        assert!(!skills.is_empty());
        assert_eq!(skills[0]["name"], "release-checklist");
        assert!(result_for_assistant
            .as_deref()
            .unwrap()
            .contains("release-checklist"));

        // Empty query lists available skills including builtins.
        let list_res = tool.call_impl(&json!({}), &ctx).await.unwrap();
        let ToolResult::Result { data, .. } = &list_res[0] else {
            panic!("expected tool result");
        };
        assert!(data["total_available"].as_u64().unwrap() >= 2);
    }

    #[tokio::test]
    async fn find_skill_matches_cjk_keywords() {
        let temp = tempfile::tempdir().unwrap();
        let skill_dir = temp.path().join(".openbitfun/skills/ppt-helper");
        fs::create_dir_all(&skill_dir).unwrap();
        fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: ppt-helper\ndescription: 制作演示文稿与幻灯片排版指南。\n---\nBody.",
        )
        .unwrap();

        let tool = FindSkillTool::new();
        let ctx = local_context(temp.path().to_path_buf(), Some("Standard"));
        let res = tool
            .call_impl(&json!({ "query": "幻灯片" }), &ctx)
            .await
            .unwrap();
        let ToolResult::Result { data, .. } = &res[0] else {
            panic!("expected tool result");
        };
        let names: Vec<&str> = data["skills"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|s| s["name"].as_str())
            .collect();
        assert!(names.contains(&"ppt-helper"));
    }
}

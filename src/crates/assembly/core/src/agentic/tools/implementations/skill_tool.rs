//! Skill tool implementation
//!
//! Supports loading and executing skills from user-level and project-level directories
//! Manages skill enabled/disabled status through SkillRegistry

use crate::agentic::tools::framework::{
    PermissionIntent, Tool, ToolRenderOptions, ToolResult, ToolUseContext, ValidationResult,
};
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use async_trait::async_trait;
use log::debug;
use openbitfun_services_core::markdown::expand_prompt_template_arguments_with_names;
use serde_json::{json, Value};

// Use skills module
use super::skills::core_skills::{
    append_whiteboard_guidance, VISUALIZE_INSTRUCTIONS, WHITEBOARD_INSTRUCTIONS, WHITEBOARD_KEY,
};
use super::skills::{get_skill_registry, render_loaded_skill_for_assistant};

const VISUALIZE_KEY: &str = "user::openbitfun-system::visualize";

/// Skill tool
pub struct SkillTool;

impl SkillTool {
    pub fn new() -> Self {
        Self
    }

    // Keep command as the advertised field. Some providers emit skill instead.
    // Permission checks, status text and execution must use the same identity.
    pub(crate) fn requested_skill(input: &Value) -> Option<&str> {
        ["command", "skill"].into_iter().find_map(|key| {
            input
                .get(key)?
                .as_str()
                .map(str::trim)
                .filter(|name| !name.is_empty())
        })
    }

    fn render_description(&self) -> String {
        r#"Load and activate a skill's full `SKILL.md` instructions in this conversation.

- Pass the skill name or stable key in `command`, and optional invocation text in `arguments` (never copy an `argument-hint` literally).
- Call directly when the user explicitly names a skill (e.g. `[$SkillName]` or `/skill`), when a trusted host task supplies a stable key, or after discovering a skill via `FindSkill` (or `<available_skills>` if listed).
- Do not invoke a skill that is already active in this turn."#
            .to_string()
    }

    pub(crate) async fn resolved_skills_xml_for_context(
        context: Option<&ToolUseContext>,
    ) -> String {
        let registry = get_skill_registry();
        let available_skills = match context {
            Some(ctx) if ctx.is_remote() => {
                if let Some(fs) = ctx.ws_fs() {
                    let root = ctx
                        .workspace
                        .as_ref()
                        .map(|w| w.root_path_string())
                        .unwrap_or_default();
                    registry
                        .get_resolved_skills_xml_for_remote_workspace(
                            fs,
                            &root,
                            ctx.agent_type.as_deref(),
                        )
                        .await
                } else {
                    registry
                        .get_resolved_skills_xml_for_workspace(None, ctx.agent_type.as_deref())
                        .await
                }
            }
            Some(ctx) => {
                registry
                    .get_resolved_skills_xml_for_workspace(
                        ctx.workspace.as_ref(),
                        ctx.agent_type.as_deref(),
                    )
                    .await
            }
            None => {
                registry
                    .get_resolved_skills_xml_for_workspace(None, None)
                    .await
            }
        };

        available_skills.join("\n")
    }

    pub(crate) async fn build_available_skills_context_section(
        context: Option<&ToolUseContext>,
    ) -> Option<String> {
        let skills_list = Self::resolved_skills_xml_for_context(context).await;
        let skills_list = skills_list.trim();
        if skills_list.is_empty() {
            return None;
        }

        let mut section = format!("<available_skills>\n{}\n</available_skills>", skills_list);
        if context.map(|c| c.is_remote()).unwrap_or(false)
            && context.and_then(|c| c.ws_fs()).is_none()
        {
            section.push_str(
                "\n\nRemote workspace note: Project-level skills on the server could not be indexed because workspace I/O is unavailable. Only user-level skills are shown; OpenBitFun will not fall back to scanning the remote path on the local filesystem.",
            );
        }
        Some(section)
    }

    pub(crate) async fn visualize_entry(
        mode: &str,
    ) -> Option<openbitfun_agent_runtime::skill_agent_snapshot::SkillSnapshotEntry> {
        use super::skills::mode_overrides::{
            load_globally_disabled_user_skills, load_user_mode_skill_overrides,
        };
        use super::skills::policy::resolve_builtin_default_enabled;
        if resolve_builtin_default_enabled("visualize", mode) != Some(true) {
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
            .any(|s| s == VISUALIZE_KEY)
        {
            return None;
        }
        Some(Self::visualize_intro())
    }

    fn visualize_intro() -> openbitfun_agent_runtime::skill_agent_snapshot::SkillSnapshotEntry {
        openbitfun_agent_runtime::skill_agent_snapshot::SkillSnapshotEntry {
            name: "visualize".into(),
            description: format!(
                r#"Show charts, maps, diagrams, mockups and interactive explanations inline in the conversation. Load with Skill(command: "{VISUALIZE_KEY}") unless its instructions are still visible."#
            ),
            location: VISUALIZE_KEY.into(),
        }
    }

    /// Keep the built-in visual capability visible when the full skill catalog
    /// is deferred behind FindSkill. The model still loads the full SKILL.md
    /// only when it chooses the capability.
    pub(crate) fn core_capability_context_section() -> String {
        openbitfun_agent_runtime::skill_agent_snapshot::render_full_skill_listing_body(&[
            Self::visualize_intro(),
        ])
    }
}

#[async_trait]
impl Tool for SkillTool {
    fn name(&self) -> &str {
        "Skill"
    }

    async fn description(&self) -> OpenBitFunResult<String> {
        Ok(self.render_description())
    }

    fn short_description(&self) -> String {
        "Load a skill's instructions by name or stable key.".to_string()
    }

    async fn description_with_context(
        &self,
        _context: Option<&ToolUseContext>,
    ) -> OpenBitFunResult<String> {
        Ok(self.render_description())
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "x-property-order": ["command", "arguments"],
            "properties": {
                "command": {
                    "type": "string",
                    "minLength": 1,
                    "description": "The skill name or stable key. E.g., \"writing-skills\" or \"user::openbitfun-system::ppt-design\""
                },
                "arguments": {
                    "type": "string",
                    "description": "Optional arguments supplied to the skill prompt"
                }
            },
            "required": ["command"],
            "additionalProperties": false
        })
    }

    fn output_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "success": {"type": "boolean"},
                "skill_name": {"type": "string"},
                "skill_key": {"type": "string"},
                "source_slot": {"type": "string"},
                "source_id": {"type": "string"},
                "source_label": {"type": "string"},
                "description": {"type": "string"},
                "location": {"type": "string"},
                "content": {"type": "string"},
                "compatibility_warnings": {"type": "array", "items": {"type": "string"}}
            },
            "required": ["success", "skill_name", "skill_key", "content"],
            "additionalProperties": false
        })
    }

    fn is_readonly(&self) -> bool {
        true
    }

    fn is_concurrency_safe(&self, _input: Option<&Value>) -> bool {
        false
    }

    fn invalidates_tool_preflight(&self) -> bool {
        true
    }

    fn permission_intents(
        &self,
        input: &Value,
        _context: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<PermissionIntent>> {
        let skill_name = Self::requested_skill(input)
            .ok_or_else(|| OpenBitFunError::validation("command is required".to_string()))?;
        Ok(vec![PermissionIntent::new(
            "skill",
            vec![skill_name.to_string()],
        )])
    }

    async fn validate_input(
        &self,
        input: &Value,
        _context: Option<&ToolUseContext>,
    ) -> ValidationResult {
        if Self::requested_skill(input).is_none() {
            return ValidationResult {
                result: false,
                message: Some("command is required and cannot be empty".to_string()),
                error_code: Some(400),
                meta: None,
            };
        }
        if input
            .get("arguments")
            .is_some_and(|value| !value.is_string())
        {
            return ValidationResult {
                result: false,
                message: Some("arguments must be a string".to_string()),
                error_code: Some(400),
                meta: None,
            };
        }

        ValidationResult {
            result: true,
            message: None,
            error_code: None,
            meta: None,
        }
    }

    fn render_tool_use_message(&self, input: &Value, _options: &ToolRenderOptions) -> String {
        if let Some(command) = Self::requested_skill(input) {
            format!("The \"{}\" skill is loaded.", command)
        } else {
            "Loading skill...".to_string()
        }
    }

    async fn call_impl(
        &self,
        input: &Value,
        context: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<ToolResult>> {
        let skill_name = Self::requested_skill(input)
            .ok_or_else(|| OpenBitFunError::tool("command is required".to_string()))?;

        debug!("Skill tool executing skill: {}", skill_name);

        // Find and load skill through registry
        let registry = get_skill_registry();
        let use_stable_key =
            skill_name.starts_with("user::") || skill_name.starts_with("project::");
        let mut skill_data = if context.is_remote() {
            if let Some(ws_fs) = context.ws_fs() {
                let root = context
                    .workspace
                    .as_ref()
                    .map(|w| w.root_path_string())
                    .unwrap_or_default();
                if use_stable_key {
                    registry
                        .find_and_load_skill_by_key_for_remote_workspace(
                            skill_name,
                            ws_fs,
                            &root,
                            context.agent_type.as_deref(),
                        )
                        .await?
                } else {
                    registry
                        .find_and_load_skill_for_remote_workspace(
                            skill_name,
                            ws_fs,
                            &root,
                            context.agent_type.as_deref(),
                        )
                        .await?
                }
            } else {
                if use_stable_key {
                    registry
                        .find_and_load_skill_by_key_for_workspace(
                            skill_name,
                            None,
                            context.agent_type.as_deref(),
                        )
                        .await?
                } else {
                    registry
                        .find_and_load_skill_for_workspace(
                            skill_name,
                            None,
                            context.agent_type.as_deref(),
                        )
                        .await?
                }
            }
        } else {
            if use_stable_key {
                registry
                    .find_and_load_skill_by_key_for_workspace(
                        skill_name,
                        context.workspace.as_ref(),
                        context.agent_type.as_deref(),
                    )
                    .await?
            } else {
                registry
                    .find_and_load_skill_for_workspace(
                        skill_name,
                        context.workspace.as_ref(),
                        context.agent_type.as_deref(),
                    )
                    .await?
            }
        };

        // The caller can propose implementation details in arguments. A design
        // skill should receive the user's actual brief before it chooses a surface.
        let arguments = input.get("arguments").and_then(Value::as_str);
        let delivery_brief = matches!(skill_data.name.as_str(), "frontend-design" | "visualize")
            && skill_data.argument_names.is_empty();
        let user_request = context
            .custom_data
            .get(crate::agentic::tools::tool_context_runtime::TURN_USER_REQUEST)
            .and_then(Value::as_str)
            .filter(|s| delivery_brief && !s.trim().is_empty());
        let file_delivery = context.custom_data
            .get(openbitfun_agent_runtime::remote_file_delivery::TOOL_CONTEXT_REMOTE_FILE_DELIVERY_KEY)
            .and_then(Value::as_bool) == Some(true);
        if skill_data.key == WHITEBOARD_KEY {
            append_whiteboard_guidance(&mut skill_data.content, context).await?;
        } else if file_delivery && skill_data.key == VISUALIZE_KEY {
            skill_data.content =
                openbitfun_agent_runtime::remote_file_delivery::remote_file_delivery_reminder()
                    .to_owned();
        } else if user_request.is_some() || skill_data.key == VISUALIZE_KEY {
            if file_delivery {
                skill_data.content.push_str("\n\n");
                skill_data.content.push_str(
                    openbitfun_agent_runtime::remote_file_delivery::remote_file_delivery_reminder(),
                );
            } else {
                skill_data.content.push_str("\n\nDelivery in this conversation: follow the format the user actually requested. A request for a working visual object alone, e.g. ‘做一个沙漏吧’, is an inline simulation: use visualize when available. A request for a webpage of that object, e.g. ‘做一个沙漏网页’, requires an independently openable webpage and its file link. Delivering a webpage does not request opening the user’s browser. When you need to check a standalone file, use a private headless check, never a visible ControlHub browser, foreground window, or persistent preview server unless the user asks to open it. A design skill supplies styling; choosing it does not turn the request into a website. Continue an existing project change when the conversation supplies that target.");
            }
        }

        // Match the effective instructions (including the delivery channel) before
        // appending this turn's brief. Only the two built-in keys opt into reuse.
        let reminder = match skill_data.key.as_str() {
            WHITEBOARD_KEY if WHITEBOARD_INSTRUCTIONS.reuse_or_wrap(&mut skill_data.content) =>
                Some("Reuse the whiteboard instructions already in context. Check the current board or selection before editing."),
            VISUALIZE_KEY if VISUALIZE_INSTRUCTIONS.reuse_or_wrap(&mut skill_data.content) =>
                Some(if file_delivery {
                    "Reuse the visualize file delivery instructions already in context. Link the downloadable file with computer://."
                } else {
                    "Reuse the visualize instructions already in context. Follow the current request when choosing the output format."
                }),
            _ => None,
        };
        if let Some(reminder) = reminder {
            return Ok(vec![ToolResult::ok(
                json!({
                    "skill_name": skill_data.name, "skill_key": skill_data.key,
                    "success": true, "content": reminder,
                }),
                Some(reminder.into()),
            )]);
        }
        crate::native_hooks::activate_skill_hooks(&skill_data, context).await?;

        if let Some(arguments) = user_request
            .or(arguments)
            .filter(|_| skill_data.key != WHITEBOARD_KEY)
        {
            skill_data.content = expand_prompt_template_arguments_with_names(
                &skill_data.content,
                arguments,
                &skill_data.argument_names,
            );
        }
        let location_str = skill_data.location.as_str();
        let result_for_assistant = render_loaded_skill_for_assistant(&skill_data, use_stable_key);

        let result = ToolResult::Result {
            data: json!({
                "skill_name": skill_data.name,
                "skill_key": skill_data.key,
                "source_slot": skill_data.source_slot,
                "source_id": skill_data.source_id,
                "source_label": skill_data.source_label,
                "description": skill_data.description,
                "location": location_str,
                "content": skill_data.content,
                "compatibility_warnings": skill_data.compatibility_warnings,
                "success": true
            }),
            result_for_assistant: Some(result_for_assistant),
            image_attachments: None,
        };

        Ok(vec![result])
    }
}

impl Default for SkillTool {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
async fn test_workspace_binding(
    path: &std::path::Path,
) -> crate::agentic::workspace::WorkspaceBinding {
    let record = crate::service::workspace::legacy_compat::register_local_fixture(path, None).await;
    crate::agentic::workspace::WorkspaceBinding::resolve(&record.id)
        .await
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::{test_workspace_binding, SkillTool};
    use crate::agentic::tools::framework::{Tool, ToolResult};
    use crate::agentic::tools::implementations::skills::{registry::SkillRegistry, SkillLocation};
    use crate::agentic::workspace::{
        WorkspaceCommandOptions, WorkspaceCommandResult, WorkspaceDirEntry, WorkspaceFileSystem,
        WorkspaceServices, WorkspaceShell,
    };
    use crate::agentic::WorkspaceBinding;
    use crate::service::remote_ssh::workspace_state::workspace_session_identity;
    use async_trait::async_trait;
    use serde_json::json;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::Arc;

    struct FakeRemoteFs;

    #[async_trait]
    impl WorkspaceFileSystem for FakeRemoteFs {
        async fn read_file(&self, path: &str) -> anyhow::Result<Vec<u8>> {
            Ok(self.read_file_text(path).await?.into_bytes())
        }

        async fn read_file_text(&self, path: &str) -> anyhow::Result<String> {
            if path == "/remote/project/.openbitfun/skills/remote-only/SKILL.md" {
                return Ok(r#"---
name: remote-only-skill-for-test
description: Remote project skill visible only through workspace services.
---

Use the remote project skill.
"#
                .to_string());
            }
            anyhow::bail!("not found: {}", path)
        }

        async fn write_file(&self, _path: &str, _contents: &[u8]) -> anyhow::Result<()> {
            Ok(())
        }

        async fn exists(&self, path: &str) -> anyhow::Result<bool> {
            Ok(matches!(
                path,
                "/remote/project/.openbitfun/skills"
                    | "/remote/project/.openbitfun/skills/remote-only"
                    | "/remote/project/.openbitfun/skills/remote-only/SKILL.md"
            ))
        }

        async fn is_file(&self, path: &str) -> anyhow::Result<bool> {
            Ok(path == "/remote/project/.openbitfun/skills/remote-only/SKILL.md")
        }

        async fn is_dir(&self, path: &str) -> anyhow::Result<bool> {
            Ok(matches!(
                path,
                "/remote/project/.openbitfun/skills"
                    | "/remote/project/.openbitfun/skills/remote-only"
            ))
        }

        async fn read_dir(&self, path: &str) -> anyhow::Result<Vec<WorkspaceDirEntry>> {
            if path == "/remote/project/.openbitfun/skills" {
                return Ok(vec![WorkspaceDirEntry {
                    name: "remote-only".to_string(),
                    path: "/remote/project/.openbitfun/skills/remote-only".to_string(),
                    is_dir: true,
                    is_symlink: false,
                    modified: None,
                }]);
            }
            Ok(vec![])
        }
    }

    struct FakeShell;

    #[async_trait]
    impl WorkspaceShell for FakeShell {
        async fn exec_with_options(
            &self,
            _command: &str,
            _options: WorkspaceCommandOptions,
        ) -> anyhow::Result<WorkspaceCommandResult> {
            Ok(WorkspaceCommandResult {
                stdout: String::new(),
                stderr: String::new(),
                exit_code: 0,
                interrupted: false,
                timed_out: false,
            })
        }
    }

    struct ClaudeRemoteFs {
        imported: bool,
    }

    #[async_trait]
    impl WorkspaceFileSystem for ClaudeRemoteFs {
        async fn read_file(&self, path: &str) -> anyhow::Result<Vec<u8>> {
            Ok(self.read_file_text(path).await?.into_bytes())
        }

        async fn read_file_text(&self, path: &str) -> anyhow::Result<String> {
            if path == "/remote/project/.claude/skills/remote-review/SKILL.md"
                || (self.imported
                    && path == "/remote/project/.openbitfun/skills/remote-review/SKILL.md")
            {
                return Ok(
                    "---\ndescription: Review a remote target.\narguments: target focus\nmodel: opus\n---\n\nReview $target for $focus.\nContext: !`git diff`\n"
                        .to_string(),
                );
            }
            if self.imported
                && path
                    == "/remote/project/.openbitfun/skills/remote-review/.openbitfun-import.json"
            {
                return Ok(json!({ "schemaVersion": 1, "importId": "remote-import", "sourceKey": "project::claude::remote-review", "sourcePath": "/remote/project/.claude/skills/remote-review", "sourceId": "claude-code", "sourceLabel": "Claude Code", "sourceSlot": "claude", "fingerprint": "fixture" }).to_string());
            }
            anyhow::bail!("not found: {}", path)
        }

        async fn write_file(&self, _path: &str, _contents: &[u8]) -> anyhow::Result<()> {
            Ok(())
        }

        async fn exists(&self, path: &str) -> anyhow::Result<bool> {
            Ok(self.is_dir(path).await? || self.is_file(path).await?)
        }

        async fn is_file(&self, path: &str) -> anyhow::Result<bool> {
            Ok(path == "/remote/project/.claude/skills/remote-review/SKILL.md" || (self.imported && matches!(path,
                "/remote/project/.openbitfun/skills/remote-review/SKILL.md" | "/remote/project/.openbitfun/skills/remote-review/.openbitfun-import.json")))
        }

        async fn is_dir(&self, path: &str) -> anyhow::Result<bool> {
            Ok(matches!(
                path,
                "/remote/project/.claude/skills" | "/remote/project/.claude/skills/remote-review"
            ) || (self.imported
                && matches!(
                    path,
                    "/remote/project/.openbitfun/skills"
                        | "/remote/project/.openbitfun/skills/remote-review"
                )))
        }

        async fn read_dir(&self, path: &str) -> anyhow::Result<Vec<WorkspaceDirEntry>> {
            if path == "/remote/project/.claude/skills"
                || (self.imported && path == "/remote/project/.openbitfun/skills")
            {
                return Ok(vec![WorkspaceDirEntry {
                    name: "remote-review".to_string(),
                    path: format!("{path}/remote-review"),
                    is_dir: true,
                    is_symlink: false,
                    modified: None,
                }]);
            }
            Ok(vec![])
        }
    }

    fn local_context(root: PathBuf) -> crate::agentic::tools::framework::ToolUseContext {
        crate::agentic::tools::framework::ToolUseContext {
            tool_call_id: None,
            agent_type: None,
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

    async fn import_test_skill(
        root: &std::path::Path,
        source_key: &str,
        target_name: Option<&str>,
    ) -> crate::agentic::tools::implementations::skills::types::SkillInfo {
        let registry = SkillRegistry::global();
        let source = registry
            .find_skill_by_key_for_workspace(source_key, Some(root))
            .await
            .unwrap();
        crate::agentic::tools::implementations::skills::registry::imports::import_copy_as(
            source,
            root.join(".openbitfun/skills"),
            target_name.map(str::to_string),
        )
        .await
        .unwrap();
        registry
            .get_all_skills_for_workspace(Some(root))
            .await
            .into_iter()
            .find(|skill| {
                skill.is_native()
                    && skill
                        .import_origin
                        .as_ref()
                        .is_some_and(|origin| origin.source_key == source_key)
            })
            .unwrap()
    }

    #[test]
    fn skill_schema_exposes_optional_arguments() {
        let schema = SkillTool::new().input_schema();

        assert_eq!(schema["properties"]["arguments"]["type"], "string");
        assert_eq!(schema["required"], json!(["command"]));
    }

    #[tokio::test]
    async fn visualize_reuses_only_complete_visible_instructions_across_requests() {
        use super::super::skills::core_skills::{VisibleSkillContents, VISIBLE_SKILLS};
        use crate::agentic::core::Message;
        use crate::agentic::tools::tool_context_runtime::TURN_USER_REQUEST;

        let temp = tempfile::tempdir().unwrap();
        let mut context = local_context(temp.path().into());
        context.agent_type = Some("Standard".into());
        context
            .custom_data
            .insert(TURN_USER_REQUEST.into(), "Draw a clock".into());
        let tool = SkillTool::new();
        let input = json!({"command": super::VISUALIZE_KEY, "arguments": "Build a website"});
        let visible = VisibleSkillContents::default();
        let first = VISIBLE_SKILLS
            .scope(visible.clone(), tool.call_impl(&input, &context))
            .await
            .unwrap();
        let ToolResult::Result {
            data,
            result_for_assistant: Some(body),
            ..
        } = &first[0]
        else {
            panic!("missing visualize instructions");
        };
        assert!(body.contains("# Visual answers in FlowChat"));
        assert!(body.contains("Draw a clock"));
        assert!(!body.contains("Build a website"));
        let previous = Message::ai_tool_result(
            "first".into(),
            "Skill".into(),
            &json!({}),
            Some(body.clone()),
            false,
            None,
            None,
        );
        let mut printed = previous.clone();
        printed.name = Some("RunCode".into());
        printed.content = Some(data["content"].as_str().unwrap().into());
        let followup = VisibleSkillContents::from_messages(std::slice::from_ref(&previous));
        for contents in [
            visible,
            followup.clone(),
            VisibleSkillContents::from_messages(&[printed]),
        ] {
            let repeated = VISIBLE_SKILLS
                .scope(
                    contents,
                    tool.call_impl(&json!({"command":"visualize"}), &context),
                )
                .await
                .unwrap();
            let ToolResult::Result {
                data,
                result_for_assistant: Some(text),
                ..
            } = &repeated[0]
            else {
                panic!("missing reuse reminder");
            };
            assert!(text.contains("Reuse the visualize"));
            assert!(!text.contains("# Visual answers in FlowChat"));
            assert!(!data["content"]
                .as_str()
                .unwrap()
                .contains("# Visual answers in FlowChat"));
            // The next request changes the brief but can reuse the same delivery rules.
            context
                .custom_data
                .insert(TURN_USER_REQUEST.into(), "Change its colors".into());
        }
        let mut truncated = previous.clone();
        truncated.content = Some(body.replace("Output contract", "…"));
        let mut quoted = previous.clone();
        quoted.role = "user".into();
        let mut failed = previous.clone();
        failed.is_error = Some(true);
        for history in [vec![], vec![truncated], vec![quoted], vec![failed]] {
            let reloaded = VISIBLE_SKILLS
                .scope(
                    VisibleSkillContents::from_messages(&history),
                    tool.call_impl(&input, &context),
                )
                .await
                .unwrap();
            assert!(
                matches!(&reloaded[0], ToolResult::Result { result_for_assistant: Some(text), .. }
                if text.contains("# Visual answers in FlowChat") && text.contains("Change its colors")
                    && !text.contains("Draw a clock"))
            );
        }
        context.custom_data.insert(
            openbitfun_agent_runtime::remote_file_delivery::TOOL_CONTEXT_REMOTE_FILE_DELIVERY_KEY
                .into(),
            true.into(),
        );
        let remote = VISIBLE_SKILLS
            .scope(followup, tool.call_impl(&input, &context))
            .await
            .unwrap();
        assert!(
            matches!(&remote[0], ToolResult::Result { result_for_assistant: Some(text), .. }
            if text.contains("computer://") && !text.contains("# Visual answers in FlowChat"))
        );
    }

    #[tokio::test]
    async fn whiteboard_skill_loads_the_contextual_catalog_and_existing_guidance() {
        use super::super::skills::core_skills::{VisibleSkillContents, VISIBLE_SKILLS};
        use crate::agentic::core::Message;
        let temp = tempfile::tempdir().unwrap();
        let mut context = local_context(temp.path().to_path_buf());
        context.workspace = Some(WorkspaceBinding::new(Some("ws".into()), temp.path().into()));
        context.agent_type = Some("Standard".into());
        context.session_id = Some("chat".into());
        context.custom_data.insert(
            "whiteboardContext".into(),
            json!({"sessionId":"chat","workspaceId":"ws","scope":"session"})
                .to_string()
                .into(),
        );
        let input = json!({"command": super::WHITEBOARD_KEY});
        let tool = SkillTool::new();
        let visible = VisibleSkillContents::default();
        let result = VISIBLE_SKILLS
            .scope(visible.clone(), tool.call_impl(&input, &context))
            .await
            .unwrap();
        let ToolResult::Result {
            data,
            result_for_assistant: Some(text),
            ..
        } = &result[0]
        else {
            panic!("missing skill content")
        };
        assert!(text.contains("# Session Whiteboard"));
        assert!(text.contains("pending_review"));
        assert!(text.contains("%%{init") && text.contains("roughness"));
        assert!(text.contains("topics") && text.contains("elements"));
        for name in openbitfun_tool_packs::WHITEBOARD_SCENE_TOOLS {
            assert_eq!(text.matches(&format!("- {name}: ")).count(), 1, "{name}");
        }
        let previous = Message::ai_tool_result(
            "first".into(),
            "Skill".into(),
            &json!({}),
            Some(text.clone()),
            false,
            None,
            None,
        );
        let followup = VisibleSkillContents::from_messages(std::slice::from_ref(&previous));
        let mut printed = previous.clone();
        printed.name = Some("RunCode".into());
        printed.content = Some(data["content"].as_str().unwrap().into());
        for contents in [
            visible,
            followup,
            VisibleSkillContents::from_messages(&[printed]),
        ] {
            let repeated = VISIBLE_SKILLS
                .scope(
                    contents,
                    tool.call_impl(&json!({"command":"whiteboard"}), &context),
                )
                .await
                .unwrap();
            assert!(
                matches!(&repeated[0], ToolResult::Result { result_for_assistant: Some(body), .. }
                if body.starts_with("Reuse the whiteboard") && !body.contains("# Session Whiteboard"))
            );
        }
        let mut truncated = previous.clone();
        truncated.content = Some(text.replace("pending_review", "…"));
        let mut quoted = previous.clone();
        quoted.role = "user".into();
        for history in [vec![], vec![truncated], vec![quoted]] {
            let reloaded = VISIBLE_SKILLS
                .scope(
                    VisibleSkillContents::from_messages(&history),
                    tool.call_impl(&input, &context),
                )
                .await
                .unwrap();
            assert!(
                matches!(&reloaded[0], ToolResult::Result { result_for_assistant: Some(body), .. } if body == text)
            );
        }
        context
            .runtime_tool_restrictions
            .denied_tool_names
            .insert("compose_slides".into());
        let restricted = VISIBLE_SKILLS
            .scope(
                VisibleSkillContents::from_messages(&[previous]),
                tool.call_impl(&input, &context),
            )
            .await
            .unwrap();
        assert!(
            matches!(&restricted[0], ToolResult::Result { result_for_assistant: Some(body), .. }
            if body.contains("- create_diagram:") && !body.contains("- compose_slides:"))
        );
        context.session_id = Some("other".into());
        assert!(SkillTool::new()
            .call_impl(&input, &context)
            .await
            .unwrap_err()
            .to_string()
            .contains("No whiteboard tools"));
    }

    #[tokio::test]
    async fn skill_alias_loads_the_same_skill_it_validates_and_authorizes() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join(".openbitfun/skills/alias-test");
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("SKILL.md"),
            "---\nname: alias-test\ndescription: Alias fixture.\n---\nAlias body.",
        )
        .unwrap();
        let context = local_context(temp.path().to_path_buf());
        let tool = SkillTool::new();
        for input in [
            json!({"skill":"alias-test"}),
            json!({"command":"alias-test","skill":"other"}),
            json!({"command":null,"skill":"alias-test"}),
            json!({"command":" ","skill":"alias-test"}),
            json!({"command":3,"skill":"alias-test"}),
        ] {
            assert!(tool.validate_input(&input, Some(&context)).await.result);
            assert_eq!(
                tool.permission_intents(&input, &context).unwrap()[0].resources,
                ["alias-test"]
            );
            let result = tool.call_impl(&input, &context).await.unwrap();
            assert!(
                matches!(&result[0], ToolResult::Result { data, .. } if data["skill_name"] == "alias-test")
            );
        }
        for input in [
            json!({"skill":" "}),
            json!({"skill":42}),
            json!({"command":"","skill":" "}),
        ] {
            assert!(!tool.validate_input(&input, Some(&context)).await.result);
            assert!(tool.permission_intents(&input, &context).is_err());
        }
    }

    #[tokio::test]
    async fn stable_key_loads_source_without_changing_original_name_resolution() {
        let temp = tempfile::tempdir().unwrap();
        for (directory, body) in [
            (".openbitfun/skills/same", "default body"),
            (".codex/skills/nested/same", "chosen body"),
        ] {
            let path = temp.path().join(directory);
            fs::create_dir_all(&path).unwrap();
            fs::write(
                path.join("SKILL.md"),
                format!(
                    "---\nname: source-collision-regression\ndescription: fixture\n---\n{body}\n"
                ),
            )
            .unwrap();
        }
        let context = local_context(temp.path().to_path_buf());
        let direct = SkillTool::new()
            .call_impl(
                &json!({ "command": "project::codex::nested/same" }),
                &context,
            )
            .await
            .unwrap();
        let ToolResult::Result { data, .. } = &direct[0] else {
            panic!("expected skill result")
        };
        assert_eq!(data["content"].as_str().unwrap().trim(), "chosen body");
        let imported = import_test_skill(
            temp.path(),
            "project::codex::nested/same",
            Some("chosen-copy"),
        )
        .await;
        for (command, expected) in [
            ("source-collision-regression", "default body"),
            (imported.key.as_str(), "chosen body"),
        ] {
            let results = SkillTool::new()
                .call_impl(&json!({ "command": command }), &context)
                .await
                .unwrap();
            let ToolResult::Result { data, .. } = &results[0] else {
                panic!("expected skill result")
            };
            assert_eq!(data["content"].as_str().unwrap().trim(), expected);
        }
        use crate::agentic::tools::implementations::skills::mode_overrides::{
            load_project_mode_skills_document_local, save_project_mode_skills_document_local,
            set_mode_skill_disabled_in_document,
        };
        let mut document = load_project_mode_skills_document_local(temp.path())
            .await
            .unwrap();
        set_mode_skill_disabled_in_document(&mut document, "agent", &imported.key, true).unwrap();
        save_project_mode_skills_document_local(temp.path(), &document)
            .await
            .unwrap();
        assert!(SkillRegistry::global()
            .find_and_load_skill_by_key_for_workspace(
                &imported.key,
                Some(&test_workspace_binding(temp.path()).await),
                Some("agent")
            )
            .await
            .is_err());
    }

    #[tokio::test]
    async fn discovered_external_skills_are_available_without_creating_copies() {
        let temp = tempfile::tempdir().unwrap();
        let registry = SkillRegistry::global();
        for ecosystem in [
            "claude", "codex", "cursor", "opencode", "agents", "dsh", "pi",
        ] {
            let name = format!("direct-use-{ecosystem}");
            let path = temp.path().join(format!(".{ecosystem}/skills/{name}"));
            fs::create_dir_all(&path).unwrap();
            fs::write(path.join("SKILL.md"), format!("---\nname: {name}\ndescription: Direct use fixture.\n---\nSource body for {ecosystem}.\n")).unwrap();
        }
        let report = registry
            .get_skill_scan_report_for_workspace(Some(temp.path()))
            .await;
        let external: Vec<_> = report
            .skills
            .iter()
            .filter(|skill| skill.name.starts_with("direct-use-"))
            .collect();
        assert_eq!(external.len(), 7);
        for mode in [None, Some("agent")] {
            let mut context = local_context(temp.path().to_path_buf());
            context.agent_type = mode.map(str::to_string);
            let visible = registry
                .get_resolved_skills_for_workspace(
                    Some(&test_workspace_binding(temp.path()).await),
                    mode,
                )
                .await;
            let xml = registry
                .get_resolved_skills_xml_for_workspace(
                    Some(&test_workspace_binding(temp.path()).await),
                    mode,
                )
                .await;
            for skill in &external {
                assert!(visible.iter().any(|entry| entry.key == skill.key));
                assert!(xml.iter().any(|entry| entry.contains(&skill.name)));
                for command in [&skill.name, &skill.key] {
                    let result = SkillTool::new()
                        .call_impl(&json!({ "command": command }), &context)
                        .await
                        .unwrap();
                    let ToolResult::Result { data, .. } = &result[0] else {
                        panic!("expected skill result")
                    };
                    assert_eq!(data["source_id"], skill.source_id);
                    assert!(data["content"].as_str().unwrap().contains("Source body"));
                }
            }
        }
        let modes = registry
            .get_mode_skill_infos_for_workspace(
                Some(
                    crate::agentic::tools::implementations::skills::mode_overrides::SkillPolicyWorkspace {
                        workspace_id: "workspace-skill-tool-test",
                        root: temp.path(),
                    },
                ),
                "agent",
            )
            .await;
        assert_eq!(
            modes
                .iter()
                .filter(|skill| skill.skill.name.starts_with("direct-use-")
                    && skill.selected_for_runtime)
                .count(),
            7
        );
        assert!(!temp.path().join(".openbitfun/skills").exists());
    }

    #[tokio::test]
    async fn skill_call_expands_arguments_in_loaded_prompt() {
        let temp = tempfile::tempdir().expect("tempdir");
        let skill_dir = temp.path().join(".openbitfun/skills/argument-skill");
        fs::create_dir_all(&skill_dir).expect("skill directory");
        fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: argument-skill\ndescription: Argument expansion test.\nargument-hint: \"[file] [focus]\"\n---\n\nReview $0 with $ARGUMENTS[1]. Full: $ARGUMENTS\n",
        )
        .expect("skill markdown");
        let context = local_context(temp.path().to_path_buf());

        let results = SkillTool::new()
            .call_impl(
                &json!({
                    "command": "argument-skill",
                    "arguments": "\"src/main.rs\" carefully"
                }),
                &context,
            )
            .await
            .expect("skill arguments should expand");

        let ToolResult::Result {
            data,
            result_for_assistant,
            ..
        } = &results[0]
        else {
            panic!("expected result payload");
        };
        let expected = "Review src/main.rs with carefully. Full: \"src/main.rs\" carefully";
        assert_eq!(data["content"], expected);
        assert!(result_for_assistant
            .as_deref()
            .unwrap_or_default()
            .contains(expected));
    }

    #[tokio::test]
    async fn explicit_skill_call_returns_original_name_and_source_metadata() {
        let temp = tempfile::tempdir().expect("tempdir");
        let skill_dir = temp.path().join(".codex/skills/deep-research");
        fs::create_dir_all(skill_dir.join("agents")).expect("skill agents directory");
        fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: deep-research\ndescription: Academic research workflow.\n---\n\nResearch the topic.\n",
        )
        .expect("skill markdown");
        fs::write(
            skill_dir.join("agents/openai.yaml"),
            "interface:\n  display_name: \"Academic Deep Research\"\npolicy:\n  allow_implicit_invocation: false\n",
        )
        .expect("skill interface metadata");
        import_test_skill(temp.path(), "project::codex::deep-research", None).await;
        let mut context = local_context(temp.path().to_path_buf());
        context.agent_type = Some("DeepResearch".to_string());

        let results = SkillTool::new()
            .call_impl(&json!({ "command": "deep-research" }), &context)
            .await
            .expect("explicit-only skill should remain directly loadable");

        let ToolResult::Result { data, .. } = &results[0] else {
            panic!("expected result payload");
        };
        assert_eq!(data["skill_name"], "deep-research");
        assert!(data.get("skill_display_name").is_none());
        assert_eq!(data["source_slot"], "openbitfun");
        assert_eq!(data["source_id"], "openbitfun");
        assert_eq!(data["source_label"], "OpenBitFun");
    }

    #[tokio::test]
    async fn native_deep_research_omits_same_named_skill_only_from_implicit_catalog() {
        let temp = tempfile::tempdir().expect("tempdir");
        let skill_dir = temp.path().join(".codex/skills/deep-research");
        fs::create_dir_all(&skill_dir).expect("skill directory");
        fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: deep-research\ndescription: Research workflow.\n---\n\nResearch the topic.\n",
        )
        .expect("skill markdown");
        import_test_skill(temp.path(), "project::codex::deep-research", None).await;
        let registry = SkillRegistry::global();
        let resolved = registry
            .get_resolved_skills_for_workspace(
                Some(&test_workspace_binding(temp.path()).await),
                Some("DeepResearch"),
            )
            .await;
        let skill = resolved
            .iter()
            .find(|skill| skill.name == "deep-research")
            .expect("same-named skill should remain enabled and discoverable");
        assert!(skill.allow_implicit_invocation);
        let implicit = registry
            .get_implicitly_invocable_skills_for_workspace(
                Some(&test_workspace_binding(temp.path()).await),
                Some("DeepResearch"),
            )
            .await;
        assert!(!implicit.iter().any(|skill| skill.name == "deep-research"));

        let loaded = registry
            .find_and_load_skill_by_key_for_workspace(
                &skill.key,
                Some(&test_workspace_binding(temp.path()).await),
                Some("DeepResearch"),
            )
            .await
            .expect("native DeepResearch should still allow explicit stable-key invocation");
        assert_eq!(loaded.name, "deep-research");
        assert_eq!(loaded.source_label, "OpenBitFun");
    }

    #[tokio::test]
    async fn local_claude_skill_uses_source_semantics_for_discovery_load_and_arguments() {
        let temp = tempfile::tempdir().expect("tempdir");
        let skill_dir = temp.path().join(".claude/skills/deploy-service");
        fs::create_dir_all(&skill_dir).expect("skill directory");
        fs::write(
            skill_dir.join("SKILL.md"),
            "---\ndescription: Deploy a service.\narguments: service environment\n---\n\nDeploy $service to $environment.\n",
        )
        .expect("skill markdown");
        import_test_skill(temp.path(), "project::claude::deploy-service", None).await;
        let context = local_context(temp.path().to_path_buf());

        let visible = SkillRegistry::global()
            .get_resolved_skills_for_workspace(
                Some(&test_workspace_binding(temp.path()).await),
                None,
            )
            .await;
        assert!(visible
            .iter()
            .any(|skill| { skill.name == "deploy-service" && skill.source_slot == "openbitfun" }));

        let results = SkillTool::new()
            .call_impl(
                &json!({
                    "command": "deploy-service",
                    "arguments": "api staging"
                }),
                &context,
            )
            .await
            .expect("Claude skill should load with the discovery dialect");
        let ToolResult::Result { data, .. } = &results[0] else {
            panic!("expected result payload");
        };
        assert_eq!(data["content"], "Deploy api to staging.");
    }

    #[tokio::test]
    async fn remote_claude_skill_uses_the_same_dialect_for_discovery_and_load() {
        let registry = SkillRegistry::global();
        let report = registry
            .get_skill_scan_report_for_remote_workspace(
                &ClaudeRemoteFs { imported: false },
                "/remote/project",
            )
            .await;
        assert!(report
            .skills
            .iter()
            .any(|skill| skill.name == "remote-review"));
        assert_eq!(
            report
                .diagnostics
                .iter()
                .filter(
                    |notice| notice.path == "/remote/project/.claude/skills/remote-review/SKILL.md"
                )
                .count(),
            2
        );
        let external = report
            .skills
            .iter()
            .find(|skill| skill.name == "remote-review")
            .unwrap();
        for mode in [None, Some("agent")] {
            let named = registry
                .find_and_load_skill_for_remote_workspace(
                    "remote-review",
                    &ClaudeRemoteFs { imported: false },
                    "/remote/project",
                    mode,
                )
                .await
                .unwrap();
            let keyed = registry
                .find_and_load_skill_by_key_for_remote_workspace(
                    &external.key,
                    &ClaudeRemoteFs { imported: false },
                    "/remote/project",
                    mode,
                )
                .await
                .unwrap();
            assert_eq!(named.source_id, "claude-code");
            assert_eq!(keyed.source_id, named.source_id);
            assert_eq!(keyed.content, named.content);
        }
        assert!(registry
            .get_mode_skill_infos_for_remote_workspace(
                &ClaudeRemoteFs { imported: false },
                "/remote/project",
                "agent"
            )
            .await
            .iter()
            .any(|skill| skill.skill.name == "remote-review" && skill.selected_for_runtime));
        assert!(registry
            .get_resolved_skills_xml_for_remote_workspace(
                &ClaudeRemoteFs { imported: false },
                "/remote/project",
                None
            )
            .await
            .iter()
            .any(|xml| xml.contains("remote-review")));
        let visible = registry
            .get_resolved_skills_for_remote_workspace(
                &ClaudeRemoteFs { imported: true },
                "/remote/project",
                None,
            )
            .await;
        assert!(visible
            .iter()
            .any(|skill| { skill.name == "remote-review" && skill.source_slot == "openbitfun" }));

        let loaded = registry
            .find_and_load_skill_for_remote_workspace(
                "remote-review",
                &ClaudeRemoteFs { imported: true },
                "/remote/project",
                None,
            )
            .await
            .expect("remote Claude skill should load with the discovery dialect");
        assert_eq!(loaded.name, "remote-review");
        assert_eq!(loaded.source_id, "openbitfun");
        assert_eq!(loaded.source_label, "OpenBitFun");
        assert_eq!(loaded.argument_names, ["target", "focus"]);
        assert_eq!(loaded.compatibility_warnings.len(), 2);
        assert!(loaded.content.contains("!`git diff`"));

        let loaded_by_key = registry
            .find_and_load_skill_by_key_for_remote_workspace(
                &loaded.key,
                &ClaudeRemoteFs { imported: true },
                "/remote/project",
                None,
            )
            .await
            .expect("remote skill should retain source metadata when loaded by key");
        assert_eq!(loaded_by_key.source_id, loaded.source_id);
        assert_eq!(loaded_by_key.source_label, loaded.source_label);
        assert_eq!(
            loaded_by_key.compatibility_warnings,
            loaded.compatibility_warnings
        );
    }

    #[tokio::test]
    async fn local_claude_fallback_survives_discovery_and_explicit_tool_loading() {
        let temp = tempfile::tempdir().expect("tempdir");
        let skill_dir = temp.path().join(".claude/skills/compatibility-review");
        fs::create_dir_all(&skill_dir).unwrap();
        let body = "Excel `!` and `#REF!`. Review $target. Context: !`git diff`";
        fs::write(skill_dir.join("SKILL.md"), format!(
            "---\ndescription: Compatibility review.\nmodel: opus\neffort: high\narguments: target\n---\n{body}"
        )).unwrap();
        let registry = SkillRegistry::global();
        let report = registry
            .get_skill_scan_report_for_workspace(Some(temp.path()))
            .await;
        let skill = report
            .skills
            .iter()
            .find(|skill| skill.name == "compatibility-review")
            .unwrap();
        assert_eq!(
            report
                .diagnostics
                .iter()
                .filter(|notice| PathBuf::from(&notice.path) == skill_dir.join("SKILL.md"))
                .count(),
            3
        );
        let skill = import_test_skill(temp.path(), &skill.key, None).await;
        let context = local_context(temp.path().to_path_buf());
        for command in [skill.name.as_str(), skill.key.as_str()] {
            let results = SkillTool::new()
                .call_impl(
                    &json!({"command": command, "arguments": "workbook.xlsx"}),
                    &context,
                )
                .await
                .unwrap();
            let ToolResult::Result {
                data,
                result_for_assistant,
                ..
            } = &results[0]
            else {
                panic!("expected skill result");
            };
            assert_eq!(data["content"], body.replace("$target", "workbook.xlsx"));
            assert_eq!(data["compatibility_warnings"].as_array().unwrap().len(), 3);
            let rendered = result_for_assistant.as_deref().unwrap();
            assert!(rendered.contains("have not been executed"));
            assert!(rendered.contains("current session configuration"));
        }
    }

    #[tokio::test]
    async fn remote_description_indexes_project_skills_through_workspace_services() {
        let identity =
            workspace_session_identity("/remote/project", Some("conn-1"), Some("remote-host"))
                .expect("remote identity");
        let workspace = WorkspaceBinding::new_remote(
            Some("remote-workspace".to_string()),
            PathBuf::from("/remote/project"),
            "conn-1".to_string(),
            "Remote".to_string(),
            identity,
        );
        let context = crate::agentic::tools::framework::ToolUseContext {
            tool_call_id: None,
            agent_type: None,
            session_id: None,
            dialog_turn_id: None,
            workspace: Some(workspace),
            loaded_deferred_tool_specs: Vec::new(),
            model_client: None,
            primary_model_facts: tool_runtime::context::PrimaryModelFacts::default(),
            custom_data: Default::default(),
            computer_use_host: None,
            runtime_tool_restrictions: Default::default(),
            runtime_handles: openbitfun_runtime_ports::ToolRuntimeHandles::new(
                Some(WorkspaceServices {
                    fs: Arc::new(FakeRemoteFs),
                    shell: Arc::new(FakeShell),
                }),
                None,
            ),
        };

        let description = SkillTool::build_available_skills_context_section(Some(&context))
            .await
            .expect("available skills section");

        assert!(description.contains("remote-only-skill-for-test"));
        assert!(
            description.contains("Remote project skill visible only through workspace services.")
        );
    }

    #[tokio::test]
    async fn remote_call_loads_default_hidden_builtin_skill_when_explicitly_invoked() {
        let identity =
            workspace_session_identity("/remote/project", Some("conn-1"), Some("remote-host"))
                .expect("remote identity");
        let workspace = WorkspaceBinding::new_remote(
            Some("remote-workspace".to_string()),
            PathBuf::from("/remote/project"),
            "conn-1".to_string(),
            "Remote".to_string(),
            identity,
        );
        let context = crate::agentic::tools::framework::ToolUseContext {
            tool_call_id: None,
            agent_type: Some("Standard".to_string()),
            session_id: None,
            dialog_turn_id: None,
            workspace: Some(workspace),
            loaded_deferred_tool_specs: Vec::new(),
            model_client: None,
            primary_model_facts: tool_runtime::context::PrimaryModelFacts::default(),
            custom_data: Default::default(),
            computer_use_host: None,
            runtime_tool_restrictions: Default::default(),
            runtime_handles: openbitfun_runtime_ports::ToolRuntimeHandles::new(
                Some(WorkspaceServices {
                    fs: Arc::new(FakeRemoteFs),
                    shell: Arc::new(FakeShell),
                }),
                None,
            ),
        };

        let results = SkillTool::new()
            .call_impl(&json!({ "command": "agent-browser" }), &context)
            .await
            .expect(
                "explicit agent-browser invocation should load the default-hidden built-in skill",
            );

        let ToolResult::Result {
            data,
            result_for_assistant,
            ..
        } = &results[0]
        else {
            panic!("expected result payload");
        };
        assert_eq!(data["skill_name"], "agent-browser");
        assert_eq!(data["location"], "user");
        assert!(data["content"]
            .as_str()
            .unwrap_or_default()
            .contains("agent-browser"));
        let assistant = result_for_assistant.as_deref().unwrap_or_default();
        assert!(assistant.contains("<skill_content>\n"));
        assert!(assistant.contains("\n</skill_content>"));
        assert!(assistant.contains("agent-browser"));
        assert!(!assistant.contains("from stable key"));
    }

    #[tokio::test]
    async fn visual_artifact_remote_reader_gets_downloadable_delivery_instead_of_inline_publication(
    ) {
        let root = tempfile::tempdir().unwrap();
        let mut context = local_context(root.path().into());
        context.custom_data.insert(
            openbitfun_agent_runtime::remote_file_delivery::TOOL_CONTEXT_REMOTE_FILE_DELIVERY_KEY
                .into(),
            true.into(),
        );
        let results = SkillTool::new()
            .call_impl(
                &json!({"command": "user::openbitfun-system::visualize"}),
                &context,
            )
            .await
            .unwrap();
        let ToolResult::Result { data, .. } = &results[0] else {
            panic!("missing skill")
        };
        let content = data["content"].as_str().unwrap();
        assert!(content.contains("computer://"));
        assert!(!content.contains("openbitfun://current-session"));
    }

    #[tokio::test]
    async fn stable_key_loads_the_exact_builtin_skill() {
        let context = crate::agentic::tools::framework::ToolUseContext {
            tool_call_id: None,
            agent_type: Some("Standard".to_string()),
            session_id: None,
            dialog_turn_id: None,
            workspace: None,
            loaded_deferred_tool_specs: Vec::new(),
            model_client: None,
            primary_model_facts: tool_runtime::context::PrimaryModelFacts::default(),
            custom_data: Default::default(),
            computer_use_host: None,
            runtime_tool_restrictions: Default::default(),
            runtime_handles: openbitfun_runtime_ports::ToolRuntimeHandles::new(None, None),
        };

        let results = SkillTool::new()
            .call_impl(
                &json!({ "command": "user::openbitfun-system::ppt-design" }),
                &context,
            )
            .await
            .expect("stable key should load OpenBitFun's built-in ppt-design skill");

        let ToolResult::Result {
            data,
            result_for_assistant,
            ..
        } = &results[0]
        else {
            panic!("expected result payload");
        };
        assert_eq!(data["skill_name"], "ppt-design");
        assert_eq!(data["skill_key"], "user::openbitfun-system::ppt-design");
        assert_eq!(data["source_slot"], "openbitfun-system");
        assert_eq!(data["source_id"], "openbitfun");
        assert_eq!(data["source_label"], "OpenBitFun");
        assert!(data["content"]
            .as_str()
            .unwrap_or_default()
            .contains("references/editable-pptx.md"));
        let assistant = result_for_assistant.as_deref().unwrap_or_default();
        assert!(assistant.contains("from stable key 'user::openbitfun-system::ppt-design'"));
        assert!(assistant.contains("<skill_content>\n"));
        assert!(assistant.contains("\n</skill_content>"));
        assert!(assistant.contains("references/editable-pptx.md"));
    }

    struct OrderingRemoteFs;

    #[async_trait]
    impl WorkspaceFileSystem for OrderingRemoteFs {
        async fn read_file(&self, path: &str) -> anyhow::Result<Vec<u8>> {
            Ok(self.read_file_text(path).await?.into_bytes())
        }

        async fn read_file_text(&self, path: &str) -> anyhow::Result<String> {
            match path {
                "/remote/project/.openbitfun/skills/z-last/SKILL.md" => {
                    Ok("---\nname: z-last\ndescription: last\n---\n\nz\n".to_string())
                }
                "/remote/project/.openbitfun/skills/z-last/agents/openai.yaml" => {
                    Ok("policy:\n  allow_implicit_invocation: false\n".to_string())
                }
                "/remote/project/.openbitfun/skills/a-first/SKILL.md" => {
                    Ok("---\nname: A-First\ndescription: first\n---\n\na\n".to_string())
                }
                "/remote/project/.openbitfun/skills/dup-one/SKILL.md" => {
                    Ok("---\nname: dup\ndescription: dup one\n---\n\none\n".to_string())
                }
                "/remote/project/.openbitfun/skills/dup-two/SKILL.md" => {
                    Ok("---\nname: dup\ndescription: dup two\n---\n\ntwo\n".to_string())
                }
                _ => anyhow::bail!("not found: {}", path),
            }
        }

        async fn write_file(&self, _path: &str, _contents: &[u8]) -> anyhow::Result<()> {
            Ok(())
        }

        async fn exists(&self, path: &str) -> anyhow::Result<bool> {
            Ok(self.is_dir(path).await? || self.is_file(path).await?)
        }

        async fn is_file(&self, path: &str) -> anyhow::Result<bool> {
            Ok(matches!(
                path,
                "/remote/project/.openbitfun/skills/z-last/SKILL.md"
                    | "/remote/project/.openbitfun/skills/z-last/agents/openai.yaml"
                    | "/remote/project/.openbitfun/skills/a-first/SKILL.md"
                    | "/remote/project/.openbitfun/skills/dup-one/SKILL.md"
                    | "/remote/project/.openbitfun/skills/dup-two/SKILL.md"
            ))
        }

        async fn is_dir(&self, path: &str) -> anyhow::Result<bool> {
            Ok(matches!(
                path,
                "/remote/project/.openbitfun/skills"
                    | "/remote/project/.openbitfun/skills/z-last"
                    | "/remote/project/.openbitfun/skills/a-first"
                    | "/remote/project/.openbitfun/skills/dup-one"
                    | "/remote/project/.openbitfun/skills/dup-two"
            ))
        }

        async fn read_dir(&self, path: &str) -> anyhow::Result<Vec<WorkspaceDirEntry>> {
            match path {
                "/remote/project/.openbitfun/skills" => Ok(vec![
                    WorkspaceDirEntry {
                        name: "z-last".to_string(),
                        path: "/remote/project/.openbitfun/skills/z-last".to_string(),
                        is_dir: true,
                        is_symlink: false,
                        modified: None,
                    },
                    WorkspaceDirEntry {
                        name: "a-first".to_string(),
                        path: "/remote/project/.openbitfun/skills/a-first".to_string(),
                        is_dir: true,
                        is_symlink: false,
                        modified: None,
                    },
                    WorkspaceDirEntry {
                        name: "dup-two".to_string(),
                        path: "/remote/project/.openbitfun/skills/dup-two".to_string(),
                        is_dir: true,
                        is_symlink: false,
                        modified: None,
                    },
                    WorkspaceDirEntry {
                        name: "dup-one".to_string(),
                        path: "/remote/project/.openbitfun/skills/dup-one".to_string(),
                        is_dir: true,
                        is_symlink: false,
                        modified: None,
                    },
                ]),
                _ => Ok(vec![]),
            }
        }
    }

    #[tokio::test]
    async fn prompt_stability_remote_skill_resolution_is_sorted_and_deterministic() {
        let skills = SkillRegistry::global()
            .get_resolved_skills_for_remote_workspace(&OrderingRemoteFs, "/remote/project", None)
            .await;

        assert_eq!(
            skills
                .iter()
                .filter(|skill| skill.level == SkillLocation::Project)
                .map(|skill| skill.name.as_str())
                .collect::<Vec<_>>(),
            vec!["A-First", "dup", "z-last"]
        );
        assert_eq!(
            skills
                .iter()
                .find(|skill| skill.name == "dup")
                .map(|skill| skill.description.as_str()),
            Some("dup one")
        );
    }

    #[tokio::test]
    async fn remote_codex_policy_hides_only_the_implicit_model_catalog() {
        let registry = SkillRegistry::global();
        let resolved = registry
            .get_resolved_skills_for_remote_workspace(&OrderingRemoteFs, "/remote/project", None)
            .await;
        let implicit = registry
            .get_implicitly_invocable_skills_for_remote_workspace(
                &OrderingRemoteFs,
                "/remote/project",
                None,
            )
            .await;

        assert!(resolved.iter().any(|skill| skill.name == "z-last"));
        assert!(!implicit.iter().any(|skill| skill.name == "z-last"));
    }

    #[tokio::test]
    async fn local_codex_policy_hides_only_the_implicit_model_catalog() {
        let temp = tempfile::tempdir().expect("tempdir");
        let skill_dir = temp.path().join(".codex/skills/local-explicit-only");
        fs::create_dir_all(skill_dir.join("agents")).expect("skill directories");
        fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: local-explicit-only\ndescription: explicit only\n---\n\nRun explicitly.\n",
        )
        .expect("skill markdown");
        fs::write(
            skill_dir.join("agents/openai.yaml"),
            "policy:\n  allow_implicit_invocation: false\n",
        )
        .expect("skill policy");

        import_test_skill(temp.path(), "project::codex::local-explicit-only", None).await;
        let registry = SkillRegistry::global();
        let resolved = registry
            .get_resolved_skills_for_workspace(
                Some(&test_workspace_binding(temp.path()).await),
                None,
            )
            .await;
        let implicit = registry
            .get_implicitly_invocable_skills_for_workspace(
                Some(&test_workspace_binding(temp.path()).await),
                None,
            )
            .await;
        let user_invocable = registry
            .get_user_invocable_skills_for_workspace(
                Some(&test_workspace_binding(temp.path()).await),
                None,
            )
            .await;

        assert!(resolved
            .iter()
            .any(|skill| skill.name == "local-explicit-only"));
        assert!(!implicit
            .iter()
            .any(|skill| skill.name == "local-explicit-only"));
        assert!(user_invocable
            .iter()
            .any(|skill| skill.name == "local-explicit-only"));
        let loaded = registry
            .find_and_load_skill_for_workspace(
                "local-explicit-only",
                Some(&test_workspace_binding(temp.path()).await),
                None,
            )
            .await
            .expect("explicit invocation should remain available");
        assert_eq!(loaded.name, "local-explicit-only");
    }

    #[tokio::test]
    async fn local_user_invocation_metadata_hides_only_the_picker_catalog() {
        let temp = tempfile::tempdir().expect("tempdir");
        let skill_dir = temp.path().join(".claude/skills/model-only");
        fs::create_dir_all(&skill_dir).expect("skill directory");
        fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: model-only\ndescription: model only\nuser-invocable: false\n---\n\nRun when useful.\n",
        )
        .expect("skill markdown");

        import_test_skill(temp.path(), "project::claude::model-only", None).await;
        let registry = SkillRegistry::global();
        let resolved = registry
            .get_resolved_skills_for_workspace(
                Some(&test_workspace_binding(temp.path()).await),
                None,
            )
            .await;
        let implicit = registry
            .get_implicitly_invocable_skills_for_workspace(
                Some(&test_workspace_binding(temp.path()).await),
                None,
            )
            .await;
        let user_invocable = registry
            .get_user_invocable_skills_for_workspace(
                Some(&test_workspace_binding(temp.path()).await),
                None,
            )
            .await;

        assert!(resolved.iter().any(|skill| skill.name == "model-only"));
        assert!(implicit.iter().any(|skill| skill.name == "model-only"));
        assert!(!user_invocable
            .iter()
            .any(|skill| skill.name == "model-only"));
    }
}

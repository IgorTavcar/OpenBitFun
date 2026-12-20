use super::plan_artifact_diagnostics::{
    diagnose_plan_artifact, is_plan_artifact_path, PlanArtifactIssue,
};
use crate::agentic::inline_figure::{
    canonical_figure_write_path, model_figure_path, verify_written_figure, written_figure_uri,
};
use crate::agentic::tools::file_permissions::{
    file_permission_intents, file_permission_intents_allowing_managed_plan_edits,
};
use crate::agentic::tools::file_tool_guidance::is_file_tool_guidance_message;
use crate::agentic::tools::framework::{
    PermissionIntent, Tool, ToolPathResolution, ToolRenderOptions, ToolResult, ToolUseContext,
    ValidationResult,
};
use crate::agentic::tools::mcp_artifact;
use crate::agentic::tools::ToolPathOperation;
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use async_trait::async_trait;
use openbitfun_agent_tools::strip_invalid_windows_drive_path_prefix;
use openbitfun_core_types::product_identity::hidden_data_directory;
use serde_json::{json, Value};
use tool_runtime::fs::{
    write_file_success_outcome, write_same_content_outcome, WriteLocalFileOutcome,
    WriteLocalFileStatus,
};

pub struct FileWriteTool;

#[derive(Debug, PartialEq, Eq)]
enum ParsedWritePayload<'a> {
    Target {
        file_path: &'a str,
        content: &'a str,
    },
    MissingPath {
        content: &'a str,
    },
}

impl<'a> ParsedWritePayload<'a> {
    fn content(&self) -> &'a str {
        match self {
            Self::Target { content, .. } | Self::MissingPath { content } => content,
        }
    }
}

const WRITE_PAYLOAD_PATH_PREFIX: &str = "+++ ";
const WRITE_FALLBACK_DIRECTORY_PLACEHOLDER: &str = "__OPENBITFUN_WRITE_FALLBACK_DIRECTORY__";
const LARGE_WRITE_SOFT_LINE_LIMIT: usize = 200;
const LARGE_WRITE_SOFT_BYTE_LIMIT: usize = 20 * 1024;

fn write_fallback_directory() -> String {
    format!("{}/tmp", hidden_data_directory())
}

impl Default for FileWriteTool {
    fn default() -> Self {
        Self::new()
    }
}

impl FileWriteTool {
    pub fn new() -> Self {
        Self
    }

    async fn file_exists(
        context: &ToolUseContext,
        resolved: &ToolPathResolution,
    ) -> OpenBitFunResult<bool> {
        context
            .file_system_for_path(resolved)?
            .exists(&resolved.resolved_path)
            .await
            .map_err(|error| {
                OpenBitFunError::tool(format!("Failed to check whether file exists: {:#}", error))
            })
    }

    async fn existing_file_matches_content(
        context: &ToolUseContext,
        resolved: &ToolPathResolution,
        content: &[u8],
    ) -> OpenBitFunResult<bool> {
        let existing = context
            .file_system_for_path(resolved)?
            .read_file_bounded(&resolved.resolved_path, content.len())
            .await
            .map_err(|error| {
                OpenBitFunError::tool(format!(
                    "Failed to read existing file {} before writing: {:#}",
                    resolved.logical_path, error
                ))
            })?;
        Ok(existing.as_deref() == Some(content))
    }

    pub(crate) async fn preflight_write_error(
        context: &ToolUseContext,
        file_path: &str,
    ) -> Option<String> {
        let resolved = match context.resolve_tool_path(file_path) {
            Ok(resolved) => resolved,
            Err(err) => return Some(err.to_string()),
        };

        if let Err(err) = context.enforce_path_operation(ToolPathOperation::Write, &resolved) {
            return Some(err.to_string());
        }

        Self::file_exists(context, &resolved)
            .await
            .err()
            .map(|error| error.to_string())
    }

    fn parse_payload(input: &Value) -> Result<ParsedWritePayload<'_>, String> {
        let value = input
            .get("payload")
            .and_then(Value::as_str)
            .ok_or_else(|| "payload is required".to_string())?;
        let (first_line, content) = value.split_once('\n').unwrap_or((value, ""));
        let first_line = first_line.strip_suffix('\r').unwrap_or(first_line);
        if let Some(source) = input
            .get("source_artifact")
            .filter(|value| !value.is_null())
        {
            mcp_artifact::validate_reference(source.as_str().unwrap_or_default())?;
            if !content.is_empty()
                || !first_line
                    .strip_prefix(WRITE_PAYLOAD_PATH_PREFIX)
                    .is_some_and(|path| !path.trim().is_empty())
            {
                return Err(
                    "source_artifact requires an explicit +++ destination without a text body"
                        .to_string(),
                );
            }
        }
        let Some(file_path) = first_line.strip_prefix(WRITE_PAYLOAD_PATH_PREFIX) else {
            return Ok(ParsedWritePayload::MissingPath { content: value });
        };
        if file_path.trim().is_empty() {
            return Ok(ParsedWritePayload::MissingPath { content: value });
        }

        Ok(ParsedWritePayload::Target { file_path, content })
    }

    fn fallback_file_path(context: &ToolUseContext) -> String {
        let stable_id = context
            .tool_call_id
            .as_deref()
            .unwrap_or("unknown")
            .chars()
            .rev()
            .filter(|character| character.is_ascii_alphanumeric())
            .take(12)
            .collect::<String>()
            .chars()
            .rev()
            .collect::<String>();
        let stable_id = if stable_id.is_empty() {
            "unknown"
        } else {
            stable_id.as_str()
        };
        format!("{}/write_{stable_id}.tmp", write_fallback_directory())
    }

    fn ignored_top_level_parameter_names(input: &Value) -> Vec<String> {
        let mut parameter_names = input
            .as_object()
            .into_iter()
            .flat_map(|object| object.keys())
            .filter(|name| !matches!(name.as_str(), "payload" | "force" | "source_artifact"))
            .cloned()
            .collect::<Vec<_>>();
        parameter_names.sort();
        parameter_names
    }

    async fn check_figure(context: &ToolUseContext, result: &mut ToolResult, source: &str) {
        if let ToolResult::Result {
            data,
            result_for_assistant: Some(message),
            ..
        } = result
        {
            if let Some(model_uri) = data["visualization_uri"].as_str().map(str::to_owned) {
                let uri = canonical_figure_write_path(&model_uri);
                verify_written_figure(context, &uri, source, data, message).await;
                data["visualization_uri"] = json!(model_figure_path(&uri));
                data["message"] = json!(message);
            }
        }
    }

    fn write_success_result(
        logical_path: &str,
        figure_uri: Option<&str>,
        outcome: WriteLocalFileOutcome,
        content_bytes: usize,
        missing_path_fallback: bool,
        path_format_warning: Option<&str>,
        ignored_parameter_names: &[String],
        plan_artifact_issues: Option<&[PlanArtifactIssue]>,
    ) -> ToolResult {
        let model_path = model_figure_path(logical_path);
        let mut assistant_message = if missing_path_fallback {
            format!(
                "The entire payload was saved to {}. Use your shell tool to move this file to the intended path. Do not call Write to resubmit the same content because doing so wastes tokens and time. This happened because the Write payload did not start with the required '+++ {{file_path}}' marker. Future Write calls must follow the required payload format.",
                model_path
            )
        } else {
            outcome.assistant_message
        };
        if let Some(warning) = path_format_warning {
            assistant_message.push(' ');
            assistant_message.push_str(warning);
        }
        if !ignored_parameter_names.is_empty() {
            let formatted_names = ignored_parameter_names
                .iter()
                .map(|name| format!("`{}`", name))
                .collect::<Vec<_>>()
                .join(", ");
            assistant_message.push_str(&format!(
                " Write ignored these unsupported parameters: {}.",
                formatted_names
            ));
        }
        if let Some(issues) = plan_artifact_issues.filter(|issues| !issues.is_empty()) {
            assistant_message.push_str("\nThe `.plan.md` artifact does not match the plan format:");
            for issue in issues {
                assistant_message.push_str("\n- ");
                assistant_message.push_str(&issue.message);
            }
            assistant_message
                .push_str("\nUse Edit on the written file to fix these issues before finishing.");
        }
        if model_path != logical_path {
            assistant_message = assistant_message.replace(logical_path, &model_path);
        }
        let mut data = json!({
            "file_path": model_path,
            "bytes_written": outcome.bytes_written,
            "content_bytes": content_bytes,
            "lines_written": outcome.lines_written,
            "success": true,
            "status": outcome.status.as_str(),
            "missing_path_fallback": missing_path_fallback,
            "path_format_warning": path_format_warning,
            "message": assistant_message,
        });
        if let Some(uri) = figure_uri {
            data["visualization_uri"] = json!(model_figure_path(uri));
        }
        if let Some(issues) = plan_artifact_issues {
            data["plan_format"] = json!({
                "valid": issues.is_empty(),
                "issues": issues
                    .iter()
                    .map(|issue| json!({
                        "code": issue.code,
                        "message": issue.message.as_str(),
                    }))
                    .collect::<Vec<_>>(),
            });
        }
        ToolResult::Result {
            data,
            result_for_assistant: Some(assistant_message),
            image_attachments: None,
        }
    }

    fn path_format_correction_warning(resolved: &ToolPathResolution) -> Option<String> {
        strip_invalid_windows_drive_path_prefix(&resolved.requested_path)?;
        Some(format!(
            "The provided Windows path '{}' had an invalid leading '/'. It was normalized to '{}'. Use a drive-letter path without the leading '/' in future Write calls.",
            resolved.requested_path, resolved.logical_path
        ))
    }

    fn input_schema() -> Value {
        json!({
            "type": "object",
            "properties": {
                "source_artifact": {
                    "type": "string",
                    "description": "Optional exact current-session binary artifact URI returned by MCP. Use with a path-only payload to copy original bytes."
                },
                "payload": {
                    "type": "string",
                    "description": "A path-first Write payload in the format `+++ {file_path}\n{file_content}` (workspace-relative path, absolute path on the workspace host, exact `openbitfun://...` URI, or the session-relative `artifacts/visualizations/v2/<slug>.html` path for inline figures). New inline figures default to native OpenUI JSON (kind openui-lang with nonempty content) and use self-contained HTML only when browser runtime capabilities (Canvas/animations/games) are needed. Content lines do not need a leading `+`."
                }
            },
            "required": ["payload"],
            "additionalProperties": false
        })
    }

    fn description() -> String {
        r#"Create or overwrite a file.

For text use the `payload` string in format:
`+++ {file_path}\n{file_content}`
- Line 1 must start with `+++ ` followed by a workspace-relative path, an absolute path on the workspace host, or an exact `openbitfun://...` URI; everything after the first newline is written verbatim (do NOT add leading `+` or diff headers; do NOT pass `file_path` or `content` as separate keys).
- New inline figures must use `artifacts/visualizations/v2/<slug>.html` (native OpenUI JSON by default, or self-contained HTML for free-form browser simulations/animations). This path is scoped to the current session and is stored by the runtime as a session artifact. Existing v1 figures remain readable when requested for revision.
- For an MCP binary artifact, set `source_artifact` to its exact current-session URI and use only `+++ {file_path}` as the payload, without any file content.
- If `+++ {file_path}` is missing, the text payload is saved to `__OPENBITFUN_WRITE_FALLBACK_DIRECTORY__/write_{suffix}.tmp`.
- Prefer `Edit` for existing files; if overwriting an existing file, use the Read tool first.
- Do not create unsolicited documentation/README files or add emojis unless requested.
Example: `{"payload":"+++ src/main.py\ndef main():\n    print(\"Hello\")\n"}`"#
            .replace(
                WRITE_FALLBACK_DIRECTORY_PLACEHOLDER,
                &write_fallback_directory(),
            )
    }
}

#[async_trait]
impl Tool for FileWriteTool {
    fn name(&self) -> &str {
        "Write"
    }

    async fn description(&self) -> OpenBitFunResult<String> {
        Ok(FileWriteTool::description())
    }

    fn short_description(&self) -> String {
        "Write or overwrite a file.".to_string()
    }

    async fn description_with_context(
        &self,
        _context: Option<&ToolUseContext>,
    ) -> OpenBitFunResult<String> {
        Ok(FileWriteTool::description())
    }

    fn input_schema(&self) -> Value {
        FileWriteTool::input_schema()
    }

    async fn input_schema_for_model(&self) -> Value {
        FileWriteTool::input_schema()
    }

    async fn input_schema_for_model_with_context(
        &self,
        _context: Option<&ToolUseContext>,
    ) -> Value {
        FileWriteTool::input_schema()
    }

    fn output_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "file_path": {"type": "string"},
                "bytes_written": {"type": "integer"},
                "content_bytes": {"type": "integer"},
                "lines_written": {"type": "integer"},
                "success": {"type": "boolean"},
                "status": {"type": "string"},
                "message": {"type": "string"},
                "plan_format": {"type": "object", "additionalProperties": true}
            },
            "required": ["file_path", "bytes_written", "lines_written", "success", "status", "message"],
            "additionalProperties": false
        })
    }

    fn is_readonly(&self) -> bool {
        false
    }

    fn is_concurrency_safe(&self, _input: Option<&Value>) -> bool {
        false
    }

    fn permission_intents(
        &self,
        input: &Value,
        context: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<PermissionIntent>> {
        let parsed = Self::parse_payload(input).map_err(OpenBitFunError::validation)?;
        let file_path = match parsed {
            ParsedWritePayload::Target { file_path, .. } => canonical_figure_write_path(file_path),
            ParsedWritePayload::MissingPath { .. } => Self::fallback_file_path(context),
        };
        if let Some(source) = input.get("source_artifact").and_then(Value::as_str) {
            let mut intents = file_permission_intents("read", [source], context)?;
            intents.extend(file_permission_intents(
                "edit",
                [file_path.as_str()],
                context,
            )?);
            return Ok(intents);
        }
        file_permission_intents_allowing_managed_plan_edits("edit", [file_path.as_str()], context)
    }

    async fn validate_input(
        &self,
        input: &Value,
        context: Option<&ToolUseContext>,
    ) -> ValidationResult {
        let parsed = match Self::parse_payload(input) {
            Ok(parsed) => parsed,
            Err(message) => {
                return ValidationResult {
                    result: false,
                    message: Some(message),
                    error_code: Some(400),
                    meta: None,
                };
            }
        };

        let content = parsed.content();
        let line_count = content.lines().count();
        let byte_count = content.len();
        let large_write_warning = if line_count > LARGE_WRITE_SOFT_LINE_LIMIT
            || byte_count > LARGE_WRITE_SOFT_BYTE_LIMIT
        {
            Some((line_count, byte_count))
        } else {
            None
        };

        if let ParsedWritePayload::Target { file_path, .. } = &parsed {
            let force_requested = input.get("force").and_then(Value::as_bool).unwrap_or(false);
            if let Some(rejection) = crate::agentic::execution::edit_constraint_guard::check_write(
                context,
                "Write",
                "write",
                &canonical_figure_write_path(file_path),
                force_requested,
            )
            .await
            {
                return rejection;
            }
        }

        if let Some(ctx) = context {
            let preflight_error = match &parsed {
                ParsedWritePayload::Target { file_path, .. } => {
                    let canonical = canonical_figure_write_path(file_path);
                    Self::preflight_write_error(ctx, &canonical).await
                }
                ParsedWritePayload::MissingPath { .. } => {
                    let fallback_path = Self::fallback_file_path(ctx);
                    match ctx.resolve_tool_path(&fallback_path) {
                        Ok(resolved) => ctx
                            .enforce_path_operation(ToolPathOperation::Write, &resolved)
                            .err()
                            .map(|error| error.to_string()),
                        Err(error) => Some(error.to_string()),
                    }
                }
            };
            if let Some(message) = preflight_error {
                let is_guidance = is_file_tool_guidance_message(&message);
                return ValidationResult {
                    result: false,
                    message: Some(message),
                    error_code: Some(400),
                    meta: is_guidance.then(|| json!({ "failure_kind": "guidance" })),
                };
            }
        }

        if let Some((line_count, byte_count)) = large_write_warning {
            return ValidationResult {
                result: true,
                message: Some(format!(
                    "Large Write payload: {} lines, {} bytes. This is allowed when necessary, but prefer a staged approach: for existing files use Read + focused Edit calls; for large new files write a stable scaffold first, then add sections in follow-up edits unless a complete initial body is required.",
                    line_count, byte_count
                )),
                error_code: None,
                meta: Some(json!({
                    "large_write": true,
                    "line_count": line_count,
                    "byte_count": byte_count,
                    "soft_line_limit": LARGE_WRITE_SOFT_LINE_LIMIT,
                    "soft_byte_limit": LARGE_WRITE_SOFT_BYTE_LIMIT
                })),
            };
        }

        ValidationResult::default()
    }

    fn render_tool_use_message(&self, input: &Value, options: &ToolRenderOptions) -> String {
        match Self::parse_payload(input) {
            Ok(ParsedWritePayload::Target { file_path, content }) => {
                if options.verbose {
                    format!(
                        "Writing {} characters to {}",
                        content.len(),
                        canonical_figure_write_path(file_path)
                    )
                } else {
                    format!("Write {}", canonical_figure_write_path(file_path))
                }
            }
            Ok(ParsedWritePayload::MissingPath { content }) => {
                if options.verbose {
                    format!(
                        "Writing {} characters to a workspace temporary file",
                        content.len()
                    )
                } else {
                    "Write workspace temporary file".to_string()
                }
            }
            Err(_) => "Writing file".to_string(),
        }
    }

    async fn call_impl(
        &self,
        input: &Value,
        context: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<ToolResult>> {
        let ignored_parameter_names = Self::ignored_top_level_parameter_names(input);
        let parsed = Self::parse_payload(input).map_err(OpenBitFunError::tool)?;
        let (file_path, content, missing_path_fallback) = match parsed {
            ParsedWritePayload::Target { file_path, content } => (
                canonical_figure_write_path(file_path),
                content.to_string(),
                false,
            ),
            ParsedWritePayload::MissingPath { content } => {
                (Self::fallback_file_path(context), content.to_string(), true)
            }
        };

        let resolved = context.resolve_tool_path(&file_path)?;
        let path_format_warning = Self::path_format_correction_warning(&resolved);
        context.enforce_path_operation(ToolPathOperation::Write, &resolved)?;
        let artifact = match input.get("source_artifact").and_then(Value::as_str) {
            Some(_) if resolved.is_runtime_artifact() => {
                return Err(OpenBitFunError::tool(
                    "Choose a workspace destination for the binary artifact".to_string(),
                ))
            }
            Some(source) => Some(mcp_artifact::read(context, source).await?),
            None => None,
        };
        let plan_artifact_issues = (artifact.is_none()
            && is_plan_artifact_path(&resolved.logical_path))
        .then(|| diagnose_plan_artifact(&content));
        let bytes = artifact.as_deref().unwrap_or(content.as_bytes());
        context
            .record_light_checkpoint(
                "Write",
                &resolved.logical_path,
                vec![resolved.logical_path.clone()],
            )
            .await?;

        let file_already_exists = Self::file_exists(context, &resolved).await?;
        if file_already_exists
            && Self::existing_file_matches_content(context, &resolved, bytes).await?
        {
            let mut result = Self::write_success_result(
                &resolved.logical_path,
                written_figure_uri(context, &resolved).as_deref(),
                write_same_content_outcome(&resolved.logical_path),
                bytes.len(),
                missing_path_fallback,
                path_format_warning.as_deref(),
                &ignored_parameter_names,
                plan_artifact_issues.as_deref(),
            );
            Self::check_figure(context, &mut result, &content).await;
            return Ok(vec![result]);
        }

        context
            .file_system_for_path(&resolved)?
            .write_file(&resolved.resolved_path, bytes)
            .await
            .map_err(|error| {
                OpenBitFunError::tool(format!(
                    "Failed to write file {}: {:#}",
                    resolved.logical_path, error
                ))
            })?;
        let outcome = if artifact.is_some() {
            WriteLocalFileOutcome {
                status: if file_already_exists {
                    WriteLocalFileStatus::Overwritten
                } else {
                    WriteLocalFileStatus::Created
                },
                bytes_written: bytes.len(),
                lines_written: 0,
                assistant_message: format!(
                    "Saved binary artifact to {} ({} bytes).",
                    resolved.logical_path,
                    bytes.len()
                ),
            }
        } else {
            write_file_success_outcome(&resolved.logical_path, file_already_exists, &content)
        };

        crate::agentic::execution::edit_constraint_guard::record_mutation_applied(
            context,
            "Write",
            "write",
            &resolved.logical_path,
        )
        .await;
        if !file_already_exists {
            crate::agentic::execution::edit_constraint_guard::remember_agent_created_file(
                context,
                &resolved.logical_path,
            )
            .await;
        }

        let mut result = Self::write_success_result(
            &resolved.logical_path,
            written_figure_uri(context, &resolved).as_deref(),
            outcome,
            bytes.len(),
            missing_path_fallback,
            path_format_warning.as_deref(),
            &ignored_parameter_names,
            plan_artifact_issues.as_deref(),
        );

        Self::check_figure(context, &mut result, &content).await;
        Ok(vec![result])
    }
}

#[cfg(test)]
mod tests {
    use super::{diagnose_plan_artifact, FileWriteTool};
    use crate::agentic::tools::file_tool_guidance::{
        file_tool_guidance_message, is_file_tool_guidance_message, FILE_TOOL_GUIDANCE_PREFIX,
    };
    use crate::agentic::tools::framework::{Tool, ToolResult, ToolUseContext};
    use crate::agentic::tools::ToolRuntimeRestrictions;
    use crate::agentic::WorkspaceBinding;
    use async_trait::async_trait;
    use openbitfun_runtime_ports::{
        ToolRuntimeHandles, WorkspaceCommandOptions, WorkspaceCommandResult, WorkspaceDirEntry,
        WorkspaceFileSystem, WorkspaceServices, WorkspaceShell,
    };
    use serde_json::json;
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    fn local_context(root: PathBuf) -> ToolUseContext {
        ToolUseContext {
            tool_call_id: None,
            agent_type: None,
            session_id: None,
            dialog_turn_id: None,
            workspace: Some(WorkspaceBinding::new(None, root)),
            loaded_deferred_tool_specs: Vec::new(),
            model_client: None,
            primary_model_facts: tool_runtime::context::PrimaryModelFacts::default(),
            custom_data: HashMap::new(),
            computer_use_host: None,
            runtime_tool_restrictions: ToolRuntimeRestrictions::default(),
            runtime_handles: openbitfun_runtime_ports::ToolRuntimeHandles::default(),
        }
    }

    struct RemoteWriteFs {
        expected_path: String,
        read_error: Option<&'static str>,
        exists: Result<bool, &'static str>,
        writes: AtomicUsize,
    }

    #[async_trait]
    impl WorkspaceFileSystem for RemoteWriteFs {
        async fn read_file(&self, path: &str) -> anyhow::Result<Vec<u8>> {
            assert_eq!(path, self.expected_path);
            if let Some(error) = self.read_error {
                anyhow::bail!(error);
            }
            Ok(b"original content".to_vec())
        }

        async fn read_file_text(&self, path: &str) -> anyhow::Result<String> {
            assert_eq!(path, self.expected_path);
            Ok("original content".to_string())
        }

        async fn write_file(&self, path: &str, _contents: &[u8]) -> anyhow::Result<()> {
            assert_eq!(path, self.expected_path);
            self.writes.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }

        async fn exists(&self, path: &str) -> anyhow::Result<bool> {
            assert_eq!(path, self.expected_path);
            self.exists.map_err(anyhow::Error::msg)
        }

        async fn is_file(&self, _path: &str) -> anyhow::Result<bool> {
            panic!("Write must use its existence probe")
        }

        async fn is_dir(&self, _path: &str) -> anyhow::Result<bool> {
            panic!("Write must use its existence probe")
        }

        async fn read_dir(&self, _path: &str) -> anyhow::Result<Vec<WorkspaceDirEntry>> {
            panic!("Write must not list directories")
        }
    }

    struct UnusedRemoteShell;

    #[async_trait]
    impl WorkspaceShell for UnusedRemoteShell {
        async fn exec_with_options(
            &self,
            _command: &str,
            _options: WorkspaceCommandOptions,
        ) -> anyhow::Result<WorkspaceCommandResult> {
            panic!("Write must not fall back to a shell")
        }
    }

    fn remote_context(fs: Arc<RemoteWriteFs>) -> ToolUseContext {
        let root = "/remote/workspace";
        let identity = crate::service::remote_ssh::workspace_state::workspace_session_identity(
            root,
            Some("write-test-ssh"),
            Some("write-test-host"),
        )
        .expect("remote identity");
        let mut context = local_context(PathBuf::from(root));
        context.workspace = Some(WorkspaceBinding::new_remote(
            None,
            PathBuf::from(root),
            "write-test-ssh".to_string(),
            "write-test-host".to_string(),
            identity,
        ));
        context.runtime_handles = ToolRuntimeHandles::new(
            Some(WorkspaceServices {
                fs,
                shell: Arc::new(UnusedRemoteShell),
            }),
            None,
        );
        context
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn local_and_remote_write_edit_share_the_bound_filesystem_and_results() {
        use crate::agentic::tools::implementations::file_edit_tool::FileEditTool;
        let mut outcomes = Vec::new();
        for remote in [false, true] {
            let fs = Arc::new(RemoteWriteFs {
                expected_path: "/remote/workspace/result.txt".into(),
                read_error: None,
                exists: Ok(false),
                writes: AtomicUsize::new(0),
            });
            let mut context = remote_context(fs.clone());
            if !remote {
                context.workspace = Some(WorkspaceBinding::new(
                    None,
                    PathBuf::from("/remote/workspace"),
                ));
            }
            let write = FileWriteTool::new()
                .call_impl(&json!({"payload": "+++ result.txt\nnew content"}), &context)
                .await
                .expect("Write must use the injected provider for either workspace kind");
            let edit = FileEditTool::new().call_impl(
                &json!({"file_path": "result.txt", "old_string": "original", "new_string": "updated"}),
                &context,
            ).await.expect("Edit must use the injected provider for either workspace kind");
            assert_eq!(fs.writes.load(Ordering::SeqCst), 2);
            outcomes.push((write[0].content(), edit[0].content()));
        }
        assert_eq!(outcomes[0], outcomes[1]);
    }

    #[tokio::test]
    async fn write_never_overwrites_an_unreadable_existing_file() {
        for remote in [false, true] {
            let root = if remote {
                PathBuf::from("/remote/workspace")
            } else {
                std::env::temp_dir().join("openbitfun-write-unreadable-fixture")
            };
            let expected_path = if remote {
                "/remote/workspace/result.txt".to_string()
            } else {
                root.join("result.txt").to_string_lossy().into_owned()
            };
            let fs = Arc::new(RemoteWriteFs {
                expected_path,
                exists: Ok(true),
                read_error: Some("Permission denied"),
                writes: AtomicUsize::new(0),
            });
            let mut context = remote_context(fs.clone());
            if !remote {
                context.workspace = Some(WorkspaceBinding::new(None, root));
            }
            let result = FileWriteTool::new()
                .call_impl(&json!({"payload":"+++ result.txt\nreplacement"}), &context)
                .await;
            assert!(result
                .unwrap_err()
                .to_string()
                .contains("Permission denied"));
            assert_eq!(fs.writes.load(Ordering::SeqCst), 0);
        }
    }

    #[tokio::test]
    async fn remote_write_does_not_treat_probe_failures_as_new_files() {
        for error in ["Permission denied", "SSH connection lost"] {
            let fs = Arc::new(RemoteWriteFs {
                expected_path: "/remote/workspace/result.txt".into(),
                read_error: None,
                exists: Err(error),
                writes: AtomicUsize::new(0),
            });
            let context = remote_context(fs.clone());
            let input = json!({"payload": "+++ result.txt\nreplacement"});
            let tool = FileWriteTool::new();
            let validation = tool.validate_input(&input, Some(&context)).await;
            assert!(!validation.result);
            assert!(validation.message.unwrap().contains(error));
            let failure = tool
                .call_impl(&input, &context)
                .await
                .expect_err("failed metadata must prevent write even without preflight");
            assert!(failure.to_string().contains(error));
            assert_eq!(fs.writes.load(Ordering::SeqCst), 0);
        }
    }

    #[tokio::test]
    #[cfg(feature = "mcp-runtime")]
    async fn mcp_artifact_round_trip_uses_current_session_and_write_permissions() {
        use crate::agentic::tools::mcp_artifact::capture;
        use crate::service::mcp::protocol::MCPToolResultContent;
        use base64::Engine;

        let root = tempfile::tempdir().unwrap();
        let mut context = local_context(root.path().to_owned());
        context.session_id = Some("owner".into());
        context.custom_data.insert(
            "__openbitfun_test_runtime_root".into(),
            json!(root.path().join("runtime")),
        );
        let png = crate::agentic::image_analysis::attachments::test_image()
            .data_url
            .unwrap();
        let image = png.split_once(',').unwrap().1;
        let items: Vec<MCPToolResultContent> = serde_json::from_value(json!([
            {"type":"image","mimeType":"image/png","data":image},
            {"type":"audio","mimeType":"audio/wav","data":"AP+A"},
            {"type":"resource","resource":{"uri":"file:///../../untrusted","mimeType":"application/pdf","blob":"JVBERv8="}},
            {"type":"audio","mimeType":"audio/wav","data":"!invalid!"}
        ])).unwrap();
        let rendered = capture::with_references(
            &context,
            "text".into(),
            items.iter().map(capture::block).enumerate(),
        )
        .await;
        assert!(!rendered.contains(image));
        assert!(rendered.contains("unavailable"));
        let refs: Vec<_> = rendered
            .split_whitespace()
            .filter(|s| s.starts_with("openbitfun://"))
            .collect();
        assert_eq!(refs.len(), 3, "{rendered}");
        let expected = [
            base64::engine::general_purpose::STANDARD
                .decode(image)
                .unwrap(),
            vec![0, 255, 128],
            b"%PDF\xff".to_vec(),
        ];
        let tool = FileWriteTool::new();
        for (index, source) in refs.iter().enumerate() {
            let name = format!("saved-{index}.bin");
            let input = json!({"payload":format!("+++ {name}"),"source_artifact":source});
            assert!(!root.path().join(&name).exists());
            assert!(tool.validate_input(&input, Some(&context)).await.result);
            assert_eq!(tool.permission_intents(&input, &context).unwrap().len(), 2);
            tool.call_impl(&input, &context).await.unwrap();
            assert_eq!(
                std::fs::read(root.path().join(name)).unwrap(),
                expected[index]
            );
        }
        let input = json!({"payload":"+++ denied.bin","source_artifact":refs[2]});
        let fs = Arc::new(RemoteWriteFs {
            expected_path: "/remote/workspace/export.pdf".into(),
            read_error: None,
            exists: Ok(false),
            writes: AtomicUsize::new(0),
        });
        let mut remote = remote_context(fs.clone());
        remote.session_id = Some("remote-owner".into());
        remote.custom_data = context.custom_data.clone();
        let report = capture::with_references(
            &remote,
            String::new(),
            items[2..3].iter().map(capture::block).enumerate(),
        )
        .await;
        assert!(report.contains(refs[2]), "{report}");
        tool.call_impl(
            &json!({"payload":"+++ export.pdf","source_artifact":refs[2]}),
            &remote,
        )
        .await
        .unwrap();
        assert_eq!(fs.writes.load(Ordering::SeqCst), 1);

        context.runtime_tool_restrictions.path_policy.write_roots = vec!["allowed".into()];
        assert!(tool.call_impl(&input, &context).await.is_err());
        context
            .runtime_tool_restrictions
            .path_policy
            .write_roots
            .clear();
        context.session_id = Some("other".into());
        assert!(tool.call_impl(&input, &context).await.is_err());
        context.session_id = Some("owner".into());
        let source = context.resolve_tool_path(refs[2]).unwrap();
        std::fs::write(source.resolved_path, b"changed").unwrap();
        assert!(tool.call_impl(&input, &context).await.is_err());
        assert!(!root.path().join("denied.bin").exists());
        assert!(FileWriteTool::parse_payload(
            &json!({"payload":"+++ target\nbody","source_artifact":refs[0]})
        )
        .is_err());
        assert!(FileWriteTool::parse_payload(&json!({"payload":"+++ target","source_artifact":"openbitfun://current-session/tool-results/mcp/../../metadata.json"})).is_err());
    }

    #[tokio::test]
    async fn remote_write_preserves_new_file_and_identical_retry_behavior() {
        for (exists, content, expected_writes) in
            [(false, "new content", 1), (true, "original content", 0)]
        {
            let fs = Arc::new(RemoteWriteFs {
                expected_path: "/remote/workspace/result.txt".into(),
                read_error: None,
                exists: Ok(exists),
                writes: AtomicUsize::new(0),
            });
            let context = remote_context(fs.clone());
            FileWriteTool::new()
                .call_impl(
                    &json!({"payload": format!("+++ result.txt\n{content}")}),
                    &context,
                )
                .await
                .expect("successful existence probe should retain Write behavior");
            assert_eq!(fs.writes.load(Ordering::SeqCst), expected_writes);
        }
    }

    #[tokio::test]
    async fn visual_artifact_receipts_invalidate_replacements_and_select_mobile_delivery() {
        let root = tempfile::tempdir().unwrap();
        let mut context = local_context(root.path().join("workspace"));
        context.session_id = Some("owner".into());
        context
            .custom_data
            .insert("__openbitfun_test_runtime_root".into(), json!(root.path()));
        let uri = "openbitfun://current-session/artifacts/visualizations/v2/map.html";
        let model_path = "artifacts/visualizations/v2/map.html";
        let write = |content: &str| json!({"payload": format!("+++ {uri}\n{content}")});
        for body in [
            "".into(),
            "x".repeat(1024 * 1024 + 1),
            "plain text without markup".into(),
            "{not valid json".into(),
            json!({"kind":"openui-lang","content":"   "}).to_string(),
            "<figure data-openbitfun-visualize><script type=\"application/json\" data-openbitfun-openui>{\"kind\":\"openui-lang\",\"content\":\"\"}</script></figure>".into(),
        ] {
            let result = FileWriteTool::new()
                .call_impl(&write(&body), &context)
                .await
                .unwrap();
            let ToolResult::Result { data, .. } = &result[0] else {
                panic!("missing receipt")
            };
            assert_eq!(data["visualization_uri"], model_path);
            assert_eq!(data["visualization_checked"], false);
            assert!(!data["message"]
                .as_str()
                .unwrap_or_default()
                .contains("openbitfun://"));
        }
        // Valid native OpenUI (including explicit HtmlView escape hatch) and free-form Canvas HTML publish.
        for valid_body in [
            json!({"kind":"openui-lang","content":"root = Text(\"ok\")"}).to_string(),
            json!({"kind":"openui-lang","content":"root = HtmlView(\"<canvas id='sim'></canvas>\", 300, \"Pendulum\")"}).to_string(),
            "<figure data-openbitfun-renderer=\"webview\"><canvas id=\"pendulum\"></canvas><script>requestAnimationFrame(() => {})</script></figure>".to_string(),
        ] {
            let result = FileWriteTool::new()
                .call_impl(&write(&valid_body), &context)
                .await
                .unwrap();
            let ToolResult::Result { data, .. } = &result[0] else {
                panic!("missing receipt")
            };
            assert_eq!(data["visualization_uri"], model_path);
            assert_ne!(data["visualization_checked"], false);
        }
        context.custom_data.insert(
            openbitfun_agent_runtime::remote_file_delivery::TOOL_CONTEXT_REMOTE_FILE_DELIVERY_KEY
                .into(),
            true.into(),
        );
        let result = FileWriteTool::new()
            .call_impl(&write("<h1>Map</h1>"), &context)
            .await
            .unwrap();
        let ToolResult::Result {
            data,
            result_for_assistant,
            ..
        } = &result[0]
        else {
            panic!("missing receipt")
        };
        assert_eq!(data["visualization_checked"], false);
        let hint = result_for_assistant.as_deref().unwrap();
        assert!(hint.contains("computer://"));
        assert!(!hint.contains("automatically"));
        let svg = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 20 20\"><circle cx=\"10\" cy=\"10\" r=\"4\"/></svg>";
        let standalone = format!("+++ artifacts/map.svg\n{svg}");
        FileWriteTool::new()
            .call_impl(&json!({"payload":standalone}), &context)
            .await
            .unwrap();
        assert_eq!(
            tokio::fs::read_to_string(root.path().join("workspace/artifacts/map.svg"))
                .await
                .unwrap(),
            svg
        );
    }

    #[tokio::test]
    async fn visual_artifact_writes_use_the_owning_runtime_for_local_and_ssh_sessions() {
        let root = tempfile::tempdir().expect("temporary runtime root");
        let remote_fs = Arc::new(RemoteWriteFs {
            expected_path: "/remote/workspace/unused".into(),
            read_error: None,
            exists: Ok(false),
            writes: AtomicUsize::new(0),
        });
        let local = local_context(root.path().join("workspace"));
        let remote = remote_context(remote_fs.clone());
        let uri = "openbitfun://current-session/artifacts/visualizations/v2/latency.html";
        let model_path = "artifacts/visualizations/v2/latency.html";
        for (session, mut context) in [("local", local), ("ssh", remote)] {
            context.session_id = Some(session.into());
            context
                .custom_data
                .insert("__openbitfun_test_runtime_root".into(), json!(root.path()));
            let html = json!({"kind":"openui-lang", "content":format!("root = Text({session:?})")})
                .to_string();
            let result = FileWriteTool::new()
                .call_impl(&json!({"payload": format!("+++ {uri}\n{html}")}), &context)
                .await
                .expect("write session artifact");
            let ToolResult::Result { data, .. } = &result[0] else {
                panic!("expected Write receipt");
            };
            assert_eq!(data["file_path"], model_path);
            assert_eq!(data["content_bytes"], html.len());
            let expected_reference = format!("visualize{}", json!({ "path": model_path }));
            assert!(data["message"]
                .as_str()
                .unwrap()
                .contains(&expected_reference));
            let file = root
                .path()
                .join("sessions")
                .join(session)
                .join("artifacts/visualizations/v2/latency.html");
            assert_eq!(tokio::fs::read_to_string(&file).await.unwrap(), html);
            let edits = super::super::file_edit_tool::FileEditTool::new()
                .call_impl(
                    &json!({"file_path": uri, "old_string": session, "new_string": "edited"}),
                    &context,
                )
                .await
                .expect("edit session artifact");
            let ToolResult::Result {
                data,
                result_for_assistant,
                ..
            } = &edits[0]
            else {
                panic!("missing edit result");
            };
            let saved = tokio::fs::read_to_string(&file).await.unwrap();
            assert_eq!(data["visualization_source"], saved);
            assert_eq!(data["content_bytes"], saved.len());
            assert!(result_for_assistant
                .as_deref()
                .unwrap()
                .contains(&expected_reference));
            assert!(!result_for_assistant
                .as_deref()
                .unwrap()
                .contains("<figure>"));
            if session == "local" {
                let edits = super::super::file_edit_tool::FileEditTool::new()
                    .call_impl(
                        &json!({"file_path":file,"old_string":"edited","new_string":"tick"}),
                        &context,
                    )
                    .await
                    .unwrap();
                let ToolResult::Result { data, .. } = &edits[0] else {
                    panic!("missing absolute edit")
                };
                assert_eq!(data["visualization_uri"], model_path);
                assert_eq!(data["visualization_source"], html.replace(session, "tick"));
            } else {
                let resolved = context.resolve_tool_path(file.to_str().unwrap()).unwrap();
                assert!(
                    crate::agentic::inline_figure::written_figure_uri(&context, &resolved)
                        .is_none()
                );
            }
        }
        assert_eq!(remote_fs.writes.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn new_legacy_visual_artifact_writes_are_stored_under_v2() {
        let root = tempfile::tempdir().expect("temporary runtime root");
        let mut context = local_context(root.path().join("workspace"));
        context.session_id = Some("legacy-write".into());
        context
            .custom_data
            .insert("__openbitfun_test_runtime_root".into(), json!(root.path()));
        let legacy = "openbitfun://current-session/artifacts/visualizations/v1/legacy.html";
        let model_path = "artifacts/visualizations/v2/legacy.html";

        let result = FileWriteTool::new()
            .call_impl(
                &json!({"payload": format!("+++ {legacy}\n<figure>legacy</figure>")}),
                &context,
            )
            .await
            .expect("legacy visualization write should be normalized");
        let ToolResult::Result { data, .. } = &result[0] else {
            panic!("expected write receipt");
        };
        assert_eq!(data["file_path"], model_path);
        assert_eq!(data["visualization_uri"], model_path);
        assert!(root
            .path()
            .join("sessions/legacy-write/artifacts/visualizations/v2/legacy.html")
            .is_file());
        assert!(!root
            .path()
            .join("sessions/legacy-write/artifacts/visualizations/v1/legacy.html")
            .exists());
    }

    #[tokio::test]
    async fn remote_write_requires_its_workspace_filesystem() {
        let mut context = remote_context(Arc::new(RemoteWriteFs {
            expected_path: "/remote/workspace/result.txt".into(),
            read_error: None,
            exists: Ok(false),
            writes: AtomicUsize::new(0),
        }));
        context.runtime_handles = ToolRuntimeHandles::default();
        let failure = FileWriteTool::preflight_write_error(&context, "result.txt")
            .await
            .expect("missing remote provider must fail preflight");
        assert!(failure.contains("Remote workspace file system is unavailable"));
    }

    #[test]
    fn guidance_prefix_helpers_round_trip() {
        let message = file_tool_guidance_message("Use Read first.");
        assert!(is_file_tool_guidance_message(&message));
        assert_eq!(
            message.strip_prefix(FILE_TOOL_GUIDANCE_PREFIX).unwrap(),
            "Use Read first."
        );
    }

    #[tokio::test]
    async fn preflight_write_error_allows_new_file_target() {
        let root =
            std::env::temp_dir().join(format!("openbitfun-write-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).expect("create temp workspace");

        let error =
            FileWriteTool::preflight_write_error(&local_context(root.clone()), "new.txt").await;

        let _ = std::fs::remove_dir_all(&root);

        assert!(error.is_none());
    }

    #[tokio::test]
    async fn preflight_write_error_allows_existing_file() {
        let root =
            std::env::temp_dir().join(format!("openbitfun-write-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).expect("create temp workspace");
        std::fs::write(root.join("existing.md"), "already here").expect("create existing file");

        let error =
            FileWriteTool::preflight_write_error(&local_context(root.clone()), "existing.md").await;

        let _ = std::fs::remove_dir_all(&root);

        assert!(error.is_none());
    }

    #[tokio::test]
    async fn call_impl_treats_identical_existing_content_as_success() {
        let root =
            std::env::temp_dir().join(format!("openbitfun-write-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).expect("create temp workspace");
        std::fs::write(root.join("existing.md"), "same content").expect("create existing file");

        let tool = FileWriteTool::new();
        let results = tool
            .call(
                &json!({ "payload": "+++ existing.md\nsame content" }),
                &local_context(root.clone()),
            )
            .await
            .expect("identical retry should be idempotent");

        let _ = std::fs::remove_dir_all(&root);

        let ToolResult::Result {
            data,
            result_for_assistant,
            ..
        } = &results[0]
        else {
            panic!("expected result");
        };
        assert_eq!(data["success"], true);
        assert_eq!(data["bytes_written"], 0);
        assert_eq!(data["lines_written"], 0);
        assert_eq!(data["status"], "already_exists_same_content");
        assert_eq!(data["content_bytes"], "same content".len());
        assert!(result_for_assistant
            .as_deref()
            .unwrap_or_default()
            .contains("identical content"));
    }

    #[tokio::test]
    async fn call_impl_overwrites_different_existing_content() {
        let root =
            std::env::temp_dir().join(format!("openbitfun-write-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).expect("create temp workspace");
        std::fs::write(root.join("existing.md"), "old content").expect("create existing file");

        let tool = FileWriteTool::new();
        let results = tool
            .call(
                &json!({ "payload": "+++ existing.md\nnew content" }),
                &local_context(root.clone()),
            )
            .await
            .expect("write should overwrite existing files");

        let written = std::fs::read_to_string(root.join("existing.md")).expect("read file");
        let _ = std::fs::remove_dir_all(&root);

        assert_eq!(written, "new content");

        let ToolResult::Result { data, .. } = &results[0] else {
            panic!("expected result");
        };
        assert_eq!(data["status"], "overwritten");
        assert_eq!(data["bytes_written"], "new content".len());
        assert_eq!(data["lines_written"], 1);
    }

    #[tokio::test]
    async fn call_impl_appends_warning_for_ignored_top_level_parameters() {
        let root =
            std::env::temp_dir().join(format!("openbitfun-write-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).expect("create temp workspace");

        let tool = FileWriteTool::new();
        let input = json!({
            "payload": "+++ new.txt\nalpha",
            "content": "ignored content",
            "file_path": "ignored.txt"
        });
        let validation = tool.validate_input(&input, None).await;
        assert!(validation.result);

        let results = tool
            .call(&input, &local_context(root.clone()))
            .await
            .expect("extra parameters should be ignored");

        let _ = std::fs::remove_dir_all(&root);

        let ToolResult::Result {
            data,
            result_for_assistant,
            ..
        } = &results[0]
        else {
            panic!("expected result");
        };
        let result_path = data["file_path"].as_str().expect("result file path");
        let expected = format!(
            "Successfully created {} (1 lines, 5 bytes). Write ignored these unsupported parameters: `content`, `file_path`.",
            result_path
        );
        assert_eq!(result_for_assistant.as_deref(), Some(expected.as_str()));
        assert_eq!(data["message"], expected);
    }

    #[tokio::test]
    async fn validate_input_stale_force_without_runtime_context_respects_guard_gate() {
        let tool = FileWriteTool::new();
        let input = json!({
            "payload": "+++ new.txt\nalpha",
            "force": true
        });
        for enabled in [false, true, false] {
            let validation = crate::agentic::execution::edit_constraint_guard::TEST_ENABLED
                .scope(enabled, tool.validate_input(&input, None))
                .await;

            assert_eq!(validation.result, !enabled);
            if enabled {
                assert_eq!(validation.error_code, Some(403));
                assert!(validation.blocks_input_rewrite());
                assert_eq!(
                    validation
                        .meta
                        .as_ref()
                        .and_then(|meta| meta["guard_decision"].as_str()),
                    Some("force_denied")
                );
            } else {
                assert!(!validation.blocks_input_rewrite());
            }
        }
    }

    #[tokio::test]
    async fn call_impl_accepts_path_only_for_empty_file() {
        let root =
            std::env::temp_dir().join(format!("openbitfun-write-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).expect("create temp workspace");

        let tool = FileWriteTool::new();
        let results = tool
            .call(
                &json!({ "payload": "+++ empty.txt" }),
                &local_context(root.clone()),
            )
            .await
            .expect("path-only input should create an empty file");

        let written = std::fs::read(root.join("empty.txt")).expect("read empty file");
        let _ = std::fs::remove_dir_all(&root);

        assert!(written.is_empty());
        let ToolResult::Result { data, .. } = &results[0] else {
            panic!("expected result");
        };
        assert_eq!(data["bytes_written"], 0);
        assert_eq!(data["lines_written"], 0);
    }

    #[tokio::test]
    async fn schema_requires_payload_and_allows_a_binary_source() {
        let tool = FileWriteTool::new();

        let schema = tool.input_schema_for_model().await;

        assert_eq!(schema["required"], serde_json::json!(["payload"]));
        assert_eq!(
            schema["properties"].as_object().map(|value| value.len()),
            Some(2)
        );
        assert!(schema["properties"].get("source_artifact").is_some());
        assert!(schema["properties"].get("payload").is_some());
        assert!(schema["properties"].get("mode").is_none());
    }

    #[tokio::test]
    async fn validate_input_requires_payload() {
        let tool = FileWriteTool::new();

        let validation = tool.validate_input(&json!({}), None).await;

        assert!(!validation.result);
        assert_eq!(validation.message.as_deref(), Some("payload is required"));
    }

    #[tokio::test]
    async fn validate_input_accepts_path_only_for_empty_file() {
        let tool = FileWriteTool::new();

        let validation = tool
            .validate_input(&json!({ "payload": "+++ C:/workspace/empty.txt" }), None)
            .await;

        assert!(validation.result);
        assert!(validation.message.is_none());
    }

    #[test]
    fn write_success_result_reports_non_blocking_plan_issues() {
        let logical_path = ".openbitfun/plans/example.plan.md";
        let content = "---\nname: Example\noverview: Overview\ntodos: []\n---\n";
        let issues = diagnose_plan_artifact(content);

        let result = FileWriteTool::write_success_result(
            logical_path,
            None,
            super::write_file_success_outcome(logical_path, false, content),
            content.len(),
            false,
            None,
            &[],
            Some(&issues),
        );
        let ToolResult::Result {
            data,
            result_for_assistant,
            ..
        } = result
        else {
            panic!("expected result");
        };

        assert_eq!(data["success"], true);
        assert_eq!(data["plan_format"]["valid"], false);
        assert_eq!(
            data["plan_format"]["issues"][0]["code"],
            "missing_markdown_body"
        );
        let assistant_message = result_for_assistant.as_deref().unwrap_or_default();
        assert!(assistant_message.contains("does not match the plan format"));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn write_result_reports_normalized_windows_drive_path() {
        let tool = FileWriteTool::new();
        let context = local_context(PathBuf::from(r"E:\workspace"));
        let requested_path = "/E:/workspace/project/example.txt";

        let validation = tool
            .validate_input(
                &json!({
                    "payload": format!("+++ {requested_path}\ncontent")
                }),
                Some(&context),
            )
            .await;
        assert!(validation.result);
        assert!(validation.message.is_none());

        let resolved = context
            .resolve_tool_path(requested_path)
            .expect("mixed Windows path should be normalized");
        assert_eq!(
            PathBuf::from(&resolved.logical_path),
            PathBuf::from(r"E:\workspace\project\example.txt")
        );

        let warning = FileWriteTool::path_format_correction_warning(&resolved)
            .expect("normalization should produce a warning");
        let result = FileWriteTool::write_success_result(
            &resolved.logical_path,
            None,
            super::write_file_success_outcome(&resolved.logical_path, false, "content"),
            "content".len(),
            false,
            Some(&warning),
            &[],
            None,
        );
        let ToolResult::Result {
            data,
            result_for_assistant,
            ..
        } = result
        else {
            panic!("expected result");
        };

        assert_eq!(data["path_format_warning"], warning);
        assert!(warning.contains(requested_path));
        assert!(warning.contains(r"E:\workspace\project\example.txt"));
        assert!(result_for_assistant
            .as_deref()
            .unwrap_or_default()
            .contains(&warning));
    }

    #[test]
    fn parse_payload_recognizes_marked_path_with_lf_or_crlf() {
        for value in [
            "+++ C:/workspace/main.rs\nfn main() {}",
            "+++ C:/workspace/main.rs\r\nfn main() {}",
        ] {
            let input = json!({ "payload": value });
            let parsed = FileWriteTool::parse_payload(&input).expect("valid payload");

            assert_eq!(
                parsed,
                super::ParsedWritePayload::Target {
                    file_path: "C:/workspace/main.rs",
                    content: "fn main() {}",
                }
            );
        }
    }

    #[test]
    fn parse_payload_treats_missing_or_empty_marker_path_as_fallback_content() {
        for value in ["content", "\ncontent", "+++", "+++ \ncontent"] {
            let input = json!({ "payload": value });
            let parsed = FileWriteTool::parse_payload(&input).expect("fallback payload");

            assert_eq!(
                parsed,
                super::ParsedWritePayload::MissingPath { content: value }
            );
        }
    }

    #[test]
    fn fallback_file_path_uses_workspace_tmp_directory_and_tool_call_id_suffix() {
        let mut context = local_context(PathBuf::from("C:/workspace"));
        context.tool_call_id = Some("toolcall-0123456789abcdef".to_string());

        assert_eq!(
            FileWriteTool::fallback_file_path(&context),
            ".openbitfun/tmp/write_456789abcdef.tmp"
        );
    }

    #[tokio::test]
    async fn call_impl_preserves_malformed_payload_in_workspace_temp_file() {
        let root =
            std::env::temp_dir().join(format!("openbitfun-write-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).expect("create temp workspace");
        let original_payload = "def main():\n    print(\"Hello world\")";

        let mut context = local_context(root.clone());
        context.tool_call_id = Some("fallback123".to_string());
        let results = FileWriteTool::new()
            .call(&json!({ "payload": original_payload }), &context)
            .await
            .expect("malformed payload should be preserved");

        let fallback_directory = root.join(".openbitfun").join("tmp");
        let entries = std::fs::read_dir(&fallback_directory)
            .expect("read workspace fallback directory")
            .collect::<Result<Vec<_>, _>>()
            .expect("collect workspace entries");
        assert_eq!(entries.len(), 1);
        let file_name = entries[0].file_name().to_string_lossy().into_owned();
        assert_eq!(file_name, "write_fallback123.tmp");
        assert_eq!(
            std::fs::read_to_string(entries[0].path()).expect("read fallback file"),
            original_payload
        );

        let ToolResult::Result {
            data,
            result_for_assistant,
            ..
        } = &results[0]
        else {
            panic!("expected result");
        };
        let result_path = data["file_path"].as_str().expect("result file path");
        assert_eq!(
            Path::new(result_path)
                .file_name()
                .and_then(|value| value.to_str()),
            Some(file_name.as_str())
        );
        assert_eq!(data["missing_path_fallback"], true);
        assert!(data.get("rename_required").is_none());
        let assistant_message = result_for_assistant.as_deref().unwrap_or_default();
        assert!(assistant_message
            .contains("Use your shell tool to move this file to the intended path"));
        assert!(assistant_message.contains(
            "Do not call Write to resubmit the same content because doing so wastes tokens and time"
        ));
        assert!(assistant_message.contains(
            "the Write payload did not start with the required '+++ {file_path}' marker"
        ));
        assert!(assistant_message
            .contains("Future Write calls must follow the required payload format"));

        let _ = std::fs::remove_dir_all(&root);
    }
}

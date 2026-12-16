use crate::agentic::image_analysis::{
    build_multimodal_message, optimize_image_for_provider, optimize_image_with_size_limit,
    resolve_vision_model_from_global_config_with_preferred, ImageLimits,
};
use crate::agentic::tools::framework::{
    Tool, ToolExposure, ToolRenderOptions, ToolResult, ToolUseContext, ValidationResult,
};
use crate::infrastructure::ai::get_global_ai_client_factory;
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use crate::util::types::ToolImageAttachment;
use async_trait::async_trait;
use base64::Engine as _;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tokio::fs;

pub struct ViewImageTool;

#[derive(Debug, Clone)]
enum ResolvedImagePath {
    Local {
        path: PathBuf,
        reference: Option<String>,
    },
    RemoteWorkspace {
        logical_path: String,
        path: String,
    },
}

impl ResolvedImagePath {
    fn display_path(&self) -> &str {
        match self {
            Self::Local { path, reference } => reference
                .as_deref()
                .or_else(|| path.to_str())
                .unwrap_or("<non-utf8-path>"),
            Self::RemoteWorkspace { logical_path, .. } => logical_path,
        }
    }
}

impl Default for ViewImageTool {
    fn default() -> Self {
        Self::new()
    }
}

impl ViewImageTool {
    pub fn new() -> Self {
        Self
    }

    fn primary_api_format(ctx: &ToolUseContext) -> String {
        ctx.primary_model_facts().api_format.to_lowercase()
    }

    fn supports_multimodal_tool_output(ctx: &ToolUseContext) -> bool {
        ctx.image_observation_unavailable_reason().is_none()
    }

    fn prompt_from_input(input: &Value) -> String {
        input
            .get("prompt")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|prompt| !prompt.is_empty())
            .unwrap_or("Analyze this image in detail. Describe visible content, text, layout, and any details relevant to the user's task.")
            .to_string()
    }

    /// Persist the vision model call's token usage when `view_image` falls back
    /// to an out-of-band vision model.
    ///
    /// The delegated vision call goes straight to `AIClient` instead of the
    /// round executor, so it never produces a `TokenUsageUpdated` event. Record
    /// it directly against the global usage store when one is installed.
    async fn record_token_usage(
        vision_model: &crate::service::config::types::AIModelConfig,
        context: &ToolUseContext,
        response: &crate::util::types::ai::GeminiResponse,
    ) {
        let Some(usage) = response.usage.as_ref() else {
            return;
        };
        let Some(service) = crate::service::token_usage::get_global_token_usage_service() else {
            return;
        };
        if let Err(err) = service
            .record_usage(
                vision_model.id.clone(),
                vision_model.model_name.clone(),
                context.session_id.clone().unwrap_or_default(),
                context.dialog_turn_id.clone().unwrap_or_default(),
                usage.prompt_token_count,
                usage.candidates_token_count,
                usage.cached_content_token_count,
                token_details_from_usage(usage),
                false,
            )
            .await
        {
            log::warn!("Failed to record image analysis token usage: {}", err);
        }
    }

    async fn call_native_attachment(
        path: &ResolvedImagePath,
        bytes: Vec<u8>,
        original_mime_type: &'static str,
        context: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<ToolResult>> {
        let source_reference =
            crate::agentic::image_analysis::attachments::save_image(&bytes, context).await?;
        let provider = Self::primary_api_format(context);
        let processed = optimize_image_for_provider(bytes, &provider, Some(original_mime_type))
            .map_err(|err| {
                OpenBitFunError::tool(format!("unable to prepare image for model vision: {}", err))
            })?;
        let limits = ImageLimits::for_provider(&provider);
        if processed.data.len() > limits.max_size {
            return Err(OpenBitFunError::tool(format!(
                "image is too large for {} after optimization: {} bytes > {} bytes",
                provider,
                processed.data.len(),
                limits.max_size
            )));
        }
        let mime_type = processed.mime_type.clone();
        let data_base64 = base64::engine::general_purpose::STANDARD.encode(&processed.data);
        let summary = format!("Attached image: {}", path.display_path());
        // `width`/`height` describe the attached image, which is downscaled
        // when the source exceeds the provider's limits — so on its own it
        // reads as the file's size and is not. The source dimensions ride
        // alongside so a caller reasoning about the picture knows which frame
        // it is looking at.
        let data = json!({
            "path": path.display_path(),
            "source_image_reference": source_reference,
            "mime_type": mime_type.clone(),
            "width": processed.width,
            "height": processed.height,
            "original_width": processed.original_width,
            "original_height": processed.original_height,
            "was_resized": processed.was_resized(),
            "size": processed.data.len(),
            "summary": summary,
        });

        let assistant_note = if processed.was_resized() {
            format!(
                "Image attached for model vision ({}x{}, resized from {}x{}): {}",
                processed.width,
                processed.height,
                processed.original_width,
                processed.original_height,
                path.display_path()
            )
        } else {
            format!(
                "Image attached for model vision ({}x{}): {}",
                processed.width,
                processed.height,
                path.display_path()
            )
        };

        Ok(vec![ToolResult::ok_with_images(
            data,
            Some(assistant_note),
            vec![ToolImageAttachment {
                mime_type,
                data_base64,
            }],
        )])
    }

    fn vision_resolution_error(
        mut error: OpenBitFunError,
        context: &ToolUseContext,
    ) -> OpenBitFunError {
        if context.agent_type.as_deref() == Some("ComputerUse")
            && !context.is_remote()
            && context
                .runtime_tool_restrictions
                .is_tool_allowed("ComputerUse")
        {
            if let OpenBitFunError::Configuration(message) = &mut error {
                message.push_str("\nFor live desktop control, if ComputerUse is available, use describe_screen or get_app_state on the authorized target and act on observed node_idx or ocr_text. Do not retry image analysis for click coordinates.");
            }
        }
        error
    }

    async fn call_delegated_vision_analysis(
        path: &ResolvedImagePath,
        bytes: Vec<u8>,
        original_mime_type: &'static str,
        prompt: String,
        context: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<ToolResult>> {
        let vision_model = resolve_vision_model_from_global_config_with_preferred(Some(
            context.primary_model_facts().model_id.as_str(),
        ))
        .await
        .map_err(|error| Self::vision_resolution_error(error, context))?;
        let processed = optimize_image_with_size_limit(
            bytes,
            &vision_model.provider,
            Some(original_mime_type),
            Some(1024 * 1024),
        )
        .map_err(|err| OpenBitFunError::tool(format!("unable to prepare image: {}", err)))?;

        let messages = build_multimodal_message(
            &prompt,
            &processed.data,
            &processed.mime_type,
            &vision_model.provider,
        )?;
        let client = get_global_ai_client_factory()
            .await
            .map_err(|err| {
                OpenBitFunError::service(format!("AI client factory unavailable: {err}"))
            })?
            .get_client_by_id(&vision_model.id)
            .await
            .map_err(|err| {
                OpenBitFunError::service(format!(
                    "Failed to create image understanding model client: {err}"
                ))
            })?;
        let response = client
            .send_message(messages, None)
            .await
            .map_err(|err| OpenBitFunError::service(format!("Image analysis failed: {err}")))?;
        let analysis = response.text.trim().to_string();
        Self::record_token_usage(&vision_model, context, &response).await;
        let summary = analysis
            .lines()
            .find(|line| !line.trim().is_empty())
            .map(str::trim)
            .unwrap_or("Image analysis completed")
            .chars()
            .take(180)
            .collect::<String>();

        // Coordinate contract: `width`/`height` are the dimensions the vision
        // model actually saw (often downscaled), while `original_width`/
        // `original_height` are the source file's dimensions. Any position or
        // size mentioned in `analysis` is an estimate in the resized frame, not
        // a click target.
        let mut data = json!({
            "path": path.display_path(),
            "model_id": vision_model.id,
            "model_name": vision_model.model_name,
            "mime_type": processed.mime_type,
            "width": processed.width,
            "height": processed.height,
            "original_width": processed.original_width,
            "original_height": processed.original_height,
            "was_resized": processed.was_resized(),
            "size": processed.data.len(),
            "summary": summary,
            "analysis": analysis,
            "coordinate_note": format!("Positions are estimates in the {}x{} image shown to the model (source {}x{}). Never use them as click targets. For live desktop control, use current AX/OCR targets from ComputerUse get_app_state or describe_screen when available.", processed.width, processed.height, processed.original_width, processed.original_height),
        });
        if processed.was_resized() {
            if let Some(obj) = data.as_object_mut() {
                obj.insert("scale_from_original".to_string(), json!(processed.scale()));
                obj.insert(
                    "resize_note".to_string(),
                    json!(format!(
                        "The image was downscaled {}x{} -> {}x{} (x{:.4}) to fit the vision model. \
Divide by that factor to map anything in `analysis` back to source pixels — but prefer not to: see `coordinate_note`.",
                        processed.original_width,
                        processed.original_height,
                        processed.width,
                        processed.height,
                        processed.scale(),
                    )),
                );
            }
        }

        // The provider receives the assistant text instead of the card JSON.
        let assistant_note = Self::delegated_assistant_note(&data);
        Ok(vec![ToolResult::ok(data, Some(assistant_note))])
    }

    fn delegated_assistant_note(data: &Value) -> String {
        let analysis = data["analysis"].as_str().unwrap_or_default();
        let Some(note) = data["coordinate_note"].as_str() else {
            return analysis.to_owned();
        };
        let path = data["path"].as_str().unwrap_or("image");
        format!("Image analysis for {path}:\n{analysis}\n\n{note}")
    }

    fn mime_type_for_image(bytes: &[u8]) -> OpenBitFunResult<&'static str> {
        let format = image::guess_format(bytes).map_err(|_| {
            OpenBitFunError::tool(
                "view_image can only attach supported image files: png, jpeg, gif, webp, or bmp"
                    .to_string(),
            )
        })?;

        match format {
            image::ImageFormat::Png => Ok("image/png"),
            image::ImageFormat::Jpeg => Ok("image/jpeg"),
            image::ImageFormat::Gif => Ok("image/gif"),
            image::ImageFormat::WebP => Ok("image/webp"),
            image::ImageFormat::Bmp => Ok("image/bmp"),
            other => Err(OpenBitFunError::tool(format!(
                "view_image does not support image format {:?}; supported formats are png, jpeg, gif, webp, and bmp",
                other
            ))),
        }
    }

    fn path_from_input(input: &Value) -> OpenBitFunResult<&str> {
        input
            .get("path")
            .and_then(Value::as_str)
            .filter(|path| !path.trim().is_empty())
            .ok_or_else(|| OpenBitFunError::tool("path is required".to_string()))
    }

    fn validate_detail(input: &Value) -> OpenBitFunResult<()> {
        match input.get("detail") {
            None | Some(Value::Null) => Ok(()),
            Some(Value::String(value)) if value == "original" => Ok(()),
            Some(Value::String(value)) => Err(OpenBitFunError::tool(format!(
                "view_image.detail only supports `original`; omit `detail` for default behavior, got `{}`",
                value
            ))),
            Some(_) => Err(OpenBitFunError::tool(
                "view_image.detail must be the string `original` when provided".to_string(),
            )),
        }
    }

    fn resolve_path(
        input_path: &str,
        context: Option<&ToolUseContext>,
    ) -> OpenBitFunResult<ResolvedImagePath> {
        let local_path = Path::new(input_path);
        if !context.is_some_and(|ctx| ctx.is_remote())
            && local_path.is_absolute()
            && !crate::agentic::tools::workspace_paths::is_openbitfun_tool_uri(input_path)
        {
            return Ok(ResolvedImagePath::Local {
                path: local_path.to_path_buf(),
                reference: None,
            });
        }

        match context.map(|ctx| ctx.resolve_tool_path(input_path)) {
            Some(Ok(resolved)) => {
                if resolved.uses_remote_workspace_backend() {
                    return Ok(ResolvedImagePath::RemoteWorkspace {
                        logical_path: resolved.logical_path,
                        path: resolved.resolved_path,
                    });
                }
                Ok(ResolvedImagePath::Local {
                    reference: resolved
                        .is_runtime_artifact()
                        .then_some(resolved.logical_path),
                    path: PathBuf::from(resolved.resolved_path),
                })
            }
            Some(Err(err)) => Err(err),
            None => {
                let path = Path::new(input_path);
                if !path.is_absolute() {
                    return Err(OpenBitFunError::tool(format!(
                        "path must be an absolute path when no tool context is available, got: {}",
                        input_path
                    )));
                }
                Ok(ResolvedImagePath::Local {
                    path: path.to_path_buf(),
                    reference: None,
                })
            }
        }
    }

    async fn read_image_bytes(
        resolved: &ResolvedImagePath,
        context: Option<&ToolUseContext>,
    ) -> OpenBitFunResult<Vec<u8>> {
        match resolved {
            ResolvedImagePath::Local { path, .. } => {
                let metadata = fs::metadata(path).await.map_err(|err| {
                    OpenBitFunError::tool(format!(
                        "unable to locate image at {}: {}",
                        resolved.display_path(),
                        err
                    ))
                })?;
                if !metadata.is_file() {
                    return Err(OpenBitFunError::tool(format!(
                        "image path is not a file: {}",
                        resolved.display_path()
                    )));
                }

                fs::read(path).await.map_err(|err| {
                    OpenBitFunError::tool(format!(
                        "unable to read image at {}: {}",
                        resolved.display_path(),
                        err
                    ))
                })
            }
            ResolvedImagePath::RemoteWorkspace { path, logical_path } => {
                let fs = context.and_then(|ctx| ctx.ws_fs()).ok_or_else(|| {
                    OpenBitFunError::tool(
                        "view_image cannot read remote workspace images because workspace filesystem services are unavailable"
                            .to_string(),
                    )
                })?;
                let is_file = fs.is_file(path).await.map_err(|err| {
                    OpenBitFunError::tool(format!(
                        "unable to inspect remote image at {}: {}",
                        logical_path, err
                    ))
                })?;
                if !is_file {
                    return Err(OpenBitFunError::tool(format!(
                        "image path is not a file: {}",
                        logical_path
                    )));
                }

                fs.read_file(path).await.map_err(|err| {
                    OpenBitFunError::tool(format!(
                        "unable to read remote image at {}: {}",
                        logical_path, err
                    ))
                })
            }
        }
    }
}

/// Extract provider token details (reasoning / cache read / cache write) into
/// the same `token_details` shape the round executor persists.
fn token_details_from_usage(usage: &crate::util::types::ai::GeminiUsage) -> Option<Value> {
    let mut details = serde_json::Map::new();
    if let Some(reasoning_tokens) = usage.reasoning_token_count {
        details.insert("reasoningTokenCount".to_string(), json!(reasoning_tokens));
    }
    if let Some(cached_tokens) = usage.cached_content_token_count {
        details.insert("cachedContentTokenCount".to_string(), json!(cached_tokens));
    }
    if let Some(creation_tokens) = usage.cache_creation_token_count {
        details.insert(
            "cacheCreationTokenCount".to_string(),
            json!(creation_tokens),
        );
    }
    (!details.is_empty()).then_some(Value::Object(details))
}

#[async_trait]
impl Tool for ViewImageTool {
    fn name(&self) -> &str {
        "view_image"
    }

    async fn description(&self) -> OpenBitFunResult<String> {
        Ok(
            "Inspect an image from the filesystem or an openbitfun:// attachment URI. Attaches image pixels directly when the active model supports multimodal tool results; otherwise delegates to an image understanding model and returns text analysis (guided by optional `prompt`). Use only when given an image path and the image is not already attached to the current turn."
                .to_string(),
        )
    }

    fn short_description(&self) -> String {
        "Inspect an image file visually or via a vision model.".to_string()
    }

    fn default_exposure(&self) -> ToolExposure {
        ToolExposure::Direct
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "x-property-order": ["path", "prompt"],
            "properties": {
                "path": {
                    "type": "string",
                    "description": "Image path (absolute path in the active workspace host, workspace-relative path, or exact openbitfun:// URI)."
                },
                "prompt": {
                    "type": "string",
                    "description": "Optional question or focus instruction. Used when delegating to an image understanding model if the active model cannot inspect image pixels directly."
                }
            },
            "required": ["path"],
            "additionalProperties": false
        })
    }

    fn output_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": {"type": "string"},
                "mime_type": {"type": "string"},
                "width": {"type": "integer"},
                "height": {"type": "integer"},
                "original_width": {"type": "integer"},
                "original_height": {"type": "integer"},
                "was_resized": {"type": "boolean"},
                "size": {"type": "integer"},
                "summary": {"type": "string"},
                "analysis": {"type": "string"},
                "model_id": {"type": "string"},
                "model_name": {"type": "string"},
                "coordinate_note": {"type": "string"},
                "resize_note": {"type": "string"}
            },
            "required": ["path", "summary"],
            "additionalProperties": true
        })
    }

    async fn is_available_in_context(&self, _context: Option<&ToolUseContext>) -> bool {
        self.is_enabled().await
    }

    fn is_readonly(&self) -> bool {
        true
    }

    fn is_concurrency_safe(&self, _input: Option<&Value>) -> bool {
        true
    }

    async fn validate_input(
        &self,
        input: &Value,
        context: Option<&ToolUseContext>,
    ) -> ValidationResult {
        if let Err(err) = Self::validate_detail(input) {
            return ValidationResult {
                result: false,
                message: Some(err.to_string()),
                error_code: Some(400),
                meta: None,
            };
        }

        let input_path = match Self::path_from_input(input) {
            Ok(path) => path,
            Err(err) => {
                return ValidationResult {
                    result: false,
                    message: Some(err.to_string()),
                    error_code: Some(400),
                    meta: None,
                }
            }
        };

        let path = match Self::resolve_path(input_path, context) {
            Ok(path) => path,
            Err(err) => {
                return ValidationResult {
                    result: false,
                    message: Some(err.to_string()),
                    error_code: Some(400),
                    meta: None,
                }
            }
        };

        match &path {
            ResolvedImagePath::Local {
                path: local_path, ..
            } => match std::fs::metadata(local_path) {
                Ok(metadata) if metadata.is_file() => ValidationResult::default(),
                Ok(_) => ValidationResult {
                    result: false,
                    message: Some(format!("image path is not a file: {}", path.display_path())),
                    error_code: Some(400),
                    meta: None,
                },
                Err(err) => ValidationResult {
                    result: false,
                    message: Some(format!(
                        "unable to locate image at {}: {}",
                        path.display_path(),
                        err
                    )),
                    error_code: Some(404),
                    meta: None,
                },
            },
            ResolvedImagePath::RemoteWorkspace {
                path: remote_path, ..
            } => {
                let Some(fs) = context.and_then(|ctx| ctx.ws_fs()) else {
                    return ValidationResult {
                        result: false,
                        message: Some(
                            "Workspace filesystem services are required to validate remote image paths"
                                .to_string(),
                        ),
                        error_code: Some(400),
                        meta: None,
                    };
                };
                match fs.is_file(remote_path).await {
                    Ok(true) => ValidationResult::default(),
                    Ok(false) => ValidationResult {
                        result: false,
                        message: Some(format!("image path is not a file: {}", path.display_path())),
                        error_code: Some(400),
                        meta: None,
                    },
                    Err(err) => ValidationResult {
                        result: false,
                        message: Some(format!(
                            "unable to locate image at {}: {}",
                            path.display_path(),
                            err
                        )),
                        error_code: Some(404),
                        meta: None,
                    },
                }
            }
        }
    }

    fn render_tool_use_message(&self, input: &Value, _options: &ToolRenderOptions) -> String {
        let path = input.get("path").and_then(Value::as_str).unwrap_or("");
        if path.is_empty() {
            "Viewing image".to_string()
        } else {
            format!("Viewing image: {}", path)
        }
    }

    fn render_tool_result_message(&self, output: &Value) -> String {
        output
            .get("summary")
            .and_then(Value::as_str)
            .unwrap_or("Image inspected")
            .to_string()
    }

    fn render_result_for_assistant(&self, output: &Value) -> String {
        if output["analysis"].is_string() {
            Self::delegated_assistant_note(output)
        } else {
            self.render_tool_result_message(output)
        }
    }

    async fn call_impl(
        &self,
        input: &Value,
        context: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<ToolResult>> {
        Self::validate_detail(input)?;

        let input_path = Self::path_from_input(input)?;
        let path = Self::resolve_path(input_path, Some(context))?;
        let bytes = Self::read_image_bytes(&path, Some(context)).await?;
        let original_mime_type = Self::mime_type_for_image(&bytes)?;

        if Self::supports_multimodal_tool_output(context) {
            Self::call_native_attachment(&path, bytes, original_mime_type, context).await
        } else {
            let prompt = Self::prompt_from_input(input);
            Self::call_delegated_vision_analysis(&path, bytes, original_mime_type, prompt, context)
                .await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::ViewImageTool;
    use crate::agentic::tools::framework::{Tool, ToolResult, ToolUseContext};
    use crate::agentic::tools::ToolRuntimeRestrictions;
    use crate::agentic::workspace::{
        WorkspaceCommandOptions, WorkspaceCommandResult, WorkspaceDirEntry, WorkspaceFileSystem,
        WorkspaceServices, WorkspaceShell,
    };
    use crate::agentic::WorkspaceBinding;
    use crate::service::remote_ssh::workspace_state::workspace_session_identity;
    use async_trait::async_trait;
    use image::{ImageBuffer, ImageFormat, Rgb};
    use serde_json::json;
    use std::collections::HashMap;
    use std::fs;
    use std::io::Cursor;
    use std::path::PathBuf;
    use std::sync::Arc;
    use tool_runtime::context::PrimaryModelFacts;

    fn png_bytes(width: u32, height: u32) -> Vec<u8> {
        let image = ImageBuffer::from_pixel(width, height, Rgb([80u8, 120u8, 160u8]));
        let mut encoded = Cursor::new(Vec::new());
        image
            .write_to(&mut encoded, ImageFormat::Png)
            .expect("encode png");
        encoded.into_inner()
    }

    struct FakeRemoteFs;

    #[async_trait]
    impl WorkspaceFileSystem for FakeRemoteFs {
        async fn read_file(&self, path: &str) -> anyhow::Result<Vec<u8>> {
            if path == "/remote/workspace/screenshots/pixel.png" {
                return Ok(png_bytes(1, 1));
            }
            anyhow::bail!("not found: {}", path)
        }

        async fn read_file_text(&self, path: &str) -> anyhow::Result<String> {
            anyhow::bail!("not text: {}", path)
        }

        async fn write_file(&self, _path: &str, _contents: &[u8]) -> anyhow::Result<()> {
            Ok(())
        }

        async fn exists(&self, path: &str) -> anyhow::Result<bool> {
            Ok(path == "/remote/workspace/screenshots/pixel.png")
        }

        async fn is_file(&self, path: &str) -> anyhow::Result<bool> {
            Ok(path == "/remote/workspace/screenshots/pixel.png")
        }

        async fn is_dir(&self, _path: &str) -> anyhow::Result<bool> {
            Ok(false)
        }

        async fn read_dir(&self, _path: &str) -> anyhow::Result<Vec<WorkspaceDirEntry>> {
            Ok(Vec::new())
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

    fn context(provider: &str, supports_images: bool) -> ToolUseContext {
        let primary_model_facts =
            PrimaryModelFacts::new("primary-model", "vision-model", provider, supports_images);
        ToolUseContext {
            tool_call_id: None,
            agent_type: None,
            session_id: None,
            dialog_turn_id: None,
            workspace: None,
            loaded_deferred_tool_specs: Vec::new(),
            primary_model_facts,
            custom_data: HashMap::new(),
            computer_use_host: None,
            runtime_tool_restrictions: ToolRuntimeRestrictions::default(),
            model_client: None,
            runtime_handles: openbitfun_runtime_ports::ToolRuntimeHandles::default(),
        }
    }

    fn local_workspace_context(
        provider: &str,
        supports_images: bool,
        root: PathBuf,
    ) -> ToolUseContext {
        let mut context = context(provider, supports_images);
        context.workspace = Some(WorkspaceBinding::new(
            Some("workspace-local".to_string()),
            root,
        ));
        context
    }

    fn remote_context(provider: &str, supports_images: bool) -> ToolUseContext {
        let mut context = context(provider, supports_images);
        let root = "/remote/workspace";
        let session_identity = workspace_session_identity(root, Some("conn-1"), Some("host"))
            .expect("remote identity");
        context.workspace = Some(WorkspaceBinding::new_remote(
            Some("workspace-remote".to_string()),
            PathBuf::from(root),
            "conn-1".to_string(),
            "remote-session".to_string(),
            session_identity,
        ));
        context.runtime_handles = openbitfun_runtime_ports::ToolRuntimeHandles::new(
            Some(WorkspaceServices {
                fs: Arc::new(FakeRemoteFs),
                shell: Arc::new(FakeShell),
            }),
            None,
        );
        context
    }

    #[tokio::test]
    async fn image_snapshot_reopens_the_original_after_a_source_is_overwritten() {
        use base64::Engine;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("screenshot.png");
        let original = png_bytes(3, 2);
        fs::write(&path, &original).unwrap();
        let mut context = local_workspace_context("openai", true, dir.path().into());
        context.custom_data.insert(
            "__openbitfun_test_runtime_root".into(),
            json!(dir.path().join("runtime")),
        );
        let tool = ViewImageTool::new();
        let first = tool
            .call_impl(&json!({ "path": path }), &context)
            .await
            .unwrap();
        let ToolResult::Result { data, .. } = &first[0] else {
            panic!("expected image")
        };
        let reference = data["source_image_reference"].as_str().unwrap();
        fs::write(&path, png_bytes(1, 1)).unwrap();
        let result = tool
            .call_impl(&json!({ "path": reference }), &context)
            .await
            .unwrap();
        let ToolResult::Result {
            data,
            image_attachments: Some(images),
            ..
        } = &result[0]
        else {
            panic!("expected image")
        };
        assert_eq!(data["source_image_reference"], reference);
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(&images[0].data_base64)
                .unwrap(),
            original
        );
    }

    #[tokio::test]
    async fn image_snapshot_reopens_a_pathless_tool_frame_on_its_runtime() {
        use crate::agentic::image_analysis::attachments::{
            restore_tool_images, tool_image_references,
        };
        use base64::Engine;
        let root = tempfile::tempdir().unwrap();
        let mut context = remote_context("openai", true);
        context
            .custom_data
            .insert("__openbitfun_test_runtime_root".into(), json!(root.path()));
        context.session_id = Some("screenshot-session".into());
        let original = png_bytes(3, 2);
        let frame = crate::util::types::ToolImageAttachment {
            mime_type: "image/png".into(),
            data_base64: base64::engine::general_purpose::STANDARD.encode(&original),
        };
        let references = tool_image_references(std::slice::from_ref(&frame), &context)
            .await
            .unwrap();
        let reference = &references[0];
        assert!(reference.starts_with("openbitfun://current-session/attachments/images/"));
        let resolved = context.resolve_tool_path(reference).unwrap();
        assert!(PathBuf::from(&resolved.resolved_path)
            .starts_with(root.path().join("sessions").join("screenshot-session")));
        let restored = restore_tool_images(&references, &context).await.unwrap();
        assert_eq!(restored[0].data_base64, frame.data_base64);
        let result = ViewImageTool::new()
            .call_impl(&json!({ "path": reference }), &context)
            .await
            .unwrap();
        let ToolResult::Result {
            data,
            image_attachments: Some(images),
            ..
        } = &result[0]
        else {
            panic!("expected image")
        };
        assert_eq!(data["path"], reference.as_str());
        assert_eq!(data["source_image_reference"], reference.as_str());
        assert_eq!(images[0].data_base64, frame.data_base64);
        assert!(!data.to_string().contains(root.path().to_str().unwrap()));
    }

    #[tokio::test]
    async fn view_image_attaches_local_image() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("pixel.png");
        fs::write(&path, png_bytes(1, 1)).expect("write png");

        let results = ViewImageTool::new()
            .call_impl(
                &json!({ "path": path }),
                &local_workspace_context("openai", true, dir.path().to_path_buf()),
            )
            .await
            .expect("view image result");

        let ToolResult::Result {
            data,
            image_attachments,
            ..
        } = &results[0]
        else {
            panic!("expected result");
        };
        assert_eq!(data["mime_type"], "image/png");
        let attachments = image_attachments.as_ref().expect("image attachments");
        assert_eq!(attachments.len(), 1);
        assert_eq!(attachments[0].mime_type, "image/png");
        assert!(!attachments[0].data_base64.is_empty());
    }

    #[tokio::test]
    async fn view_image_reads_local_absolute_path_without_workspace() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("pixel.png");
        fs::write(&path, png_bytes(1, 1)).expect("write png");

        let results = ViewImageTool::new()
            .call_impl(&json!({ "path": path }), &context("openai", true))
            .await
            .expect("view image result");

        let ToolResult::Result {
            data,
            image_attachments,
            ..
        } = &results[0]
        else {
            panic!("expected result");
        };
        assert_eq!(data["mime_type"], "image/png");
        assert_eq!(
            image_attachments.as_ref().expect("image attachments").len(),
            1
        );
    }

    #[tokio::test]
    async fn view_image_delegates_for_text_only_model_when_no_vision_service_is_available() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("pixel.png");
        fs::write(&path, png_bytes(1, 1)).expect("write png");

        // Without native image input support, view_image takes the delegated
        // vision-model fallback path (which requires a configured vision model).
        assert!(!ViewImageTool::supports_multimodal_tool_output(
            &local_workspace_context("openai", false, dir.path().to_path_buf())
        ));
        let error = ViewImageTool::new()
            .call_impl(
                &json!({ "path": path, "prompt": "What color is this pixel?" }),
                &local_workspace_context("openai", false, dir.path().to_path_buf()),
            )
            .await
            .expect_err("without global config/vision model, delegated fallback fails cleanly");

        let message = error.to_string();
        assert!(
            !message.contains("does not accept image inputs"),
            "text-only models should route to delegated vision fallback instead of rejecting natively: {message}"
        );
    }

    #[test]
    fn computer_use_vision_failure_preserves_error_and_points_to_authorized_text_observations() {
        let mut ctx = context("openai", false);
        let failure = |ctx: &ToolUseContext| {
            ViewImageTool::vision_resolution_error(
                crate::util::errors::OpenBitFunError::config(
                    "Image understanding model is not configured.",
                ),
                ctx,
            )
            .to_string()
        };
        let ordinary = failure(&ctx);
        assert!(!ordinary.contains("describe_screen"));
        ctx.agent_type = Some("ComputerUse".into());
        let recovery = failure(&ctx);
        assert!(recovery.starts_with(&ordinary));
        assert!(recovery.contains("describe_screen"));
        assert!(recovery.contains("ocr_text"));
        ctx.runtime_tool_restrictions
            .denied_tool_names
            .insert("ComputerUse".into());
        assert_eq!(failure(&ctx), ordinary);
        let mut remote = remote_context("openai", false);
        remote.agent_type = Some("ComputerUse".into());
        assert_eq!(failure(&remote), ordinary);
    }

    #[test]
    fn delegated_analysis_keeps_coordinate_warning_in_model_text_and_reads_legacy_results() {
        let tool = ViewImageTool::new();
        let mut output =
            json!({"path":"example.png", "analysis": "Entry at (200,100)", "summary":"Entry"});
        assert_eq!(
            tool.render_result_for_assistant(&output),
            "Entry at (200,100)"
        );
        output["coordinate_note"] =
            json!("Estimates in the 400x200 frame. Never use them as click targets.");
        let text = tool.render_result_for_assistant(&output);
        assert!(text.contains("Entry at (200,100)"));
        assert!(text.contains("400x200"));
        assert!(text.contains("Never use them as click targets"));
        assert_eq!(tool.render_tool_result_message(&output), "Entry");
    }

    #[tokio::test]
    async fn view_image_rejects_non_image_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("note.txt");
        fs::write(&path, "not an image").expect("write text");

        let error = ViewImageTool::new()
            .call_impl(
                &json!({ "path": path }),
                &local_workspace_context("openai", true, dir.path().to_path_buf()),
            )
            .await
            .expect_err("non-image should be rejected");

        assert!(error.to_string().contains("supported image files"));
    }

    #[tokio::test]
    async fn view_image_optimizes_image_for_provider_limits() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("large.png");
        fs::write(&path, png_bytes(2400, 2400)).expect("write png");

        let results = ViewImageTool::new()
            .call_impl(
                &json!({ "path": path }),
                &local_workspace_context("anthropic", true, dir.path().to_path_buf()),
            )
            .await
            .expect("view image result");

        let ToolResult::Result {
            data,
            image_attachments,
            ..
        } = &results[0]
        else {
            panic!("expected result");
        };
        assert!(data["width"].as_u64().expect("width") <= 1568);
        assert!(data["height"].as_u64().expect("height") <= 2390);
        assert!(data["size"].as_u64().expect("size") <= 5 * 1024 * 1024);
        let attachments = image_attachments.as_ref().expect("image attachments");
        assert_eq!(
            attachments[0].mime_type,
            data["mime_type"].as_str().expect("mime type")
        );
    }

    #[tokio::test]
    async fn view_image_is_available_for_both_multimodal_and_text_only_contexts() {
        for ctx in [
            remote_context("openai", true),
            remote_context("openai", false),
            remote_context("gemini", true),
            remote_context("fleet_relay", true),
            remote_context("fleet_relay", false),
        ] {
            assert!(
                ViewImageTool::new()
                    .is_available_in_context(Some(&ctx))
                    .await
            );
        }
    }

    #[test]
    fn multimodal_tool_output_strategy_includes_fleet_relay_and_standard_providers() {
        assert!(ViewImageTool::supports_multimodal_tool_output(
            &remote_context("gemini", true)
        ));
        assert!(ViewImageTool::supports_multimodal_tool_output(
            &remote_context("fleet_relay", true)
        ));
        assert!(!ViewImageTool::supports_multimodal_tool_output(
            &remote_context("gemini", false)
        ));
        assert!(!ViewImageTool::supports_multimodal_tool_output(
            &remote_context("fleet_relay", false)
        ));
        assert!(!ViewImageTool::supports_multimodal_tool_output(
            &remote_context("unknown", true)
        ));
    }

    #[tokio::test]
    async fn view_image_reads_uploaded_runtime_pixels_in_an_ssh_session() {
        let root = tempfile::tempdir().unwrap();
        let mut context = remote_context("openai", true);
        context
            .custom_data
            .insert("__openbitfun_test_runtime_root".into(), json!(root.path()));
        let mut images = vec![crate::agentic::image_analysis::attachments::test_image()];
        let expected =
            crate::agentic::image_analysis::decode_data_url(images[0].data_url.as_deref().unwrap())
                .unwrap()
                .0;
        crate::agentic::image_analysis::attachments::prepare_inline_image_attachments(
            &mut images,
            &context,
        )
        .await
        .unwrap();
        let reference = images[0].image_path.as_deref().unwrap();
        assert!(reference.starts_with("openbitfun://runtime/workspace-remote/"));
        let resolved = ViewImageTool::resolve_path(reference, Some(&context)).unwrap();
        assert!(matches!(resolved, super::ResolvedImagePath::Local { .. }));
        assert_eq!(
            ViewImageTool::read_image_bytes(&resolved, Some(&context))
                .await
                .unwrap(),
            expected
        );
    }

    #[tokio::test]
    async fn view_image_never_falls_back_to_an_existing_controller_file() {
        let local = tempfile::tempdir().unwrap();
        let path = local.path().join("private.png");
        fs::write(&path, b"private controller content").unwrap();
        let identity = workspace_session_identity(
            local.path().to_str().unwrap(),
            Some("remote-1"),
            Some("host"),
        )
        .unwrap();
        let context = ToolUseContext::for_tool_listing(
            Some(WorkspaceBinding::new_remote(
                Some("remote-workspace".into()),
                local.path().to_path_buf(),
                "remote-1".into(),
                "remote-session".into(),
                identity,
            )),
            None,
        );
        let resolved = ViewImageTool::resolve_path(path.to_str().unwrap(), Some(&context)).unwrap();
        assert!(matches!(
            resolved,
            super::ResolvedImagePath::RemoteWorkspace { .. }
        ));
        let error = ViewImageTool::read_image_bytes(&resolved, Some(&context))
            .await
            .unwrap_err();
        assert!(error
            .to_string()
            .contains("workspace filesystem services are unavailable"));
    }

    #[tokio::test]
    async fn view_image_reads_remote_workspace_relative_image() {
        let results = ViewImageTool::new()
            .call_impl(
                &json!({ "path": "screenshots/pixel.png" }),
                &remote_context("openai", true),
            )
            .await
            .expect("remote image result");

        let ToolResult::Result {
            data,
            image_attachments,
            ..
        } = &results[0]
        else {
            panic!("expected result");
        };
        assert_eq!(data["path"], "/remote/workspace/screenshots/pixel.png");
        assert_eq!(data["mime_type"], "image/png");
        let attachments = image_attachments.as_ref().expect("image attachments");
        assert_eq!(attachments.len(), 1);
        assert_eq!(attachments[0].mime_type, "image/png");
    }

    #[tokio::test]
    async fn view_image_reads_remote_workspace_absolute_image() {
        let results = ViewImageTool::new()
            .call_impl(
                &json!({ "path": "/remote/workspace/screenshots/pixel.png" }),
                &remote_context("openai", true),
            )
            .await
            .expect("remote image result");

        let ToolResult::Result { data, .. } = &results[0] else {
            panic!("expected result");
        };
        assert_eq!(data["path"], "/remote/workspace/screenshots/pixel.png");
        assert_eq!(data["mime_type"], "image/png");
    }

    #[tokio::test]
    async fn view_image_allows_local_absolute_path_outside_workspace() {
        let workspace = tempfile::tempdir().expect("workspace tempdir");
        let outside = tempfile::tempdir().expect("outside tempdir");
        let path = outside.path().join("pixel.png");
        fs::write(&path, png_bytes(1, 1)).expect("write png");

        let results = ViewImageTool::new()
            .call_impl(
                &json!({ "path": path }),
                &local_workspace_context("openai", true, workspace.path().to_path_buf()),
            )
            .await
            .expect("workspace-external absolute image path should be allowed");

        let ToolResult::Result { data, .. } = &results[0] else {
            panic!("expected result");
        };
        assert_eq!(data["mime_type"], "image/png");
    }
}

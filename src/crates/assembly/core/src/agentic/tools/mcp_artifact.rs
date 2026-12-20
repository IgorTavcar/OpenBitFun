//! Session-scoped binary results. Only a separate, permission-checked Write
//! can materialize one of these snapshots in the workspace.
use super::framework::ToolUseContext;
use super::ToolPathOperation;
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use sha2::{Digest, Sha256};

const DIRECTORY: &str = "tool-results/mcp/";
pub(crate) const RESULT_HEADER: &str = "MCP binary results. To save original bytes, call Write with payload \"+++ <destination>\" and source_artifact set to the exact URI.";

fn artifact_digest(reference: &str) -> Option<&str> {
    let relative = reference.strip_prefix("openbitfun://current-session/")?;
    let name = relative
        .strip_prefix(DIRECTORY)
        .or_else(|| relative.strip_prefix("attachments/images/"))?;
    let (hash, ext) = name.split_once('.')?;
    (hash.len() == 64
        && hash.bytes().all(|b| b.is_ascii_hexdigit())
        && !ext.is_empty()
        && ext.bytes().all(|b| b.is_ascii_alphanumeric()))
    .then_some(hash)
}

pub(super) fn validate_reference(reference: &str) -> Result<(), String> {
    artifact_digest(reference)
        .map(|_| ())
        .ok_or_else(|| "Expected an exact current-session binary artifact URI".to_string())
}

pub(super) async fn read(context: &ToolUseContext, reference: &str) -> OpenBitFunResult<Vec<u8>> {
    let digest = artifact_digest(reference)
        .ok_or_else(|| OpenBitFunError::validation("Invalid binary artifact URI".to_string()))?;
    let resolved = context.resolve_tool_path(reference)?;
    context.enforce_path_operation(ToolPathOperation::Read, &resolved)?;
    let bytes = context
        .file_system_for_path(&resolved)?
        .read_file(&resolved.resolved_path)
        .await
        .map_err(|error| {
            OpenBitFunError::tool(format!(
                "Failed to read binary artifact {reference}: {error}"
            ))
        })?;
    if format!("{:x}", Sha256::digest(&bytes)) != digest {
        return Err(OpenBitFunError::tool(
            "Binary artifact contents changed".to_string(),
        ));
    }
    Ok(bytes)
}

#[cfg(feature = "mcp-runtime")]
pub(crate) mod capture {
    use super::*;
    use crate::service::mcp::protocol::{MCPResourceContent, MCPToolResultContent};
    use base64::Engine;
    use openbitfun_services_core::json_store::JsonFileStore;

    fn extension(mime: &str) -> &'static str {
        match mime {
            "audio/wav" | "audio/x-wav" => "wav",
            "audio/mpeg" => "mp3",
            "audio/ogg" => "ogg",
            "audio/flac" => "flac",
            "audio/mp4" => "m4a",
            "application/pdf" => "pdf",
            "application/zip" => "zip",
            "application/gzip" => "gz",
            "image/svg+xml" => "svg",
            "video/mp4" => "mp4",
            _ => "bin",
        }
    }

    async fn persist(
        context: &ToolUseContext,
        mime: &str,
        encoded: &str,
    ) -> OpenBitFunResult<(String, usize)> {
        let session = context
            .session_id
            .as_deref()
            .ok_or_else(|| OpenBitFunError::tool("Missing MCP session".to_string()))?;
        openbitfun_core_types::validate_session_id(session).map_err(OpenBitFunError::validation)?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(encoded.trim())
            .map_err(|_| OpenBitFunError::validation("Invalid MCP Base64 data".to_string()))?;
        let size = bytes.len();
        let mime = mime
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        // Use the same snapshot as multimodal replay, even on text-only models.
        if mime.starts_with("image/")
            && matches!(
                image::guess_format(&bytes),
                Ok(image::ImageFormat::Png
                    | image::ImageFormat::Jpeg
                    | image::ImageFormat::WebP
                    | image::ImageFormat::Bmp
                    | image::ImageFormat::Gif)
            )
        {
            let reference =
                crate::agentic::image_analysis::attachments::save_image(&bytes, context).await?;
            return Ok((reference, size));
        }
        // Never derive filesystem paths from a server-supplied URI or file name.
        let relative = format!(
            "{DIRECTORY}{:x}.{}",
            Sha256::digest(&bytes),
            extension(&mime)
        );
        let reference = openbitfun_agent_tools::build_openbitfun_current_session_uri(&relative)
            .map_err(|error| OpenBitFunError::validation(error.to_string()))?;
        let path = context
            .current_workspace_session_dir(session)?
            .join(&relative);
        JsonFileStore
            .write_bytes_atomic_strict(&path, bytes)
            .await
            .map_err(|error| {
                OpenBitFunError::io(format!("Failed to store MCP artifact: {error}"))
            })?;
        Ok((reference, size))
    }

    pub(crate) fn resource(content: &MCPResourceContent) -> Option<(&str, &str)> {
        Some((
            content
                .mime_type
                .as_deref()
                .unwrap_or("application/octet-stream"),
            content.blob.as_deref()?,
        ))
    }

    pub(crate) fn block(content: &MCPToolResultContent) -> Option<(&str, &str)> {
        match content {
            MCPToolResultContent::Image { mime_type, data }
            | MCPToolResultContent::Audio { mime_type, data } => Some((mime_type, data)),
            MCPToolResultContent::Resource { resource: embedded } => resource(embedded),
            _ => None,
        }
    }

    pub(crate) async fn with_references<'a>(
        context: &ToolUseContext,
        rendered: String,
        items: impl Iterator<Item = (usize, Option<(&'a str, &'a str)>)>,
    ) -> String {
        let mut refs = Vec::new();
        for (index, item) in items {
            let Some((mime, data)) = item else { continue };
            let label = format!("Content {} ({mime})", index + 1);
            match persist(context, mime, data).await {
                Ok((uri, size)) => refs.push(format!("{label}, {size} bytes: {uri}")),
                Err(error) => refs.push(format!("{label}: binary artifact unavailable: {error}")),
            }
        }
        if refs.is_empty() {
            return rendered;
        }
        format!("{RESULT_HEADER}\n{}\n\n{rendered}", refs.join("\n"))
    }
}

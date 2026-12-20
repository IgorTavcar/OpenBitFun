//! Document preview and file-open policy commands for the file explorer and
//! session file links.
//!
//! - `preview_document`: runs on the device that owns the workspace (`ByOwner`),
//!   checking file size via a cheap `stat` before reading bytes or running
//!   Markdown conversion.
//! - `resolve_file_open_action`: runs on the workspace-owning device (`ByOwner`)
//!   and evaluates `openbitfun_product_domains::file_open_policy::decide_file_open`
//!   after a cheap `stat` (never reading file contents or converting documents).
//! - `open_file_in_external_app`: local-only and `ControllerLocal` in the Product
//!   Operation Registry; opens a local path in the OS default application with
//!   explicit fallback to the system file manager on launch failure, and refuses
//!   remote SSH/Docker workspaces without local fallback.

use crate::api::commands::reveal_local_path_in_explorer;
use crate::api::path_target::{read_file_bytes, resolve_desktop_path_target, stat_path_summary};
use crate::host::State;
use crate::AppState;
use openbitfun_core::service::filesystem::document_preview::{
    check_document_preview_input_size, render_document_preview, DocumentPreview,
};
use openbitfun_product_domains::file_open_policy::{
    decide_file_open, FileOpenBehaviorPreference, FileOpenClientLocality, FileOpenDecision,
    FileOpenDecisionInput,
};
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewDocumentRequest {
    #[serde(default, alias = "workspace_id")]
    pub workspace_id: Option<String>,
    pub path: String,
}

fn default_client_supports_pdf_preview() -> bool {
    true
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveFileOpenActionRequest {
    #[serde(default, alias = "workspace_id")]
    pub workspace_id: Option<String>,
    pub path: String,
    #[serde(default, alias = "client_locality")]
    pub client_locality: FileOpenClientLocality,
    /// Whether the requesting client runtime has an inline PDF renderer.
    /// Defaults to `true` for older clients that do not send this capability.
    #[serde(
        default = "default_client_supports_pdf_preview",
        alias = "client_supports_pdf_preview"
    )]
    pub client_supports_pdf_preview: bool,
    /// Optional explicit preference; when omitted, reads the stored
    /// `app.flow_chat.file_link_open_behavior` preference (defaulting to `auto`).
    #[serde(default)]
    pub preference: Option<FileOpenBehaviorPreference>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenFileInExternalAppRequest {
    #[serde(default, alias = "workspace_id")]
    pub workspace_id: Option<String>,
    pub path: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExternalOpenOutcome {
    OpenedExternal,
    RevealedInFileManager,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenFileInExternalAppResponse {
    pub outcome: ExternalOpenOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
}

// @backend-command
pub async fn preview_document(
    state: State<'_, AppState>,
    request: PreviewDocumentRequest,
) -> Result<DocumentPreview, String> {
    let summary =
        stat_path_summary(&state, &request.path, None, request.workspace_id.as_deref()).await?;
    if summary.is_dir {
        return Err(format!("Cannot preview directory '{}'", request.path));
    }
    if let Some(size_bytes) = summary.size_bytes {
        check_document_preview_input_size(&request.path, size_bytes)?;
    }
    let bytes = read_file_bytes(&state, &request.path, request.workspace_id.as_deref()).await?;
    render_document_preview(bytes, &request.path).await
}

/// Evaluates whether `request.path` should preview inline, open in the OS
/// default application, or return an explicit unsupported state.
// @backend-command
pub async fn resolve_file_open_action(
    state: State<'_, AppState>,
    request: ResolveFileOpenActionRequest,
) -> Result<FileOpenDecision, String> {
    let summary =
        stat_path_summary(&state, &request.path, None, request.workspace_id.as_deref()).await?;
    let preference = match request.preference {
        Some(pref) => pref,
        None => state
            .config_service
            .get_config::<FileOpenBehaviorPreference>(Some("app.flow_chat.file_link_open_behavior"))
            .await
            .unwrap_or_default(),
    };
    Ok(decide_file_open(&FileOpenDecisionInput {
        path: &request.path,
        size_bytes: summary.size_bytes,
        is_dir: summary.is_dir,
        is_remote_workspace: summary.is_remote,
        client_locality: request.client_locality,
        host_supports_local_open: true,
        client_supports_pdf_preview: request.client_supports_pdf_preview,
        preference,
    }))
}

/// Opens a local file or directory in the operating system's default
/// application. If launching the default application fails for an existing
/// path, degrades explicitly to revealing the path in the system file manager
/// and reports the fallback reason; if that also fails, returns an error.
///
/// Remote SSH/Docker workspaces are refused loudly without local fallback.
// @backend-command
pub async fn open_file_in_external_app(
    state: State<'_, AppState>,
    request: OpenFileInExternalAppRequest,
) -> Result<OpenFileInExternalAppResponse, String> {
    let target =
        resolve_desktop_path_target(&state, &request.path, None, request.workspace_id.as_deref())
            .await?;
    let path = match target.as_local_path() {
        Some(path) => path.to_path_buf(),
        None => {
            return Err(format!(
                "Cannot open remote workspace file in a local application: {}",
                request.path
            ));
        }
    };
    let display_path = request.path;
    tokio::task::spawn_blocking(move || open_local_path_with_fallback(&path, &display_path))
        .await
        .map_err(|e| format!("Failed to open file in external application: {}", e))?
}

fn open_local_path_with_fallback(
    path: &Path,
    display_path: &str,
) -> Result<OpenFileInExternalAppResponse, String> {
    open_local_path_with_fallback_using(
        path,
        display_path,
        |resolved| {
            let path_str = resolved.to_string_lossy();
            openbitfun_services_core::system::LocalSystemProvider::new()
                .open_file(&path_str, None)
                .map(|outcome| outcome.method)
                .map_err(|err| err.message().to_string())
        },
        reveal_local_path_in_explorer,
    )
}

fn open_local_path_with_fallback_using<FOpen, FReveal>(
    path: &Path,
    display_path: &str,
    open_default: FOpen,
    reveal_in_manager: FReveal,
) -> Result<OpenFileInExternalAppResponse, String>
where
    FOpen: FnOnce(&Path) -> Result<String, String>,
    FReveal: FnOnce(&Path, &str) -> Result<(), String>,
{
    if !path.exists() {
        return Err(format!("File does not exist: {display_path}"));
    }

    match open_default(path) {
        Ok(method) => Ok(OpenFileInExternalAppResponse {
            outcome: ExternalOpenOutcome::OpenedExternal,
            method: Some(method),
            fallback_reason: None,
        }),
        Err(open_err) => {
            log::warn!(
                "Failed to open '{}' in default application ({}); falling back to file manager",
                display_path,
                open_err
            );
            match reveal_in_manager(path, display_path) {
                Ok(()) => Ok(OpenFileInExternalAppResponse {
                    outcome: ExternalOpenOutcome::RevealedInFileManager,
                    method: Some("file_manager".to_string()),
                    fallback_reason: Some(open_err),
                }),
                Err(reveal_err) => Err(format!(
                    "Failed to open '{}' in default application ({}) and failed to reveal in file manager ({})",
                    display_path, open_err, reveal_err
                )),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use openbitfun_product_domains::file_open_policy::FileOpenClientLocality;

    #[test]
    fn request_deserialization_accepts_legacy_and_snake_case_payloads() {
        let minimal: ResolveFileOpenActionRequest = serde_json::from_value(serde_json::json!({
            "path": "/repo/report.xlsx"
        }))
        .unwrap();
        assert_eq!(minimal.workspace_id, None);
        assert_eq!(minimal.path, "/repo/report.xlsx");
        assert_eq!(
            minimal.client_locality,
            FileOpenClientLocality::NoLocalShell
        );
        assert!(minimal.client_supports_pdf_preview);
        assert_eq!(minimal.preference, None);

        let snake: ResolveFileOpenActionRequest = serde_json::from_value(serde_json::json!({
            "workspace_id": "ws-1",
            "path": "/repo/report.xlsx",
            "client_locality": "local_desktop",
            "client_supports_pdf_preview": false,
            "preference": "inline_preview"
        }))
        .unwrap();
        assert_eq!(snake.workspace_id.as_deref(), Some("ws-1"));
        assert_eq!(snake.client_locality, FileOpenClientLocality::LocalDesktop);
        assert!(!snake.client_supports_pdf_preview);
        assert_eq!(
            snake.preference,
            Some(FileOpenBehaviorPreference::InlinePreview)
        );

        let unknown_pref: ResolveFileOpenActionRequest =
            serde_json::from_value(serde_json::json!({
                "path": "/repo/spec.pdf",
                "preference": "future_mode"
            }))
            .unwrap();
        assert_eq!(
            unknown_pref.preference,
            Some(FileOpenBehaviorPreference::Auto)
        );

        let open_req: OpenFileInExternalAppRequest = serde_json::from_value(serde_json::json!({
            "workspace_id": "ws-1",
            "path": "/repo/report.xlsx"
        }))
        .unwrap();
        assert_eq!(open_req.workspace_id.as_deref(), Some("ws-1"));
        assert_eq!(open_req.path, "/repo/report.xlsx");
    }

    #[test]
    fn external_open_reports_success_explicit_fallback_and_total_failure() {
        let dir = tempfile::tempdir().unwrap();
        let file_path = dir.path().join("report.xlsx");
        std::fs::write(&file_path, b"placeholder").unwrap();

        let ok = open_local_path_with_fallback_using(
            &file_path,
            "report.xlsx",
            |_| Ok("open".to_string()),
            |_, _| panic!("reveal must not run when default app succeeds"),
        )
        .unwrap();
        assert_eq!(ok.outcome, ExternalOpenOutcome::OpenedExternal);
        assert_eq!(ok.method.as_deref(), Some("open"));
        assert_eq!(ok.fallback_reason, None);

        let degraded = open_local_path_with_fallback_using(
            &file_path,
            "report.xlsx",
            |_| Err("no application associated".to_string()),
            |_, _| Ok(()),
        )
        .unwrap();
        assert_eq!(degraded.outcome, ExternalOpenOutcome::RevealedInFileManager);
        assert_eq!(degraded.method.as_deref(), Some("file_manager"));
        assert_eq!(
            degraded.fallback_reason.as_deref(),
            Some("no application associated")
        );

        let failed = open_local_path_with_fallback_using(
            &file_path,
            "report.xlsx",
            |_| Err("xdg-open exited with Some(4)".to_string()),
            |_, _| Err("file manager unavailable".to_string()),
        )
        .unwrap_err();
        assert!(failed.contains("xdg-open exited with Some(4)"), "{failed}");
        assert!(failed.contains("file manager unavailable"), "{failed}");
    }

    #[test]
    fn external_open_refuses_missing_file_without_invoking_launcher() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing.xlsx");
        let err = open_local_path_with_fallback_using(
            &missing,
            "missing.xlsx",
            |_| panic!("launcher must not run for missing path"),
            |_, _| panic!("reveal must not run for missing path"),
        )
        .unwrap_err();
        assert!(err.contains("File does not exist"), "{err}");
    }
}

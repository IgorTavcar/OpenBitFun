//! Clipboard file paste API. Reading and writing the system clipboard is the
//! UI shell's job (`clipboard.*` shell operations, `backend_protocol::native_commands`).

use crate::api::ssh_api::emit_transfer_progress;
use crate::fleet::fleet_api::DesktopFleetControlHost;
use crate::host::HostHandle;
use openbitfun_core::service::filesystem::clipboard::{
    paste as transfer_clipboard_files, paste_files_with_fleet,
    stage_controller_attachments as stage_attachments, ControllerPasteRequest,
    StageControllerAttachmentsRequest, StageControllerAttachmentsResponse,
};
pub use openbitfun_core::service::filesystem::clipboard::{FailedFile, PasteFilesResponse};
use openbitfun_core::service::filesystem::upload::PasteTargetRequest;
use serde::Serialize;

// @backend-command
pub async fn workspace_paste_target(request: PasteTargetRequest) -> Result<String, String> {
    openbitfun_core::service::filesystem::upload::workspace_paste_target(request).await
}

// @backend-command
pub async fn paste_controller_files(
    app_handle: HostHandle,
    request: ControllerPasteRequest,
) -> Result<PasteFilesResponse, String> {
    let id = request.transfer_id.clone();
    let mut last_emit = std::time::Instant::now();
    let mut previous_phase = None;
    transfer_clipboard_files(&DesktopFleetControlHost, request, |index, done, total| {
        if let Some(id) = &id {
            let phase = (index, total);
            let phase_changed = previous_phase.replace(phase) != Some(phase);
            emit_transfer_progress(
                &app_handle,
                "explorer_import_progress",
                serde_json::json!({ "transferId": id, "itemIndex": index, "done": done, "total": total }),
                &mut last_emit,
                phase_changed || done == total,
            );
        }
    }).await
}

// @backend-command
pub async fn stage_controller_attachments(
    app_handle: HostHandle,
    request: StageControllerAttachmentsRequest,
) -> Result<StageControllerAttachmentsResponse, String> {
    let id = request.transfer_id.clone();
    let mut last_emit = std::time::Instant::now();
    let mut previous_phase = None;
    stage_attachments(&DesktopFleetControlHost, request, |index, done, total| {
        if let Some(id) = &id {
            let phase = (index, total);
            let phase_changed = previous_phase.replace(phase) != Some(phase);
            emit_transfer_progress(
                &app_handle,
                "explorer_import_progress",
                serde_json::json!({ "transferId": id, "itemIndex": index, "done": done, "total": total }),
                &mut last_emit,
                phase_changed || done == total,
            );
        }
    })
    .await
}

use openbitfun_core::service::filesystem::local_copy::PasteFilesRequest;

#[derive(Debug, Serialize)]
pub struct ClipboardFilesResponse {
    pub files: Vec<String>,
    pub is_cut: bool,
}

// @backend-command
pub async fn paste_files(
    app_handle: HostHandle,
    request: PasteFilesRequest,
) -> Result<PasteFilesResponse, String> {
    let id = request.transfer_id.clone();
    let mut last_emit = std::time::Instant::now();
    let mut previous_phase = None;
    paste_files_with_fleet(&DesktopFleetControlHost, request, |index, done, total| {
        if let Some(id) = &id {
            let phase = (index, total);
            let phase_changed = previous_phase.replace(phase) != Some(phase);
            emit_transfer_progress(
                &app_handle,
                "explorer_import_progress",
                serde_json::json!({ "transferId": id, "itemIndex": index, "done": done, "total": total }),
                &mut last_emit,
                phase_changed || done == total,
            );
        }
    })
    .await
}

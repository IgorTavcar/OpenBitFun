//! OBP adapter for text comparison and merge saves.
use openbitfun_core::service::filesystem::merge::{
    self, ApplyPatchRequest, ComputeDiffRequest, DiffResult, SaveMergedContentRequest,
};

// @backend-command
pub async fn compute_diff(request: ComputeDiffRequest) -> Result<DiffResult, String> {
    merge::compute_diff(request).await
}

// @backend-command
pub async fn apply_patch(request: ApplyPatchRequest) -> Result<String, String> {
    merge::apply_patch(request).await
}

// @backend-command
pub async fn save_merged_diff_content(request: SaveMergedContentRequest) -> Result<(), String> {
    merge::save_merged_diff_content(request).await
}

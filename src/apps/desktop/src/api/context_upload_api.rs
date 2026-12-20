//! Image context upload adapter.
pub use openbitfun_core::agentic::tools::image_context::create_image_context_provider;
use openbitfun_core::agentic::tools::image_context::upload::{
    self, UploadImageContextRequest, UploadedImageContextResponse,
};

// @backend-command
pub async fn upload_image_contexts(
    request: UploadImageContextRequest,
) -> Result<Vec<UploadedImageContextResponse>, String> {
    upload::upload_image_contexts(request).await
}

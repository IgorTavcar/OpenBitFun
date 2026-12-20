//! Image payload attached to tool results.

use serde::{Deserialize, Serialize};

pub const MAX_IMAGE_EDGE: u32 = 2_000;
pub const MAX_IMAGE_BASE64_BYTES: usize = 5 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ToolImageAttachment {
    pub mime_type: String,
    pub data_base64: String,
}

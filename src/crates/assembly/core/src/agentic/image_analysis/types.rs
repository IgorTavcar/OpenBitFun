//! Image analysis related type definitions

use openbitfun_core_types::tool_image_attachment::{MAX_IMAGE_BASE64_BYTES, MAX_IMAGE_EDGE};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

pub use openbitfun_agent_runtime::message::ImageContextData;

/// Image analysis result
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImageAnalysisResult {
    /// Image ID
    pub image_id: String,
    /// Brief summary (1-2 sentences)
    pub summary: String,
    /// Detailed description
    pub detailed_description: String,
    /// Detected key elements
    pub detected_elements: Vec<String>,
    /// Confidence (0-1)
    pub confidence: f32,
    /// Analysis time (milliseconds)
    pub analysis_time_ms: u64,
}

/// Image analysis request
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnalyzeImagesRequest {
    /// List of images
    pub images: Vec<ImageContextData>,
    /// User message (optional, helps understand user intent)
    pub user_message: Option<String>,
    /// Session ID
    pub session_id: String,
    /// Workspace path for the owning session.
    #[serde(default, alias = "workspacePath")]
    pub workspace_path: Option<String>,
}

/// Send enhanced message request
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SendEnhancedMessageRequest {
    /// Original user message
    pub original_message: String,
    /// Image analysis results
    pub image_analyses: Vec<ImageAnalysisResult>,
    /// Other contexts (files, code snippets, etc.)
    pub other_contexts: Vec<serde_json::Value>,
    /// Session ID
    pub session_id: String,
    /// Dialog turn ID
    pub dialog_turn_id: String,
    pub agent_type: String,
}

/// Image source
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ImageSource {
    /// Local file path
    Path(PathBuf),
    /// Base64 encoded data
    Base64 { data: String, mime_type: String },
    /// URL (future extension)
    Url(String),
}

/// Image content (for message construction)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImageContent {
    pub source: ImageSource,
    pub mime_type: String,
    pub metadata: Option<ImageMetadata>,
}

/// Image metadata
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImageMetadata {
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub file_size: Option<u64>,
}

/// Image model limits configuration
#[derive(Debug, Clone)]
pub struct ImageLimits {
    /// Maximum file size (bytes)
    pub max_size: usize,
    /// Maximum width (pixels)
    pub max_width: u32,
    /// Maximum height (pixels)
    pub max_height: u32,
    /// Maximum number of images per request (no app-side cap; provider APIs may still reject).
    pub max_images_per_request: usize,
}

impl Default for ImageLimits {
    fn default() -> Self {
        Self {
            max_size: MAX_IMAGE_BASE64_BYTES / 4 * 3,
            max_width: MAX_IMAGE_EDGE,
            max_height: MAX_IMAGE_EDGE,
            max_images_per_request: usize::MAX,
        }
    }
}

impl ImageLimits {
    /// Get limits based on model provider
    pub fn for_provider(provider: &str) -> Self {
        match provider.to_lowercase().as_str() {
            "anthropic" => Self {
                // Anthropic's 5 MB limit applies to the base64-encoded payload (~3.75 MiB raw).
                max_size: 3_700_000,
                max_width: 1568,
                max_height: MAX_IMAGE_EDGE,
                max_images_per_request: usize::MAX,
            },
            "fleet_relay" => Self {
                // Keep relayed images within both the 8 MiB fleet_model_v1 wire cap
                // and every upstream provider's strictest limits on the owner device
                // (e.g. Anthropic's 5 MB base64 budget and 1568px width limit).
                max_size: 2 * 1024 * 1024,
                max_width: 1568,
                max_height: MAX_IMAGE_EDGE,
                max_images_per_request: usize::MAX,
            },
            _ => Self::default(),
        }
    }
}

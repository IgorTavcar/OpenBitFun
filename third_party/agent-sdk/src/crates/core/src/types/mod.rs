//! Serializable model, session and workspace contracts.
//!
//! This crate must stay lightweight: do not add runtime, network, platform, or
//! product assembly dependencies here.

pub mod agent_identity;
pub mod ai;
pub mod background_delivery;
pub mod errors;
pub mod model_pool;
pub mod product_identity;
pub mod product_search;
pub mod responses;
pub mod session;
pub mod session_usage;
pub mod subscription;
pub mod surface;
pub mod token_estimate;
pub mod tool_image_attachment;
pub mod tool_presentation;
pub mod worktree;

pub use ai::{
    AIConfig, ConnectionTestMessageCode, ConnectionTestResult, ImageDialect, Message,
    ModelAccountOrigin, ModelReasoningContentPart, ModelReasoningSummaryPart, ModelRequestContext,
    ModelResponseReplay, ModelResponseReplayItem, ModelsDevCatalogSource, ModelsDevCatalogStatus,
    ModelsDevReasoningCatalog, ModelsDevReasoningModel, ModelsDevReasoningProvider,
    ModelsDevRefreshResult, ModelsDevRefreshStatus, ProviderCatalog, ProviderCatalogEndpoint,
    ProviderCatalogModel, ProviderCatalogModelCapabilities, ProviderCatalogModelLimits,
    ProviderCatalogModelPricing, ProviderCatalogModelSource, ProviderCatalogProvider,
    ProviderCatalogSource, ProviderCatalogUpstreamProvider, ProxyConfig, ReasoningCapabilityStatus,
    ReasoningCatalogBinding, ReasoningCatalogProjection, ReasoningCatalogProjectionRequest,
    ReasoningConfig, ReasoningContentKind, ReasoningPreset, ReasoningPresetAction,
    ReasoningPresetDescriptor, ReasoningPresetSource, RemoteModelInfo, RemoteModelRouting,
    ToolCall, ToolCallConfirmationDetails, ToolCallRequestInfo, ToolCallResponseInfo,
    ToolDefinition, MAX_IMAGES_PER_GENERATION_REQUEST,
};
pub use errors::{AiErrorDetail, ErrorCategory};
pub use session::{
    validate_session_id, SessionAgentRouteOwner, SessionContinuationPolicy, SessionKind,
    SessionModelBindingPolicy, SESSION_PROVIDER_ACP, SESSION_PROVIDER_METADATA_KEY,
};
pub use session_usage::*;
pub use surface::{
    ApprovalSource, CapabilityRequest, CapabilityRequestKind, PermissionDecision, PermissionScope,
    RuntimeArtifactKind, RuntimeArtifactRef, SurfaceKind, ThreadEnvironment, ThreadEnvironmentKind,
};
pub use tool_image_attachment::ToolImageAttachment;
pub use tool_presentation::{PtcLanguage, ToolPresentationMode};
pub use worktree::{
    SessionExecutionTarget, SessionExecutionTargetKind, SessionExecutionTargetRequest,
    WorktreeError, WorktreeErrorCode, WorktreeLifecycle, WorktreeSessionSummary, WorktreeSettings,
    WorktreeSummary,
};

pub mod workspace;
pub use workspace::WorkspaceKind;

#[cfg(test)]
#[path = "tests/core_type_contracts.rs"]
mod core_type_contracts;

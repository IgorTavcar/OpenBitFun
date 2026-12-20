//! Shared low-level product DTOs.
//!
//! This crate must stay lightweight: do not add runtime, network, platform, or
//! product assembly dependencies here.

pub use obf_agent_core::types::agent_identity;
pub use obf_agent_core::types::ai;
pub use obf_agent_core::types::background_delivery;
pub use obf_agent_core::types::errors;
pub mod installer_config_handoff;
pub mod magpie;
pub mod model;
pub use obf_agent_core::types::model_pool;
pub use obf_agent_core::types::product_identity;
pub use obf_agent_core::types::product_search;
pub use obf_agent_core::types::responses;
pub use obf_agent_core::types::session;
pub use obf_agent_core::types::session_usage;
pub mod speech;
pub use obf_agent_core::types::subscription;
pub use obf_agent_core::types::surface;
pub use obf_agent_core::types::token_estimate;
pub use obf_agent_core::types::tool_image_attachment;
pub use obf_agent_core::types::tool_presentation;
pub use obf_agent_core::types::worktree;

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
pub use model::{
    ModelEditProjection, ModelListProjection, ModelMutation, ModelSummary, SecretUpdate,
    TuiModelCatalogProjection,
};
pub use session::{
    validate_session_id, SessionAgentRouteOwner, SessionContinuationPolicy, SessionKind,
    SessionModelBindingPolicy, SESSION_PROVIDER_ACP, SESSION_PROVIDER_METADATA_KEY,
};
pub use session_usage::*;
pub use speech::*;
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

pub use obf_agent_core::types::workspace;
pub mod workspace_icon;
pub use workspace::WorkspaceKind;

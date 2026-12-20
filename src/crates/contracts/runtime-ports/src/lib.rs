//! Product feature facades for the embedded SDK port contracts.

#[cfg(feature = "agent-api")]
pub use openbitfun_core_types::{
    SessionExecutionTarget, SessionExecutionTargetKind, SessionExecutionTargetRequest,
    SessionUsageReport, WorktreeError, WorktreeErrorCode, WorktreeLifecycle, WorktreeSettings,
    WorktreeSummary,
};

#[cfg(any(feature = "permission", feature = "agent-api"))]
pub use obf_agent_core::ports::{
    InterruptedCall, NativeToolRecovery, ToolReconciliation, ToolRecovery, NATIVE_TOOL_RECOVERY_KEY,
};

#[cfg(feature = "hook-function-runtime")]
pub use obf_agent_core::ports::{
    HookFunctionAfterOutput, HookFunctionAfterRequest, HookFunctionAfterResult,
    HookFunctionAvailability, HookFunctionBeforeRequest, HookFunctionBeforeResult,
    HookFunctionCancelRequest, HookFunctionCancelResult, HookFunctionConfigContribution,
    HookFunctionConfigContributor, HookFunctionContributorOutcome, HookFunctionDiagnostic,
    HookFunctionDiagnosticSeverity, HookFunctionDisposeRequest, HookFunctionDisposeResult,
    HookFunctionGeneration, HookFunctionHookKind, HookFunctionPluginDeclaration,
    HookFunctionPluginIdentity, HookFunctionRegistrationBatch, HookFunctionRegistrationSink,
    HookFunctionReverseAsk, HookFunctionReverseMetadata, HookFunctionReverseReply,
    HookFunctionReverseSink, HookFunctionRuntime, HookFunctionStartRequest,
    HookFunctionToolAttachment, HookFunctionToolContext, HookFunctionToolRegistration,
    HookFunctionToolRequest, HookFunctionToolResult,
};

#[cfg(feature = "workspace-ports")]
pub use obf_agent_core::ports::{
    LocalWorkspaceSnapshotFileDiffStats, LocalWorkspaceSnapshotFileRequest,
    LocalWorkspaceSnapshotPort, LocalWorkspaceSnapshotSessionRequest, LocalWorkspaceSnapshotStats,
    LocalWorkspaceSnapshotTurnRequest,
};

#[cfg(feature = "product-search")]
pub use openbitfun_core_types::product_search::{
    SessionContentSearchRequest, SessionContentSearchResponse,
};

#[cfg(feature = "permission")]
pub use openbitfun_permission_contracts::{
    deserialize_optional_permission_mode, resolve_child_permission_policy, resolve_permission_mode,
    resolve_permission_policy, wildcard_matches, ChildPermissionPolicyLayers,
    PermissionApprovalConfig, PermissionApprovalModelKind, PermissionApprovalOnAsk,
    PermissionApprovalOnError, PermissionApprovalStrategy, PermissionAuditEvent,
    PermissionAuditRecord, PermissionConstraintLayer, PermissionDelegationContext,
    PermissionEffect, PermissionEvaluator, PermissionGrant, PermissionGrantKey,
    PermissionInteractionConfig, PermissionMode, PermissionModeLayers, PermissionModeSource,
    PermissionPolicyConfig, PermissionPolicyLayers, PermissionPolicyPreset, PermissionReply,
    PermissionReplySource, PermissionRequest, PermissionRequestEvent, PermissionRequestSource,
    PermissionRequestSourceKind, PermissionResourceCaseSensitivity, PermissionRule,
    PermissionRuleset, PermissionRuntimeCeiling, PermissionRuntimeCeilingValidationError,
    ResolvedPermissionMode, ResolvedPermissionPolicy, ToolPermissionConfig,
};

#[cfg(feature = "permission")]
pub use obf_agent_core::ports::{
    PermissionAuditStorePort, PermissionDecision, PermissionDecisionDelegation,
    PermissionDecisionInput, PermissionDecisionOutcome, PermissionDecisionPort,
    PermissionDecisionToolCall, PermissionGrantStorePort, PermissionReasonCode,
    PermissionReplyStorePort, PermissionRiskClass,
};

#[cfg(feature = "plugin-runtime")]
pub use plugin::{
    validate_plugin_dispatch_response, validate_plugin_runtime_read_response,
    DisabledPluginRuntimeClient, ExtensionCapabilityAvailability, PermissionPromptDenyState,
    PermissionPromptDescriptor, PermissionPromptEffectKind, PluginArtifactRef, PluginAuditRef,
    PluginCapabilityRef, PluginConfigValidationIssue, PluginConfigValidationState,
    PluginConfigValidationStatus, PluginDataClassification, PluginDiagnostic,
    PluginDiagnosticDetail, PluginDiagnosticSeverity, PluginDispatchEnvelope,
    PluginEffectCandidate, PluginEffectCandidatePayload, PluginHostLifecyclePhase,
    PluginManifestRef, PluginOwnerKind, PluginOwnerRef, PluginPayloadRedaction, PluginPayloadRef,
    PluginPermissionGate, PluginQuarantineClearCondition, PluginQuarantineReason,
    PluginQuarantineScope, PluginQuarantineState, PluginResponseEnvelope, PluginRiskLevel,
    PluginRollbackMode, PluginRollbackPolicy, PluginRuntimeAvailability, PluginRuntimeBinding,
    PluginRuntimeClient, PluginRuntimeEpochs, PluginRuntimeReadRequest, PluginRuntimeReadResponse,
    PluginRuntimeUnavailableReason, PluginSourceKind, PluginSourceRef, PluginStatusKind,
    PluginStatusSnapshot, PluginTargetRef, PluginTrustLevel, ProjectionOnlyPluginRuntimeClient,
};

#[cfg(feature = "product-search")]
pub use obf_agent_core::ports::ProductSearchPort;

#[cfg(feature = "ptc-runtime")]
pub use obf_agent_core::ports::{
    PtcExecutionRequest, PtcExecutionResponse, PtcNestedToolCall, PtcRuntime,
    PtcRuntimeAvailability, PtcSearchToolsRequest, PtcToolBinding, PtcToolCallHandler,
    PtcToolSpecRequest,
};

#[cfg(feature = "script-tool-runtime")]
pub use obf_agent_core::ports::{
    ScriptToolDescriptor, ScriptToolExpectedExport, ScriptToolInvokeRequest,
    ScriptToolInvokeResponse, ScriptToolLoadRequest, ScriptToolLoadResponse, ScriptToolRuntime,
    ScriptToolRuntimeAvailability,
};

#[cfg(feature = "web-search-port")]
pub use obf_agent_core::ports::{
    WebSearchError, WebSearchErrorKind, WebSearchProvider, WebSearchProviderId, WebSearchRequest,
    WebSearchResponse, WebSearchResult,
};

#[cfg(feature = "agent-api")]
pub use obf_agent_core::ports::{
    agent_workspace_references_from_metadata, put_agent_workspace_references,
    resolve_dialog_submit_queue_action, should_skip_agent_session_reply,
    should_suppress_agent_session_cancelled_reply, validate_thread_goal_objective,
    AgentBackgroundResultRequest, AgentContextReloadPort, AgentContextReloadRequest,
    AgentContextReloadTarget, AgentDialogPrependedReminder, AgentDialogSteerRequest,
    AgentDialogTurnExecution, AgentDialogTurnPort, AgentDialogTurnRecoveryOutcome,
    AgentDialogTurnRecoveryRequest, AgentDialogTurnRequest, AgentInputAttachment,
    AgentInteractionResponsePort, AgentLifecycleDeliveryPort, AgentLocalCommandTurnPort,
    AgentLocalCommandTurnRecordRequest, AgentLocalCommandTurnRecordResult,
    AgentMessageWorkspaceReferencesRequest, AgentModeCatalogEntry, AgentModeCatalogPort,
    AgentModeCatalogQuery, AgentSessionArchiveRequest, AgentSessionArchiveStateRequest,
    AgentSessionClosePort, AgentSessionCompactionPort, AgentSessionCompactionRequest,
    AgentSessionCompactionResult, AgentSessionComposerUpdate, AgentSessionCreateRequest,
    AgentSessionCreateResult, AgentSessionDeleteRequest, AgentSessionForkAtTurnRequest,
    AgentSessionForkBeforeTurnRequest, AgentSessionForkPort, AgentSessionForkRequest,
    AgentSessionForkResult, AgentSessionLifecycleStatus, AgentSessionLineageCancellationRequest,
    AgentSessionLineageEntry, AgentSessionLineageInspection, AgentSessionLineagePort,
    AgentSessionLineageRequest, AgentSessionLineageSnapshot, AgentSessionLineageTranscriptRequest,
    AgentSessionListRequest, AgentSessionManagementPort, AgentSessionModePort,
    AgentSessionModeUpdateRequest, AgentSessionModelPort, AgentSessionModelSelection,
    AgentSessionModelSelectionUpdateRequest, AgentSessionModelTargetSelection,
    AgentSessionModelUpdateRequest, AgentSessionReleaseRequest, AgentSessionRenameRequest,
    AgentSessionReplyRoute, AgentSessionRevertPort, AgentSessionRevertRequest,
    AgentSessionRevertResult, AgentSessionRollbackToTurnOutcome, AgentSessionRollbackToTurnRequest,
    AgentSessionSummary, AgentSessionUsagePort, AgentSessionUsageRequest,
    AgentSessionWorkspaceBinding, AgentSessionWorkspaceLocation, AgentSessionWorkspaceRequest,
    AgentSubmissionPort, AgentSubmissionRequest, AgentSubmissionResult,
    AgentThreadGoalCreateRequest, AgentThreadGoalDeliveryKind, AgentThreadGoalDeliveryRequest,
    AgentThreadGoalGetRequest, AgentThreadGoalManagementPort, AgentThreadGoalUpdateStatusRequest,
    AgentTransientSessionDiscardRequest, AgentTurnCancellationPort, AgentTurnCancellationRequest,
    AgentTurnCancellationResult, AgentTurnInterruptionRequest, AgentTurnInterruptionResult,
    AgentTurnSettlementPort, AgentTurnSettlementRequest, AgentTurnSettlementResult,
    AgentTurnSettlementStatus, AgentUserAnswersRequest, AgentUserShellCommandPort,
    AgentUserShellCommandRequest, AgentUserShellCommandResult, AgentWorkspaceCatalogEntry,
    AgentWorkspaceCatalogPort, AgentWorkspaceReference, AgentWorkspaceReferenceKind,
    AgentWorkspaceReferencePort, AgentWorkspaceReferenceSearchEntry,
    AgentWorkspaceReferenceSearchRequest, AgentWorkspaceReferenceSearchResult,
    AgentWorkspaceReferenceSourceRange, AgentWorkspaceRemoteInfo, BlankSessionPreference,
    CompressionContract, CompressionContractItem, DialogQueuePriority, DialogRoundInjectionSource,
    DialogSessionStateFact, DialogSteerOutcome, DialogSubmissionPolicy, DialogSubmitOutcome,
    DialogSubmitQueueAction, DialogSubmitQueueFacts, DialogTurnOutcomeKind,
    RemoteControlSessionState, RemoteControlStatePort, RemoteControlStateRequest,
    RemoteControlStateSnapshot, RoundInjection, RoundInjectionExecutionPolicy, RoundInjectionKind,
    RoundInjectionTarget, RoundInjectionToolPreemption, SessionTranscript, SessionTranscriptReader,
    SessionTranscriptRequest, SetThreadGoalResult, ThreadGoal, ThreadGoalContinuationPlan,
    ThreadGoalStatus, ThreadGoalToolResponse, TranscriptContent, TranscriptMessage,
    TranscriptToolCall, AGENT_WORKSPACE_REFERENCES_METADATA_KEY, CONTINUE_PARTIAL_TEXT_KEY,
    GOAL_MODE_METADATA_KEY, MAX_AGENT_WORKSPACE_REFERENCES_PER_TURN, MAX_CONTEXT_SUMMARY_CHARS,
    MAX_GOAL_CONTINUATIONS, MAX_THREAD_GOAL_AUTO_CONTINUATIONS, MAX_THREAD_GOAL_OBJECTIVE_CHARS,
    OUTPUT_RETRIES_CONTEXT_KEY, OUTPUT_SCHEMA_CONTEXT_KEY, THREAD_GOAL_METADATA_KEY,
};

#[cfg(feature = "git-port")]
pub use obf_agent_core::ports::{
    GitPort, WorkspaceDiffContent, WorkspaceDiffFile, WorkspaceDiffFileStatus,
    WorkspaceDiffSnapshot,
};

#[cfg(feature = "remote-exec-port")]
pub use obf_agent_core::ports::{
    RemoteExecCommandRequest, RemoteExecCommandResponse, RemoteExecControlAction,
    RemoteExecControlOrigin, RemoteExecControlRequest, RemoteExecLifecycleSink,
    RemoteExecOneShotCommandRequest, RemoteExecOneShotCommandResponse, RemoteExecOutputSink,
    RemoteExecPort, RemoteExecProcessLifecycleEvent, RemoteExecProcessLifecycleStatus,
    RemoteExecSessionCompletion, RemoteExecSessionCompletionSource,
    RemoteExecSessionCompletionStatus, RemoteExecStreamingOutputSink, RemoteSendStdinRequest,
    RemoteWriteStdinRequest,
};

#[cfg(feature = "remote-workspace-ports")]
pub use obf_agent_core::ports::{
    RemoteAssistantWorkspaceFacts, RemoteFileChunkRange, RemoteInitialSyncRuntimeHost,
    RemoteProjectionPort, RemoteRecentWorkspaceFacts, RemoteSessionAttachment,
    RemoteSessionMetadata, RemoteSessionWorkspaceIdentity, RemoteStoredAttachment,
    RemoteWorkspaceFacts, RemoteWorkspaceFileChunk, RemoteWorkspaceFileContent,
    RemoteWorkspaceFileInfo, RemoteWorkspaceFileRuntimeHost, RemoteWorkspaceKind,
    RemoteWorkspacePort, RemoteWorkspaceRuntimeHost, RemoteWorkspaceUpdate,
};

#[cfg(feature = "runtime-event-port")]
pub use obf_agent_core::ports::{RuntimeEventEnvelope, RuntimeEventSink, RuntimeEventType};

pub use obf_agent_core::ports::{
    ClockPort, FileSystemPort, McpCatalogPort, NetworkPort, RemoteCapabilityPort,
    RemoteConnectionPort, WorkspacePort,
};

#[cfg(feature = "terminal-port")]
pub use obf_agent_core::ports::{
    TerminalExecCommandRequest, TerminalExecCommandResponse, TerminalExecControlAction,
    TerminalExecControlOrigin, TerminalExecControlRequest, TerminalExecLifecycleSink,
    TerminalExecOutputSink, TerminalExecProcessLifecycleEvent, TerminalExecProcessLifecycleStatus,
    TerminalExecSessionCompletion, TerminalExecSessionCompletionSource,
    TerminalExecSessionCompletionStatus, TerminalExecStreamingOutputSink, TerminalPort,
    TerminalSendStdinRequest, TerminalWriteStdinRequest,
};

#[cfg(feature = "tool-runtime-handles")]
pub use obf_agent_core::ports::ToolRuntimeHandles;

#[cfg(feature = "workspace-ports")]
pub use obf_agent_core::ports::{
    SessionStorageKind, SessionStoragePathRequest, SessionStoragePathResolution, SessionStorePort,
    SessionTurnLoadRequest, SessionTurnLoadTiming, SessionTurnWindowRequest,
    SessionViewRestoreRequest, SessionViewRestoreTiming, WorkspaceCommandOptions,
    WorkspaceCommandResult, WorkspaceDirEntry, WorkspaceFileSystem, WorkspaceMetadata,
    WorkspacePathKind, WorkspaceReadHandle, WorkspaceReader, WorkspaceServices, WorkspaceShell,
    WorkspaceWriteHandle, WorkspaceWriter,
};

#[cfg(feature = "agent-api")]
pub use obf_agent_core::ports::{
    DialogQueueAction, DialogQueueItem, DialogQueueMessage, DialogQueueRequest,
    DialogQueueSnapshot, DialogQueueStatus, DialogQueueSteeringDisplay,
};

#[cfg(feature = "plugin-runtime")]
use obf_agent_core::ports as plugin;

pub use obf_agent_core::ports::{
    AgentSubmissionSource, ConfigReadPort, DelegationPolicy, DelegationScope, DialogTriggerSource,
    DynamicToolDescriptor, DynamicToolProvider, ExecTerminalSize, PortError, PortErrorKind,
    PortResult, RelatedPath, RuntimeServiceCapability, RuntimeServicePort, SubagentContextMode,
    ToolDecorator,
};

#[cfg(feature = "remote-workspace-ports")]
mod remote_workspace_icons;
#[cfg(feature = "remote-workspace-ports")]
pub use remote_workspace_icons::RemoteWorkspaceIconHost;

//! Typed peer host capability advertisement.
//!
//! Each peer host advertises its supported capability ids (`advertised_by(host)`)
//! in OBP `hello`, so controllers and the fleet layer know which host-profile
//! features (such as Desktop-only capabilities vs CLI hosts) are available.

use serde::{Deserialize, Serialize};

use super::PeerHostKind;

/// A capability a peer host may advertise.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerHostCapability {
    ModelRoutingV1,
    ModelPoolSelectionV1,
    SubagentModelOverridePolicyV1,
    MagpieDiscoveryV1,
    /// Versioned, execution-host-owned background report decisions are persisted and projected.
    BackgroundResultDeliveryV1,
    DialogQueueV1,
    /// `start_dialog_turn` / `start_acp_dialog_turn` may be retried with the
    /// same `(sessionId, turnId)`; the host coalesces duplicate attempts.
    IdempotentDialogSubmit,
    /// Inline imageContexts are durably prepared by the receiving Runtime.
    InlineImageAttachmentsV1,
    /// `workspace_file_upload` accepts `openbitfun://runtime/<workspace>/attachments/...`
    /// targets and creates their runtime-owned parents, so a controller can
    /// attach its own local files to a session executing on this host.
    RuntimeAttachmentUploadV1,
    /// Workspace-scoped clipboard destination allocation and binary uploads (including Docker).
    WorkspaceClipboardPasteV1,
    /// `btw_ask_stream` applies initial model and reasoning selection before the first turn.
    BtwInitialModelSelectionV1,
    /// BTW accepts typed initial model/pool choices and retains inherited bindings.
    BtwModelPoolSelectionV1,
    /// Host-owned BTW defaults apply only when no initial override was supplied.
    BtwModelDefaultsV1,
    /// Persistent control conversations and idempotent voice history are available.
    ControlConversationV1,
    /// A fresh persistent control conversation can be selected without deleting history.
    ControlConversationResetV1,
    /// Identity-based `rollback_session_to_turn` is implemented.
    TargetedSessionRollback,
    /// `get_token_usage_statistics` is implemented.
    TokenUsageStatistics,
    /// Explicit cross-provider model channels and native failover are supported.
    ModelChannelRoutingV1,
    ResponsesWebsocketV1,
    /// `miniapp_agent_run` accepts non-empty `contextFiles`.
    MiniappAgentContextFilesV1,
    /// `miniapp_agent_run` accepts and durably prepares inline `imageContexts`.
    MiniappAgentImagesV1,
    /// WSL profiles and discovery are understood; availability is probed on the host.
    WslWorkspacesV1,
    /// SSH profiles on the same host that differ only by port are distinct:
    /// `ssh-user@host#port` connection ids get their own saved profile,
    /// workspace identity, and session store.
    SshPortScopedIdentityV1,
    /// Saved SSH profiles may carry `proxyCommand`; the host runs it as the
    /// SSH transport. Older hosts drop the field and dial directly.
    SshProxyCommandV1,
    /// User-selected native window sharing and explicit permission receipts.
    ComputerUseSharingV1,
    /// `product_control_invoke` is implemented (shared config contract).
    ProductControlV1,
    /// Remote Connect bot and Mobile Web management on the executing host.
    RemoteConnectControlV1,
    /// Per-channel Fleet-routable IM bot lifecycle (`bot_channel_*`), live
    /// `FleetDigest::bots` publishing, and E2E peer handoff.
    FleetBotsV1,
    /// The host can refresh its own update offer on a peer's request.
    FleetPeerUpdateCheckV1,
    /// ProductControl definitions that need a host-native provider run here.
    ProductControlNativeV1,
    /// ProductControl definitions that need a live presentation surface run here.
    ProductControlPresentationV1,
    /// Per-tool `cancel_tool` is implemented.
    CancelTool,
    /// Read-only `get_all_tools_info` catalog is implemented.
    ToolCatalog,
    /// Workspace-backed pull request context and detail pages are implemented.
    ReviewPlatformV1,
    /// Starts a read-only Review bound to a provider's exact pull request revisions.
    PullRequestReviewLaunchV1,
    /// Lists persisted PR Review runs and their phase on the owning runtime.
    PullRequestReviewHistoryV1,
    SessionReviewRecordsV1,
    ReviewRemediationV1,
    ReviewCoverageRetryV1,
    /// `terminal_create` can validate an owning workspace and pin the PTY to the host.
    HostTerminalWorkspaceV1,
    /// Mode/workspace-scoped `get_chat_mcp_catalog` is implemented.
    ChatMcpCatalogV1,
    /// Workspace references can carry the owning host's persisted ID.
    WorkspaceIconV1,
    WorkspaceIdReferencesV1,
    /// Workspace-confined static resources for controller-owned HTML preview.
    WorkspaceHtmlPreviewV1,
    /// Compile a workspace's main TeX source on this Desktop host.
    WorkspaceLatexPreviewV1,
    /// `copy_session` copies a whole session without a caller-selected turn id.
    WholeSessionCopyV1,
    /// `fork_session` branches a session at a persisted turn. Every Desktop host
    /// has implemented it; CLI hosts gained it together with this key.
    SessionForkV1,
    /// `interrupt_dialog_turn` stops a Turn so `recover_interrupted_dialog_turn`
    /// can resume it. Without this key a controller uses hard cancellation.
    RecoverableInterruptionV1,
    /// Bounded session trajectory summaries and host-side body search.
    SessionTrajectoryV1,
    /// `search_referenceable_sessions` accepts an omitted query to browse.
    SessionReferenceBrowseV1,
    /// Host manages external ACP clients (`get_acp_clients`, ACP flow sessions, and `acp__*` tools).
    AcpClientHostV1,
    /// `submit_user_answers` is implemented for Runtime-owned questions.
    UserQuestionResponse,
    /// First human interaction disables the unattended question timeout.
    UserQuestionInteractionV1,
    /// SSH profiles may use the `None` authentication method. A host without
    /// this key cannot parse such a profile.
    SshNoneAuthV1,
    /// Terminal output is read as bounded `terminal_get_history` pages announced
    /// on the `terminal-<id>` host stream instead of `terminal_event` fan-out.
    /// This selects a delivery path, so only a host using that path advertises it.
    TerminalCursorReplayV1,
    /// `git_get_tracked_change_count` returns a workspace-scoped count.
    GitTrackedChangeCountV1,
    /// `read_file_content` accepts `textEncoding` and returns a checked byte identity.
    FileTextEncodingV1,
    /// `read_file_chunk` streams bounded base64 byte ranges with revision checks.
    FileChunkReadV1,
    /// The marketplace detail command accepts the installed origin's listing ID.
    MiniappMarketListingIdV1,
    /// Marketplace browse can request the public summaries of explicit listing IDs.
    MiniappMarketSummariesV1,
    /// Snapshot storage inspection and cleanup (`inspect_snapshot_storage` / `clean_snapshot_storage`)
    /// are proxied over OBP for this Desktop host.
    SnapshotStorageV1,
}

impl PeerHostCapability {
    /// Every capability id, in wire order.
    pub const ALL: &'static [PeerHostCapability] = &[
        Self::ModelRoutingV1,
        Self::ModelPoolSelectionV1,
        Self::SubagentModelOverridePolicyV1,
        Self::MagpieDiscoveryV1,
        Self::BackgroundResultDeliveryV1,
        Self::DialogQueueV1,
        Self::IdempotentDialogSubmit,
        Self::InlineImageAttachmentsV1,
        Self::RuntimeAttachmentUploadV1,
        Self::WorkspaceClipboardPasteV1,
        Self::BtwInitialModelSelectionV1,
        Self::BtwModelPoolSelectionV1,
        Self::BtwModelDefaultsV1,
        Self::ControlConversationV1,
        Self::ControlConversationResetV1,
        Self::TargetedSessionRollback,
        Self::TokenUsageStatistics,
        Self::ModelChannelRoutingV1,
        Self::ResponsesWebsocketV1,
        Self::MiniappAgentContextFilesV1,
        Self::MiniappAgentImagesV1,
        Self::WslWorkspacesV1,
        Self::SshPortScopedIdentityV1,
        Self::SshProxyCommandV1,
        Self::ComputerUseSharingV1,
        Self::ProductControlV1,
        Self::RemoteConnectControlV1,
        Self::FleetBotsV1,
        Self::FleetPeerUpdateCheckV1,
        Self::ProductControlNativeV1,
        Self::ProductControlPresentationV1,
        Self::CancelTool,
        Self::ToolCatalog,
        Self::ReviewPlatformV1,
        Self::PullRequestReviewLaunchV1,
        Self::PullRequestReviewHistoryV1,
        Self::SessionReviewRecordsV1,
        Self::ReviewRemediationV1,
        Self::ReviewCoverageRetryV1,
        Self::HostTerminalWorkspaceV1,
        Self::ChatMcpCatalogV1,
        Self::WorkspaceIconV1,
        Self::WorkspaceIdReferencesV1,
        Self::WorkspaceHtmlPreviewV1,
        Self::WorkspaceLatexPreviewV1,
        Self::WholeSessionCopyV1,
        Self::SessionForkV1,
        Self::RecoverableInterruptionV1,
        Self::SessionTrajectoryV1,
        Self::SessionReferenceBrowseV1,
        Self::AcpClientHostV1,
        Self::UserQuestionResponse,
        Self::UserQuestionInteractionV1,
        Self::SshNoneAuthV1,
        Self::TerminalCursorReplayV1,
        Self::GitTrackedChangeCountV1,
        Self::FileTextEncodingV1,
        Self::FileChunkReadV1,
        Self::MiniappMarketListingIdV1,
        Self::MiniappMarketSummariesV1,
        Self::SnapshotStorageV1,
    ];

    /// The wire key of this capability.
    pub const fn key(self) -> &'static str {
        match self {
            Self::ModelRoutingV1 => "model_routing_v1",
            Self::ModelPoolSelectionV1 => "model_pool_selection_v1",
            Self::SubagentModelOverridePolicyV1 => "subagent_model_override_policy_v1",
            Self::MagpieDiscoveryV1 => "magpie_discovery_v1",
            Self::BackgroundResultDeliveryV1 => "background_result_delivery_v1",
            Self::DialogQueueV1 => "dialog_queue_v1",
            Self::IdempotentDialogSubmit => "idempotent_dialog_submit",
            Self::InlineImageAttachmentsV1 => "inline_image_attachments_v1",
            Self::WorkspaceClipboardPasteV1 => "workspace_clipboard_paste_v1",
            Self::RuntimeAttachmentUploadV1 => "runtime_attachment_upload_v1",
            Self::ControlConversationV1 => "control_conversation_v1",
            Self::ControlConversationResetV1 => "control_conversation_reset_v1",
            Self::BtwInitialModelSelectionV1 => "btw_initial_model_selection_v1",
            Self::BtwModelPoolSelectionV1 => "btw_model_pool_selection_v1",
            Self::BtwModelDefaultsV1 => "btw_model_defaults_v1",
            Self::TargetedSessionRollback => "targeted_session_rollback",
            Self::TokenUsageStatistics => "token_usage_statistics",
            Self::ModelChannelRoutingV1 => "model_channel_routing_v1",
            Self::ResponsesWebsocketV1 => "responses_websocket_v1",
            Self::MiniappAgentContextFilesV1 => "miniapp_agent_context_files_v1",
            Self::MiniappAgentImagesV1 => "miniapp_agent_images_v1",
            Self::WslWorkspacesV1 => "wsl_workspaces_v1",
            Self::SshPortScopedIdentityV1 => "ssh_port_scoped_identity_v1",
            Self::SshProxyCommandV1 => "ssh_proxy_command_v1",
            Self::ComputerUseSharingV1 => "computer_use_sharing_v1",
            Self::ProductControlV1 => "product_control_v1",
            Self::RemoteConnectControlV1 => "remote_connect_control_v1",
            Self::FleetBotsV1 => "fleet_bots_v1",
            Self::FleetPeerUpdateCheckV1 => "fleet_peer_update_check_v1",
            Self::ProductControlNativeV1 => "product_control_native_v1",
            Self::ProductControlPresentationV1 => "product_control_presentation_v1",
            Self::CancelTool => "cancel_tool",
            Self::ToolCatalog => "tool_catalog",
            Self::ReviewPlatformV1 => "review_platform_v1",
            Self::PullRequestReviewLaunchV1 => "pull_request_review_launch_v1",
            Self::PullRequestReviewHistoryV1 => "pull_request_review_history_v1",
            Self::SessionReviewRecordsV1 => "session_review_records_v1",
            Self::ReviewRemediationV1 => "review_remediation_v1",
            Self::ReviewCoverageRetryV1 => "review_coverage_retry_v1",
            Self::HostTerminalWorkspaceV1 => "host_terminal_workspace_v1",
            Self::ChatMcpCatalogV1 => "chat_mcp_catalog_v1",
            Self::WorkspaceIconV1 => "workspace_icon_v1",
            Self::WorkspaceIdReferencesV1 => "workspace_id_references_v1",
            Self::WorkspaceHtmlPreviewV1 => "workspace_html_preview_v1",
            Self::WorkspaceLatexPreviewV1 => "workspace_latex_preview_v1",
            Self::SessionTrajectoryV1 => "session_trajectory_v1",
            Self::SessionReferenceBrowseV1 => "session_reference_browse_v1",
            Self::AcpClientHostV1 => "acp_client_host_v1",
            Self::WholeSessionCopyV1 => "whole_session_copy_v1",
            Self::SessionForkV1 => "session_fork_v1",
            Self::RecoverableInterruptionV1 => "recoverable_interruption_v1",
            Self::UserQuestionResponse => "user_question_response",
            Self::UserQuestionInteractionV1 => "user_question_interaction_v1",
            Self::SshNoneAuthV1 => "ssh_none_auth_v1",
            Self::TerminalCursorReplayV1 => "terminal_cursor_replay_v1",
            Self::GitTrackedChangeCountV1 => "git_tracked_change_count_v1",
            Self::FileTextEncodingV1 => "file_text_encoding_v1",
            Self::FileChunkReadV1 => "file_chunk_read_v1",
            Self::MiniappMarketListingIdV1 => "miniapp_market_listing_id_v1",
            Self::MiniappMarketSummariesV1 => "miniapp_market_summaries_v1",
            Self::SnapshotStorageV1 => "snapshot_storage_v1",
        }
    }

    /// Parse a wire key back into a capability.
    pub fn from_key(key: &str) -> Option<Self> {
        Self::ALL.iter().copied().find(|value| value.key() == key)
    }
}

/// Desktop publishes everything except `TerminalCursorReplayV1`: it fans out
/// `terminal_event`, and that key selects the other delivery path.
const DESKTOP_CAPABILITIES: &[PeerHostCapability] = &[
    PeerHostCapability::ModelRoutingV1,
    PeerHostCapability::ModelPoolSelectionV1,
    PeerHostCapability::SubagentModelOverridePolicyV1,
    PeerHostCapability::MagpieDiscoveryV1,
    PeerHostCapability::BackgroundResultDeliveryV1,
    PeerHostCapability::DialogQueueV1,
    PeerHostCapability::IdempotentDialogSubmit,
    PeerHostCapability::InlineImageAttachmentsV1,
    PeerHostCapability::RuntimeAttachmentUploadV1,
    PeerHostCapability::WorkspaceClipboardPasteV1,
    PeerHostCapability::BtwInitialModelSelectionV1,
    PeerHostCapability::BtwModelPoolSelectionV1,
    PeerHostCapability::BtwModelDefaultsV1,
    PeerHostCapability::ControlConversationV1,
    PeerHostCapability::ControlConversationResetV1,
    PeerHostCapability::TargetedSessionRollback,
    PeerHostCapability::TokenUsageStatistics,
    PeerHostCapability::ModelChannelRoutingV1,
    PeerHostCapability::ResponsesWebsocketV1,
    PeerHostCapability::MiniappAgentContextFilesV1,
    PeerHostCapability::MiniappAgentImagesV1,
    PeerHostCapability::WslWorkspacesV1,
    PeerHostCapability::SshPortScopedIdentityV1,
    PeerHostCapability::SshProxyCommandV1,
    PeerHostCapability::ComputerUseSharingV1,
    PeerHostCapability::ProductControlV1,
    PeerHostCapability::RemoteConnectControlV1,
    PeerHostCapability::FleetBotsV1,
    PeerHostCapability::FleetPeerUpdateCheckV1,
    PeerHostCapability::ProductControlNativeV1,
    PeerHostCapability::ProductControlPresentationV1,
    PeerHostCapability::CancelTool,
    PeerHostCapability::ToolCatalog,
    PeerHostCapability::ReviewPlatformV1,
    PeerHostCapability::PullRequestReviewLaunchV1,
    PeerHostCapability::PullRequestReviewHistoryV1,
    PeerHostCapability::SessionReviewRecordsV1,
    PeerHostCapability::ReviewRemediationV1,
    PeerHostCapability::ReviewCoverageRetryV1,
    PeerHostCapability::HostTerminalWorkspaceV1,
    PeerHostCapability::ChatMcpCatalogV1,
    PeerHostCapability::WorkspaceIconV1,
    PeerHostCapability::WorkspaceIdReferencesV1,
    PeerHostCapability::WorkspaceHtmlPreviewV1,
    PeerHostCapability::WorkspaceLatexPreviewV1,
    PeerHostCapability::WholeSessionCopyV1,
    PeerHostCapability::SessionForkV1,
    PeerHostCapability::RecoverableInterruptionV1,
    PeerHostCapability::SessionTrajectoryV1,
    PeerHostCapability::SessionReferenceBrowseV1,
    PeerHostCapability::AcpClientHostV1,
    PeerHostCapability::UserQuestionResponse,
    PeerHostCapability::UserQuestionInteractionV1,
    PeerHostCapability::SshNoneAuthV1,
    PeerHostCapability::GitTrackedChangeCountV1,
    PeerHostCapability::FileTextEncodingV1,
    PeerHostCapability::FileChunkReadV1,
    PeerHostCapability::MiniappMarketListingIdV1,
    PeerHostCapability::MiniappMarketSummariesV1,
    PeerHostCapability::SnapshotStorageV1,
];

/// The CLI peer host has no MiniApp runtime,
/// host-native ProductControl providers, or presentation surface.
const CLI_CAPABILITIES: &[PeerHostCapability] = &[
    PeerHostCapability::ModelRoutingV1,
    PeerHostCapability::ModelPoolSelectionV1,
    PeerHostCapability::SubagentModelOverridePolicyV1,
    PeerHostCapability::MagpieDiscoveryV1,
    PeerHostCapability::BackgroundResultDeliveryV1,
    PeerHostCapability::DialogQueueV1,
    PeerHostCapability::ControlConversationV1,
    PeerHostCapability::ControlConversationResetV1,
    PeerHostCapability::IdempotentDialogSubmit,
    PeerHostCapability::InlineImageAttachmentsV1,
    PeerHostCapability::RuntimeAttachmentUploadV1,
    PeerHostCapability::WorkspaceClipboardPasteV1,
    PeerHostCapability::BtwInitialModelSelectionV1,
    PeerHostCapability::BtwModelPoolSelectionV1,
    PeerHostCapability::BtwModelDefaultsV1,
    PeerHostCapability::TargetedSessionRollback,
    PeerHostCapability::TokenUsageStatistics,
    PeerHostCapability::ModelChannelRoutingV1,
    PeerHostCapability::ResponsesWebsocketV1,
    PeerHostCapability::ProductControlV1,
    PeerHostCapability::RemoteConnectControlV1,
    PeerHostCapability::FleetBotsV1,
    PeerHostCapability::FleetPeerUpdateCheckV1,
    PeerHostCapability::CancelTool,
    PeerHostCapability::ToolCatalog,
    PeerHostCapability::WholeSessionCopyV1,
    PeerHostCapability::SessionForkV1,
    PeerHostCapability::RecoverableInterruptionV1,
    PeerHostCapability::SessionTrajectoryV1,
    PeerHostCapability::SessionReferenceBrowseV1,
    PeerHostCapability::AcpClientHostV1,
    PeerHostCapability::ChatMcpCatalogV1,
    PeerHostCapability::WorkspaceIconV1,
    PeerHostCapability::WorkspaceIdReferencesV1,
    PeerHostCapability::WorkspaceHtmlPreviewV1,
    PeerHostCapability::UserQuestionResponse,
    PeerHostCapability::UserQuestionInteractionV1,
    PeerHostCapability::WslWorkspacesV1,
    PeerHostCapability::SshPortScopedIdentityV1,
    PeerHostCapability::SshProxyCommandV1,
    PeerHostCapability::SshNoneAuthV1,
    PeerHostCapability::ReviewPlatformV1,
    PeerHostCapability::PullRequestReviewHistoryV1,
    PeerHostCapability::SessionReviewRecordsV1,
    PeerHostCapability::SnapshotStorageV1,
    PeerHostCapability::WorkspaceLatexPreviewV1,
    PeerHostCapability::HostTerminalWorkspaceV1,
    PeerHostCapability::TerminalCursorReplayV1,
    PeerHostCapability::GitTrackedChangeCountV1,
    PeerHostCapability::FileTextEncodingV1,
    PeerHostCapability::FileChunkReadV1,
];

/// The capabilities a peer host of the given kind publishes.
pub const fn advertised_by(host: PeerHostKind) -> &'static [PeerHostCapability] {
    match host {
        PeerHostKind::Desktop => DESKTOP_CAPABILITIES,
        PeerHostKind::Cli => CLI_CAPABILITIES,
        // The cloud node publishes `superagent_v1` on its own hello; it is
        // not a peer host of the registry's capability set.
        PeerHostKind::Cloud => &[],
    }
}

/// Whether a peer host of the given kind publishes the capability.
pub fn advertises(host: PeerHostKind, capability: PeerHostCapability) -> bool {
    advertised_by(host).contains(&capability)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn capability_keys_are_unique_snake_case_and_round_trip() {
        let mut seen = std::collections::BTreeSet::new();
        for capability in PeerHostCapability::ALL {
            let key = capability.key();
            assert!(
                key.chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_'),
                "capability key must be snake_case: {key}"
            );
            assert!(seen.insert(key), "duplicate capability key {key}");
            assert_eq!(PeerHostCapability::from_key(key), Some(*capability));
            let wire = serde_json::to_value(capability).unwrap();
            assert_eq!(wire, Value::String(key.to_string()));
        }
    }

    #[test]
    fn desktop_advertises_a_superset_of_cli_except_its_delivery_path() {
        for capability in advertised_by(PeerHostKind::Cli) {
            if *capability == PeerHostCapability::TerminalCursorReplayV1 {
                continue;
            }
            assert!(
                advertises(PeerHostKind::Desktop, *capability),
                "desktop must advertise every CLI capability: {}",
                capability.key()
            );
        }
        let desktop_exclusions = [PeerHostCapability::TerminalCursorReplayV1];
        for capability in PeerHostCapability::ALL {
            assert_eq!(
                advertises(PeerHostKind::Desktop, *capability),
                !desktop_exclusions.contains(capability),
                "unexpected desktop advertisement for {}",
                capability.key()
            );
        }
        assert_eq!(
            advertised_by(PeerHostKind::Desktop).len(),
            PeerHostCapability::ALL.len() - desktop_exclusions.len()
        );
        assert!(!advertises(
            PeerHostKind::Desktop,
            PeerHostCapability::TerminalCursorReplayV1
        ));
        assert!(advertises(
            PeerHostKind::Cli,
            PeerHostCapability::TerminalCursorReplayV1
        ));
        assert!(!advertises(
            PeerHostKind::Cli,
            PeerHostCapability::MiniappAgentImagesV1
        ));
        assert!(advertises(
            PeerHostKind::Desktop,
            PeerHostCapability::MiniappAgentImagesV1
        ));
        assert!(advertises(
            PeerHostKind::Cli,
            PeerHostCapability::ReviewPlatformV1
        ));
        assert!(advertises(
            PeerHostKind::Desktop,
            PeerHostCapability::ReviewPlatformV1
        ));
    }
}

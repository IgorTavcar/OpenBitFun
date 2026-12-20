/**
 * Sessions conversation viewport — combines OpenBitFun Tauri's `FlowChat` Muse
 * progressive-disclosure transcript and 3-band `ChatInput` dock with the calm,
 * borderless editorial craft of Codex, Antigravity, and Claude Desktop.
 * Navigation across workspaces and sessions is owned by `App.tsx`'s `NavPanel`.
 */

import { PopupOverlay, PopupPresence, usePopupOpen, usePopupProgress } from "../ui/popupPresence";
import { Buffer } from "buffer";
import { Animated, batch, Canvas, cleanup, Clipboard, computed, createAnimatedValue, effect, Image, Keyboard, keyboardFrame, keymap, List, safeArea, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import type {
  Align,
  Bounds,
  CompositeAnimation,
  InputRef,
  JSX,
  ListRef,
  Motion,
  Placement,
  ScrollEvent,
  ScrollRef,
  Signal,
  ViewRef,
  ViewStyle,
  ViewToken,
} from "nsh";
import { Button as NativeButton, DiffView, Input, TextView } from "nsh/base";
import { Haptics } from "nsh/mobile";
import { CaptionActionStrip, SceneAtWindowTop, SceneCaptionInset, SceneLeadingNavigation, SceneToolbarBottomPadding, SceneWorkbenchTabs } from "../ui/titleBar";
import { backendConnection, entryDeviceId, fleetActive, fleetDeviceContext, invokeCommand, transportKind } from "../bridge";
import { errorMessageOf } from "../backendConnection";
import { bindPickerNavigation } from "../ui/pickerNavigation";
import { ConversationGreeting, WelcomeGreeting } from "../../../../design-system/packages/nsh-ui/src/welcome";
import { bindShortcutById } from "../shortcutsStore";
import { openToolSubagent } from "../subagentNavigation";
import { captureSessionDraft, primaryComposerDraft, secondaryComposerDraft, stageComposerChange, type ComposerDraft, type ComposerDraftTarget } from "../composerDraftStore";
import {
  dismissExternalSlashDialog,
  externalSlashDialog,
  externalSlashInvocation,
  externalSlashItemDetail,
  externalSlashMatches,
  prefetchExternalSlashCatalog,
  resetExternalSlashCatalog,
  submitExternalSlash,
  type ExternalSlashItem,
  type ExternalSlashScope,
  type NativeSlashItem,
} from "../externalSlashCommands";
import { createMcpPromptCatalog, mcpPromptsFor, mcpPromptSlug, type McpPromptEntry } from "../mcpPromptsStore";
import { primaryExternalHistory, secondaryExternalHistory } from "../externalSessionHistory";
import { ExternalHistoryBanner } from "../ui/ExternalHistoryBanner";
import { ExternalSlashDialogs } from "../ui/ExternalSlashDialogs";
import {
  getLiveRoundThinking,
  getSecondaryLiveRoundThinking,
  hasLiveContent,
  hasVisibleTextFrom,
  liveTextStartedAt,
  liveTurn,
  secondaryLiveTurn,
  turnStartedAt,
  type LiveModelRound,
  type LiveTurnState,
} from "../agentEvents";
import { createAnswerReveal, fadeAnswerTail, type AnswerReveal } from "../transcript/answerReveal";
import {
  TRANSCRIPT_ESTIMATED_ITEM_SIZE,
  TRANSCRIPT_TURN_GAP,
  buildLiveDisplayBlocks,
  buildTranscriptBlockProjection,
  figureSourceOf,
  livePaneText,
  livePaneThinking,
  liveWaitingPlacement,
  plainMarkdownExcerpt,
  resolveLiveUserPrompt,
  responsePartsOf,
  shouldReserveLiveFooterSpace,
  turnFileChangesOf,
  turnKeyOf,
  turnPartKey,
  turnReferenceDraft,
  turnSignature,
  turnTimestampOf,
  userImagesOf,
  userPartsOf,
  type LiveDisplayBlock,
  type LivePane,
  type LiveTextBlock,
  type ResolvedLiveUserPrompt,
  type TranscriptBlockProjection,
  type TranscriptBlockRow,
  type TurnRow,
  type UserImage,
} from "../transcript/projection";
import { recoverInterruptedDialogTurn, rollbackSessionToTurn, type ExternalCommandSubmission, type SessionSummary, type TranscriptItemView as ApiTranscriptItemView, type TranscriptTurnView, type WorkspaceRecord } from "../api";
import {
  chooseSessionPermissionMode,
  clearContextComposition,
  contextCompositionState,
  contextUsage,
  effectivePermissionMode,
  followsDefaultMode,
  loadContextComposition,
  loadSessionPermissionMode,
  permissionModeNotice,
  permissionModePickerOpen,
  permissionModeSupported,
  subscribeContextUsage,
} from "../composerStatusStore";
import { permissionMode, permissionModeControl } from "../permissionPolicyStore";
import { newSessionHere } from "../deviceTree";
import {
  activeMiniAppChat,
  compactChatMode,
  compactChatOpen,
  detachMiniAppChat,
  miniAppChatDetached,
  reattachMiniAppChat,
} from "../miniAppChatBridge";
import { transcriptPlanArtifact } from "../planToolArtifact";
import { TurnJumpRail, type TurnJumpPreviewData } from "../ui/TurnJumpRail";
import { PlanArtifactCard, type PlanArtifactOwner } from "../ui/PlanArtifactCard";
import {
  createTranscriptScrollController,
  type TranscriptScrollController,
  type TranscriptScrollSnapshot,
} from "../transcriptScroll";
import {
  createTranscriptSearch,
  formatSearchKey,
  highlightDocument,
  parseSearchKey,
  searchHitColor,
  searchNeedle,
  searchRegExp,
  transcriptMatchAt,
} from "../transcriptSearch";
import { isRemoteWorkspace } from "../shared/workspaceUtils";
import {
  MARKDOWN_MEDIA_EXTENSION,
  MarkdownImageView,
  MarkdownMediaEmbed,
  openMarkdownImageInLightbox,
  transformEmbeddedMediaMarkdown,
} from "../ui/markdownMedia";
import {
  ExploreGroupCard,
  FoldedGroupStep,
  addFoldedGroupOpenListener,
  isCardExpanded,
  persistedToolState,
  resetExpandedCards,
  ToolCard,
  toolKindOf,
  toolTargetOf,
  toolTitleOf,
  TRANSCRIPT_ROW_RAIL_OFFSET,
  TranscriptRowChevron,
  TranscriptRowIconSlot,
  transcriptRowStyle,
} from "../ui/toolCards";
import {
  attachFilesFromPicker,
  attachFileToDraft,
  attachImageToDraft,
  attachmentNotice,
  attachmentPreviewSrc,
  fileUrlOfPath,
  attachImagesFromPicker,
  extractUserMessageFileTags,
  fileAttachments,
  imageAttachments,
  intakeComposerDrop,
  intakeComposerPaste,
  isLocalAttachmentPathAllowed,
  removeAttachment,
  removeFileAttachment,
  removeSessionReference,
  sessionReferenceAttachments,
  toRelativeWorkspacePath,
  type ComposerAttachmentTarget,
  type ComposerDropEvent,
  type FileAttachment,
  type ImageAttachment,
} from "../attachmentStore";
import { createSessionColumn, SessionColumnWidth, SessionWidthHandles } from "../ui/SessionWidthHandles";
import {
  basename,
  commandOf,
  diffOf,
  formatBytes,
  formatCompactDuration,
  formatCount,
  formatDuration,
  formatPercent,
  formatPlural,
  formatRate,
  formatTime,
  formatTimestamp,
  formatTokens,
  formatTtft,
  LARGE_MARKDOWN_CHARS,
  lineCountOf,
  markdownPreviewCut,
  markdownPreviewSlice,
  pathOf,
  todosOf,
  toolCallsOf,
  turnDurationMs,
  turnEffectiveModel,
  turnItems,
  turnOutputRate,
  turnParts,
  turnTtftMs,
  type FoldedProcessItem,
  type ToolCallView,
  type TranscriptItem,
  type TurnFailure,
} from "../format";
import { useTurnFooterPreferences, type TurnFooterPreferences, type TurnFooterReader } from "../transcript/turnFooter";
import { openSessionUsage, SessionUsageDialog } from "../ui/SessionUsageDialog";
import { localizeHostError, tr, type MessageKey } from "../i18n";
import {
  answerPermission,
  answerPermissionBatch,
  answeringPermission,
  permissionsForSession,
  type PermissionRequestView,
} from "../permissionStore";
import type { PromptAnswer } from "../attentionStore";
import { fleetDeviceById, fleetDevices, fleetSessionRow, fleetWorkspaceByKey } from "../fleetStore";
import { pendingAuxOpenTargetInfo, splitPanesHaveDifferentWorkspaces } from "../auxScope";
import type { FleetPrompt } from "../fleetTypes";
import { activeConversationId } from "../superagentStore";
import { AskUser } from "../ui/AskUser";
import { QuestionOutcomeCard } from "../ui/QuestionOutcomeCard";
import { PromptAttention, ReviewNotesBar, type AttentionDevice } from "../ui/attention";
import { DeviceBadge, deviceException, stateColor } from "../ui/fleet";
import {
  loadQuestionMailbox,
  pauseQuestionCountdown,
  type QuestionPrompt,
  questionPromptKey,
  questionsForSession,
  submitQuestion,
  updateQuestionDraft,
} from "../userQuestionStore";
import {
  clearQueuedForSession,
  hostQueueReorderSupportedFor,
  loadQueueForSession,
  moveQueued,
  queueFallbackReasonFor,
  queueForSession,
  queueNoticeFor,
  removeQueued,
  sendQueuedNow,
  takeQueuedEntry,
  type QueueSessionTarget,
} from "../queueStore";
import {
  CONTEXT_LENGTH_PRESETS,
  DEFAULT_SESSION_CONTEXT_TOKENS,
  activeModelId,
  activeModelLabel,
  catalogModelText,
  activeReasoningId,
  activeReasoningLabel,
  chatModels,
  chooseContextLength,
  chooseModel,
  chooseReasoning,
  contextLengthForSession,
  contextOverrideForModelPick,
  defaultReasoningPresetFor,
  ensureModelsLoaded,
  ensureReasoningChoicesForModel,
  explicitContextLengthForSession,
  fleetChoiceOf,
  fleetModelGroups,
  fleetModelText,
  formatContextLengthLabel,
  isAutomaticReasoning,
  isCustomContextLength,
  isReasoningLoadingForModel,
  modelChangePending,
  modelContextForSession,
  modelIdForSession,
  modelTextForSession,
  parseContextLengthInput,
  reasoningChoicesForModel,
  reasoningEffort,
  reasoningIdForSession,
  reasoningLabelForSession,
  reasoningPresetLabel,
  refreshFleetModels,
  type FleetModelsDevice,
  type ReasoningChoice,
  type SessionModelTarget,
  ensureReasoningLoaded,
  modelPickerOpen,
} from "../modelStore";
import { remoteWorkspaceAliasOf } from "../sshRemoteStore";
import { steeringBubblesFor } from "../steeringBubbles";
import { ensureSendPolicy, midTurnSendPolicy } from "../sendPolicyStore";
import { runAfterInitialHydration } from "../startupScheduler";
import {
  type AgentChoice,
  type AgentModeTarget,
  acpClientIdOf,
  agentCatalogForTarget,
  agentCatalogNotice,
  agentChoices,
  agentIdsMatch,
  agentDescription,
  agentLabel,
  agentPickerHidden,
  agentNotice,
  agentPickerOpen,
  chooseAgentMode,
  ensureAgentModes,
  isAssistantSessionContext,
  isAcpAgentType,
  isSessionAgentLocked,
  loadAgentModesForTarget,
  partitionAgentChoices,
  reloadAgentModes,
  reloadAgentModesForTarget,
  secondaryAgentCatalogNotice,
  secondaryAgentChoices,
} from "../agentModeStore";
import {
  composerAgentType,
  previewAcpHandoff,
  acpCommandsForSession,
  acpExtraConfigOptions,
  acpModelLabelForSession,
  acpOptionsForSession,
  acpResumeErrorForSession,
  acpOptionMutation,
  connectAcpSessionOptions,
  observeAcpSessionOptions,
  selectAcpSessionModel,
  subscribeAcpSessionEvents,
  syncActiveAcpSessionOptions,
  updateAcpSessionConfig,
} from "../acpSessionStore";
import type { AcpAvailableCommand } from "../api";
import { ensureQuickActions, quickActions } from "../quickActionStore";
import {
  clearPromptSuggestion,
  ensurePromptSuggestionSettingLoaded,
  isCompletedTurnStatus,
  promptSuggestionForSession,
} from "../promptSuggestionStore";
import {
  attachCurrentMentionDir,
  browseMentionDir,
  browseMentionParent,
  closeMention,
  insertMention,
  createSlashCommandCatalog,
  mentionBrowseBreadcrumbs,
  mentionBrowseDir,
  mentionHits,
  mentionSelectedPath,
  mentionInline,
  mentionLoading,
  mentionNotice,
  mentionRetryable,
  mentionOpen,
  mentionOwnerCurrent,
  mentionOwnerRoot,
  mentionPane,
  mentionQuery,
  mentionResultSource,
  mentionSearched,
  mentionSource,
  mentionTruncated,
  openMention,
  retryMentionCatalog,
  parseSlashCommand,
  runSlashCommand,
  selectMentionSource,
  setMentionQuery,
  slashCommandLabel,
  slashCommandsFor,
  slashSkillsFor,
  type SlashCommand,
  type SlashSkillItem,
  type MentionHit,
  type MentionOwner,
  type MentionSource,
  syncInlineMention,
} from "../mentionStore";
import { openSessionFileLink } from "../fileOpenAction";
import { handleSessionLink, sessionFileTarget, sessionLinkMenu, showSessionFileMenu, type SessionLinkContext } from "../ui/sessionFileLinks";
import {
  activeSession,
  activeSessionDevice,
  activeSessionId,
  activeSessionKey,
  activeWorkspace,
  activeWorkspaceKey,
  activeWorkspaceRoot,
  auxPaneOpen,
  auxPaneSide,
  auxPaneTab,
  canGoBack,
  canLoadEarlierTurnsNow,
  composerFocusRequest,
  goBackScene,
  navigateScene,
  openSessionList,
  showDevice,
  activeWorkspaceId,
  agentTypeOf,
  composerText,
  copySessionForPane,
  deviceContext,
  focusPane,
  focusedPane,
  forkActiveSession,
  hasEarlierTurns,
  isSessionArchived,
  isSubagentSession,
  loadEarlierTurns,
  loadingEarlierTurns,
  loadTurns,
  onSplitPaneTransfer,
  openInAuxPane,
  pendingTurnState,
  registerTranscriptAutoBackfillGuard,
  resumePrimaryAutoBackfill,
  runningTurnId,
  runningTurns,
  secondarySessionDevice,
  secondarySessionId,
  secondarySessionKey,
  secondaryWorkspaceId,
  selectSession,
  refreshSessionsSilently,
  selectWorkspace,
  sendNotice,
  sendTurn,
  type PendingTurnState,
  type SendTurnOptions,
  SESSION_SPLIT_DEFAULT_RATIO,
  SESSION_PANE_MIN_WIDTH,
  deviceIdOfKey,
  sessionIdOfKey,
  sessionKey,
  sessionSplitRatio,
  sessionSummaryOnDevice,
  sessionTurns,
  sessions,
  setSessionSplitRatio,
  splitPaneOpen,
  stopRunningTurn,
  toggleAuxPane,
  turnError,
  transcriptNotice,
  turnsLoading,
  workspaces,
} from "../state";
import {
  addSecondaryFileAttachment,
  addSecondarySessionReference,
  canLoadSecondaryEarlierTurnsNow,
  closeSplitPane,
  createSecondarySession,
  loadSecondaryEarlierTurns,
  loadSecondaryTurns,
  openSplitPane,
  registerSecondaryAutoBackfillGuard,
  removeSecondaryFileAttachment,
  removeSecondaryImageAttachment,
  removeSecondarySessionReference,
  resumeSecondaryAutoBackfill,
  secondaryComposerText,
  secondaryFileAttachments,
  secondaryHasEarlierTurns,
  secondaryImageAttachments,
  secondaryLoadingEarlierTurns,
  secondaryPendingTurnState,
  secondaryRunningTurnId,
  secondarySendNotice,
  secondarySessionSummary,
  secondarySessionReferences,
  secondarySessionTitle,
  secondaryTranscriptNotice,
  secondaryTurnError,
  secondaryTurns,
  secondaryTurnsLoading,
  secondaryWorkspaceName,
  secondaryWorkspaceRecord,
  secondaryWorkspaceRoot,
  selectSecondarySession,
  sendSecondaryTurn,
  stopSecondaryTurn,
  swapSplitPanes,
} from "../splitSessionStore";
import {
  compactLayout,
  componentAppearance,
  concentricRadius,
  controlHeight,
  elevationShadow,
  fontMono,
  inputFontSans,
  layout,
  palette,
  radii,
  space,
  lineBoxHeight,
  textLineHeight,
  textSize,
  textStyle,
  textTracking,
  tintedInk,
  selectedRowFontWeight,
  touchSlop,
  uiFontScale,
  uiFontWeight,
} from "../theme";
import { UiTheme } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { FlowDisclosureRow } from "../../../../design-system/packages/nsh-ui/src/conversation";
import { ComposerSurface } from "../../../../design-system/packages/nsh-ui/src/composer";
import { Button as SharedButton } from "../../../../design-system/packages/nsh-ui/src/controls";
import { ControlBackground } from "../../../../design-system/packages/nsh-ui/src/fieldSurface";
import { ConversationTitle, ConversationToolbar, flowMessageWidthLimit, MessageActionRow,
  TurnNotice, UserMessageSurface } from "../../../../design-system/packages/nsh-ui/src/conversation";
import { ConfirmDialog } from "../../../../design-system/packages/nsh-ui/src/feedback";
import { ChatComposerQueue, ChatComposerQueueItem } from "../../../../design-system/packages/nsh-ui/src/flowChat";
import { designTokens } from "../generated/designTokens";
import { searchOpen, searchRevealTurn } from "../globalSearchStore";
import { RemoteWorkspaceStatusBanner } from "../ui/RemoteWorkspaceStatusBanner";
import { agentModeIcon, Icon, type IconName } from "../ui/icons";
import { CHAT_COMPOSER_MAX_LINES, ChatComposer, chatComposerMetrics } from "../ui/ChatComposer";
import { nativeIOSPhone } from "../ui/phone/phoneTokens";
import { SessionReferenceChip } from "../ui/SessionReferenceChip";
import { PromptReferenceText } from "../ui/PromptReferenceText";
import { PromptReferenceEditor, type ComposerInputHandle, type ComposerPaste } from "../ui/PromptReferenceEditor";
import { skillPromptToken } from "../promptReferences";
import { filterModelPickerCatalog, findModelPickerMatches, modelPickerCatalog, modelPickerProviders,
  readModelPickerCatalog, type ModelPickerGroup } from "../ui/modelPickerCatalog";
import { composerReferenceDisplayText, mergeSessionReferences, sessionReferenceKey, type SessionReferenceCandidate,
  type SessionReferenceDraft } from "../sessionReferences";
import { openImageLightboxFromRef } from "../ui/ImageLightbox";
import { SubagentCardGrid } from "../ui/SubagentCard";
import { AssistantAvatar } from "../ui/studio";
import { boardOwnerForPane, requestedBoardReview, openSessionDiagram, openSessionReview, openSessionWhiteboard, chatBoardReview } from "../sessionWhiteboard";
import { documentWebViewsAvailable, MERMAID_MARKDOWN_EXTENSIONS, renderMarkdownDiagram } from "../ui/markdownEditor";
import { externalSessionSourceLabel } from "../externalSession";
import {
  STATIC_MARKDOWN_OPTIONS,
  STREAMING_MARKDOWN_OPTIONS,
  createDiffViewStyles,
  createMarkdownCodeActions,
  createMarkdownStyles,
  extractVisualizeDirectives,
  hasVisualizeDirective,
  inferCodeLanguage,
  stripVisualizeDirectives,
  type InlineFigureDirective,
} from "../ui/markdown";
import {
  ActiveFlowText,
  BrandSpinner,
  ElapsedDurationText,
  MOTION_DURATION,
  MOTION_LINEAR,
  MorphSlot,
  REDUCED_MOTION_FADE_MS,
  SlidingRowHighlight,
  createRowMetrics,
  SmoothDisclosure,
  enterMotion,
  inlineStateEnterMotion,
  isHeadlessMotionSync,
  liveBlockEnterMotion,
  motionDuration,
  motionReduced,
  paintTransition,
  popoverEnterMotion,
  popoverOrigin,
  popupMenuTransform,
  pressTransition,
  subtleCrossfadeMotion,
  tactileActiveStyle,
  desktopWheelLineHeight,
} from "../ui/motion";
import {
  FloatingNotice,
  DropdownMenu,
  ListRowContent,
  ModalDialog,
  listRowHoverBg,
  listRowTitleLineHeight,
  popoverWidth,
  pushToast,
  ToastHost,
  registerEscapeDismiss,
  type DropdownMenuItem,
} from "../ui/overlays";
import {
  appendTranscriptQuote, TranscriptSelectionContext, TranscriptSelectionToolbar,
  useTranscriptSelection, useTranscriptSelectionSource,
} from "../ui/TranscriptSelectionToolbar";
import { InlineFigureCard } from "../ui/InlineFigureCard";
import { publishedFigure, publishedFigureReaderKey, readPublishedFigureSource } from "../toolDetailStore";
import {
  acceptSideQuestionClose,
  addSideQuestionFileAttachment,
  addSideQuestionImageAttachment,
  addSideQuestionSessionReference,
  askSideQuestion,
  cancelSideQuestion,
  dismissSideQuestionClose,
  openSideQuestion,
  removeSideQuestionFileAttachment,
  removeSideQuestionImageAttachment,
  removeSideQuestionSessionReference,
  requestSideQuestionClose,
  saveSideQuestionAsSession,
  setSideQuestionContextLength,
  sideQuestion,
  sideQuestionChildId,
  sideQuestionCloseRequest,
  sideQuestionClosing,
  sideQuestionContextLengthOverride,
  sideQuestionDraft,
  sideQuestionFileAttachments,
  sideQuestionHistory,
  sideQuestionImageAttachments,
  sideQuestionModelOverride,
  sideQuestionPermissionOverride,
  sideQuestionReasoningOverride,
  sideQuestionSessionReferences,
  sideQuestionStopError,
  sideQuestionStopping,
  sideQuestionTarget,
  sideQuestionUnsupported,
  type SideQuestion,
  type SideQuestionTarget,
} from "../btwStore";
import { AcpHandoffPreview } from "../ui/AcpHandoffPreview";
import { ChoiceCheckbox } from "../ui/ChoiceIndicator";
import { deleteSessionTarget, renameSessionTarget, sessionMenuItems, setSessionArchived, type SessionActionTarget } from "../ui/sessionActions";
import { ReviewLauncherDialog } from "../ui/ReviewLauncher";
import { ReviewProgress } from "../ui/ReviewProgress";
import { computerWindowLabel } from "../computerUsePresentation";
import { ComputerUsePreview } from "../ui/ComputerUsePreview";
import { normalizeToolName, toolInputRecord } from "../toolPresentation";
import { ReviewQueue } from "../ui/ReviewQueue";
import { reviewRecoveryPresentation } from "../reviewRecovery";
import { openDeviceSettings } from "../settingsNav";
import { SessionReviewRecords } from "../ui/SessionReviewRecords";
import {
  TurnChangesDiffModal,
  TurnFileChangesCard,
  type TurnChangesReviewState,
} from "../ui/TurnFileChanges";
import { GenUIToolItem } from "../genui/GenUIView";
import { isGenUICall } from "../genui/genuiSource";
import { NativeUiToolItem } from "../nativeui/NativeUiCard";
import { isNativeUiCall } from "../nativeui/nativeCardHost";
import { FigureFrame } from "../visualize/FigureFrame";
import { regenerateFigure } from "../visualize/LegacyFigure";
import { defaultRendererCapabilities, resolveFigureRenderer } from "../visualize/figureSpec";
import { figureSourceLooksComplete, streamingFigureSourceOf, type StreamingFigureSource } from "../visualize/streamingSource";
import type { FigureSession } from "../ui/figureSessionBinding";
import {
  isReviewCommand,
  launchReviewFromCommand,
  openReviewLauncher,
  reviewNotesFor,
  sendReviewNotes,
  sendingReviewNotes,
  type ReviewTarget,
} from "../reviewStore";
import { superAgentUi } from "../productGates"; // wave23-E
// wave22-p5 session parity: goal, side questions, background commands, MCP prompts and apps.
import type { BackgroundCommandsTarget } from "../backgroundCommandsStore";
import {
  BackgroundCommandsButton,
  chooseMcpPrompt,
  GoalStrip,
  goalAvailable,
  runExtrasCommand,
  SessionExtrasDialogs,
  sideQuestionOpen,
  useSessionExtras,
  watchPaneBackgroundCommands,
} from "../ui/sessionExtras";
import {
  Badge,
  resolveTooltip,
  Button,
  IconButton,
  IconCircleButton,
  InlineBanner,
  InputBox,
  SearchField,
  SplitHandle,
  StatusDot,
  TooltipBubble,
  focusRingStyle as baseFocusRingStyle,
  splitDragging,
} from "../ui/primitives";

type SessionPaneId = "primary" | "secondary" | "btw";

interface SessionPaneIds {
  paneTestID: string;
  controlsTestID?: string;
  accessibilityLabel?: string;
  headerTestID: string;
  titleTestID: string;
  focusLabel: string;
  breadcrumbDeviceTestID?: string;
  breadcrumbWorkspaceLabel?: string;
  deviationLabel: string;
  threadActionsTrigger: string;
  swapPanesLabel: string;
  renameInputLabel: string;
  searchToggleLabel: string;
  searchInputLabel: string;
  searchPrevLabel: string;
  searchNextLabel: string;
  searchCloseLabel: string;
  copyTranscriptLabel: string;
  reviewLaunchLabel: string;
  deleteMenuItemId: string;
  deleteTriggerLabel: string;
  deleteCancelLabel: string;
  deleteConfirmLabel: string;
  paneCloseLabel?: string;
  stageTestID: string;
  railLabel: string;
  railTickPrefix: string;
  latestLabel?: string;
  loadEarlierLabel: string;
  noticeLabel?: string;
  sendNoticeLabel?: string;
  welcomeTestID?: string;
  greetingTestID?: string;
  offlineNoticeLabel: string;
  goalPrefix: string;
  queuedPanelLabel: string;
  queuedToggleLabel: string;
  queuedClearLabel: string;
  queuedLeadingIconTestID: string;
  queuedItemIndexPrefix: string;
  queuedReferencePrefix: string;
  queueHostNoticeLabel: string;
  composerInputLabel: string;
  composerPromptRefPrefix?: string;
  composerSendLabel: string;
  composerStopLabel: string;
  composerPlusLabel: string;
  composerAgentLabel: string;
  composerModelLabel: string;
  composerReasoningLabel: string;
  composerPermissionLabel: string;
  composerPermissionWarningLabel: string;
  composerContextLabel: string;
  attachmentIdPrefix: string;
  plusWhiteboardLabel: string;
  plusAttachFileLabel: string;
  plusAttachImageLabel: string;
  plusReferenceLabel: string;
  plusAcpLabel: string;
  plusActionsLabel: string;
  plusNewSessionLabel: string;
  acceptSuggestionLabel: string;
  acpSteerTestID: string;
}

const PRIMARY_PANE_IDS: SessionPaneIds = {
  paneTestID: "primary-session-pane",
  controlsTestID: "primary-session-controls",
  headerTestID: "session-header",
  titleTestID: "session-title",
  focusLabel: "primary-pane-focus",
  breadcrumbDeviceTestID: "session-breadcrumb-device",
  breadcrumbWorkspaceLabel: "session-breadcrumb-workspace",
  deviationLabel: "session-permission-deviation",
  threadActionsTrigger: "thread-actions-trigger",
  swapPanesLabel: "primary-swap-panes",
  renameInputLabel: "session-rename",
  searchToggleLabel: "transcript-search-toggle",
  searchInputLabel: "transcript-search-input",
  searchPrevLabel: "search-prev",
  searchNextLabel: "search-next",
  searchCloseLabel: "close-transcript-search",
  copyTranscriptLabel: "copy-transcript",
  reviewLaunchLabel: "review-launch-open",
  deleteMenuItemId: "session-delete",
  deleteTriggerLabel: "session-delete-trigger",
  deleteCancelLabel: "session-delete-cancel",
  deleteConfirmLabel: "session-delete-confirm",
  paneCloseLabel: "session-pane-close-0",
  stageTestID: "primary-transcript-stage",
  railLabel: "turn-jump-rail",
  railTickPrefix: "turn-jump-",
  loadEarlierLabel: "load-earlier-turns",
  noticeLabel: "transcript-host-update",
  sendNoticeLabel: "send-host-update",
  offlineNoticeLabel: "session-offline-notice",
  goalPrefix: "",
  queuedPanelLabel: "queued-panel",
  queuedToggleLabel: "queued-panel-toggle",
  queuedClearLabel: "queued-panel-clear",
  queuedLeadingIconTestID: "queued-panel-leading-icon",
  queuedItemIndexPrefix: "queued-item-index-",
  queuedReferencePrefix: "queued-prompt-reference",
  queueHostNoticeLabel: "queue-host-update",
  composerInputLabel: "composer",
  composerSendLabel: "Send",
  composerStopLabel: "Stop",
  composerPlusLabel: "composer-plus",
  composerAgentLabel: "agent-picker",
  composerModelLabel: "bot-capsule-trigger",
  composerReasoningLabel: "reasoning-picker",
  composerPermissionLabel: "permission-mode-pill",
  composerPermissionWarningLabel: "permission-mode-warning",
  composerContextLabel: "context-usage",
  attachmentIdPrefix: "",
  plusWhiteboardLabel: "composer-open-whiteboard",
  plusAttachFileLabel: "attach-file",
  plusAttachImageLabel: "attach-image-file",
  plusReferenceLabel: "Reference",
  plusAcpLabel: "composer-acp",
  plusActionsLabel: "Actions",
  plusNewSessionLabel: "composer-plus-new-session",
  acceptSuggestionLabel: "accept-prompt-suggestion",
  acpSteerTestID: "acp-steer",
};

const SECONDARY_PANE_IDS: SessionPaneIds = {
  paneTestID: "secondary-session-pane",
  headerTestID: "secondary-session-header",
  titleTestID: "secondary-session-title",
  focusLabel: "secondary-pane-focus",
  deviationLabel: "secondary-session-permission-deviation",
  threadActionsTrigger: "secondary-thread-actions-trigger",
  swapPanesLabel: "secondary-swap-panes",
  renameInputLabel: "secondary-session-rename",
  searchToggleLabel: "secondary-transcript-search-toggle",
  searchInputLabel: "secondary-transcript-search-input",
  searchPrevLabel: "secondary-search-prev",
  searchNextLabel: "secondary-search-next",
  searchCloseLabel: "secondary-close-transcript-search",
  copyTranscriptLabel: "secondary-copy-transcript",
  reviewLaunchLabel: "secondary-review-launch-open",
  deleteMenuItemId: "secondary-session-delete",
  deleteTriggerLabel: "secondary-session-delete-trigger",
  deleteCancelLabel: "secondary-session-delete-cancel",
  deleteConfirmLabel: "secondary-session-delete-confirm",
  paneCloseLabel: "session-pane-close-1",
  stageTestID: "secondary-transcript-stage",
  railLabel: "secondary-turn-jump-rail",
  railTickPrefix: "secondary-turn-jump-",
  latestLabel: "secondary-jump-latest",
  loadEarlierLabel: "secondary-load-earlier",
  noticeLabel: "secondary-transcript-host-update",
  sendNoticeLabel: "secondary-send-host-update",
  welcomeTestID: "secondary-session-welcome",
  greetingTestID: "secondary-assistant-welcome-greeting",
  offlineNoticeLabel: "secondary-session-offline-notice",
  goalPrefix: "secondary-",
  queuedPanelLabel: "secondary-queued-panel",
  queuedToggleLabel: "secondary-queued-panel-toggle",
  queuedClearLabel: "secondary-queued-panel-clear",
  queuedLeadingIconTestID: "secondary-queued-panel-leading-icon",
  queuedItemIndexPrefix: "secondary-queued-item-index-",
  queuedReferencePrefix: "secondary-queued-prompt-reference",
  queueHostNoticeLabel: "secondary-queue-host-update",
  composerInputLabel: "secondary-composer",
  composerPromptRefPrefix: "secondary-composer-prompt-reference",
  composerSendLabel: "secondary-send-turn",
  composerStopLabel: "secondary-stop-turn",
  composerPlusLabel: "secondary-composer-plus",
  composerAgentLabel: "secondary-agent-picker",
  composerModelLabel: "secondary-bot-capsule-trigger",
  composerReasoningLabel: "secondary-reasoning-picker",
  composerPermissionLabel: "secondary-permission-mode-pill",
  composerPermissionWarningLabel: "secondary-permission-mode-warning",
  composerContextLabel: "secondary-context-usage",
  attachmentIdPrefix: "secondary-",
  plusWhiteboardLabel: "secondary-composer-open-whiteboard",
  plusAttachFileLabel: "secondary-attach-file",
  plusAttachImageLabel: "secondary-attach-image-file",
  plusReferenceLabel: "secondary-reference",
  plusAcpLabel: "secondary-composer-acp",
  plusActionsLabel: "secondary-actions",
  plusNewSessionLabel: "secondary-composer-plus-new-session",
  acceptSuggestionLabel: "secondary-accept-prompt-suggestion",
  acpSteerTestID: "secondary-acp-steer",
};

const BTW_PANE_IDS: SessionPaneIds = {
  paneTestID: "side-question-pane",
  accessibilityLabel: "side-question-sheet",
  headerTestID: "side-question-header",
  titleTestID: "side-question-title",
  focusLabel: "btw-pane-focus",
  deviationLabel: "btw-session-permission-deviation",
  threadActionsTrigger: "btw-thread-actions-trigger",
  swapPanesLabel: "btw-swap-panes",
  renameInputLabel: "btw-session-rename",
  searchToggleLabel: "btw-transcript-search-toggle",
  searchInputLabel: "btw-transcript-search-input",
  searchPrevLabel: "btw-search-prev",
  searchNextLabel: "btw-search-next",
  searchCloseLabel: "btw-close-transcript-search",
  copyTranscriptLabel: "btw-copy-transcript",
  reviewLaunchLabel: "btw-review-launch-open",
  deleteMenuItemId: "btw-session-delete",
  deleteTriggerLabel: "btw-session-delete-trigger",
  deleteCancelLabel: "btw-session-delete-cancel",
  deleteConfirmLabel: "btw-session-delete-confirm",
  stageTestID: "btw-transcript-stage",
  railLabel: "btw-turn-jump-rail",
  railTickPrefix: "btw-turn-jump-",
  latestLabel: "btw-jump-latest",
  loadEarlierLabel: "btw-load-earlier",
  offlineNoticeLabel: "btw-session-offline-notice",
  goalPrefix: "btw-",
  queuedPanelLabel: "btw-queued-panel",
  queuedToggleLabel: "btw-queued-panel-toggle",
  queuedClearLabel: "btw-queued-panel-clear",
  queuedLeadingIconTestID: "btw-queued-panel-leading-icon",
  queuedItemIndexPrefix: "btw-queued-item-index-",
  queuedReferencePrefix: "btw-queued-prompt-reference",
  queueHostNoticeLabel: "btw-queue-host-update",
  composerInputLabel: "side-question-input",
  composerSendLabel: "side-question-ask",
  composerStopLabel: "side-question-stop",
  composerPlusLabel: "btw-composer-plus",
  composerAgentLabel: "btw-agent-picker",
  composerModelLabel: "btw-bot-capsule-trigger",
  composerReasoningLabel: "btw-reasoning-picker",
  composerPermissionLabel: "btw-permission-mode-pill",
  composerPermissionWarningLabel: "btw-permission-mode-warning",
  composerContextLabel: "btw-context-usage",
  attachmentIdPrefix: "btw-",
  plusWhiteboardLabel: "btw-composer-open-whiteboard",
  plusAttachFileLabel: "btw-attach-file",
  plusAttachImageLabel: "btw-attach-image-file",
  plusReferenceLabel: "btw-reference",
  plusAcpLabel: "btw-composer-acp",
  plusActionsLabel: "btw-actions",
  plusNewSessionLabel: "btw-composer-plus-new-thread",
  acceptSuggestionLabel: "btw-accept-prompt-suggestion",
  acpSteerTestID: "btw-acp-steer",
};

interface PaneTranscriptSearchSnapshot {
  open: boolean;
  query: string;
  applied: string;
  matchIndex: number;
}

interface PaneTranscriptSearch {
  open: Signal<boolean>;
  query: Signal<string>;
  applied: Signal<string>;
  matchIndex: Signal<number>;
  matchCount: () => number;
  activeMatch: () => ReturnType<typeof transcriptMatchAt>;
  rowKey: (rowKey: string) => string;
  inputRef: Signal<InputRef | null>;
  openSearch: () => void;
  closeSearch: () => void;
  toggleSearch: () => void;
  setQuery: (value: string) => void;
  stepMatch: (direction: -1 | 1) => void;
  snapshot: () => PaneTranscriptSearchSnapshot;
  restore: (snap: PaneTranscriptSearchSnapshot) => void;
  dispose: () => void;
}

interface PaneTransferSnapshot {
  scroll: TranscriptScrollSnapshot;
  activeRailKey: string;
  queueCollapsed: boolean;
  search: PaneTranscriptSearchSnapshot;
}

interface SessionPaneRuntime {
  id: SessionPaneId;
  paneIndex: 0 | 1;
  model: SessionPaneModel;
  inputRef: () => ComposerInputHandle | undefined;
  setInputRef: (ref: ComposerInputHandle | undefined) => void;
  focusInput: () => void;
  cardAnchor: Signal<ViewRef | null>;
  modelAnchor: Signal<ViewRef | null>;
  plusAnchor: Signal<ViewRef | null>;
  plusOpen: Signal<boolean>;
  caretBounds: Signal<Bounds | null>;
  focused: Signal<boolean>;
  fileDragActive: Signal<boolean>;
  queueCollapsed: Signal<boolean>;
  threadMenuOpen: Signal<boolean>;
  threadMenuAnchor: Signal<ViewRef | null>;
  renaming: Signal<boolean>;
  renameValue: Signal<string>;
  copiedTranscript: Signal<boolean>;
  hoveredTurnKey: Signal<string>;
  activeRailKey: Signal<string>;
  scroll: TranscriptScrollController;
  listRef: () => ListRef | undefined;
  setListRef: (ref: ListRef | undefined) => void;
  search: PaneTranscriptSearch;
  slash: ComposerSlash;
  projection: PaneTranscriptProjection;
  jumpToEnd: (animated?: boolean) => void;
  jumpToTurn: (rowKey: string) => void;
  revealTurnId: (turnId: string) => boolean;
  transferSnapshot: () => PaneTransferSnapshot;
  restoreTransferSnapshot: (snap: PaneTransferSnapshot) => void;
  prepareTransferTarget: (nextSessionKey: string | null) => void;
  consumeTransferTarget: (nextSessionKey: string | null) => boolean;
  pendingTransferTarget: () => string | null;
  resetScroll: () => void;
}

/** Active mounted session panes keyed by slot id, so shared overlays and shortcuts address any pane uniformly. */
const paneRuntimes = new Map<SessionPaneId, SessionPaneRuntime>();

function paneRuntimeFor(id: SessionPaneId): SessionPaneRuntime | undefined {
  return paneRuntimes.get(id);
}

function focusedSessionPaneId(): SessionPaneId {
  if (focusedPane() === 1) {
    if (splitPaneOpen() && !compactLayout()) return "secondary";
    if (sideQuestionOpen()) return "btw";
  }
  return "primary";
}

function focusedPaneRuntime(): SessionPaneRuntime | undefined {
  return paneRuntimes.get(focusedSessionPaneId()) ?? paneRuntimes.get("primary");
}

const permissionModeTarget = signal<{
  sessionId: string;
  deviceId: string;
  workspaceId?: string | null;
  workspacePath?: string | null;
  turnId?: string | null;
  btw?: boolean;
} | null>(null);
const anyRightSplitOpen = computed(() => !compactLayout() && (splitPaneOpen() || sideQuestionOpen()));
const quickActionMenuOpen = signal(false);
const quickActionTarget = signal<SessionPaneRuntime | null>(null);
const turnChangesReview = signal<TurnChangesReviewState | null>(null);
const mentionSelectedIndex = signal(0);
const mentionHitIndex = computed(() => {
  const path = mentionSelectedPath();
  return path ? Math.max(0, mentionHits().findIndex(hit => hit.path === path)) : 0;
});

type AgentPickerTarget = {
  pane: 0 | 1 | "btw";
  paneId: SessionPaneId;
  sessionId: () => string | null;
  deviceId?: () => string;
  workspaceId?: () => string | null;
  workspacePath?: () => string | undefined;
  locked: () => boolean;
  hidden?: () => boolean;
};

const agentPickerAnchor = signal<ViewRef | null>(null);
const agentPickerTarget = signal<AgentPickerTarget | null>(null);
const modelPickerAnchor = signal<ViewRef | null>(null);
const quickActionsAnchor = signal<ViewRef | null>(null);

const mentionPlacement = signal<Placement>("top");
const quickActionsPlacement = signal<Placement>("top");
const agentPickerPlacement = signal<Placement>("top");
const modelPickerPlacement = signal<Placement>("top");
const permissionModePlacement = signal<Placement>("top");
const contextUsagePlacement = signal<Placement>("top");

const sessionsPaneWidth = signal(0);
const sessionOverlayWidth = signal(0);
const sessionsInteractiveWidth = computed(() => Math.max(0, sessionsPaneWidth() - sessionOverlayWidth()));
const sessionsCompact = computed(() => sessionsPaneWidth() > 0 && sessionsInteractiveWidth() < 600);
const sessionsPadX = computed(() =>
  compactLayout() ? space.md : sessionsCompact() || anyRightSplitOpen() ? space.lg : space.xxl,
);
function transcriptColumnWidth(cap: number) {
  const paneW = sessionsPaneWidth();
  if (paneW <= 0) return cap;
  return Math.max(240, Math.min(cap, Math.round(paneW - 2 * sessionsPadX())));
}
function paneColumnPadX(hasRail: boolean): number {
  const base = sessionsPadX();
  if (compactLayout() || !hasRail) return base;
  // Leave room between the resize handle and the jump rail only when the rail is visible.
  const { turnRailOffset, turnRailWidth } = designTokens.metrics.flowChat;
  return Math.max(base, turnRailOffset + turnRailWidth + space.sm);
}

const secondaryMentionOwner: MentionOwner = {
  pane: "secondary",
  key: secondarySessionKey,
  sessionId: secondarySessionId,
  deviceId: secondarySessionDevice,
  workspaceId: secondaryWorkspaceId,
  workspaceRoot: secondaryWorkspaceRoot,
  remoteWorkspace: () => isRemoteWorkspace(secondaryWorkspaceRecord()),
  draft: secondaryComposerText,
  setDraft: secondaryComposerText.set,
  addFile: file => addSecondaryFileAttachment({ ...file, id: `secondary-mention:${file.path}` }),
  addSession: addSecondarySessionReference,
};

function btwParentWorkspaceRecord(): WorkspaceRecord | null {
  const parent = currentSideQuestionParent();
  if (!parent) return null;
  if (parent.workspaceId) {
    const fleetWs = fleetWorkspaceByKey({ deviceId: parent.deviceId, workspaceId: parent.workspaceId });
    if (fleetWs) {
      return {
        id: fleetWs.workspaceId,
        name: fleetWs.name,
        rootPath: fleetWs.rootPath,
        workspaceKind: fleetWs.kind === "remote_ssh" ? "remote" : fleetWs.kind === "assistant" ? "assistant" : "normal",
      };
    }
    const localWs = workspaces().find(item => item.id === parent.workspaceId);
    if (localWs) return localWs;
  }
  return activeWorkspace();
}

const btwMentionOwner: MentionOwner = {
  pane: "btw",
  key: () => {
    if (!sideQuestionOpen()) return null;
    const parent = currentSideQuestionParent();
    const id = sideQuestionChildId() ?? parent?.sessionId;
    return id ? `${parent?.deviceId ?? ""}/${id}` : null;
  },
  sessionId: () => sideQuestionChildId() ?? currentSideQuestionParent()?.sessionId ?? null,
  deviceId: () => currentSideQuestionParent()?.deviceId ?? activeSessionDevice(),
  workspaceId: () => currentSideQuestionParent()?.workspaceId ?? activeWorkspaceId(),
  workspaceRoot: () => currentSideQuestionParent()?.workspacePath ?? activeWorkspaceRoot(),
  remoteWorkspace: () => isRemoteWorkspace(btwParentWorkspaceRecord()),
  draft: sideQuestionDraft,
  setDraft: sideQuestionDraft.set,
  addFile: file => addSideQuestionFileAttachment({ ...file, id: `btw-mention:${file.path}` }),
  addSession: addSideQuestionSessionReference,
};

const enabledQuickActions = computed(() => quickActions().filter(action => action.enabled));

/** The session's device when the index says it is offline (fleet only). */
function deviceOfflineInfo(deviceId: string): { name: string; asOfMs: number } | null {
  const device = fleetDeviceById(deviceId);
  return device && device.state === "offline" ? { name: device.name, asOfMs: device.asOfMs } : null;
}

/** "{device} is offline. Showing what was saved at {time}." (spec §4.12). */
function offlineNoticeTextFor(deviceId: string): string {
  const offline = deviceOfflineInfo(deviceId);
  return offline ? tr("session.offlineNotice", { device: offline.name, time: formatTime(offline.asOfMs) }) : "";
}

function focusRingStyle(offset = 2): ViewStyle {
  return offset === 2 ? baseFocusRingStyle() : { ...baseFocusRingStyle(), outlineOffset: offset };
}

/**
 * Anchored popover motion driven by `<PopupPresence>`'s bidirectional `0 -> 1 -> 0`
 * native progress node so opening and closing trace the exact same trigger-corner
 * path and stay 100% interruptible mid-flight. Registers Escape dismissal on the
 * shared LIFO stack while open.
 */
function usePopoverMotion(placement: () => Placement, align: Align, onClose?: () => void): { style: ViewStyle } {
  const open = usePopupOpen();
  const progress = usePopupProgress();
  if (onClose) effect(() => open() ? registerEscapeDismiss(onClose) : undefined);
  if (progress) {
    return {
      get style(): ViewStyle {
        const transform = popupMenuTransform(progress, placement());
        return transform ? { transform } : {};
      },
    };
  }
  return popoverEnterMotion(placement(), align, MOTION_DURATION.popover);
}

function closeMentionPopover(): void {
  closeMention();
  mentionPlacement.set("top");
}

function closePickers(except?: "model" | "agent" | "actions"): void {
  if (except !== "model") {
    modelPickerOpen.set(false);
    modelPickerPlacement.set("top");
    resetModelPickerTransientState();
  }
  if (except !== "agent") {
    agentPickerOpen.set(false);
    agentPickerTarget.set(null);
    agentPickerPlacement.set("top");
  }
  if (except !== "actions") {
    quickActionMenuOpen.set(false);
    quickActionTarget.set(null);
    quickActionsPlacement.set("top");
  }
  permissionModePickerOpen.set(false);
  permissionModePlacement.set("top");
  contextPopoverOpen.set(false);
  contextUsagePlacement.set("top");
  clearContextComposition();
  for (const rt of paneRuntimes.values()) rt.plusOpen.set(false);
}

const POPOVER_PILL_SURFACE_RADIUS = radii.xl + space.xs;

/** Shared surface of the anchored composer & thread menus: borderless opaque elevated sheet. */
function overlayPopoverStyle(maxWidth: number, pillSurface = false): ViewStyle {
  return {
    ...popoverWidth(maxWidth),
    borderRadius: pillSurface ? POPOVER_PILL_SURFACE_RADIUS : radii.xl,
    borderCurve: "continuous",
    borderWidth: 0,
    backgroundColor: palette().popoverBg,
    boxShadow: palette().shadowOverlay,
  };
}

/** Shared geometry for all anchored composer popovers, concentric with `menuSurfaceStyle()` (`16 - 8 = 8`). */
const POPOVER_MENU = designTokens.metrics.menu;
const POPOVER_PADDING = POPOVER_MENU.padding;
const POPOVER_ROW_RADIUS = POPOVER_MENU.itemRadius;
const POPOVER_ROW_GAP = POPOVER_MENU.rowGap;
const POPOVER_ROW_PADDING_X = POPOVER_MENU.itemPadding;
const POPOVER_ICON_SIZE = POPOVER_MENU.itemIconSize;

/**
 * Multi-line row of an anchored popover list (e.g. rows with subtitles): softly rounded rect.
 */
function popoverRowStyle(highlighted = false, disabled = false): ViewStyle {
  return {
    flexDirection: "row",
    alignItems: "center",
    minHeight: compactLayout() || sessionsCompact() ? layout.touchTarget : 34,
    paddingHorizontal: POPOVER_ROW_PADDING_X,
    paddingVertical: space.chip,
    borderRadius: POPOVER_ROW_RADIUS,
    borderCurve: "continuous",
    backgroundColor: highlighted ? listRowHoverBg() : "transparent",
    opacity: disabled ? 0.45 : 1,
    cursor: disabled ? "not-allowed" : "pointer",
    userSelect: "none",
    ...paintTransition(MOTION_DURATION.fast),
  };
}

/**
 * Single-line row of a ChatInput popover menu: pill capsule matching the composer toolbar.
 */
function popoverPillRowStyle(highlighted = false, disabled = false): ViewStyle {
  return {
    ...popoverRowStyle(highlighted, disabled),
    paddingHorizontal: space.md,
    borderRadius: radii.pill,
  };
}

function popoverRowHoverStyle(disabled = false): ViewStyle {
  return { backgroundColor: disabled ? "transparent" : listRowHoverBg() };
}

function popoverRowActiveStyle(): ViewStyle {
  return { backgroundColor: palette().buttonSecondaryHover };
}

/** The current value of a picker: a check on the title line. */
function PopoverCheck() {
  return <Icon name="check" size={13} color={palette().accent} />;
}

/** Pill keycap for keyboard cues inside ChatInput popovers (`↵`, `Tab`, `↑↓`, `Esc`). */
function PopoverKeycap(props: { label: string; elevated?: boolean }) {
  return (
    <View
      style={{
        minHeight: props.elevated ? 20 : 18,
        minWidth: props.elevated ? 22 : 20,
        paddingHorizontal: space.chip,
        borderRadius: radii.pill,
        borderCurve: "continuous",
        backgroundColor: props.elevated ? palette().panelRaised : palette().surfaceTertiary,
        boxShadow: props.elevated ? palette().shadowCard : undefined,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      <Text
        style={{
          color: props.elevated ? palette().textMuted : palette().textSecondary,
          fontSize: textSize(11),
          lineHeight: textLineHeight(11, 1.15),
          fontWeight: "400",
          fontFamily: fontMono(),
          letterSpacing: 0.15,
          numberOfLines: 1,
        }}
      >
        {props.label}
      </Text>
    </View>
  );
}

interface PopoverKeyHintItem {
  id: string;
  keyCap: string;
  label: string;
}

function parsePopoverKeyHints(text: string): PopoverKeyHintItem[] {
  return text
    .split("·")
    .map(part => part.trim())
    .filter(Boolean)
    .map((part, idx) => {
      const match = /^(\S+)\s+(.+)$/.exec(part);
      return match
        ? { id: `${idx}:${match[1]}`, keyCap: match[1]!, label: match[2]! }
        : { id: `${idx}:${part}`, keyCap: "", label: part };
    });
}

/** Structured pill-keycap hint strip at the foot of `/` and `@` composer popovers. */
function PopoverKeyHintBar(props: { text: string }) {
  const items = () => parsePopoverKeyHints(props.text);
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        columnGap: space.md,
        rowGap: space.xs,
        paddingHorizontal: space.sm,
        paddingTop: space.sm,
        borderTopWidth: 1,
        borderColor: palette().borderSubtle,
      }}
    >
      <Each of={items()} key={item => item.id}>
        {item => (
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
            <If when={Boolean(item().keyCap)}>
              <PopoverKeycap label={item().keyCap} />
            </If>
            <Text
              style={{
                color: palette().textElevatedMuted,
                fontSize: textSize(11),
                lineHeight: textLineHeight(11, 1.3),
                fontWeight: "400",
                numberOfLines: 1,
              }}
            >
              {item().label}
            </Text>
          </View>
        )}
      </Each>
    </View>
  );
}

/** Section header inside a popover: muted label with optional count and compact editorial styling. */
function PopoverSectionHeader(props: { label: string; count?: number; first?: boolean; compact?: boolean; testID?: string }) {
  const insetX = props.compact ? space.sm + 2 : space.sm;
  const labelSize = props.compact ? 11 : 12;
  return (
    <View
      testID={props.testID}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        paddingHorizontal: insetX,
        paddingTop: props.first === false ? space.sm : props.compact ? space.hair : space.xs,
        paddingBottom: props.compact ? space.hair + 1 : space.xs,
        pointerEvents: "none",
      }}
    >
      <Text
        style={{
          flex: 1,
          minWidth: 0,
          color: palette().textMuted,
          opacity: props.compact ? 0.78 : 1,
          fontSize: textSize(labelSize),
          fontWeight: uiFontWeight("500"),
          lineHeight: textLineHeight(labelSize, 1.3),
          letterSpacing: props.compact ? 0.2 : undefined,
          numberOfLines: 1,
          textOverflow: "ellipsis",
        }}
      >
        {props.label}
      </Text>
      <If when={props.count !== undefined}>
        <Text
          style={{
            flexShrink: 0,
            color: palette().textMuted,
            fontSize: textSize(labelSize),
            lineHeight: textLineHeight(labelSize, 1.3),
            fontVariant: ["tabular-nums"],
          }}
        >
          {String(props.count ?? "")}
        </Text>
      </If>
    </View>
  );
}

function isArchived(session: { status?: string; persistedStatus?: string }): boolean {
  return isSessionArchived(session as Parameters<typeof isSessionArchived>[0]);
}

function sessionTitle(session: { sessionName?: string; sessionId: string }): string {
  return session.sessionName || session.sessionId;
}

const SEARCH_SETTLE_MS = 120;

/**
 * The prose a transcript row shows, as find in conversation reads it: a user
 * message as its bubble draws it and a settled answer's Markdown. Tool cards,
 * folded steps and the streaming tail have none.
 */
function transcriptRowSearchText(row: TranscriptBlockRow): string {
  if (row.kind === "user") return extractUserMessageFileTags(row.referenceDraft?.text ?? row.text).text;
  if (row.kind === "text" && !row.live) {
    const text = row.text ?? "";
    return hasVisualizeDirective(text) ? stripVisualizeDirectives(text) : text;
  }
  return "";
}

/** Per-pane in-conversation search controller shared identically across every session pane. */
function createPaneTranscriptSearch(options: {
  blocks: () => TranscriptBlockProjection;
  scroll: TranscriptScrollController;
  getListRef: () => ListRef | undefined;
  focusComposer: () => void;
  canOpen: () => boolean;
}): PaneTranscriptSearch {
  const open = signal(false);
  const query = signal("");
  const applied = signal("");
  const matchIndex = signal(0);
  const inputRef = signal<InputRef | null>(null);
  let applyTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (applyTimer !== null) {
      clearTimeout(applyTimer);
      applyTimer = null;
    }
  };

  /** Avoid subscribing to transcript changes while the search is empty. */
  const searcher = computed(() => {
    const needle = searchNeedle(applied());
    return needle ? createTranscriptSearch(needle, transcriptRowSearchText) : null;
  });
  const matches = computed(() => searcher()?.(options.blocks().rows));
  const matchCount = computed(() => matches()?.length ?? 0);
  const activeMatch = computed(() => {
    const list = matches();
    return list ? transcriptMatchAt(list, Math.min(matchIndex(), list.length - 1)) : null;
  });

  const revealMatch = () => {
    const match = activeMatch();
    if (!match) return;
    const row = options.blocks().rows[match.rowIndex];
    // A hit past a clamped message or a cut long reply is shown, not left folded away.
    if (row?.kind === "user" && !untracked(userMessageExpandedSignal(row.partKey))) {
      userMessageExpandedSignal(row.partKey).set(true);
    } else if (row?.kind === "text" && row.itemKey) {
      fullReplySignal(row.itemKey).set(true);
    }
    options.scroll.detachForNavigation(200);
    options.getListRef()?.scrollToIndex({ index: match.rowIndex, viewPosition: 0, animated: false });
  };

  const applySearch = (direction: -1 | 1) => {
    clearTimer();
    applied.set(query());
    matchIndex.set(direction === 1 ? 0 : Math.max(0, matchCount() - 1));
    revealMatch();
  };

  const setQuery = (value: string) => {
    query.set(value);
    clearTimer();
    if (!value.trim()) {
      applied.set("");
      matchIndex.set(0);
      return;
    }
    // The first match is revealed once its query applies, never against the
    // matches of the text typed before.
    applyTimer = setTimeout(() => applySearch(1), SEARCH_SETTLE_MS);
  };

  const stepMatch = (direction: -1 | 1) => {
    // A quick Return (or Shift+Return) belongs to the new query, not the old list.
    if (applyTimer !== null) {
      applySearch(direction);
      return;
    }
    const total = matchCount();
    if (!total) return;
    matchIndex.set((Math.min(matchIndex(), total - 1) + direction + total) % total);
    revealMatch();
  };

  const openSearch = () => {
    if (!options.canOpen()) return;
    if (open()) {
      const input = inputRef();
      input?.focus();
      const len = query().length;
      if (len > 0) input?.setSelection(0, len);
      return;
    }
    open.set(true);
  };

  const closeSearch = () => {
    open.set(false);
    setQuery("");
    options.focusComposer();
  };

  const toggleSearch = () => {
    if (open()) {
      open.set(false);
      setQuery("");
    } else if (options.canOpen()) {
      open.set(true);
    }
  };

  /** Only mounted cells ask for a key. Non-matching rows need no subscription to navigation. */
  const rowKey = (key: string): string => {
    const list = matches();
    if (!list?.rowKeys.has(key)) return "";
    const active = activeMatch();
    return formatSearchKey({ needle: list.needle, active: active?.rowKey === key ? active.ordinal : -1 });
  };

  const snapshot = (): PaneTranscriptSearchSnapshot => ({
    open: untracked(open),
    query: untracked(query),
    applied: untracked(applied),
    matchIndex: untracked(matchIndex),
  });

  const restore = (snap: PaneTranscriptSearchSnapshot) => {
    clearTimer();
    batch(() => {
      open.set(snap.open);
      query.set(snap.query);
      applied.set(snap.applied);
      matchIndex.set(snap.matchIndex);
    });
  };

  return {
    open,
    query,
    applied,
    matchIndex,
    matchCount,
    activeMatch,
    rowKey,
    inputRef,
    openSearch,
    closeSearch,
    toggleSearch,
    setQuery,
    stepMatch,
    snapshot,
    restore,
    dispose: clearTimer,
  };
}

function TranscriptSearchBar(props: { search: PaneTranscriptSearch; ids: SessionPaneIds }) {
  const contentWidth = SessionColumnWidth();
  const search = props.search;
  const focused = signal(false);
  const composing = signal(false);
  cleanup(() => {
    focused.set(false);
    composing.set(false);
    search.inputRef.set(null);
  });
  cleanup(registerEscapeDismiss(search.closeSearch));
  effect(() => {
    if (!focused() || composing()) return;
    try {
      return keymap.bind("shift+enter", () => search.stepMatch(-1), { when: "always", overFocused: true });
    } catch {
      return undefined;
    }
  });
  return (
    <View
      style={{
        paddingHorizontal: sessionsPadX(),
        paddingVertical: space.sm,
        borderBottomWidth: 1,
        borderColor: palette().borderSubtle,
        backgroundColor: palette().canvasSubtle,
      }}
    >
      <View
        style={{
          width: "100%",
          maxWidth: contentWidth(),
          alignSelf: "center",
          flexDirection: "row",
          alignItems: "center",
          gap: compactLayout() ? space.xs : space.sm,
        }}
      >
        <InputBox
          value={search.query()}
          placeholder={tr("sessions.findInConversation")}
          leadingIcon={compactLayout() ? undefined : "search"}
          size="sm"
          autoFocus={true}
          inputRef={node => search.inputRef.set(node ?? null)}
          accessibilityLabel={props.ids.searchInputLabel}
          style={{ flex: 1, minWidth: 0 }}
          onFocus={() => focused.set(true)}
          onBlur={() => {
            focused.set(false);
            composing.set(false);
          }}
          onCompositionChange={active => composing.set(active)}
          onChange={search.setQuery}
          onKeyPress={event => {
            if (event.key === "Escape" && !composing()) search.closeSearch();
          }}
          onSubmit={() => {
            if (!composing()) search.stepMatch(1);
          }}
          trailing={
            // The adjacent position already includes the total. A second
            // counter can squeeze the editable field to zero on phones.
            search.applied().trim().length > 0 && (!compactLayout() || search.matchCount() === 0) ? (
              <Text
                style={{
                  flexShrink: 0,
                  color: search.matchCount() > 0 ? palette().accent : palette().textMuted,
                  fontSize: textSize(11),
                  lineHeight: textLineHeight(11, 1.25),
                  fontWeight: uiFontWeight("500"),
                  fontVariant: ["tabular-nums"],
                }}
              >
                {formatPlural(search.matchCount(), "format.matchOne", "format.matchOther")}
              </Text>
            ) : undefined
          }
        />
        <If when={search.matchCount() > 0}>
          <Text
            style={{
              flexShrink: 0,
              color: palette().textMuted,
              fontSize: textSize(11),
              lineHeight: textLineHeight(11, 1.25),
              fontVariant: ["tabular-nums"],
            }}
          >
            {`${Math.min(search.matchIndex(), search.matchCount() - 1) + 1}/${search.matchCount()}`}
          </Text>
        </If>
        <IconButton
          icon="chevron-up"
          size="sm"
          disabled={search.matchCount() === 0}
          accessibilityLabel={props.ids.searchPrevLabel}
          tooltip={tr("chat.searchPrevious")}
          style={compactLayout() ? { width: layout.touchTarget, height: layout.touchTarget } : undefined}
          onPress={() => search.stepMatch(-1)}
        />
        <IconButton
          icon="chevron-down"
          size="sm"
          disabled={search.matchCount() === 0}
          accessibilityLabel={props.ids.searchNextLabel}
          tooltip={tr("chat.searchNext")}
          style={compactLayout() ? { width: layout.touchTarget, height: layout.touchTarget } : undefined}
          onPress={() => search.stepMatch(1)}
        />
        <IconButton
          icon="close"
          size="sm"
          accessibilityLabel={props.ids.searchCloseLabel}
          tooltip={tr("sessions.closeSearch")}
          style={compactLayout() ? { width: layout.touchTarget, height: layout.touchTarget } : undefined}
          onPress={search.closeSearch}
        />
      </View>
    </View>
  );
}

/**
 * Whether scrolling from the viewport to row `target` stays among rows the list
 * already holds. An animated scroll across rows that were never laid out makes
 * the list build cells for every frame of the flight, which leaves the viewport
 * blank until it lands; such a jump goes straight to its row instead.
 */
function isShortHop(target: number, firstViewable: number, viewableCount: number): boolean {
  if (firstViewable < 0 || viewableCount <= 0 || motionReduced()) return false;
  return Math.abs(target - firstViewable) <= Math.max(6, viewableCount);
}

async function copyTranscriptTurns(
  turns: ReadonlyArray<unknown>,
  copiedSignal: Signal<boolean>,
  timerRef: { current: ReturnType<typeof setTimeout> | null },
): Promise<void> {
  const lines: string[] = [];
  for (const turn of turns) {
    for (const part of turnParts(turn)) {
      if (part.role === "thinking") continue;
      const prefix = part.role === "user" ? tr("common.user") : tr("sessions.assistantRole");
      lines.push(`${prefix}:\n${part.text}`);
    }
  }
  const text = lines.join("\n\n").trim();
  if (!text) return;
  await Clipboard.writeText(text);
  copiedSignal.set(true);
  pushToast(tr("sessions.transcriptCopied"), "success");
  if (timerRef.current) clearTimeout(timerRef.current);
  timerRef.current = setTimeout(() => {
    timerRef.current = null;
    copiedSignal.set(false);
  }, 1600);
}

function insertIntoDraft(target: ComposerDraftTarget, insert: (text: string) => void, text: string): void {
  if (target.isVisible()) insert(text);
  else target.update(draft => ({ ...draft, text: draft.text + text }));
}

function appendDroppedText(existing: string, text: string): string {
  const needsLead = existing.length > 0 && !/\s$/.test(existing);
  return existing + (needsLead ? " " : "") + text;
}

function insertDroppedText(
  input: ComposerInputHandle | undefined,
  read: () => string,
  write: (next: string) => void,
  text: string,
): void {
  if (input) {
    const sel = input.selection();
    const current = read();
    const prefix = sel && sel.start > 0 && !/\s$/.test(current.slice(0, sel.start)) ? " " : "";
    const suffix = sel && sel.end < current.length && !/^\s/.test(current.slice(sel.end)) ? " " : "";
    input.insertText(prefix + text + suffix);
    return;
  }
  write(appendDroppedText(read(), text));
}

/** The device a session runs on, as a badge (fleet only; a single-device backend draws none). */
function sessionAttentionDevice(deviceId: string): AttentionDevice | null {
  const device = fleetDeviceById(deviceId);
  if (!device) return null;
  return {
    name: device.name,
    kind: device.hostKind,
    exception: deviceException(device.state),
    onPress: () => showDevice(device.deviceId),
  };
}

interface SessionOrigin {
  conversationId: string;
  title: string;
}

/** "Started by OpenBitFun": only when the backend says the session's origin is the superagent. */
function sessionOriginFor(sessionId: string | null, deviceId: string): SessionOrigin | null {
  // wave23-E: no "Started by Super Agent" link while the Super Agent UI is gated off.
  if (!superAgentUi() || !sessionId) return null;
  const row = fleetSessionRow(deviceId, sessionId);
  if (row?.origin !== "superagent") return null;
  const ref = (row as unknown as { jobRef?: { conversationId?: unknown; conversationTitle?: unknown } }).jobRef;
  return {
    conversationId: typeof ref?.conversationId === "string" ? ref.conversationId : "",
    title: typeof ref?.conversationTitle === "string" ? ref.conversationTitle : "",
  };
}

/** Source label for an imported history view, including fleet-only session rows. */
function sessionImportedSourceFor(sessionId: string | null, deviceId: string, summary: SessionSummary | null): string {
  const row = sessionId ? fleetSessionRow(deviceId, sessionId) : null;
  return summary?.importedSource ?? row?.importedSource ?? "";
}

function openOrigin(origin: SessionOrigin): void {
  if (origin.conversationId) activeConversationId.set(origin.conversationId);
  navigateScene("openbitfun");
}

/** The workspace a session belongs to: the device's index row, else the fallback workspace record. */
function sessionWorkspaceNameFor(
  sessionId: string | null,
  deviceId: string,
  fallbackWorkspace: WorkspaceRecord | null,
  fallbackName = "",
): string {
  const device = fleetDeviceById(deviceId);
  const workspace = sessionId ? device?.workspaces.find(item => item.sessions.some(session => session.sessionId === sessionId)) : undefined;
  const record = workspace ?? fallbackWorkspace;
  const name = record?.name || fallbackName;
  if (!name) return "";
  const alias = remoteWorkspaceAliasOf(record);
  return alias ? `${name} · ${alias}` : name;
}

/**
 * Whether the header breadcrumb should display the device badge for `deviceId`.
 * Remote peers and devices with exceptions always show. A healthy local client
 * device stays quiet in stacked/narrow panes unless dual split compares two
 * different devices side by side, and stays quiet in single-device setups.
 */
function shouldShowBreadcrumbDevice(deviceId: string, compact: boolean): boolean {
  const device = fleetDeviceById(deviceId);
  if (!device) return false;
  if (deviceException(device.state)) return true;
  if (!device.isClientDevice) return true;
  if (compact) {
    return splitPaneOpen() && activeSessionDevice() !== secondarySessionDevice();
  }
  return fleetDevices().length > 1;
}

/**
 * The permission mode, only when this session deviates from the device's
 * default (spec §4.5): 20 high, radius 6, `chip`, 12 `textSecondary`.
 * Shared across Primary and Split sessions.
 */
function DeviationChip(props: {
  deviceId?: () => string;
  sessionId?: () => string | null;
  accessibilityLabel?: string;
  compact?: () => boolean;
} = {}) {
  const mode = () => {
    const id = (props.sessionId ?? activeSessionId)();
    const device = props.deviceId?.();
    if (!permissionModeSupported(id, device) || followsDefaultMode(id, device)) return null;
    const current = effectivePermissionMode(id, device);
    return current === permissionMode() ? null : current;
  };
  return (
    <If when={mode()}>
      {current => (
        <View
          accessibilityLabel={props.accessibilityLabel ?? "session-permission-deviation"}
          style={{
            minHeight: props.compact?.() ? 15 : 20,
            justifyContent: "center",
            paddingHorizontal: props.compact?.() ? space.xs : space.chip,
            borderRadius: props.compact?.() ? radii.xs : radii.sm,
            borderCurve: "continuous",
            backgroundColor: palette().chip,
            flexShrink: 0,
          }}
        >
          <Text style={textStyle(props.compact?.() ? "micro" : "caption", { color: palette().textSecondary })}>
            {current() === "ask" ? tr("session.askFirst") : permissionModeLabel(current())}
          </Text>
        </View>
      )}
    </If>
  );
}

/** Device › workspace, each segment pressable (spec §3 Session header). Shared across Primary and Split. */
function SessionBreadcrumb(props: {
  device: () => AttentionDevice | null;
  deviceId: () => string;
  workspaceName: () => string;
  deviceTestID?: string;
  workspaceAccessibilityLabel?: string;
  compact?: () => boolean;
}) {
  const deviceFn = props.device;
  const deviceIdFn = props.deviceId;
  const workspaceFn = props.workspaceName;
  const isCompact = () => Boolean(props.compact?.());
  const visibleDevice = () => {
    const dev = deviceFn();
    if (!dev) return null;
    return shouldShowBreadcrumbDevice(deviceIdFn(), isCompact()) ? dev : null;
  };
  const workspaceTooltip = () => {
    const ws = workspaceFn();
    const dev = deviceFn();
    if (!ws) return undefined;
    return dev && !visibleDevice() ? `${dev.name} › ${ws}` : undefined;
  };
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: isCompact() ? space.hair : space.xs,
        minWidth: 0,
        flexShrink: isCompact() ? 1 : 2,
        maxWidth: isCompact() ? undefined : "46%",
      }}
    >
      <If when={visibleDevice()}>
        {device => (
          <DeviceBadge
            testID={props.deviceTestID}
            name={device().name}
            kind={device().kind}
            exception={device().exception}
            size={isCompact() ? "xs" : "sm"}
            onPress={device().onPress}
          />
        )}
      </If>
      <If when={!compactLayout() ? workspaceFn() : ""}>
        {name => (
          <>
            <If when={visibleDevice()}>
              <Icon name="chevron-right" size={isCompact() ? 10 : 12} color={palette().textMuted} />
            </If>
            <If when={!visibleDevice() && !isCompact()}>
              <Text style={textStyle("caption", { color: palette().textMuted })}>/</Text>
            </If>
            <View
              role="button"
              accessibilityLabel={props.workspaceAccessibilityLabel}
              tooltip={resolveTooltip(workspaceTooltip())}
              onPress={() => openSessionList()}
              style={{
                minWidth: 0,
                flexShrink: 1,
                borderRadius: radii.xs,
                paddingHorizontal: isCompact() ? 0 : space.hair,
                cursor: "pointer",
                userSelect: "none",
                ...pressTransition(MOTION_DURATION.fast),
              }}
              hoverStyle={{ backgroundColor: palette().panelHover }}
              activeStyle={tactileActiveStyle(0.98)}
              focusVisibleStyle={focusRingStyle()}
            >
              <Text
                style={{
                  ...textStyle(isCompact() ? "micro" : "label", {
                    color: isCompact() ? tintedInk(palette().textMuted, 0.85) : palette().textSecondary,
                  }),
                  fontWeight: uiFontWeight(isCompact() ? "400" : "500"),
                  ...(isCompact() ? { lineHeight: textLineHeight(11, 1.15) } : {}),
                  minWidth: 0,
                  numberOfLines: 1,
                  textOverflow: "ellipsis",
                }}
              >
                {name()}
              </Text>
            </View>
          </>
        )}
      </If>
    </View>
  );
}

/** Subtle vertical hairline separating pane-local actions from canvas layout toggles. */
function HeaderActionDivider() {
  return (
    <View
      focusable={false}
      style={{
        width: 1,
        height: 14,
        marginHorizontal: space.hair,
        backgroundColor: palette().borderSubtle,
        flexShrink: 0,
      }}
    />
  );
}

/** Right-edge canvas toggle that opens AuxPane bound to the currently focused session pane. */
function SessionToolsToggleButton() {
  const toolsLabel = () => tr(auxPaneOpen() ? "nav.closeAuxPane" : "nav.openAuxPane");
  const toolsTooltip = () => {
    if (auxPaneOpen()) return toolsLabel();
    const target = pendingAuxOpenTargetInfo();
    if (!target || !splitPanesHaveDifferentWorkspaces()) return toolsLabel();
    const scope = target.deviceName && target.isRemoteDevice
      ? `${target.deviceName} · ${target.workspaceName}`
      : target.workspaceName || target.sessionTitle;
    return scope ? `${toolsLabel()} · ${scope}` : toolsLabel();
  };
  return (
    <IconButton
      icon={`panel-${auxPaneSide()}`}
      size="xs"
      active={auxPaneOpen()}
      expanded={auxPaneOpen()}
      testID="session-tools-toggle"
      accessibilityLabel={toolsLabel()}
      tooltip={toolsTooltip()}
      onPress={() => toggleAuxPane()}
    />
  );
}

/**
 * Single unified desktop header bar shared by Primary, Secondary Split, and BTW panes.
 * Guarantees pixel-identical height (`layout.topBarHeight`), borders, and typography.
 * Adapts automatically to narrow/split widths via a compact 2-line stack within the same 44 px bar.
 */
function SessionHeaderBar(props: {
  paneToRight?: () => boolean;
  workbenchTabs?: boolean;
  leadingNavigation?: boolean;
  testID?: string;
  titleTestID?: string;
  title: () => string;
  subtitle?: () => string;
  focused?: () => boolean;
  inactive?: () => boolean;
  stacked?: () => boolean;
  bordered?: () => boolean;
  tall?: () => boolean;
  leadingIcon?: IconName;
  leadingIconColor?: () => string;
  breadcrumb?: (compact: () => boolean) => JSX.Element;
  deviation?: (compact: () => boolean) => JSX.Element;
  hasMeta?: () => boolean;
  focusAccessibilityLabel?: string | (() => string | undefined);
  onFocus?: () => void;
  actions?: JSX.Element;
  subline?: JSX.Element;
}) {
  const headerWidth = signal(0);
  const sceneInset = SceneCaptionInset();
  const atWindowTop = SceneAtWindowTop();
  const tabs = SceneWorkbenchTabs();
  const showTabs = () => props.workbenchTabs && !props.tall?.() && tabs?.visible();
  const sceneNavigation = SceneLeadingNavigation();
  const toolbarBottomPadding = SceneToolbarBottomPadding();
  const leading = () => props.leadingNavigation ? sceneNavigation() : null;
  const captionInset = () => props.paneToRight?.() ? 0 : sceneInset();
  const focusLabel = () =>
    typeof props.focusAccessibilityLabel === "function"
      ? props.focusAccessibilityLabel()
      : props.focusAccessibilityLabel;
  const focusActive = () => Boolean(props.onFocus) && (props.focusAccessibilityLabel === undefined || Boolean(focusLabel()));
  const showBreadcrumbInHeader = () =>
    !showTabs() || headerWidth() === 0 || headerWidth() - captionInset() >= Math.round(720 * uiFontScale());
  const hasSecondaryMeta = () =>
    props.hasMeta
      ? props.hasMeta()
      : Boolean((showBreadcrumbInHeader() && props.breadcrumb) || props.subtitle?.() || props.deviation);
  const isStacked = () =>
    !compactLayout() &&
    !props.tall?.() &&
    !showTabs() &&
    hasSecondaryMeta() &&
    (Boolean(props.stacked?.()) ||
      (headerWidth() > 0 && headerWidth() - captionInset() < Math.round(480 * uiFontScale())));
  const barHeight = () => {
    if (props.tall?.()) return 64;
    if (isStacked() && uiFontScale() > 1.18) return Math.max(layout.topBarHeight, Math.round(44 * uiFontScale()));
    return layout.topBarHeight;
  };
  const titleColor = () => (props.inactive?.() ? palette().textSecondary : palette().text);

  return (
    <View
      testID={props.testID}
      desktop={atWindowTop() ? { windowDrag: true } : undefined}
      onLayout={event => {
        const w = event.bounds.size.width;
        if (w > 0 && Math.abs(w - headerWidth()) > 1) headerWidth.set(w);
      }}
      style={{
        position: "relative",
        minHeight: barHeight(),
        paddingLeft: leading()?.inset() ?? (showTabs() ? space.xs : isStacked() ? space.md : sessionsPadX()),
        paddingRight: captionInset() > 0 ? captionInset() + space.sm : space.md,
        paddingBottom: toolbarBottomPadding(),
        justifyContent: "center",
        gap: space.hair,
        backgroundColor: palette().canvas,
        borderBottomWidth: layout.chromeBorderWidth,
        borderColor: props.bordered?.() ? palette().borderSubtle : "transparent",
        flexShrink: 0,
        ...paintTransition(MOTION_DURATION.fast),
      }}
    >
      <ConversationToolbar style={{ gap: space.sm, minHeight: isStacked() ? 0 : layout.topBarHeight - space.lg }}
        actions={<CaptionActionStrip inset={captionInset()} gap={space.hair}>{props.actions}</CaptionActionStrip>}
      >
        <If when={leading()}>{navigation => navigation().actions()}</If>
        <View
          role={focusActive() ? "button" : undefined}
          accessibilityLabel={focusLabel()}
          accessibilityState={focusActive() ? { selected: Boolean(props.focused?.()) } : undefined}
          onPress={focusActive() ? props.onFocus : undefined}
          style={{
            flex: 1,
            minWidth: 0,
            flexDirection: isStacked() ? "column" : "row",
            alignItems: isStacked() ? "stretch" : "center",
            justifyContent: isStacked() ? "center" : "flex-start",
            gap: isStacked() ? 1 : space.sm,
            overflow: captionInset() > 0 ? "hidden" : "visible",
            ...(focusActive() ? { cursor: "pointer", userSelect: "none" } : {}),
          }}
        >
          <If when={showTabs()} else={<View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.xs,
              minWidth: 0,
              flexShrink: isStacked() ? 0 : props.subtitle ? 0 : 1,
            }}
          >
            <If when={Boolean(props.title())}>
              <If when={Boolean(props.leadingIcon)}>
                <Icon
                  name={props.leadingIcon!}
                  size={isStacked() ? 12 : 14}
                  color={props.leadingIconColor ? props.leadingIconColor() : palette().accent}
                />
              </If>
              <MorphSlot morphKey={props.title} mode="rise" duration={170} style={{ minWidth: 0, flexShrink: 1 }}>
                <ConversationTitle
                  testID={props.titleTestID}
                  style={{
                    ...textStyle(isStacked() ? "caption" : "label", { color: titleColor() }),
                    fontWeight: uiFontWeight("500"),
                    ...(isStacked() ? { lineHeight: textLineHeight(12, 1.25) } : {}),
                    minWidth: 0,
                    numberOfLines: 1,
                    textOverflow: "ellipsis",
                    ...paintTransition(MOTION_DURATION.fast),
                  }}
                >
                  {props.title()}
                </ConversationTitle>
              </MorphSlot>
            </If>
          </View>}>
            {tabs?.render()}
          </If>
          <If
            when={isStacked()}
            else={
              <>
                <If when={props.subtitle?.() ?? ""}>
                  {sub => (
                    <Text
                      style={{
                        ...textStyle("caption", { color: palette().textMuted }),
                        flex: 1,
                        minWidth: 0,
                        numberOfLines: 1,
                        textOverflow: "ellipsis",
                      }}
                    >
                      {`· ${sub()}`}
                    </Text>
                  )}
                </If>
                <If when={showBreadcrumbInHeader()}>{props.breadcrumb?.(isStacked)}</If>
                {props.deviation?.(isStacked)}
              </>
            }
          >
            <View
              testID={props.testID ? `${props.testID}-meta` : undefined}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: space.xs,
                minWidth: 0,
              }}
            >
              <If when={props.subtitle?.() ?? ""}>
                {sub => (
                  <Text
                    style={{
                      ...textStyle("micro", { color: tintedInk(palette().textMuted, 0.85) }),
                      fontWeight: "400",
                      lineHeight: textLineHeight(11, 1.15),
                      flex: 1,
                      minWidth: 0,
                      numberOfLines: 1,
                      textOverflow: "ellipsis",
                    }}
                  >
                    {sub()}
                  </Text>
                )}
              </If>
              {props.breadcrumb?.(isStacked)}
              {props.deviation?.(isStacked)}
            </View>
          </If>
        </View>
      </ConversationToolbar>
      {props.subline}
    </View>
  );
}

// In landscape a full keyboard can leave less than 100 pt above it. Keep
// the editor mounted and switch its grid to a single row while space is short.
const typingHeight = computed(() => {
  if (!compactLayout() || keyboardFrame().height <= 0) return Infinity;
  const { width, height } = windowSize();
  return width > height ? height - safeArea().top - keyboardFrame().height : Infinity;
});
const shortTypingViewport = computed(() => typingHeight() < layout.phoneTopBarHeight + 4 * layout.touchTarget);
const typingOnly = computed(() => typingHeight() < 3 * layout.touchTarget);

/** Which block's "Copy" button just confirmed; key is the turn + block text. */
const copiedBlock = signal("");
const flowMetadata = designTokens.metrics.flowChat;
// Adjacent actions need separate hit boxes. Enlarging their slop alone makes the targets overlap.
const messageActionSize = () => compactLayout() ? layout.touchTarget : flowMetadata.metadataActionSize;

function CopyChip(props: { partKey: string; text: string }) {
  const copied = computed(() => copiedBlock() === props.partKey);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;
  cleanup(() => {
    if (copyTimer) {
      clearTimeout(copyTimer);
      copyTimer = null;
    }
  });
  const copy = () => {
    void Clipboard.writeText(props.text).then(() => {
      copiedBlock.set(props.partKey);
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copyTimer = null;
        if (copiedBlock() === props.partKey) copiedBlock.set("");
      }, 1500);
    });
  };
  return (
    <IconButton
      icon={copied() ? "check" : "copy"}
      boxSize={messageActionSize()}
      iconSize={flowMetadata.metadataIconSize}
      iconColor={copied() ? palette().success : palette().textMuted}
      accessibilityLabel={`copy-user-message-${props.partKey}`}
      tooltip={copied() ? tr("common.copied") : tr("common.copy")}
      onPress={copy}
    />
  );
}

/** User messages longer than this many lines start clamped behind "Show more". */
const USER_MESSAGE_CLAMP_LINES = 12;
const expandedUserMessageSignals = new Map<string, Signal<boolean>>();

function userMessageExpandedSignal(partKey: string): Signal<boolean> {
  let sig = expandedUserMessageSignals.get(partKey);
  if (!sig) {
    if (expandedUserMessageSignals.size >= 256) {
      const oldest = expandedUserMessageSignals.keys().next().value;
      if (oldest !== undefined) expandedUserMessageSignals.delete(oldest);
    }
    sig = signal(false);
    expandedUserMessageSignals.set(partKey, sig);
  }
  return sig;
}

function resetExpandedUserMessages(): void {
  for (const sig of expandedUserMessageSignals.values()) {
    if (untracked(sig)) sig.set(false);
  }
  expandedUserMessageSignals.clear();
}

let nextReusedAttachmentId = 0;

function mimeFromFilename(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  switch (ext) {
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "svg":
      return "image/svg+xml";
    case "bmp":
      return "image/bmp";
    default:
      return "image/png";
  }
}

/** Converts persisted or live `UserImage` items back to `ImageAttachment[]` for retry / edit-and-rerun. */
function userImagesToAttachments(images: ReadonlyArray<UserImage>): ImageAttachment[] {
  return images.flatMap((image, index) => {
    if (!image.dataUrl && !image.imagePath) return [];
    const dataMime = image.dataUrl?.match(/^data:([^;,]+)[;,]/i)?.[1];
    const mimeType = dataMime || mimeFromFilename(image.name || image.imagePath || "image.png");
    const base64Body = image.dataUrl?.split(",")[1] ?? "";
    const fileSize = base64Body ? Math.floor((base64Body.length * 3) / 4) : 0;
    return [
      {
        id: `reused-image-${index}-${++nextReusedAttachmentId}`,
        name: image.name || `image-${index + 1}.png`,
        mimeType,
        fileSize,
        ...(image.dataUrl ? { dataUrl: image.dataUrl } : {}),
        ...(image.imagePath ? { imagePath: image.imagePath } : {}),
      },
    ];
  });
}

function sessionFileOwner(pane?: 0 | 1, key?: string | null) {
  const secondary = pane === 1;
  if (secondary && sideQuestionOpen() && !secondarySessionId()) {
    const parent = currentSideQuestionParent();
    const sessionId = key
      ? sessionIdOfKey(key)
      : (sideQuestionChildId() ?? parent?.sessionId ?? null);
    const deviceId = parent?.deviceId ?? activeSessionDevice();
    const workspaceId = parent?.workspaceId ?? activeWorkspaceId();
    return { workspaceId, deviceId, sessionId, workspace: btwParentWorkspaceRecord() };
  }
  const sessionId = key
    ? sessionIdOfKey(key)
    : (secondary ? secondarySessionId() : activeSessionId());
  const deviceId = secondary ? secondarySessionDevice() : activeSessionDevice();
  const workspaceId = secondary
    ? (secondaryWorkspaceId() ?? activeWorkspaceId())
    : ((fleetActive() && sessionId && fleetSessionRow(deviceId, sessionId)?.workspaceId)
      || activeSession()?.workspaceId
      || activeWorkspaceId());
  const workspace = secondary ? secondaryWorkspaceRecord() : activeWorkspace();
  return { workspaceId, deviceId, sessionId, workspace };
}

function UserImageStrip(props: { images: UserImage[]; pane?: 0 | 1; sessionKey?: string | null }) {
  const previewOwner = () => sessionFileOwner(props.pane, props.sessionKey);
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 6 }}>
      <Each of={props.images} key={image => image.id}>
        {image => (
          <If
            when={attachmentPreviewSrc(image(), previewOwner())}
            else={
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.xs,
                  paddingHorizontal: space.sm,
                  paddingVertical: space.xs,
                  borderRadius: radii.sm,
                  borderWidth: 1,
                  borderColor: palette().borderSubtle,
                  backgroundColor: palette().surfaceTertiary,
                }}
              >
                <Icon name="image" size={12} color={palette().textSecondary} />
                <Text style={{ color: palette().textSecondary, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.3) }}>
                  {image().name}
                </Text>
              </View>
            }
          >
            {src => {
              let thumbRef: ViewRef | null = null;
              return (
              <View
                ref={el => { thumbRef = el; }}
                role="button"
                accessibilityLabel={`user-image-preview-${image().name}`}
                tooltip={<TooltipBubble text={image().name} />}
                onPress={() => void openImageLightboxFromRef({ src: () => src(), title: image().name }, thumbRef)}
                style={{
                  borderRadius: radii.md,
                  borderCurve: "continuous",
                  borderWidth: 1,
                  borderColor: palette().borderSubtle,
                  overflow: "hidden",
                  cursor: "pointer",
                  ...pressTransition(MOTION_DURATION.fast),
                }}
                hoverStyle={{ borderColor: palette().borderStrong, opacity: 0.94 }}
                activeStyle={tactileActiveStyle(0.97)}
                focusVisibleStyle={focusRingStyle()}
              >
                <Image
                  src={src()}
                  accessibilityLabel={`user-image-${image().name}`}
                  style={{ width: 96, height: 96, objectFit: "cover" }}
                />
              </View>
              );
            }}
          </If>
        )}
      </Each>
    </View>
  );
}

function fileAttachmentIcon(entry: { isDirectory?: boolean; source?: FileAttachment["source"]; name: string }): IconName {
  if (entry.isDirectory) return "folder";
  if (entry.source === "pasted-text") return "file-text";
  const ext = entry.name.split(".").pop()?.toLowerCase() ?? "";
  if (["ts", "tsx", "js", "jsx", "rs", "py", "go", "java", "c", "cpp", "h", "sh", "json", "toml", "yaml", "yml", "css", "html"].includes(ext)) {
    return "code";
  }
  return "file-text";
}

function UserBubble(props: {
  partKey: string;
  text: string;
  timestamp?: number;
  showCopy?: boolean;
  turnId?: string;
  historyAction?: { sessionKey: string; turnIndex: number };
  images?: UserImage[];
  referenceDraft?: SessionReferenceDraft;
  pane?: 0 | 1;
  isScrolling?: () => boolean;
  /** Find-in-conversation highlight (`transcriptSearchRowKey`), "" for none. */
  searchKey?: string;
}) {
  const selection = useTranscriptSelectionSource(() => props.partKey);
  const hovered = signal(false);
  const actionMenuOpen = signal(false);
  const actionAnchor = signal<ViewRef | null>(null);
  effect(() => {
    // Reset local hover when a virtualized list cell is recycled for another turn.
    props.partKey;
    hovered.set(false);
    actionMenuOpen.set(false);
  });
  const pane = props.pane ?? 0;
  const edit = computed(() => {
    const current = messageEdit();
    return current && current.target.sessionKey === props.historyAction?.sessionKey &&
      current.target.turnId === props.turnId ? current : null;
  });
  const begin = (kind: "edit" | "rollback") => {
    const { historyAction, turnId, text, images, referenceDraft } = props;
    if (historyAction && turnId) {
      beginMessageAction(kind, pane, historyAction, turnId, text, images, referenceDraft);
    }
  };
  const disabledReason = computed(() => props.historyAction
    ? messageActionDisabledReason(pane, props.historyAction.sessionKey) : "");
  const parsed = computed(() => extractUserMessageFileTags(props.referenceDraft?.text ?? props.text));
  const displayText = computed(() => parsed().text);
  const long = computed(
    () => displayText().length > 900 || lineCountOf(displayText(), USER_MESSAGE_CLAMP_LINES + 1) > USER_MESSAGE_CLAMP_LINES,
  );
  const expanded = userMessageExpandedSignal(props.partKey);
  // The action row sits beneath the bubble: the timestamp and copy stay under the
  // message they belong to instead of beside it. Touch, attachments and the
  // in-place editor keep their dedicated action row.
  const inlineActions = () => false;
  const revealActions = computed(
    () =>
      compactLayout() ||
      hovered() ||
      copiedBlock() === props.partKey ||
      actionMenuOpen(),
  );
  return (
    <View
      onMouseEnter={() => {
        if (!props.isScrolling?.()) hovered.set(true);
      }}
      onMouseLeave={() => hovered.set(false)}
      style={{
        alignSelf: "flex-end",
        width: edit() ? "100%" : undefined,
        maxWidth: edit() ? undefined : flowMessageWidthLimit(),
        flexDirection: inlineActions() ? "row-reverse" : "column",
        flexWrap: inlineActions() ? "wrap" : "nowrap",
        gap: space.xs,
        alignItems: inlineActions() ? "center" : "flex-end",
      }}
    >
      <If when={(props.images?.length ?? 0) > 0}>
        <UserImageStrip images={props.images ?? []} pane={pane} sessionKey={props.historyAction?.sessionKey} />
      </If>
      <If when={edit()}>{current => <UserMessageEditComposer edit={current()} />}</If>
      <If when={!edit() && parsed().files.length > 0}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: space.chip }}>
          <Each of={parsed().files} key={item => item.key}>
            {item => (
              <View
                role="button"
                accessibilityLabel={`user-file-ref-${item().name}`}
                tooltip={<TooltipBubble text={`${item().ref} · ${tr("sessions.fileChipOpenHint")}`} />}
                onPress={() => {
                  if (item().kind === "file") openSessionPath(item().ref, pane, props.historyAction?.sessionKey);
                  else openInAuxPane("files", undefined, pane);
                }}
                onContextMenu={event => showSessionFileMenu(event, sessionPathTarget(item().ref, pane, props.historyAction?.sessionKey))}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.xs,
                  maxWidth: 240,
                  minHeight: 26,
                  paddingHorizontal: space.sm,
                  borderRadius: radii.md,
                  borderCurve: "continuous",
                  borderWidth: 1,
                  borderColor: palette().borderSubtle,
                  backgroundColor: palette().surfaceTertiary,
                  cursor: "pointer",
                  userSelect: "none",
                  ...pressTransition(MOTION_DURATION.fast),
                }}
                hoverStyle={{ backgroundColor: palette().panelHover, borderColor: palette().border }}
                activeStyle={tactileActiveStyle(0.97)}
                focusVisibleStyle={focusRingStyle()}
              >
                <Icon
                  name={fileAttachmentIcon({ isDirectory: item().kind === "dir", name: item().name })}
                  size={12}
                  color={item().kind === "dir" ? palette().accent : palette().textSecondary}
                />
                <Text
                  style={{
                    flexShrink: 1,
                    minWidth: 0,
                    color: palette().text,
                    fontSize: textSize(12),
                    lineHeight: textLineHeight(12, 1.3),
                    fontWeight: uiFontWeight("500"),
                    numberOfLines: 1,
                    textOverflow: "ellipsis-middle",
                  }}
                >
                  {item().name}
                </Text>
              </View>
            )}
          </Each>
        </View>
      </If>
      <If when={!edit() && props.referenceDraft?.references.length}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: space.chip }}>
          <Each of={props.referenceDraft?.references ?? []} key={sessionReferenceKey}>
            {reference => <SessionReferenceChip reference={reference()}
              label={`${props.pane === 1 ? "secondary-" : ""}user-session-reference-${reference().sessionName}`}
              onOpen={() => {
                const { sessionId, workspaceId } = reference();
                if (props.pane === 1) {
                  selectSecondarySession(sessionId, secondarySessionDevice(), workspaceId);
                } else {
                  const device = activeSessionDevice();
                  if (!device && activeWorkspaceId() !== workspaceId) selectWorkspace(workspaceId);
                  selectSession(sessionId, device, workspaceId);
                }
              }} />}
          </Each>
        </View>
      </If>
      <If when={!edit() && (displayText().length > 0 ||
        (parsed().files.length === 0 && (props.images?.length ?? 0) === 0 && !props.referenceDraft))}>
      <UserMessageSurface
        testID={`user-message-surface-${props.partKey}`}
        expanded={expanded()}
        style={inlineActions() ? { alignSelf: "center" } : undefined}
        messageRef={view => selection.ref(view ?? undefined)}
        onSelectionChange={selection.changed}
      >
        <PromptReferenceText
          text={displayText()}
          searchKey={props.searchKey}
          labelPrefix={props.pane === 1 ? "secondary-user-prompt-reference" : "user-prompt-reference"}
          style={{
            ...textStyle("prose", { color: palette().userBubbleText }),
            numberOfLines: long() && !expanded() ? USER_MESSAGE_CLAMP_LINES : undefined,
            textOverflow: long() && !expanded() ? "ellipsis" : undefined,
          }}
        />
        <If when={long()}>
          <View
            role="button"
            accessibilityLabel={`user-message-toggle-${props.partKey}`}
            onPress={() => {
              expanded.set(!untracked(expanded));
            }}
            style={{
              alignSelf: "flex-start",
              minHeight: compactLayout() ? layout.touchTarget : undefined,
              justifyContent: "center",
              paddingHorizontal: space.xs,
              borderRadius: radii.sm,
              cursor: "pointer",
              userSelect: "none",
              ...pressTransition(MOTION_DURATION.fast),
            }}
            hoverStyle={{ backgroundColor: palette().panelHover }}
            activeStyle={tactileActiveStyle(0.98)}
            focusVisibleStyle={focusRingStyle()}
          >
            <Text style={{ ...textStyle("caption", { color: palette().textSecondary }), fontWeight: uiFontWeight("500") }}>
              {expanded() ? tr("chat.showLess") : tr("chat.showMore")}
            </Text>
          </View>
        </If>
      </UserMessageSurface>
      </If>
      <If when={!edit()}>
        <MessageActionRow visible={revealActions()}
          style={{ paddingHorizontal: space.hair, ...paintTransition(MOTION_DURATION.fast) }}>
          <If when={props.timestamp ? formatTimestamp(props.timestamp) : ""}>
            {stamp => <Text style={{ ...textStyle("caption", { tabular: true }), marginRight: space.xs }}>{stamp()}</Text>}
          </If>
          <If when={props.showCopy !== false}>
            <CopyChip partKey={props.partKey} text={composerReferenceDisplayText(props.referenceDraft, props.text)} />
          </If>
          <If when={props.historyAction && !isSubagentSession(props.historyAction.sessionKey) ? props.turnId : ""}>
            {turnId => (
              <>
                <IconButton
                  icon="edit"
                  boxSize={messageActionSize()}
                  iconSize={flowMetadata.metadataIconSize}
                  accessibilityLabel={tr("chat.editAndRollback")}
                  testID={`message-actions-${turnId()}`}
                  buttonRef={actionAnchor.set}
                  expanded={actionMenuOpen()}
                  active={actionMenuOpen()}
                  tooltip={actionMenuOpen() || messageConfirmation() ? undefined : tr("chat.editAndRollback")}
                  onPress={() => actionMenuOpen.update(open => !open)}
                />
                <DropdownMenu
                  open={actionMenuOpen()}
                  anchor={actionAnchor()}
                  placement="bottom"
                  align="end"
                  items={[
                    { id: "edit", label: tr("chat.editMessage"), icon: "edit", disabled: !!disabledReason(),
                      hint: disabledReason() || undefined, onSelect: () => begin("edit") },
                    { id: "rollback", label: tr("chat.rollbackBeforeTurn"), icon: "undo", disabled: !!disabledReason(),
                      hint: disabledReason() || undefined, onSelect: () => begin("rollback") },
                  ]}
                  onClose={() => actionMenuOpen.set(false)}
                />
              </>
            )}
          </If>
        </MessageActionRow>
      </If>
    </View>
  );
}

type MessageHistoryTarget = {
  sessionKey: string;
  sessionId: string;
  deviceId: string;
  workspaceId: string;
  workspacePath?: string;
  turnId: string;
  turnIndex: number;
  composer: ComposerDraftTarget;
  original: ComposerDraft;
  hasPresentation: boolean;
};

type MessageEdit = {
  target: MessageHistoryTarget;
  text: Signal<string>;
  references: Signal<SessionReferenceCandidate[]>;
};

type MessageHistoryConfirmation =
  | { kind: "rollback"; target: MessageHistoryTarget }
  | { kind: "edit"; target: MessageHistoryTarget; edited: ComposerDraft };

const messageEdit = signal<MessageEdit | null>(null);
const messageConfirmation = signal<MessageHistoryConfirmation | null>(null);
const messageActionBusy = signal(false);

function messageActionPane(target: MessageHistoryTarget): 0 | 1 | null {
  if (!target.composer.isVisible()) return null;
  if (activeSessionKey() === target.sessionKey) return 0;
  return splitPaneOpen() && !compactLayout() && secondarySessionKey() === target.sessionKey ? 1 : null;
}

function messagePaneHasWork(pane: 0 | 1): boolean {
  const sessionId = pane === 1 ? secondarySessionId() : activeSessionId();
  const deviceId = pane === 1 ? secondarySessionDevice() : activeSessionDevice();
  const active = pane === 1 ? secondaryRunningTurnId() || secondaryPendingTurnState()
    : runningTurnId() || pendingTurnState();
  return Boolean(active || queueForSession(sessionId, deviceId).length);
}

function messageActionDisabledReason(pane: 0 | 1, sessionKey: string): string {
  const secondary = pane === 1;
  if ((secondary ? secondarySessionKey() : activeSessionKey()) !== sessionKey || isSubagentSession(sessionKey)) {
    return tr("chat.historyActionNotReady");
  }
  const history = (secondary ? secondaryExternalHistory : primaryExternalHistory).history();
  const summary = secondary ? secondarySessionSummary() : activeSession();
  if (history?.kind === "source" || (!history && summary?.customMetadata?.externalHistoryMode === "follow")) {
    return tr("chat.historyActionFollowed");
  }
  if (isRemoteWorkspace(secondary ? secondaryWorkspaceRecord() : activeWorkspace())) return tr("chat.historyActionRemote");
  if (messageActionBusy() || messagePaneHasWork(pane)) return tr("chat.historyActionBusy");
  return "";
}

function beginMessageAction(
  kind: "edit" | "rollback",
  pane: 0 | 1,
  row: { sessionKey: string; turnIndex: number },
  turnId: string,
  text: string,
  images?: UserImage[],
  referenceDraft?: SessionReferenceDraft,
): void {
  if (messageActionDisabledReason(pane, row.sessionKey)) return;
  const sessionId = pane === 1 ? secondarySessionId() : activeSessionId();
  const deviceId = pane === 1 ? secondarySessionDevice() : activeSessionDevice();
  const workspace = pane === 1 ? secondaryWorkspaceRecord() : activeWorkspace();
  const workspaceId = pane === 1 ? secondaryWorkspaceId() : activeSession()?.workspaceId ?? activeWorkspaceId();
  if (!sessionId || !workspaceId) return;
  const original = {
    text: referenceDraft?.text ?? text,
    images: userImagesToAttachments(images ?? []),
    files: [],
    references: referenceDraft?.references ?? [],
  };
  const target: MessageHistoryTarget = {
    ...row, sessionId, deviceId, workspaceId, turnId, original,
    workspacePath: workspace?.id === workspaceId ? workspace.rootPath : undefined,
    composer: captureSessionDraft(row.sessionKey),
    hasPresentation: Boolean(referenceDraft),
  };
  if (kind === "rollback") {
    messageConfirmation.set({ kind, target });
  } else {
    messageEdit.set({ target, text: signal(original.text), references: signal(original.references) });
  }
}

function requestMessageEdit(edit: MessageEdit): void {
  const pane = messageActionPane(edit.target);
  if (pane === null || messageActionDisabledReason(pane, edit.target.sessionKey)) return;
  const text = edit.text().trim();
  if (!text) return;
  const references = edit.references();
  if (text === edit.target.original.text.trim() && references === edit.target.original.references) {
    messageEdit.set(null);
    return;
  }
  messageConfirmation.set({ kind: "edit", target: edit.target, edited: { ...edit.target.original, text, references } });
}

async function reloadMessageHistory(target: MessageHistoryTarget): Promise<boolean> {
  const pane = messageActionPane(target);
  if (pane === null) return false;
  const reload = pane === 1 ? loadSecondaryTurns : loadTurns;
  return (await reload(target.sessionId, { silent: true })) !== null;
}

async function confirmMessageAction(): Promise<void> {
  const action = messageConfirmation();
  if (!action || messageActionBusy()) return;
  const { target } = action;
  const pane = messageActionPane(target);
  if (pane === null) return;
  const disabledReason = messageActionDisabledReason(pane, target.sessionKey);
  if (disabledReason) {
    messageConfirmation.set(null);
    pushToast(disabledReason, "warning");
    return;
  }

  const draftBefore = target.composer.read();
  const restoreDraft = (draft: ComposerDraft) =>
    target.composer.update(current => current === draftBefore ? draft : current);
  let focusRestoredDraft = false;
  messageActionBusy.set(true);
  try {
    const result = await rollbackSessionToTurn({
      sessionId: target.sessionId, workspaceId: target.workspaceId, workspacePath: target.workspacePath,
      targetTurnId: target.turnId, expectedStorageTurnIndex: target.turnIndex,
    }, { target: target.deviceId });
    if (result.status === "recovery_required") {
      await reloadMessageHistory(target);
      pushToast(tr("chat.rollbackRecovery", { error: localizeHostError(result.reason) }), "error");
      return;
    }

    clearPromptSuggestion(target.sessionId, target.deviceId);
    messageEdit.set(null);
    const reloaded = await reloadMessageHistory(target);
    const currentPane = messageActionPane(target);
    if (action.kind === "rollback") {
      const update = result.composer;
      if (update?.kind !== "preserve") {
        const draft = update?.kind === "clear"
          ? { text: "", images: [], files: [], references: [] }
          : update?.kind === "replace" && !target.hasPresentation
            ? { ...target.original, text: update.text }
            : target.original;
        focusRestoredDraft = restoreDraft(draft) === draft;
      }
      if (reloaded && currentPane !== null) {
        paneRuntimeFor(currentPane === 1 ? "secondary" : "primary")?.jumpToEnd(false);
      }
      pushToast(tr(reloaded || currentPane === null ? "chat.rollbackSuccess" : "chat.rollbackReloadFailed"),
        reloaded || currentPane === null ? "success" : "warning");
      return;
    }

    const context = { attachments: action.edited.images, files: action.edited.files, references: action.edited.references };
    const send = currentPane === 1 ? sendSecondaryTurn : sendTurn;
    const canRerun = reloaded && currentPane !== null && !messagePaneHasWork(currentPane);
    const outcome = canRerun ? await send(action.edited.text, undefined, context) : null;
    if (outcome && outcome !== "failed") {
      pushToast(tr("chat.rerunSuccess"), "success");
    } else {
      const hasUnsentDraft = draftBefore.text.trim() || draftBefore.images.length ||
        draftBefore.files.length || draftBefore.references.length;
      focusRestoredDraft = !hasUnsentDraft && restoreDraft(action.edited) === action.edited;
      pushToast(tr(focusRestoredDraft ? "chat.rerunDraftRestored" : "chat.rerunFailed"), "warning");
    }
  } catch (error) {
    const reason = errorMessageOf(error);
    if (reason.startsWith("outcome_unknown:")) {
      const reloaded = await reloadMessageHistory(target);
      pushToast(tr(reloaded ? "chat.rollbackOutcomeUnknown" : "chat.rollbackOutcomeUnknownNotReloaded"), "warning");
    } else {
      pushToast(tr(action.kind === "edit" ? "chat.historyEditFailed" : "chat.rollbackFailed", {
        error: localizeHostError(reason),
      }), "error");
    }
  } finally {
    messageConfirmation.set(null);
    messageActionBusy.set(false);
    if (focusRestoredDraft) {
      queueMicrotask(() => {
        const current = messageActionPane(target);
        if (current !== null) paneRuntimeFor(current === 1 ? "secondary" : "primary")?.focusInput();
      });
    }
  }
}

function UserMessageEditComposer(props: { edit: MessageEdit }) {
  const disabled = () => messageActionBusy() || Boolean(messageConfirmation());
  const cancel = () => { if (!disabled()) messageEdit.set(null); };
  const request = () => requestMessageEdit(props.edit);
  return (
    <ComposerSurface
      testID="user-message-edit"
      attachmentStrip={
        <If when={props.edit.references().length > 0}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.chip }}>
            <Each of={props.edit.references()} key={sessionReferenceKey}>
              {reference => <SessionReferenceChip reference={reference()}
                label={`rerun-session-reference-${reference().sessionName}`}
                onRemove={() => {
                  if (disabled()) return;
                  const key = sessionReferenceKey(reference());
                  props.edit.references.update(current => current.filter(item => sessionReferenceKey(item) !== key));
                }} />}
            </Each>
          </View>
        </If>
      }
      editor={
        <PromptReferenceEditor
          draft={() => props.edit.text()}
          inputLabel="rerun-input"
          labelPrefix="rerun-prompt-reference"
          placeholder={tr("chat.editMessagePlaceholder")}
          autoFocus
          disabled={disabled()}
          fontSize={textSize(chatComposerMetrics.textSize)}
          lineHeight={textLineHeight(chatComposerMetrics.textSize, 1.5)}
          minHeight={controlHeight.sm}
          maxHeight={textLineHeight(chatComposerMetrics.textSize, 1.5) * 8}
          onChange={value => props.edit.text.set(value)}
          onSubmit={request}
          onEscape={cancel}
        />
      }
      endActions={
        <View style={{ flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: space.sm }}>
          <Button label={tr("common.cancel")} testID="message-edit-cancel" size="sm" variant="secondary"
            disabled={disabled()} onPress={cancel} />
          <Button label={tr("chat.saveMessageEdit")} testID="message-edit-save" size="sm" variant="primary"
            disabled={disabled() || !props.edit.text().trim()} onPress={request} />
        </View>
      }
    />
  );
}

function MessageHistoryDialog() {
  effect(() => {
    const target = messageConfirmation()?.target ?? messageEdit()?.target;
    if (target && messageActionPane(target) === null && !messageActionBusy()) {
      messageConfirmation.set(null);
      messageEdit.set(null);
    }
  });
  cleanup(() => {
    messageConfirmation.set(null);
    messageEdit.set(null);
  });

  const action = messageConfirmation;
  const edit = () => action()?.kind === "edit";
  const index = () => formatCount((action()?.target.turnIndex ?? 0) + 1);
  const title = () => tr(edit() ? "chat.rerunDialogTitle" : "chat.rollbackDialogTitle", { index: index() });
  const bullet = (label: string) => (
    <View style={{ flexDirection: "row", gap: space.xs, alignItems: "flex-start" }}>
      <Text style={textStyle("body")}>{"\u2022"}</Text>
      <Text style={{ ...textStyle("body"), flexShrink: 1 }}>{label}</Text>
    </View>
  );
  return (
    <ConfirmDialog
      open={Boolean(action())}
      title={title()}
      type="danger"
      closeLabel={tr("common.close")}
      cancelText={tr("common.cancel")}
      confirmText={tr("common.confirm")}
      cancelTestID="message-history-cancel"
      confirmTestID="message-history-confirm"
      pending={messageActionBusy()}
      onOpenChange={open => { if (!open && !messageActionBusy()) messageConfirmation.set(null); }}
      onConfirm={confirmMessageAction}
      preview={<View style={{ gap: space.sm }}>
        <Text style={textStyle("body")}>{tr("chat.historyDialogIntro")}</Text>
        {bullet(tr(edit() ? "chat.rerunDialogFiles" : "chat.rollbackDialogFiles"))}
        {bullet(tr(edit() ? "chat.rerunDialogHistory" : "chat.rollbackDialogHistory"))}
        <If when={edit()}>{bullet(tr("chat.rerunDialogSend"))}</If>
      </View>}
    />
  );
}

/**
 * Thinking blocks start collapsed — both while streaming and when persisted —
 * so reasoning never expands then snaps shut and jumps the transcript height.
 * A reader can expand or collapse any block by hand at any time.
 */
const thinkingExpandedSignals = new Map<string, Signal<boolean>>();

function thinkingExpandedSignal(partKey: string): Signal<boolean> {
  let sig = thinkingExpandedSignals.get(partKey);
  if (!sig) {
    if (thinkingExpandedSignals.size >= 256) {
      const oldest = thinkingExpandedSignals.keys().next().value;
      if (oldest !== undefined) thinkingExpandedSignals.delete(oldest);
    }
    sig = signal(false);
    thinkingExpandedSignals.set(partKey, sig);
  }
  return sig;
}

function resetThinkingOverrides(): void {
  for (const sig of thinkingExpandedSignals.values()) {
    if (untracked(sig)) sig.set(false);
  }
  thinkingExpandedSignals.clear();
}

function ThinkingBlock(props: {
  pane?: 0 | 1;
  sessionKey?: string | null;
  partKey: string;
  text: string | (() => string);
  kind?: "reasoning" | "summary";
  live?: boolean;
  startedAt?: number;
}) {
  const selection = useTranscriptSelectionSource(() => props.partKey);
  let tailRef: ScrollRef | undefined;
  let followTail = true;
  const expanded = thinkingExpandedSignal(props.partKey);
  const resolvedText = () => (typeof props.text === "function" ? props.text() : props.text);
  const labelText = () =>
    props.live
      ? tr("state.thinking")
      : props.kind === "summary"
        ? tr("chat.thinkingSummary")
        : tr("chat.thinking");
  const chevronEnter = props.live && !isHeadlessMotionSync() ? inlineStateEnterMotion(40) : null;
  effect(() => {
    // Tail-follow while the reasoning streams into a block the reader opened,
    // without yanking back down if the reader intentionally scrolled up.
    if (props.live && expanded()) {
      resolvedText();
      if (followTail) tailRef?.scrollToEnd({ animated: false });
    }
  });
  return (
    <SmoothDisclosure
      open={expanded}
      contentGap={space.xs}
      content={() => (
        <Scroll
          wheelLineHeight={desktopWheelLineHeight()}
          smoothWheel
          scrollEventThrottle={32}
          ref={el => { tailRef = el ?? undefined; }}
          onScroll={event => {
            const distanceFromEnd = Math.max(0, event.contentSize.height - event.size.height - event.offset.y);
            followTail = distanceFromEnd <= 24;
          }}
          style={{ marginLeft: TRANSCRIPT_ROW_RAIL_OFFSET + space.md, maxHeight: 300, minHeight: 0 }}
          scrollbar={true}
        >
          <TextView
            markdown={resolvedText()}
            ref={selection.textViewRef}
            onSelectionChange={selection.changed}
            selectable
            links="report"
            contextMenu={sessionLinkMenu(sessionLinkContext(props.pane, props.sessionKey))}
            onContextMenuSelect={event => handleSessionLink(event, sessionLinkContext(props.pane, props.sessionKey))}
            onLinkPress={event => handleSessionLink(event, sessionLinkContext(props.pane, props.sessionKey))}
            options={props.live ? STREAMING_MARKDOWN_OPTIONS : STATIC_MARKDOWN_OPTIONS}
            styles={createMarkdownStyles({ compact: true, baseFontSize: 13 })}
          />
        </Scroll>
      )}
    >
      <FlowDisclosureRow
        label={`thinking-${props.partKey}`} expanded={expanded()}
        onPress={() => {
          const next = !untracked(expanded);
          if (next) followTail = true;
          expanded.set(next);
        }}
        style={{
          alignSelf: "flex-start",
          ...transcriptRowStyle(true),
        }}
        hoverStyle={{ backgroundColor: palette().surfaceSubtle }}
        activeStyle={tactileActiveStyle(0.98)}
        focusVisibleStyle={focusRingStyle(-1)}
      >
        <If
          when={Boolean(props.live)}
          else={
            <>
              <TranscriptRowIconSlot>
                <Icon name="bulb" size={14} color={palette().textMuted} />
              </TranscriptRowIconSlot>
              <Text style={textStyle("label", { color: palette().textMuted })}>
                {labelText()}
              </Text>
              <TranscriptRowChevron expanded={expanded} />
            </>
          }
        >
          <MorphSlot
            morphKey={() => (props.live ? "live" : "settled")}
            mode="scale"
            duration={MOTION_DURATION.fast}
          >
            <TranscriptRowIconSlot>
              <If when={Boolean(props.live)} else={<Icon name="bulb" size={14} color={palette().textMuted} />}>
                <BrandSpinner size={12} color={stateColor("working")} variant="matrix" />
              </If>
            </TranscriptRowIconSlot>
          </MorphSlot>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <MorphSlot morphKey={labelText} mode="rise" duration={150}>
              <ActiveFlowText
                active={() => Boolean(props.live)}
                text={labelText}
                mutedColor={() => palette().textMuted}
                brightColor={() => palette().text}
                staticColor={() => palette().textMuted}
                style={textStyle("label")}
              />
            </MorphSlot>
            <If when={props.live && props.startedAt !== undefined}>
              <ElapsedDurationText
                startedAt={() => props.startedAt}
                active={() => Boolean(props.live)}
                minSeconds={2}
                style={{
                  ...textStyle("caption", { color: tintedInk(palette().textMuted, 0.72), tabular: true }),
                }}
              />
            </If>
          </View>
          <View style={chevronEnter?.style}>
            <TranscriptRowChevron expanded={expanded} />
          </View>
        </If>
      </FlowDisclosureRow>
    </SmoothDisclosure>
  );
}

function isRemoteActiveWorkspace(): boolean {
  return isRemoteWorkspace(activeWorkspace());
}

function sessionLinkContext(pane: 0 | 1 = 0, key?: string | null): SessionLinkContext | null {
  const { workspace, sessionId, deviceId, workspaceId } = sessionFileOwner(pane, key);
  if (!workspace || workspace.id !== workspaceId || (key && deviceIdOfKey(key) !== deviceId)) return null;
  if (key && !(pane === 1 && sideQuestionOpen()) &&
      key !== (pane === 1 ? secondarySessionKey() : activeSessionKey())) return null;
  return {
    workspaceId, sessionId, deviceId: deviceId || deviceContext(),
    root: workspace.rootPath,
    isRemoteWorkspace: isRemoteWorkspace(workspace),
    pane: pane === 1 && secondarySessionId() ? 1 : 0,
  };
}

function sessionPathTarget(path: string, pane: 0 | 1 = 0, key?: string | null) {
  return sessionFileTarget(sessionLinkContext(pane, key), path);
}

function openSessionPath(path: string, pane?: 0 | 1, key?: string | null): void {
  const target = sessionPathTarget(path, pane, key);
  if (target) void openSessionFileLink(target);
  else pushToast(tr("chat.historyActionNotReady"), "warning");
}

/** Read the sealed revision from the turn that published it. */
function InlineFigure(props: {
  figure: InlineFigureDirective;
  turn?: TranscriptTurnView;
  turnId?: string;
  sessionKey?: string | null;
  onOpenPath: (path: string) => void;
  captureSession: () => FigureSession | undefined;
}) {
  const source = signal("");
  const failed = signal(false);
  const retry = signal(0);
  effect(() => {
    retry();
    const turn = props.turn;
    const path = props.figure.path;
    const direct = props.figure.source ?? figureSourceOf(turn, path);
    source.set(direct ?? "");
    failed.set(false);
    if (direct || !turn || !publishedFigure(turn, path)) return;
    let current = true;
    cleanup(() => { current = false; });
    void readPublishedFigureSource(turn, path).then(
      result => { if (current) source.set(result.source); },
      () => { if (current) failed.set(true); },
    );
  });
  const append = (message: string) => props.captureSession()?.appendDraft(message) ?? false;
  const regenerate = () => regenerateFigure([props.figure.title || props.figure.slug, props.figure.path, props.turnId].filter(Boolean).join(" · "), append);
  const identity = () => JSON.stringify([props.sessionKey, props.turnId, props.figure.path]);
  return <If when={source()} else={<InlineFigureCard figure={props.figure} failed={failed()} onOpenPath={props.onOpenPath}
    onRetry={() => retry.update(n => n + 1)} onRegenerate={regenerate} /> }>
    <FigureFrame figureKey={identity()} readerKey={publishedFigureReaderKey(props.turn, props.figure.path)}
      title={props.figure.title || props.figure.slug}
      source={source()} onFollowUp={append} onRegenerate={regenerate} />
  </If>;
}

function captureFigureSession(pane: 0 | 1, sessionKey: string | null | undefined) {
  const currentKey = pane === 1 ? secondarySessionKey : activeSessionKey;
  if (!sessionKey || currentKey() !== sessionKey) return undefined;
  const target = (pane === 1 ? secondaryComposerDraft : primaryComposerDraft).capture();
  const appendDraft = (message: string) => {
    if (!target.isVisible()) return false;
    target.update(draft => ({ ...draft, text: draft.text ? `${draft.text}\n\n${message}` : message }));
    focusPane(pane);
    queueMicrotask(() => {
      if (target.isVisible()) paneRuntimeFor(pane === 1 ? "secondary" : "primary")?.focusInput();
    });
    return true;
  };
  return {
    appendDraft,
    isVisible: () => target.isVisible(),
    turns: () => target.isVisible() ? (pane === 1 ? secondaryTurns() : sessionTurns()) : [],
  };
}

/** Transcript item keys start with the turn id (`<turnId>|text|<n>`). */
function turnIdOfItemKey(key: string | undefined): string | undefined {
  const turnId = key?.split("|")[0];
  return turnId || undefined;
}

/** Which oversized replies the reader opened in full, one signal per item key. */
const fullReplySignals = new Map<string, Signal<boolean>>();
const fullReplyEpoch = signal(0);
/** Turn IDs that streamed live in the open session, so settling never collapses a reply the user just watched stream. */
const liveStreamedTurnIds = new Set<string>();

function fullReplySignal(key: string): Signal<boolean> {
  let entry = fullReplySignals.get(key);
  if (!entry) {
    entry = signal(false);
    fullReplySignals.set(key, entry);
  }
  return entry;
}

function isFullReplyExpanded(key: string): boolean {
  fullReplyEpoch();
  return fullReplySignal(key)();
}

function resetFullReplySignals(): void {
  batch(() => {
    for (const entry of fullReplySignals.values()) {
      if (entry()) entry.set(false);
    }
    fullReplySignals.clear();
    fullReplyEpoch.update(epoch => epoch + 1);
  });
}

const SESSION_MARKDOWN_EXTENSIONS = [MARKDOWN_MEDIA_EXTENSION];
const COMPLETED_MARKDOWN_EXTENSIONS = [...SESSION_MARKDOWN_EXTENSIONS, ...MERMAID_MARKDOWN_EXTENSIONS];
const EMPTY_FIGURES: InlineFigureDirective[] = [];

function MarkdownBody(props: { text: string; live?: boolean; reveal?: AnswerReveal; itemKey?: string; turn?: TranscriptTurnView; fullText?: string; pane?: 0 | 1; sessionKey?: string | null; searchKey?: string }) {
  const contentWidth = SessionColumnWidth();
  const selection = useTranscriptSelectionSource(() => props.itemKey);
  const owner = computed(() => sessionLinkContext(props.pane, props.sessionKey));
  const parsed = computed(() =>
    hasVisualizeDirective(props.text)
      ? extractVisualizeDirectives(props.text, { streaming: props.live })
      : { text: props.text, figures: EMPTY_FIGURES },
  );
  const preparedText = computed(() => (props.live ? parsed().text : transformEmbeddedMediaMarkdown(parsed().text)));
  // Keep Mermaid enabled for every settled reply. Fences may be indented,
  // use tildes, or carry extra info-string tokens.
  const extensions = computed(() => !props.live ? COMPLETED_MARKDOWN_EXTENSIONS : SESSION_MARKDOWN_EXTENSIONS);
  // With a find-in-conversation hit, the reply is shown as its parsed document
  // with native highlights; every other reply keeps the Markdown path.
  const searchDocument = computed(() => {
    const hit = parseSearchKey(props.searchKey);
    if (!hit || props.live) return null;
    const document = TextView.parse(preparedText(), STATIC_MARKDOWN_OPTIONS, extensions());
    return highlightDocument(document, searchRegExp(hit.needle), ordinal => searchHitColor(ordinal === hit.active));
  });
  // Parse once per slow text update, never per opacity step. Fast output
  // stays on TextView's incremental Markdown renderer throughout the reveal.
  const fading = computed(() => Boolean(props.live && props.reveal?.tail() && !hasVisualizeDirective(props.text)));
  const prose = computed(() => fading() ? TextView.parse(preparedText(), STREAMING_MARKDOWN_OPTIONS, extensions()) : null);
  const displayDocument = computed(() => {
    const document = prose();
    const tail = props.reveal?.tail();
    return document && tail ? fadeAnswerTail(document, preparedText(), tail, palette().text) : searchDocument();
  });
  const figures = computed(() => {
    // A live assistant reply can already contain the visualize marker emitted
    // after Write. The source is not sealed yet, so rendering its inline card
    // here creates a duplicate placeholder before the Write preview appears.
    // Keep parsing the marker above to remove it from Markdown, then let the
    // live Write preview own the in-flight figure until the turn settles.
    if (props.live) return EMPTY_FIGURES;
    if (props.fullText) {
      return hasVisualizeDirective(props.fullText) ? extractVisualizeDirectives(props.fullText).figures : EMPTY_FIGURES;
    }
    return parsed().figures;
  });
  return (
    <View style={{ width: "100%", gap: space.sm, flexShrink: 0 }}
      onLayout={props.live || props.reveal?.pending() ? props.reveal?.onLayout : undefined}>
      <If when={Boolean(preparedText())}>
        <TextView
          markdown={displayDocument() ? null : preparedText()}
          document={displayDocument()}
          ref={selection.textViewRef}
          onSelectionChange={selection.changed}
          selectable
          links="report"
          contextMenu={sessionLinkMenu(owner())}
          onContextMenuSelect={event => handleSessionLink(event, owner())}
          onLinkPress={event => handleSessionLink(event, owner())}
          onImagePress={event => {
            const context = owner();
            void openMarkdownImageInLightbox(event.image, {
              owner: context,
              sessionContext: context ?? undefined,
              onOpenWorkspacePath: path => {
                if (context && owner() === context) void openSessionFileLink({ ...context, path });
              },
            });
          }}
          extensions={extensions()}
          renderImage={image => <MarkdownImageView image={image} owner={owner()} sessionContext={owner() ?? undefined} containerWidth={() => transcriptColumnWidth(contentWidth())} />}
          renderCustom={node =>
            node.name === "media" ? (
              <MarkdownMediaEmbed rawJson={node.text ?? ""} owner={owner()} containerWidth={() => transcriptColumnWidth(contentWidth())}
                onOpenWorkspacePath={path => openSessionPath(path, props.pane, props.sessionKey)} />
            ) : (
              node.name === "mermaid" && !props.live && props.sessionKey ? <View style={{gap:space.xs}}>
                {renderMarkdownDiagram(node)}
                <Button size="sm" variant="ghost" label={tr("board.addDiagram")} leadingIcon="shapes"
                  onPress={() => openSessionDiagram(node.text ?? "", props.sessionKey ?? null)}/>
              </View> : renderMarkdownDiagram(node)
            )
          }
          options={props.live ? STREAMING_MARKDOWN_OPTIONS : STATIC_MARKDOWN_OPTIONS}
          codeBlockActions={createMarkdownCodeActions()}
          styles={createMarkdownStyles()}
        />
      </If>
      <If when={figures().length > 0}>
        <View style={{ width: "100%", minWidth: 0, gap: space.xs }}>
          <Each of={figures()} key={fig => fig.path}>
            {fig => (
              <InlineFigure
                figure={fig()}
                turn={props.turn}
                sessionKey={props.sessionKey}
                turnId={props.turn?.turnId ?? turnIdOfItemKey(props.itemKey)}
                onOpenPath={path => openSessionPath(path, props.pane, props.sessionKey)}
                captureSession={() => captureFigureSession(props.pane ?? 0, props.sessionKey)}
              />
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

/**
 * A reply, full column width. A settled reply above `LARGE_MARKDOWN_CHARS`
 * opens as a preview cut at a safe paragraph break, and lays out the rest only
 * when the reader asks for it, so a session with a few huge answers opens fast.
 */
function AnswerMarkdown(props: { text: string; live?: boolean; reveal?: AnswerReveal; itemKey?: string; preserveFullReply?: boolean; turn?: TranscriptTurnView; pane?: 0 | 1; sessionKey?: string | null; searchKey?: string }) {
  const large = computed(() => !props.live && !props.preserveFullReply && props.text.length > LARGE_MARKDOWN_CHARS);
  const cut = computed(() => (large() ? markdownPreviewCut(props.text) : props.text.length));
  const collapsed = computed(
    () => large() && cut() < props.text.length && !isFullReplyExpanded(props.itemKey ?? props.text.slice(0, 64)),
  );
  return (
    <View
      style={[{ width: "100%", gap: 6 }, props.reveal?.style()]}
      onLayout={props.live || props.reveal?.pending() ? props.reveal?.onVisibleLayout : undefined}
    >
      <If
        when={collapsed()}
        else={<MarkdownBody text={props.text} live={props.live} reveal={props.reveal} itemKey={props.itemKey} turn={props.turn} pane={props.pane} sessionKey={props.sessionKey} searchKey={props.searchKey} />}
      >
        <MarkdownBody text={markdownPreviewSlice(props.text, cut())} itemKey={props.itemKey} fullText={props.text} turn={props.turn} pane={props.pane} sessionKey={props.sessionKey} searchKey={props.searchKey} />
        <View style={{ alignSelf: "flex-start" }}>
          <Button
            label={tr("chat.polish.showFullReply", { count: formatCount(lineCountOf(props.text.slice(cut()))) })}
            variant="ghost"
            size="xs"
            trailingIcon="chevron-down"
            accessibilityLabel={`show-full-reply-${props.itemKey ?? ""}`}
            onPress={() => fullReplySignal(props.itemKey ?? props.text.slice(0, 64)).set(true)}
          />
        </View>
      </If>
    </View>
  );
}

/** Draws a valid visualize Write payload while its producing tool is still live. */
function SessionLiveVisualizePreview(props: {
  call: () => ToolCallView;
  pane: 0 | 1;
  sessionKey: string | null;
  turnId: string;
}) {
  const source = computed<StreamingFigureSource | null>(() => {
    const candidate = streamingFigureSourceOf(props.call());
    if (!candidate || !figureSourceLooksComplete(candidate.source)) return null;
    const route = resolveFigureRenderer(
      candidate.source,
      defaultRendererCapabilities({ webView: documentWebViewsAvailable() === true }),
    );
    return route.kind === "reference-card" ? null : candidate;
  });
  const append = (message: string) => captureFigureSession(props.pane, props.sessionKey)?.appendDraft(message) ?? false;
  const regenerate = () => regenerateFigure(
    [props.turnId, props.call().id].filter(Boolean).join(" · "),
    append,
  );
  const figureKey = () => `live-visualize:${props.sessionKey ?? ""}:${props.turnId}:${props.call().id ?? "write"}`;
  return (
    <If when={source()}>
      {item => (
        <FigureFrame
          figureKey={figureKey()}
          title={item().path.split("/").pop()?.replace(/\.html?$/i, "") ?? ""}
          source={item().source}
          onFollowUp={append}
          onRegenerate={regenerate}
        />
      )}
    </If>
  );
}

type ItemOf<K extends TranscriptItem["kind"]> = Extract<TranscriptItem, { kind: K }>;

async function sendSessionCardMessage(origin: string, text: string, sendDuringTurn?: "immediate"): Promise<boolean> {
  const context = { attachments: [], files: [], references: [] };
  if (activeSessionKey() === origin) return Boolean(await sendTurn(text, sendDuringTurn, context));
  if (secondarySessionKey() === origin) return Boolean(await sendSecondaryTurn(text, sendDuringTurn, context));
  return false;
}

function SessionGenUIToolCard(props: { pane: 0 | 1; call: ToolCallView; cardId: string; sessionKey: string | null; turnId: string }) {
  const state = computed(() => persistedToolState(props.call));
  return (
    <GenUIToolItem
      call={props.call}
      cardId={props.cardId}
      status={state()}
      sessionKey={props.sessionKey}
      turnId={props.turnId}
      onRegenerate={() => regenerateFigure([props.turnId, props.call.id || props.cardId].join(" · "),
        text => captureFigureSession(props.pane, props.sessionKey)?.appendDraft(text) ?? false)}
      onSubmit={sendSessionCardMessage}
      fallback={<ToolCard call={props.call} cardId={props.cardId} status={state()} />}
    />
  );
}

function SessionToolCard(props: {
  call: ToolCallView;
  cardId: string;
  pane: 0 | 1;
  sessionKey: string | null;
  turnId: string;
  live?: boolean;
  ephemeral?: boolean;
}) {
  const state = computed(() => persistedToolState(props.call));
  const fileContext = () => sessionLinkContext(props.pane, props.sessionKey);
  if (props.ephemeral) return <ToolCard fileContext={fileContext} call={props.call} cardId={props.cardId} status={state()} live={props.live} />;
  const artifact = computed(() => state() === "failed" || state() === "cancelled"
    ? null : transcriptPlanArtifact(props.call, state() === "running"));
  const owner = computed<PlanArtifactOwner | null>(() => {
    const secondary = props.pane === 1;
    const sessionKey = secondary ? secondarySessionKey() : activeSessionKey();
    const workspaceId = secondary ? secondaryWorkspaceId() : activeSession()?.workspaceId ?? activeWorkspaceId();
    const deviceId = secondary ? secondarySessionDevice() : activeSessionDevice();
    const record = secondary ? secondaryWorkspaceRecord() : activeWorkspace();
    if (!sessionKey || (props.sessionKey && props.sessionKey !== sessionKey) || !workspaceId || record?.id !== workspaceId) return null;
    return { sessionKey, workspace: { workspaceId, deviceId }, root: record.rootPath, remote: isRemoteWorkspace(record) };
  });
  const reportTarget = () => {
    if (state() !== "completed" || toolKindOf(props.call) !== "review") return null;
    const target = reviewParentTarget(props.pane);
    if (!target || !["CodeReview", "DeepReview"].includes(agentTypeOf(target.sessionId, target.deviceId))) return null;
    return target;
  };
  const toolSessionId = () => (props.sessionKey ? sessionIdOfKey(props.sessionKey) : (props.pane === 1 ? secondarySessionId() : activeSessionId()));
  const toolWorkspaceId = () => owner()?.workspace.workspaceId ?? (props.pane === 1 ? secondaryWorkspaceId() : activeWorkspaceId());
  return <If when={artifact()} else={
    <If when={toolKindOf(props.call) === "question" && state() !== "running" && state() !== "confirmation"}
      else={<ToolCard call={props.call} cardId={props.cardId} status={state()} reviewTarget={reportTarget()} live={props.live} fileContext={fileContext}
        onOpenSubagent={() => void openToolSubagent(props.call, props.pane, props.sessionKey, toolWorkspaceId())}
        sessionId={toolSessionId()} workspaceId={toolWorkspaceId()}
        deviceId={props.sessionKey ? deviceIdOfKey(props.sessionKey) : owner()?.workspace.deviceId} />}>
      <QuestionOutcomeCard call={props.call} id={props.call.id ?? props.cardId} sessionKey={props.sessionKey}
        turnId={props.turnId} send={(origin, message) => sendSessionCardMessage(origin, message, "immediate")}
        fallback={<ToolCard call={props.call} cardId={props.cardId} status={state()} live={props.live} />} />
    </If>
  }>
    {plan => <Each of={[props.cardId]} key={id => id}>
      {() => <PlanArtifactCard artifact={plan()} state={state()} pane={props.pane} owner={owner()} />}
    </Each>}
  </If>;
}

/** One folded tool step, rendered with full session capabilities when its group is expanded. */
function SessionTranscriptTool(props: {
  call: ToolCallView;
  cardId: string;
  pane: 0 | 1;
  sessionKey: string | null;
  turnId: string;
  live?: boolean;
  ephemeral?: boolean;
}) {
  const isGenUI = () => !props.ephemeral && isGenUICall(props.call);
  const isNativeUi = () => !props.ephemeral && isNativeUiCall(props.call);
  return (
    <If
      when={isGenUI()}
      else={
        <If
          when={isNativeUi()}
          else={
            <SessionToolCard
              call={props.call}
              cardId={props.cardId}
              pane={props.pane}
              ephemeral={props.ephemeral}
              sessionKey={props.sessionKey}
              turnId={props.turnId}
              live={props.live}
            />
          }
        >
          <NativeUiToolItem
            stateKey={JSON.stringify([props.sessionKey, props.turnId, props.call.id || props.cardId])}
            appendDraft={text => captureFigureSession(props.pane, props.sessionKey)?.appendDraft(text) ?? false}
            onRegenerate={() => regenerateFigure([props.turnId, props.call.id || props.cardId].join(" · "),
              text => captureFigureSession(props.pane, props.sessionKey)?.appendDraft(text) ?? false)}
            call={props.call}
            cardId={props.cardId}
            status={persistedToolState(props.call)}
            fallback={
              <ToolCard
                call={props.call}
                cardId={props.cardId}
                status={persistedToolState(props.call)}
                live={props.live}
              />
            }
          />
        </If>
      }
    >
      <SessionGenUIToolCard
        pane={props.pane}
        call={props.call}
        cardId={props.cardId}
        sessionKey={props.sessionKey}
        turnId={props.turnId}
      />
    </If>
  );
}

function renderFoldedThinking(
  item: () => Extract<FoldedProcessItem, { kind: "thinking" }>,
  pane: LivePane,
  sessionKey: () => string | null | undefined,
  prefix = "",
): JSX.Element {
  const text = () => {
    const current = item();
    return current.roundId ? livePaneThinking(pane, current.roundId) : current.text;
  };
  return (
    <ThinkingBlock
      pane={typeof pane === "function" ? 1 : pane}
      sessionKey={sessionKey()}
      partKey={`${prefix}${item().key}`}
      text={text}
      kind={item().reasoningKind}
      live={item().live}
      startedAt={item().startedAt}
    />
  );
}

/**
 * One ordered transcript item, drawn the same way whether it is live or
 * persisted. Only plain text renders directly; all non-text process steps
 * render inside a collapsed thinking toggle or folded process group.
 */
function TranscriptItemView(props: {
  item: TranscriptItem;
  turn?: TranscriptTurnView;
  sessionKey?: string | null;
  turnId?: string;
  live?: boolean;
  preserveFullReply?: boolean;
  pane?: 0 | 1;
  livePane?: LivePane;
  ephemeral?: boolean;
  /** In the virtualized transcript an open group's steps are rows of their own. */
  stepsAsRows?: boolean;
  cardPrefix?: string;
  awaitingNext?: boolean;
}) {
  const pane = props.pane ?? 0;
  const activeLivePane: LivePane = props.livePane ?? pane;
  const prefix = () => props.cardPrefix ?? "";
  const textItem = () => (props.item.kind === "text" ? props.item : null);
  const thinkingItem = () => (props.item.kind === "thinking" ? props.item : null);
  const exploreItem = () => (props.item.kind === "explore" ? props.item : null);
  const subagentsItem = () => (props.item.kind === "subagents" ? props.item : null);
  return (
    <View style={{ width: "100%" }}>
      <If when={textItem()}>
        {item => (
          <AnswerMarkdown
            text={item().text}
            turn={props.turn}
            pane={pane}
            sessionKey={props.sessionKey}
            live={props.live}
            itemKey={item().key}
            preserveFullReply={props.preserveFullReply}
          />
        )}
      </If>
      <If when={thinkingItem()}>
        {item => (
          <ThinkingBlock
            pane={pane}
            sessionKey={props.sessionKey}
            partKey={`${prefix()}${item().key}`}
            text={
              item().roundId
                ? () => livePaneThinking(activeLivePane, item().roundId!)
                : item().text
            }
            kind={item().reasoningKind}
            live={item().live}
            startedAt={item().startedAt}
          />
        )}
      </If>
      <If when={subagentsItem()}>
        {item => (
          <SubagentCardGrid
            calls={item().calls}
            turnId={props.turnId ?? props.turn?.turnId}
            groupKey={`${prefix()}${item().key}`}
            sessionKey={props.sessionKey ?? null}
            pane={pane}
            live={props.live}
            ephemeral={props.ephemeral}
          />
        )}
      </If>
      <If when={exploreItem()}>
        {item => (
          <ExploreGroupCard
            items={item().items}
            calls={item().calls}
            cardId={`${prefix()}${item().key}`}
            stateOf={persistedToolState}
            renderThinking={entry => renderFoldedThinking(entry, activeLivePane, () => props.sessionKey, prefix())}
            renderTool={(entry, cardId) => (
              <SessionTranscriptTool
                call={entry().call}
                cardId={cardId()}
                pane={pane}
                ephemeral={props.ephemeral}
                sessionKey={props.sessionKey ?? null}
                turnId={props.turnId ?? ""}
                live={props.live}
              />
            )}
            renderLivePreview={call => (
              <SessionLiveVisualizePreview
                call={call}
                pane={pane}
                sessionKey={props.sessionKey ?? null}
                turnId={props.turnId ?? props.turn?.turnId ?? ""}
              />
            )}
            live={props.live}
            awaitingNext={props.awaitingNext}
            inlineSteps={!props.stepsAsRows}
          />
        )}
      </If>
    </View>
  );
}

/**
 * Calm, zero-jump waiting row shown immediately after sending a message (before
 * TTFT) and between finished tool rounds while waiting for the next LLM chunk.
 */
function TurnWaitingIndicator(props: {
  startedAt?: () => number | undefined;
  enterDelay?: number;
  accessibilityLabel: string;
}) {
  const enter = isHeadlessMotionSync()
    ? null
    : liveBlockEnterMotion({ travel: 4, duration: 180, delay: props.enterDelay ?? 0 });
  return (
    <View
      accessibilityLabel={props.accessibilityLabel}
      style={[
        transcriptRowStyle(false),
        {
          minHeight: compactLayout() ? layout.touchTarget : controlHeight.sm,
          paddingVertical: 0,
        },
        enter?.style,
      ]}
    >
      <TranscriptRowIconSlot>
        <BrandSpinner size={12} color={stateColor("working")} variant="matrix" />
      </TranscriptRowIconSlot>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexShrink: 1, minWidth: 0 }}>
        <ActiveFlowText
          active={() => true}
          text={() => tr("state.waiting")}
          mutedColor={() => palette().textMuted}
          brightColor={() => palette().text}
          style={textStyle("label", { color: palette().textMuted, tabular: true })}
        />
        <ElapsedDurationText
          startedAt={props.startedAt}
          minSeconds={2}
          style={{
            ...textStyle("caption", { color: tintedInk(palette().textMuted, 0.72), tabular: true }),
          }}
        />
      </View>
    </View>
  );
}

/** Avoid joining the full answer on mount. BTW needs visible text for insertion. */
function turnHasAssistantText(turn: unknown, visibleOnly = false): boolean {
  if (!turn || typeof turn !== "object") return false;
  const view = turn as { items?: ReadonlyArray<{ kind?: string; text?: string }> };
  if (Array.isArray(view.items)) {
    for (const item of view.items) {
      if (item?.kind === "text" && typeof item.text === "string" &&
          (visibleOnly ? stripVisualizeDirectives(item.text) : item.text).trim().length > 0) {
        return true;
      }
    }
    return false;
  }
  return turnAnswerText(turn).length > 0;
}

/** Keep leading indentation when quoting a code block. */
function turnAnswerText(turn: unknown): string {
  return turnParts(turn)
    .filter(part => part.role === "assistant")
    .map(part => stripVisualizeDirectives(part.text))
    .filter(Boolean)
    .join("\n\n")
    .trimEnd();
}

function insertBtwExchange(turnId: string, answer: string): boolean {
  const entry = sideQuestionHistory().find(item => item.turnId === turnId);
  if (!entry || entry.state !== "done" || !answer || sideQuestionClosing()) return false;
  const { parentSessionId, deviceId, workspaceId } = entry;
  const key = sessionKey(parentSessionId, deviceId);
  // BTW occupies the second pane, including when it was launched from a split.
  // Reopen that parent before focusing, never append to the other visible chat.
  if (activeSessionKey() !== key) {
    const parent = sessionSummaryOnDevice(parentSessionId, deviceId);
    if (!isSessionArchived(parent) && (parent || fleetSessionRow(deviceId, parentSessionId))) {
      selectSession(parentSessionId, deviceId, workspaceId);
    }
    if (activeSessionKey() !== key) {
      pushToast(tr("btw.parentUnavailable"), "warning");
      return false;
    }
  }
  const quote = [
    `**${tr("btw.quoteTitle")}**`,
    ...(entry.question ? [`**${tr("btw.quoteQuestion")}**`, entry.question] : []),
    `**${tr("btw.quoteAnswer")}**`,
    answer,
  ].join("\n\n");
  captureSessionDraft(key).update(draft => ({ ...draft, text: appendTranscriptQuote(draft.text, quote) }));
  // On phones the side question is a modal. Keep keyboard focus inside it.
  if (!compactLayout()) {
    focusPane(0);
    queueMicrotask(() => {
      if (activeSessionKey() === key) paneRuntimeFor("primary")?.focusInput();
    });
  }
  return true;
}

function BtwInsertButton(props: { turn: unknown; turnId: string }) {
  const insertedId = signal("");
  const inserted = () => insertedId() === props.turnId;
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(timer));
  return (
    <IconButton
      icon={inserted() ? "check" : "corner-down-left"}
      boxSize={messageActionSize()}
      iconSize={flowMetadata.metadataIconSize}
      testID={`btw-insert-${props.turnId}`}
      accessibilityLabel={tr(inserted() ? "btw.inserted" : "btw.insert")}
      tooltip={tr(inserted() ? "btw.inserted" : "btw.insert")}
      onPress={() => {
        const id = props.turnId;
        if (inserted() || !insertBtwExchange(id, turnAnswerText(props.turn))) return;
        insertedId.set(id);
        clearTimeout(timer);
        timer = setTimeout(() => insertedId.set(""), 1500);
      }}
    />
  );
}

function turnTokenLabel(turn: unknown): string {
  if (!turn || typeof turn !== "object") return "";
  const usage = (turn as Record<string, unknown>).tokenUsage ?? (turn as Record<string, unknown>).token_usage;
  if (!usage || typeof usage !== "object") return "";
  const record = usage as Record<string, unknown>;
  const input = record.inputTokens ?? record.input_tokens;
  const output = record.outputTokens ?? record.output_tokens;
  const cached = record.cachedTokens ?? record.cached_tokens;
  const parts: string[] = [];
  if (typeof input === "number") parts.push(tr("chat.tokensIn", { count: formatTokens(input) }));
  if (typeof output === "number") parts.push(tr("chat.tokensOut", { count: formatTokens(output) }));
  if (typeof cached === "number") parts.push(tr("chat.tokensCached", { count: formatTokens(cached) }));
  return parts.join(" · ");
}

/** Older hosts only supplied the original model, duration and token counts. */
function turnMetadataLabel(turn: unknown, prefs: TurnFooterPreferences | null | undefined): string {
  if (prefs === undefined) return "";
  const parts: string[] = [];
  if (!prefs || prefs.model) parts.push(turnEffectiveModel(turn) ?? "");
  if (!prefs || prefs.duration) parts.push(formatCompactDuration(turnDurationMs(turn)));
  if (!prefs || prefs.token_usage) parts.push(turnTokenLabel(turn));
  if (prefs?.ttft) {
    const ttft = formatTtft(turnTtftMs(turn));
    if (ttft) parts.push(tr("chat.turnTtft", { value: ttft }));
  }
  if (prefs?.output_rate) {
    const rate = formatRate(turnOutputRate(turn));
    if (rate) parts.push(tr("chat.turnRate", { value: rate }));
  }
  return parts.filter(Boolean).join(" · ");
}

function WhiteboardTurnReview(props: { turnId: () => string; sessionKey: () => string; attached: () => boolean; pane: 0 | 1 }) {
  const receipt = signal<Awaited<ReturnType<typeof chatBoardReview>>>(null);
  const unavailable = signal(false);
  let ticket = 0;
  cleanup(() => { ticket++; });
  effect(() => {
    const current = ++ticket;
    const owner = boardOwnerForPane(props.pane);
    receipt.set(null);
    unavailable.set(false);
    const turnId = props.turnId();
    const attached = props.attached();
    if (owner && owner.key === props.sessionKey()) void chatBoardReview(owner, props.pane, turnId, attached).then(review => {
      if (current === ticket) receipt.set(review);
    }).catch(() => {
      if (attached && current === ticket) unavailable.set(true);
    });
  });
  const open = (action: "view" | "preview" | "apply") => {
    const review = receipt();
    if (review) openSessionReview(props.turnId(), props.sessionKey(), review.id, action);
  };
  return <If when={receipt()} else={<If when={unavailable()}><Text style={textStyle("caption")}>{tr("board.unavailable")}</Text></If>}>
    {review => <View style={{ gap: space.xs, alignItems: "flex-start", paddingVertical: space.xs, maxWidth: "100%" }}>
      <If when={review().summary}>{summary => <Text style={textStyle("caption")}>{summary()}</Text>}</If>
      <View style={{
        flexDirection: "row", flexWrap: "wrap", alignItems: "center", maxWidth: "100%",
        padding: space.hair, borderRadius: radii.md, borderCurve: "continuous",
        borderWidth: 1, borderColor: palette().borderSubtle, backgroundColor: palette().panelRaised,
      }}>
        <Button size="sm" variant="ghost" leadingIcon="eye" label={tr("common.preview")}
          accessibilityLabel={tr("board.preview")} tooltip={tr("board.preview")}
          style={{ paddingHorizontal: space.sm }} disabled={Boolean(requestedBoardReview())}
          onPress={() => open("preview")} />
        <Button size="sm" variant="ghost" leadingIcon="plus" label={tr("board.apply")}
          style={{ paddingHorizontal: space.sm }} disabled={Boolean(requestedBoardReview())}
          onPress={() => open("apply")} />
        <View style={{ paddingLeft: space.hair, borderLeftWidth: 1, borderColor: palette().borderSubtle }}>
          <IconButton size="sm" icon="panel-right" accessibilityLabel={tr("board.openReview")}
            tooltip={tr("board.openReview")} disabled={Boolean(requestedBoardReview())} onPress={() => open("view")} />
        </View>
      </View>
    </View>}
  </If>;
}

/** Settled turns keep copy and fork available even when every detail is hidden. */
function TurnFooter(props: {
  turn: unknown;
  preferences: TurnFooterReader;
  visible?: boolean;
  btw?: boolean;
  pane: 0 | 1;
}) {
  const secondary = props.pane === 1;
  const session = secondary ? secondarySessionKey : activeSessionKey;
  const running = secondary ? secondaryRunningTurnId : runningTurnId;
  const hasAnswer = computed(() => turnHasAssistantText(props.turn, props.btw));
  const turnId = computed(() => turnKeyOf(props.turn));
  const meta = computed(() => turnMetadataLabel(props.turn, props.preferences()));
  let copyTimer: ReturnType<typeof setTimeout> | null = null;
  cleanup(() => {
    if (copyTimer) {
      clearTimeout(copyTimer);
      copyTimer = null;
    }
  });
  const revealed = () => props.visible !== false || copiedBlock() === `answer-${turnId()}`;
  return (
    <MessageActionRow label={`turn-footer-${turnId()}`} visible={revealed()}
      style={{ marginLeft: -space.xs, flexWrap: "wrap", rowGap: space.xs, ...paintTransition(MOTION_DURATION.fast) }}
    >
      <If when={hasAnswer()}>
        <IconButton
          icon={copiedBlock() === `answer-${turnId()}` ? "check" : "copy"}
          boxSize={messageActionSize()}
          iconSize={flowMetadata.metadataIconSize}
          accessibilityLabel={`copy-answer-${turnId()}`}
          tooltip={tr("chat.copyAnswer")}
          onPress={() => {
            const text = turnAnswerText(props.turn).trimStart();
            if (!text) return;
            const id = turnId();
            void Clipboard.writeText(text).then(() => {
              copiedBlock.set(`answer-${id}`);
              if (copyTimer) clearTimeout(copyTimer);
              copyTimer = setTimeout(() => {
                copyTimer = null;
                if (copiedBlock() === `answer-${id}`) copiedBlock.set("");
              }, 1500);
            });
          }}
        />
      </If>
      <If when={props.btw && hasAnswer() && (props.turn as TranscriptTurnView).status === "done"}>
        <BtwInsertButton turn={props.turn} turnId={turnId()} />
      </If>
      <If when={!props.btw && !running() && !isSubagentSession(session()) ? turnId() : ""}>
        {id => (
          <IconButton
            icon="git-branch"
            boxSize={messageActionSize()}
            iconSize={flowMetadata.metadataIconSize}
            accessibilityLabel={`fork-turn-${id()}`}
            tooltip={tr("chat.forkFromHere")}
            onPress={() => void forkActiveSession(id(), props.pane)}
          />
        )}
      </If>
      <If when={meta()}>
        {text => (
          <Text style={{ ...textStyle("caption", { tabular: true }), marginLeft: space.xs, flexShrink: 1, minWidth: 0 }}>{text()}</Text>
        )}
      </If>
    </MessageActionRow>
  );
}

function failureDetailLines(failure: TurnFailure): string[] {
  const detail = failure.detail;
  if (!detail) return [];
  const lines: string[] = [];
  const read = (keys: string[]) => {
    for (const key of keys) {
      const value = detail[key];
      if (typeof value === "string" && value.trim()) return value.trim();
      if (typeof value === "number") return String(value);
    }
    return "";
  };
  const provider = read(["provider", "providerId", "provider_id"]);
  const code = read(["providerCode", "provider_code", "code", "errorCode", "error_code", "statusCode", "status_code", "httpStatus", "http_status"]);
  const requestId = read(["requestId", "request_id"]);
  if (provider) lines.push(tr("chat.failureProvider", { value: provider }));
  if (code) lines.push(tr("chat.failureCode", { value: code }));
  if (requestId) lines.push(tr("chat.failureRequest", { value: requestId }));
  return lines;
}

/** The recovery the host offers for an interrupted turn, when it recorded one. */
function interruptedRecoveryOf(turn: unknown): { generation: number } | null {
  if (!turn || typeof turn !== "object") return null;
  const recovery = (turn as Record<string, unknown>).recovery;
  if (!recovery || typeof recovery !== "object") return null;
  const record = recovery as Record<string, unknown>;
  if (record.status !== "interrupted") return null;
  const generation = record.executionGeneration ?? record.execution_generation;
  return typeof generation === "number" ? { generation } : null;
}

const resumingTurns = signal<ReadonlySet<string>>(new Set());

function recoveryTarget(pane: 0 | 1) {
  const sessionId = pane === 1 ? secondarySessionId() : activeSessionId();
  const deviceId = pane === 1 ? secondarySessionDevice() : activeSessionDevice();
  const workspaceId = (pane === 1 ? secondaryWorkspaceId() : activeSession()?.workspaceId ?? activeWorkspaceId()) ?? undefined;
  const workspace = pane === 1 ? secondaryWorkspaceRecord() : activeWorkspace();
  if (!sessionId || (workspace && workspace.id === workspaceId && isRemoteWorkspace(workspace))) return null;
  return { sessionId, deviceId, workspaceId, workspacePath: workspace && workspace.id === workspaceId ? workspace.rootPath : undefined };
}

function recoveryKey(target: ReturnType<typeof recoveryTarget>, turn: unknown): string {
  return target ? JSON.stringify([sessionKey(target.sessionId, target.deviceId), turnKeyOf(turn)]) : "";
}

async function resumeInterruptedTurn(turn: unknown, pane: 0 | 1): Promise<void> {
  const target = recoveryTarget(pane);
  const turnId = turnKeyOf(turn);
  const recovery = interruptedRecoveryOf(turn);
  const key = recoveryKey(target, turn);
  if (!target || !turnId || !recovery || resumingTurns().has(key)) return;
  resumingTurns.update(current => new Set([...current, key]));
  const isCurrent = () => recoveryKey(recoveryTarget(pane), turn) === key;
  try {
    await recoverInterruptedDialogTurn({
      sessionId: target.sessionId,
      dialogTurnId: turnId,
      executionGeneration: recovery.generation,
      ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
      ...(target.workspacePath ? { workspacePath: target.workspacePath } : {}),
    }, target.deviceId ? { target: target.deviceId } : undefined);
    if (isCurrent()) paneRuntimeFor(pane === 1 ? "secondary" : "primary")?.jumpToEnd(false);
  } catch (error) {
    if (isCurrent()) (pane === 1 ? secondaryTurnError : turnError).set(localizeHostError(error));
  } finally {
    resumingTurns.update(current => {
      const remaining = new Set(current);
      remaining.delete(key);
      return remaining;
    });
  }
}

/** Why a settled turn stopped and which recovery actions this session can offer. */
function TurnFailureNotice(props: { turn: unknown; failure: TurnFailure; pane?: 0 | 1; ephemeral?: boolean }) {
  const isSecondary = props.pane === 1;
  const reviewTarget = computed(() => {
    if (props.ephemeral) return null;
    const target = reviewParentTarget(props.pane ?? 0);
    return target && agentTypeOf(target.sessionId, target.deviceId) === "DeepReview" ? target : null;
  });
  const guidance = computed(() => reviewTarget() ? reviewRecoveryPresentation(props.failure) : null);
  const cancelled = computed(() => props.failure.status === "cancelled" || props.failure.status === "interrupted");
  const referenceDraft = computed(() => turnReferenceDraft(props.turn));
  const prompt = computed(() => referenceDraft()?.text ?? userPartsOf(props.turn)[0]?.text ?? "");
  const promptImages = computed(() => userImagesOf(props.turn));
  const title = computed(() => {
    const reason = guidance()?.reason;
    if (reason) return tr("session.turnStopped", { reason });
    if (props.ephemeral && cancelled()) return tr("btw.stopped");
    return tr(cancelled() ? "chat.turnInterrupted" : "chat.turnFailed");
  });
  const summary = computed(() => !guidance() && !cancelled() ? localizeHostError(props.failure.message) : "");
  const facts = computed(() => failureDetailLines(props.failure));
  const showDetails = () => !guidance()?.diagnostic && !cancelled() && Boolean(props.failure.message || facts().length);
  const isBusy = () =>
    props.ephemeral
      ? sideQuestion()?.state === "running"
      : Boolean(isSecondary ? secondaryRunningTurnId() : runningTurnId());
  const hasModelAction = computed(() => Boolean(guidance()?.modelAction));
  const hasGuidanceDiagnostic = computed(() => Boolean(guidance()?.diagnostic));
  const canResume = computed(() =>
    !props.ephemeral && Boolean(interruptedRecoveryOf(props.turn)) && Boolean(recoveryTarget(props.pane ?? 0)) && !isBusy(),
  );
  const canRetry = computed(() =>
    Boolean(prompt() || promptImages().length > 0 || referenceDraft()?.references.length) && !isBusy(),
  );
  const hasActions = computed(() =>
    hasModelAction() || hasGuidanceDiagnostic() || canResume() || canRetry(),
  );
  const primaryAction = computed(() => {
    if (hasModelAction()) return "model" as const;
    if (canResume()) return "resume" as const;
    if (canRetry()) return "retry" as const;
    if (hasGuidanceDiagnostic()) return "diagnostic" as const;
    return null;
  });
  const raw = computed(() => {
    try {
      return JSON.stringify({ error: props.failure.message, detail: props.failure.detail ?? null }, null, 2);
    } catch {
      return props.failure.message;
    }
  });
  return (
    <TurnNotice
      title={title()}
      summary={summary()}
      tone={cancelled() ? "muted" : "danger"}
      testID={`${isSecondary ? "secondary-" : ""}turn-notice-${turnKeyOf(props.turn)}`}
      detailsLabel={showDetails() ? tr("common.details") : undefined}
      facts={facts()}
      diagnostic={props.failure.message}
      diagnosticAction={<CopyChip partKey={`failure-${isSecondary ? "sec-" : ""}${turnKeyOf(props.turn)}`} text={raw()} />}
      actions={hasActions() ? (
        <>
          <If when={guidance()?.modelAction}>
            {label => (
              <SharedButton
                label={tr(label())}
                size="sm"
                pill={false}
                variant={primaryAction() === "model" ? "fill" : "quiet"}
                style={{
                  height: 24,
                  paddingHorizontal: primaryAction() === "model" ? space.sm : space.chip,
                  borderRadius: radii.sm,
                  borderWidth: 0,
                }}
                accessibilityLabel="review-recovery-model-settings"
                onPress={() => {
                  const target = reviewTarget();
                  if (target) openDeviceSettings("models", target.deviceId, "models");
                }}
              />
            )}
          </If>
          <If when={canResume()}>
            <SharedButton
              label={tr("chat.resume")}
              size="sm"
              pill={false}
              variant={primaryAction() === "resume" ? "fill" : "quiet"}
              style={{
                height: 24,
                paddingHorizontal: primaryAction() === "resume" ? space.sm : space.chip,
                borderRadius: radii.sm,
                borderWidth: 0,
              }}
              loading={resumingTurns().has(recoveryKey(recoveryTarget(props.pane ?? 0), props.turn))}
              accessibilityLabel={`${isSecondary ? "secondary-" : ""}resume-turn-${turnKeyOf(props.turn)}`}
              onPress={() => void resumeInterruptedTurn(props.turn, props.pane ?? 0)}
            />
          </If>
          <If when={canRetry()}>
            <SharedButton
              label={tr("common.tryAgain")}
              size="sm"
              pill={false}
              variant={primaryAction() === "retry" ? "fill" : "quiet"}
              style={{
                height: 24,
                paddingHorizontal: primaryAction() === "retry" ? space.sm : space.chip,
                borderRadius: radii.sm,
                borderWidth: 0,
              }}
              accessibilityLabel={`${props.ephemeral ? "btw-" : isSecondary ? "secondary-" : ""}retry-turn-${turnKeyOf(props.turn)}`}
              onPress={() => {
                const preserved = userImagesToAttachments(promptImages());
                const references = referenceDraft()?.references;
                if (props.ephemeral) {
                  focusPane(1);
                  for (const img of preserved) addSideQuestionImageAttachment(img);
                  for (const ref of references ?? []) addSideQuestionSessionReference(ref);
                  submitSideQuestionPrompt(prompt());
                  return;
                }
                if (isSecondary) {
                  focusPane(1);
                  paneRuntimeFor("secondary")?.jumpToEnd(false);
                  void sendSecondaryTurn(prompt(), undefined, { attachments: preserved, references: references ?? [] });
                  return;
                }
                paneRuntimeFor("primary")?.jumpToEnd(false);
                void sendTurn(prompt(), undefined, { attachments: preserved, files: [], references: references ?? [] });
              }}
            />
          </If>
          <If when={guidance()?.diagnostic}>
            {diagnostic => (
              <IconButton
                icon="copy"
                size="sm"
                tooltip={tr("review.recovery.copyDiagnostics")}
                accessibilityLabel={tr("review.recovery.copyDiagnostics")}
                testID="review-recovery-copy-diagnostics"
                onPress={() => {
                  void Clipboard.writeText(diagnostic()).then(
                    () => pushToast(tr("common.copied"), "success"),
                    () => pushToast(tr("review.recovery.copyFailed"), "warning"),
                  );
                }}
              />
            )}
          </If>
        </>
      ) : undefined}
    >
      <If when={guidance()?.constraint}>
        {constraint => <Text style={textStyle("caption", { color: palette().textMuted })}>{constraint()}</Text>}
      </If>
    </TurnNotice>
  );
}

function SessionEmptyFrame(props: {
  testID?: string;
  width?: number;
  maxWidth?: number;
  children?: JSX.Element;
}) {
  const inset = () =>
    props.width && props.width > 0 ? Math.min(sessionsPadX(), Math.floor(props.width / 8)) : sessionsPadX();
  const contentWidth = () =>
    props.width && props.width > 0 ? Math.max(1, props.width - 2 * inset()) : undefined;
  return (
    <View
      testID={props.testID}
      style={{
        flexGrow: 1,
        justifyContent: "center",
        alignItems: "center",
        paddingVertical: space.x3l,
        paddingHorizontal: contentWidth() ? 0 : space.lg,
        width: contentWidth() ?? "100%",
        maxWidth: props.maxWidth ?? 560,
        alignSelf: "center",
      }}
    >
      {props.children}
    </View>
  );
}

function WelcomeStudio(props: {
  loading: boolean;
  width: number;
  sessionId?: () => string | null;
  deviceId?: () => string;
  testID?: string;
  greetingTestID?: string;
}) {
  const sid = () => (props.sessionId ? props.sessionId() : activeSessionId());
  const dev = () => (props.deviceId ? props.deviceId() : activeSessionDevice());
  const showAssistant = () => !compactLayout() && agentTypeOf(sid(), dev()) === "Claw";
  const narrow = () => props.width > 0 && props.width < 460;
  const hour = new Date().getHours();
  const greeting = () => tr(hour >= 5 && hour < 12 ? "welcome.assistant.morning"
    : hour >= 12 && hour < 18 ? "welcome.assistant.afternoon"
      : hour >= 18 && hour < 23 ? "welcome.assistant.evening" : "welcome.assistant.night");
  return (
    <SessionEmptyFrame
      testID={props.testID ?? "session-welcome"}
      width={props.width}
      maxWidth={showAssistant() ? 640 : 520}
    >
      <ConversationGreeting
        title={props.loading ? tr("common.loading") : showAssistant() ? greeting() : tr("sessions.welcomeTitle")}
        loading={props.loading}
        narrow={narrow()}
        avatar={showAssistant() ? <AssistantAvatar size={narrow() ? 40 : 56} /> : undefined}
        markColor={palette().text}
        titleTestID={props.greetingTestID ?? "assistant-welcome-greeting"}
        titleStyle={showAssistant() ? textStyle("welcome") : {
          color: props.loading ? palette().textMuted : palette().text,
          fontSize: textSize(narrow() ? 18 : 22),
          lineHeight: textLineHeight(narrow() ? 18 : 22, 1.28),
          letterSpacing: textTracking(narrow() ? 18 : 22),
        }}
      />
    </SessionEmptyFrame>
  );
}

function ConversationWelcome(props: {
  loading: boolean;
  sessionId?: () => string | null;
  deviceId?: () => string;
  testID?: string;
  greetingTestID?: string;
}) {
  const width = signal(0);
  return <Scroll
    wheelLineHeight={desktopWheelLineHeight()}
    smoothWheel
    onLayout={event => width.set(event.bounds.size.width)}
    style={{ flex: 1, minHeight: 0 }}
    contentStyle={{ flexGrow: 1, paddingTop: space.xl, paddingBottom: space.x3l }}
  >
    <WelcomeStudio
      loading={props.loading}
      width={width()}
      sessionId={props.sessionId}
      deviceId={props.deviceId}
      testID={props.testID}
      greetingTestID={props.greetingTestID}
    />
  </Scroll>;
}

function DesktopWelcome() {
  const width = signal(0);
  const stillPhrase = () => tr("welcome.desktop.yourSpace");
  const phrases = () => [
    tr("welcome.desktop.impossible"), tr("welcome.desktop.dreams"), stillPhrase(),
    tr("welcome.desktop.think"), tr("welcome.desktop.ideas"),
    tr("welcome.desktop.create"), tr("welcome.desktop.explore"),
  ];
  return <View testID="session-welcome" onLayout={event => width.set(event.bounds.size.width)}
    style={{ flex: 1, minHeight: 0, alignItems: "center", justifyContent: "center",
      paddingHorizontal: width() <= 560 ? space.lg : space.xxl,
      paddingTop: space.xxl, paddingBottom: Math.max(space.xxl, windowSize().height * 0.12) }}>
    <WelcomeGreeting brand={`OpenBitFun${tr("welcome.desktop.separator")}`}
      density={width() <= 400 ? "tiny" : width() <= 560 ? "compact" : "regular"}
      phrases={phrases()} stillPhrase={stillPhrase()} />
  </View>;
}

/** Subtle elevated floating circular scroll-to-bottom control with a linear fade. */
function LatestPill(props: { visible: () => boolean; onPress: () => void; accessibilityLabel?: string }) {
  const initialVisible = untracked(props.visible);
  const mounted = signal(initialVisible);
  const progress = createAnimatedValue(initialVisible ? 1 : 0);
  let activeAnim: CompositeAnimation | null = null;
  let seq = 0;

  effect(() => {
    const show = props.visible();
    seq += 1;
    const ticket = seq;
    activeAnim?.stop();
    activeAnim = null;

    if (isHeadlessMotionSync()) {
      mounted.set(show);
      progress.set(show ? 1 : 0);
      return;
    }

    if (show) mounted.set(true);
    else if (!untracked(mounted)) return;
    activeAnim = Animated.timing(progress, {
      toValue: show ? 1 : 0,
      duration: motionReduced() ? REDUCED_MOTION_FADE_MS : MOTION_DURATION.fast,
      easing: MOTION_LINEAR,
    });
    void activeAnim.start(({ finished }) => {
      if (seq !== ticket) return;
      activeAnim = null;
      if (finished && !show && !untracked(props.visible)) mounted.set(false);
    });
  });
  cleanup(() => {
    seq += 1;
    activeAnim?.stop();
    activeAnim = null;
  });

  const translateY = progress.interpolate({ inputRange: [0, 1], outputRange: [8, 0] });
  const scale = progress.interpolate({ inputRange: [0, 1], outputRange: [0.9, 1] });
  const size = () => (compactLayout() ? 36 : controlHeight.md);
  return (
    <If when={mounted()}>
      <NativeButton
        accessibilityLabel={props.accessibilityLabel ?? "Latest"}
        tooltip={resolveTooltip(tr("sessions.latest"))}
        hitSlop={compactLayout() ? touchSlop(36) : undefined}
        onPress={props.onPress}
        style={{
          position: "absolute",
          bottom: space.sm,
          ...(compactLayout() ? { right: space.md } : { alignSelf: "center" }),
          width: size(),
          height: size(),
          alignItems: "center",
          justifyContent: "center",
          borderRadius: radii.pill,
          borderCurve: "continuous",
          borderWidth: 1,
          borderColor: palette().borderStrong,
          // Opaque elevated surface keeps macOS shadows on the unmasked 120Hz
          // shadowPath fast path and avoids live backdrop blur over the scrolling list.
          backgroundColor: palette().surfaceElevated,
          boxShadow: palette().shadowOverlay,
          opacity: progress,
          transform: motionReduced() ? undefined : [{ translateY }, { scale }],
          pointerEvents: props.visible() ? "auto" : "none",
          transformOrigin: "bottom center",
          cursor: "pointer",
          userSelect: "none",
          ...pressTransition(MOTION_DURATION.fast),
        }}
        hoverStyle={{ backgroundColor: palette().panelHover }}
        activeStyle={tactileActiveStyle(0.95)}
        focusVisibleStyle={focusRingStyle()}
      >
        <Icon name="arrow-down" size={14} color={palette().text} />
      </NativeButton>
    </If>
  );
}

function openTurnChangesReview(
  turnId: string,
  changes: NonNullable<TranscriptTurnView["fileChanges"]>,
  initialFilePath?: string,
  target?: { sessionId?: string; workspaceId?: string; workspacePath?: string },
): void {
  const sessionId = target?.sessionId ?? activeSessionId();
  if (!sessionId || changes.length === 0) return;
  turnChangesReview.set({
    sessionId,
    turnId,
    workspaceId: target?.workspaceId ?? (activeWorkspaceId() ?? undefined),
    workspacePath: target?.workspacePath ?? (activeWorkspaceRoot() || undefined),
    changes,
    selectedPath: initialFilePath || changes[0]!.filePath,
  });
}

/** Tracks a turnId that just transitioned from live → settled so its new notice/file-changes settle smoothly once. */
const recentlySettledTurnId = signal<string>("");
let recentlySettledTimer: ReturnType<typeof setTimeout> | null = null;

function markRecentlySettledTurn(turnId: string): void {
  if (!turnId || isHeadlessMotionSync()) return;
  recentlySettledTurnId.set(turnId);
  if (recentlySettledTimer) clearTimeout(recentlySettledTimer);
  recentlySettledTimer = setTimeout(() => {
    recentlySettledTimer = null;
    if (recentlySettledTurnId() === turnId) recentlySettledTurnId.set("");
  }, 600);
}

/**
 * Unified text row renderer for both live streaming and settled persisted turns.
 * Subscribes directly to the round's fine-grained text signal while live, then
 * hands off in place to `row().text` on settle without unmounting `<TextView>`.
 */
function TranscriptTextRow(props: {
  row: () => Extract<TranscriptBlockRow, { kind: "text" }>;
  pane: 0 | 1;
  onTailResize?: (deltaHeight: number) => void;
  /** Find-in-conversation highlight (`transcriptSearchRowKey`), "" for none. */
  searchKey?: string;
}) {
  const resolvedText = computed(() => {
    const current = props.row();
    if (!current.live || !current.liveSlice) {
      return current.text ?? "";
    }
    const full = livePaneText(current.liveSlice.pane, current.liveSlice.roundId);
    const start = Math.min(full.length, Math.max(0, current.liveSlice.start));
    const end =
      current.liveSlice.end !== undefined
        ? Math.min(full.length, Math.max(start, current.liveSlice.end))
        : full.length;
    return full.slice(start, end);
  });
  const reveal = createAnswerReveal(
    resolvedText,
    () => `${props.row().sessionKey}/${props.row().key}`,
    () => props.row().live,
    () => {
      const slice = props.row().liveSlice;
      if (!slice || typeof slice.pane === "function") return true;
      const started = liveTextStartedAt(slice.pane, slice.roundId, slice.start);
      return started !== undefined && Date.now() - started < 500;
    },
    props.onTailResize,
  );
  return (
    <If when={hasVisibleTextFrom(resolvedText())}>
      <AnswerMarkdown
        text={reveal.text()}
        reveal={reveal}
        live={props.row().live}
        turn={props.row().transcriptTurn}
        pane={props.pane}
        sessionKey={props.row().sessionKey}
        itemKey={props.row().itemKey}
        searchKey={props.searchKey}
        preserveFullReply={
          props.row().preserveFullReply ||
          props.row().live ||
          liveStreamedTurnIds.has(props.row().turnId)
        }
      />
    </If>
  );
}

/**
 * One recycled virtualized cell inside `<List>`. Every branch reads `props.row()`
 * reactively and keeps per-item state external, so cell recycling across turns
 * and item kinds never leaks stale UI state.
 */
function TranscriptBlockCell(props: {
  footerPreferences: TurnFooterReader;
  row: () => TranscriptBlockRow;
  pane?: 0 | 1;
  livePane?: LivePane;
  ephemeral?: boolean;
  hoveredTurnKey: Signal<string>;
  searchRowKey: (rowKey: string) => string;
  turnChangesTarget?: () => { sessionId?: string; workspaceId?: string; workspacePath?: string } | undefined;
  onTailResize?: (deltaHeight: number) => void;
  isScrolling?: () => boolean;
  /** The node of a folded group's first step row, so the pane can reveal it once opened. */
  onFoldStepView?: (groupCardId: string, el: ViewRef | null) => void;
}) {
  const contentWidth = SessionColumnWidth();
  const isSecondary = props.pane === 1;
  const activeLivePane: LivePane = props.livePane ?? (props.pane ?? 0);
  const hoveredSignal = props.hoveredTurnKey;
  const turnKey = () => props.row().turnKey;
  const userRow = () => {
    const r = props.row();
    return r.kind === "user" ? r : null;
  };
  const textRow = () => {
    const r = props.row();
    return r.kind === "text" ? r : null;
  };
  const itemRow = () => {
    const r = props.row();
    return r.kind === "item" ? r : null;
  };
  const groupStepRow = () => {
    const r = props.row();
    return r.kind === "groupStep" ? r : null;
  };
  const figuresRow = () => {
    const r = props.row();
    return r.kind === "figures" ? r : null;
  };
  const failureRow = () => {
    const r = props.row();
    return r.kind === "failure" ? r : null;
  };
  const fileChangesRow = () => {
    const r = props.row();
    return r.kind === "fileChanges" ? r : null;
  };
  const footerRow = () => {
    const r = props.row();
    return r.kind === "footer" ? r : null;
  };
  const searchKey = computed(() => props.searchRowKey(props.row().key));
  const initialRow = untracked(props.row);
  const settleEnter =
    !isHeadlessMotionSync() &&
    (initialRow.kind === "failure" || initialRow.kind === "fileChanges") &&
    Boolean(initialRow.turnId) &&
    untracked(recentlySettledTurnId) === initialRow.turnId
      ? liveBlockEnterMotion({ travel: 4, duration: 185 })
      : null;

  return (
    <View style={{ width: "100%", alignItems: "center" }}>
      <View
        accessibilityLabel={
          userRow()?.accessibilityLabel ??
          (props.ephemeral && !userRow() && !failureRow() && !footerRow()
            ? "side-question-answer"
            : undefined)
        }
        onMouseEnter={() => {
          if (!props.isScrolling?.()) hoveredSignal.set(turnKey());
        }}
        onMouseLeave={() => {
          if (hoveredSignal() === turnKey()) hoveredSignal.set("");
        }}
        style={{
          width: "100%",
          maxWidth: contentWidth(),
          paddingTop: props.row().topGap,
        }}
      >
        <If when={userRow()}>
          {r => (
            <UserBubble
              partKey={r().partKey}
              text={r().text}
              timestamp={r().timestamp}
              turnId={r().turnId}
              historyAction={r().historyAction}
              showCopy={r().showCopy}
              images={r().images}
              referenceDraft={r().referenceDraft}
              pane={props.pane}
              isScrolling={props.isScrolling}
              searchKey={searchKey()}
            />
          )}
        </If>
        <If when={isAcpAgentType(userRow()?.agentType)}>
          <View
            testID={`turn-acp-agent-${userRow()?.turnId}`}
            style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingTop: space.sm }}
          >
            <Icon name="agent" size={space.md} color={palette().textSecondary} />
            <Text style={{ ...textStyle("caption", { color: palette().textSecondary }), numberOfLines: 1, textOverflow: "ellipsis", flexShrink: 1 }}>
              {agentLabel(userRow()?.agentType ?? "")}
            </Text>
          </View>
        </If>

        <If when={textRow()}>
          {r => <TranscriptTextRow row={r} pane={props.pane ?? 0} searchKey={searchKey()} onTailResize={props.onTailResize} />}
        </If>

        <If when={itemRow()}>
          {r => (
            <TranscriptItemView
              item={r().item}
              turn={r().transcriptTurn}
              sessionKey={r().sessionKey}
              turnId={r().turnId}
              live={r().live}
              cardPrefix={r().cardPrefix}
              awaitingNext={r().awaitingNext}
              preserveFullReply={r().preserveFullReply || liveStreamedTurnIds.has(r().turnId)}
              pane={props.pane}
              livePane={activeLivePane}
              ephemeral={props.ephemeral}
              stepsAsRows={true}
            />
          )}
        </If>

        <If when={groupStepRow()}>
          {r => (
            <FoldedGroupStep
              entry={r().entry}
              groupCardId={r().groupCardId}
              index={r().index}
              first={r().first}
              stateOf={persistedToolState}
              viewRef={el => {
                const step = untracked(groupStepRow);
                if (step?.first) props.onFoldStepView?.(step.groupCardId, el);
              }}
              renderThinking={entry => renderFoldedThinking(entry, activeLivePane, () => r().sessionKey, r().cardPrefix ?? "")}
              renderTool={(entry, cardId) => (
                <SessionTranscriptTool
                  call={entry().call}
                  cardId={cardId()}
                  pane={props.pane ?? 0}
                  ephemeral={props.ephemeral}
                  sessionKey={r().sessionKey}
                  turnId={r().turnId}
                  live={r().live}
                />
              )}
            />
          )}
        </If>

        <If when={figuresRow()}>
          {r => (
            <View style={{ width: "100%", minWidth: 0, gap: space.xs }}>
              <Each of={r().figures} key={fig => fig.path}>
                {fig => (
                  <InlineFigure
                    figure={fig()}
                    sessionKey={r().sessionKey}
                    turn={r().transcriptTurn}
                    turnId={r().turnId}
                    onOpenPath={path => openSessionPath(path, props.pane, r().sessionKey)}
                    captureSession={() => captureFigureSession(props.pane ?? 0, r().sessionKey)}
                  />
                )}
              </Each>
            </View>
          )}
        </If>

        <If when={failureRow()}>
          {r => (
            <View accessibilityLabel={props.ephemeral ? "side-question-state" : undefined} style={settleEnter?.style}>
              <TurnFailureNotice turn={r().turn} failure={r().failure} pane={props.pane} ephemeral={props.ephemeral} />
            </View>
          )}
        </If>

        <If when={fileChangesRow()}>
          {r => (
            <View style={settleEnter?.style}>
              <TurnFileChangesCard
                turnId={r().turnId}
                changes={r().changes}
                onReview={filePath =>
                  openTurnChangesReview(
                    r().turnId,
                    r().changes,
                    filePath,
                    props.turnChangesTarget?.(),
                  )
                }
              />
            </View>
          )}
        </If>

        <If when={footerRow()}>
          {r => (
            <If
              when={Boolean(r().live)}
              else={
                <>
                  <If when={r().whiteboardSessionKey}>
                    {key => <WhiteboardTurnReview turnId={() => r().turnId} sessionKey={key} attached={() => Boolean(r().attachedWhiteboard)} pane={isSecondary ? 1 : 0} />}
                  </If>
                  <TurnFooter
                    preferences={props.footerPreferences}
                    pane={props.pane ?? 0}
                    turn={r().turn}
                    visible={hoveredSignal() === r().turnKey || compactLayout()}
                    btw={r().ephemeral || props.ephemeral}
                  />
                </>
              }
            >
              <If when={r().liveMode === "waiting"} else={<View style={{ height: controlHeight.xs }} />}>
                <TurnWaitingIndicator
                  startedAt={r().waitingStartedAt}
                  accessibilityLabel={r().waitingAccessibilityLabel ?? "turn-waiting-indicator"}
                  enterDelay={r().waitingEnterDelay ?? 0}
                />
              </If>
            </If>
          )}
        </If>
      </View>
    </View>
  );
}

function collapsedExcerpt(text: string, maxChars: number): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars - 1).trimEnd()}…`;
}

function turnPromptExcerpt(turn: unknown): string {
  const combined = userPartsOf(turn)
    .map(part => part.text.trim())
    .filter(Boolean)
    .join(" ");
  return collapsedExcerpt(combined, 140);
}

function turnReplyExcerpt(turn: unknown): string {
  const combined = responsePartsOf(turn)
    .map(part => part.text.trim())
    .filter(Boolean)
    .join(" ");
  return plainMarkdownExcerpt(combined, 220);
}

function turnJumpPreviewFromRow(row: { key: string; turn: unknown } | undefined): TurnJumpPreviewData | null {
  if (!row) return null;
  return {
    prompt: turnPromptExcerpt(row.turn),
    reply: turnReplyExcerpt(row.turn),
    timestamp: turnTimestampOf(row.turn),
  };
}

interface SessionTranscriptListProps {
  pane: 0 | 1;
  composer: ComposerSlashPane;
  stageTestID: string;
  hoveredTurnKey: Signal<string>;
  searchRowKey: (rowKey: string) => string;
  turnChangesTarget?: () => { sessionId?: string; workspaceId?: string; workspacePath?: string } | undefined;
  isBtw?: boolean;
  ephemeral?: boolean;
  livePane?: LivePane;
  hideRail?: () => boolean;
  paddingHorizontal?: () => number;
  sessionKey: () => string;
  isLoadingEmpty: () => boolean;
  onCommitSession?: (key: string) => void;
  blocks: () => TranscriptBlockProjection;
  visibleTurnRows: () => TurnRow[];
  railTurnRows: () => TurnRow[];
  hasEarlier: () => boolean;
  loadingEarlier: () => boolean;
  onLoadEarlier: (options?: { force?: boolean }) => void;
  scrollController: TranscriptScrollController;
  onListRef: (ref: ListRef | undefined) => void;
  onViewableItemsChange: (viewableItems: ReadonlyArray<ViewToken<TranscriptBlockRow>>) => void;
  activeRailKey: () => string;
  onJumpTurn: (key: string) => void;
  railAccessibilityLabel: string;
  railTickPrefix: string;
  onJumpLatest: () => void;
  latestAccessibilityLabel?: string;
  empty?: () => boolean;
  emptyView?: (loading: () => boolean) => JSX.Element;
  notice: () => string;
  noticeAccessibilityLabel?: string;
  loadEarlierAccessibilityLabel: string;
  turnError: () => string;
  onDismissTurnError: () => void;
  sendNotice: () => string;
  sendNoticeAccessibilityLabel?: string;
  onDismissSendNotice: () => void;
}

type TranscriptStage = "settled" | "waiting-load" | "loading-shown";

interface TranscriptSnapshot {
  key: string;
  rows: ReadonlyArray<TranscriptBlockRow>;
  railRows: TurnRow[];
  hasEarlier: boolean;
  visibleTurnCount: number;
  showEmpty: boolean;
  showLoading: boolean;
}

/** Room kept under an opened folded group's first step, so the steps read as the expansion. */
const FOLDED_STEP_REVEAL_ROOM = 96;

/**
 * Single virtualized transcript list shared by Primary, Secondary Split, and BTW panes.
 * Guarantees identical scroll geometry, unified live/settled cells, non-text
 * folding, jump rail, latest pill and notices. Delay the loading placeholder
 * only, so a cached session can replace the current one in the same commit.
 */
function SessionTranscriptList(props: SessionTranscriptListProps) {
  const contentWidth = SessionColumnWidth();
  const composer = props.composer;
  const selection = useTranscriptSelection(composer.deviceId);
  const footerPreferences = useTurnFooterPreferences(composer.deviceId);
  const quote = (text: string) => {
    composer.draft.update(draft => appendTranscriptQuote(draft, text));
    focusPane(props.pane);
    composer.focus();
  };
  const btw = (text: string) => {
    if (props.isBtw) {
      quoteInSideQuestion(text);
      return;
    }
    const sessionId = composer.sessionId();
    if (!sessionId) return;
    openSideQuestion({
      sessionId,
      deviceId: composer.deviceId(),
      workspaceId: composer.workspaceId(),
      workspacePath: composer.workspace()?.rootPath,
    }, "", () => quoteInSideQuestion(text));
  };

  const initialKey = untracked(props.sessionKey);
  const initialLoading = untracked(props.isLoadingEmpty);
  const displayedKey = signal(initialKey);
  const stage = signal<TranscriptStage>(
    initialLoading ? (isHeadlessMotionSync() ? "loading-shown" : "waiting-load") : "settled",
  );
  const stageOpacity = createAnimatedValue(initialLoading && !isHeadlessMotionSync() ? 0 : 1);

  let lastLive: TranscriptSnapshot | null = null;
  let stageViewEl: ViewRef | undefined;
  let stageHeight = 0;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;

  const cancelGrace = () => {
    if (graceTimer !== null) clearTimeout(graceTimer);
    graceTimer = null;
  };
  const showStage = (next: "settled" | "loading-shown") => {
    stage.set(next);
    if (isHeadlessMotionSync() || motionReduced()) {
      stageOpacity.set(1);
      return;
    }
    // One short fade for both cached and newly loaded transcripts.
    stageOpacity.set(0.85);
    void stageOpacity.timing(1, {
      duration: motionDuration(MOTION_DURATION.sessionFadeInMobile, {
        desktopMs: MOTION_DURATION.sessionFadeInDesktop,
      }),
      easing: MOTION_LINEAR,
    });
  };

  effect(() => {
    const key = props.sessionKey();
    const switched = key !== untracked(displayedKey);
    if (switched) {
      cancelGrace();
      props.onCommitSession?.(key);
      lastLive = null;
      displayedKey.set(key);
    }
    const loading = props.isLoadingEmpty();
    const current = untracked(stage);
    if (isHeadlessMotionSync()) {
      stage.set(loading ? "loading-shown" : "settled");
      return;
    }
    if (!loading) {
      cancelGrace();
      if (switched || current !== "settled") showStage("settled");
      return;
    }
    if (!switched && (graceTimer !== null || current === "loading-shown")) return;
    stage.set("waiting-load");
    graceTimer = setTimeout(() => {
      graceTimer = null;
      if (untracked(displayedKey) === key && untracked(props.isLoadingEmpty)) showStage("loading-shown");
    }, MOTION_DURATION.sessionLoadingGrace);
  });

  // The list, rail, header and empty state share the same snapshot during a flush.
  const activeSnapshot = computed<TranscriptSnapshot>(() => {
    const currentKey = props.sessionKey();
    const shownKey = displayedKey();
    // During the synchronous flush right after selectSession(B), hold A's last live
    // snapshot until the new key is committed.
    if (!isHeadlessMotionSync() && currentKey !== shownKey && lastLive && lastLive.key === shownKey) {
      return lastLive;
    }
    const blocks = props.blocks();
    const currentStage = stage();
    const showLoading = currentStage === "loading-shown";
    const showEmpty = showLoading || (Boolean(props.empty?.()) && Boolean(props.emptyView));
    const snap: TranscriptSnapshot = {
      key: shownKey,
      rows: blocks.rows,
      railRows: props.railTurnRows(),
      hasEarlier: props.hasEarlier(),
      visibleTurnCount: props.visibleTurnRows().length,
      showEmpty,
      showLoading,
    };
    if (currentKey === shownKey && (currentStage === "settled" || currentStage === "loading-shown")) {
      lastLive = snap;
    }
    return snap;
  });

  const railRows = computed(() => activeSnapshot().railRows);
  const turnRowsByKey = computed(() => {
    const map = new Map<string, TurnRow>();
    for (const row of railRows()) map.set(row.key, row);
    return map;
  });
  const isTransitioning = () => stage() === "waiting-load";
  props.scrollController.setStartReachHandler(() => {
    if (isTransitioning() || !props.hasEarlier() || props.loadingEarlier()) return;
    props.onLoadEarlier();
  });
  cleanup(() => {
    props.scrollController.setStartReachHandler(null);
    cancelGrace();
    void stageOpacity.stop();
  });
  // The list inserts a folded group's steps where the group sits and keeps the rows under the
  // click where they were, so opening a group near the bottom edge puts its steps below the
  // viewport: the chevron turns and nothing else appears until the reader scrolls by hand.
  const foldStepViews = new Map<string, ViewRef>();
  const revealFoldedSteps = (cardId: string, attempt = 0): void => {
    // Reading back through the transcript rather than following a live end: a following list
    // keeps the new rows in view by itself, while here they land under the click, off screen.
    if (props.scrollController.following()) return;
    const step = foldStepViews.get(cardId);
    const stageView = stageViewEl;
    if (!step || !stageView) {
      if (attempt < 2 && typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => revealFoldedSteps(cardId, attempt + 1));
      }
      return;
    }
    void Promise.all([step.measure(), stageView.measure()]).then(([stepBox, stageBox]) => {
      if (!stepBox || !stageBox || isTransitioning()) return;
      const readable = stageBox.pagePosition.y + stageBox.bounds.size.height - FOLDED_STEP_REVEAL_ROOM;
      const top = stepBox.pagePosition.y;
      if (top <= readable) return;
      props.scrollController.revealPoints(top - readable);
    });
  };
  cleanup(addFoldedGroupOpenListener(revealFoldedSteps));

  const renderHeader = () => (
    <If when={activeSnapshot().hasEarlier}>
      <View style={{ width: "100%", alignItems: "center", paddingTop: TRANSCRIPT_TURN_GAP }}>
        <View style={{ width: "100%", maxWidth: contentWidth(), gap: space.md }}>
          <View style={{ alignSelf: "center" }}>
            <Button
              label={props.loadingEarlier() ? tr("chat.loadingEarlier") : tr("chat.loadEarlier")}
              variant="ghost"
              size="xs"
              leadingIcon="history"
              loading={props.loadingEarlier()}
              accessibilityLabel={props.loadEarlierAccessibilityLabel}
              onPress={() => props.onLoadEarlier({ force: true })}
            />
          </View>
        </View>
      </View>
    </If>
  );

  const renderList = () => (
    <Each of={[displayedKey()]} key={k => k}>
      {() => {
        const startAtEnd = untracked(props.scrollController.following);
        return (
          <View style={{ flex: 1, minHeight: 0 }}>
            <List<TranscriptBlockRow>
              wheelLineHeight={desktopWheelLineHeight()}
              ref={el => {
                if (!untracked(isTransitioning)) {
                  props.scrollController.attach(el);
                  props.onListRef(el);
                }
              }}
              smoothWheel
              keyboardDismissMode={compactLayout() ? "on-drag" : undefined}
              scrollEventThrottle={0}
              viewabilityConfig={{ minimumViewTime: 80 }}
              style={{ flex: 1, minHeight: 0 }}
              each={activeSnapshot().rows}
              keyExtractor={row => row.key}
              estimatedItemSize={TRANSCRIPT_ESTIMATED_ITEM_SIZE}
              initialScrollAtEnd={startAtEnd}
              maintainVisibleContentPosition={{}}
              loadMoreAtStartThreshold={0.5}
              onLoadMoreAtStart={() => {
                if (!isTransitioning()) props.scrollController.handleLoadMoreAtStart();
              }}
              onWheel={e => {
                if (!isTransitioning()) props.scrollController.handleWheel(e);
              }}
              onMoveShouldSetResponderCapture={(e, gesture) => {
                if (!isTransitioning() && e.pointerType === "touch" && gesture.numberActiveTouches === 1 &&
                    gesture.dy > 8 && gesture.dy > Math.abs(gesture.dx)) {
                  props.scrollController.handleTouchPullStart();
                }
                return false;
              }}
              onScrollDragStart={props.scrollController.handleScrollDragStart}
              onScrollDragEnd={props.scrollController.handleScrollDragEnd}
              onMomentumStart={props.scrollController.handleMomentumStart}
              onMomentumEnd={props.scrollController.handleMomentumEnd}
              onScroll={event => {
                if (isTransitioning()) return;
                selection.scrolled(event.offset.y);
                props.scrollController.handleScroll(event);
              }}
              onViewableItemsChange={info => {
                if (!isTransitioning()) props.onViewableItemsChange(info.viewableItems);
              }}
              contentStyle={{
                paddingHorizontal: props.paddingHorizontal ? props.paddingHorizontal() : paneColumnPadX(railRows().length >= 2),
                paddingTop: space.xl - TRANSCRIPT_TURN_GAP,
                paddingBottom: shortTypingViewport() ? space.xs : space.x3l + space.md,
                gap: 0,
              }}
              header={renderHeader}
            >
              {row => (
                <TranscriptSelectionContext.Provider value={selection}>
                  <TranscriptBlockCell
                    footerPreferences={footerPreferences}
                    row={row}
                    pane={props.pane}
                    livePane={props.livePane}
                    ephemeral={props.ephemeral}
                    hoveredTurnKey={props.hoveredTurnKey}
                    searchRowKey={props.searchRowKey}
                    turnChangesTarget={props.turnChangesTarget}
                    onTailResize={delta => {
                      if (!isTransitioning()) props.scrollController.handleTailResize(delta);
                    }}
                    onFoldStepView={(groupCardId, el) => {
                      if (el) foldStepViews.set(groupCardId, el);
                      else foldStepViews.delete(groupCardId);
                    }}
                    isScrolling={props.scrollController.isScrolling}
                  />
                </TranscriptSelectionContext.Provider>
              )}
            </List>
          </View>
        );
      }}
    </Each>
  );

  return (
    <View style={{ flex: 1, minHeight: 0, position: "relative" }}>
      <FloatingNotice tone="info" accessibilityLabel={props.noticeAccessibilityLabel} message={props.notice()} />
      <FloatingNotice tone="warning" accessibilityLabel={props.sendNoticeAccessibilityLabel}
        message={props.sendNotice()} onDismiss={props.onDismissSendNotice} />
      <If when={props.turnError()}>
        {message => <FloatingNotice tone="danger" message={localizeHostError(message())} onDismiss={props.onDismissTurnError} />}
      </If>

      <View
        ref={el => {
          stageViewEl = el;
        }}
        onLayout={compactLayout() ? event => {
          // A keyboard can shrink the list without changing its offset or firing
          // onScroll. The controller only follows the tail for readers at the end.
          const height = event.bounds.size.height;
          if (height > 0 && height < stageHeight && !isTransitioning()) {
            props.scrollController.notifyContentChanged();
          }
          stageHeight = height;
        } : undefined}
        accessibilityElementsHidden={typingOnly()}
        testID={props.stageTestID}
        style={{
          flex: 1,
          minHeight: 0,
          position: "relative",
          opacity: typingOnly() ? 0 : stageOpacity,
          pointerEvents: isTransitioning() || typingOnly() ? "none" : "auto",
        }}
      >
        <If when={stage() !== "waiting-load"}>
          <If
            when={activeSnapshot().showEmpty}
            else={renderList()}
          >
            {props.emptyView ? (
              props.emptyView(() => activeSnapshot().showLoading)
            ) : (
              <View style={{ flex: 1, alignItems: "center", justifyContent: "center", paddingVertical: space.xxl }}>
                <BrandSpinner size={20} />
              </View>
            )}
          </If>

          <TranscriptSelectionToolbar selection={selection} onQuote={quote} onBtw={btw} />
          <If when={!props.hideRail?.()}>
            <TurnJumpRail
              rows={railRows}
              previewOf={key => turnJumpPreviewFromRow(turnRowsByKey().get(key))}
              activeKey={props.activeRailKey}
              onJump={props.onJumpTurn}
              accessibilityLabel={props.railAccessibilityLabel}
              tickPrefix={props.railTickPrefix}
            />
          </If>

          <LatestPill
            visible={() => stage() === "settled" && !props.scrollController.following()}
            accessibilityLabel={props.latestAccessibilityLabel}
            onPress={props.onJumpLatest}
          />
        </If>
      </View>
      <If when={!props.isBtw}>
        <ComputerUseInPane
          pane={props.pane}
          padX={() => props.paddingHorizontal ? props.paddingHorizontal() : paneColumnPadX(railRows().length >= 2)}
        />
      </If>
    </View>
  );
}

function remapPaneUiStateForTransfer(kind: "swap" | "promote"): void {
  const userEntries = [...expandedUserMessageSignals.entries()]
    .filter(([, sig]) => untracked(sig))
    .map(([key]) => key);
  const thinkingEntries = [...thinkingExpandedSignals.entries()]
    .map(([key, sig]) => [key, untracked(sig)] as const)
    .filter(([, value]) => value);

  batch(() => {
    resetExpandedUserMessages();
    resetThinkingOverrides();
    if (kind === "swap") {
      for (const key of userEntries) {
        const nextKey = key.startsWith("btw-") ? key : key.startsWith("sec-") ? key.slice(4) : `sec-${key}`;
        userMessageExpandedSignal(nextKey).set(true);
      }
      for (const [key, value] of thinkingEntries) {
        const nextKey = key.startsWith("sec-live-thinking")
          ? key.slice(4)
          : key.startsWith("live-thinking")
            ? `sec-${key}`
            : key;
        thinkingExpandedSignal(nextKey).set(value);
      }
      return;
    }
    for (const key of userEntries) {
      if (key.startsWith("btw-")) userMessageExpandedSignal(key).set(true);
      else if (key.startsWith("sec-")) userMessageExpandedSignal(key.slice(4)).set(true);
    }
    for (const [key, value] of thinkingEntries) {
      if (key.startsWith("sec-live-thinking")) thinkingExpandedSignal(key.slice(4)).set(value);
      else if (!key.startsWith("live-thinking")) thinkingExpandedSignal(key).set(value);
    }
  });
}

/**
 * Stable identity key for deciding when a brand-new user prompt or steer
 * should re-lock follow mode and jump to the bottom. Keyed on turnId (when
 * available) plus steer count so mid-turn timestamp or metadata hydration
 * never yanks a scrolled-up reader back to the tail.
 */
function livePromptTriggerKey(params: {
  sessionKey: string | null;
  liveTurnId: string | null | undefined;
  liveSettling?: boolean;
  pendingSubmissionId: string | null | undefined;
  pendingTurnId: string | null | undefined;
  prompt: ResolvedLiveUserPrompt;
  steeredCount: number;
}): string {
  const { sessionKey, liveTurnId, liveSettling, pendingSubmissionId, pendingTurnId, prompt, steeredCount } = params;
  // Never re-trigger scroll-to-end when an already-finishing turn is merely settling on disk.
  if (!pendingSubmissionId && !pendingTurnId && liveSettling) return "";
  const hasPrompt = Boolean(
    prompt.text ||
      prompt.images.length > 0 ||
      prompt.referenceDraft?.references.length ||
      steeredCount > 0,
  );
  if (!hasPrompt) return "";
  // Single unified prefix so clearing `pendingTurnState` while `liveTurn` holds the same
  // turnId never mutates the key and never yanks a scrolled-up reader back to the tail.
  const stableTurnId = pendingSubmissionId || pendingTurnId || liveTurnId || "";
  if (stableTurnId) {
    return `${sessionKey ?? ""}|turn:${stableTurnId}|steer:${steeredCount}`;
  }
  return `${sessionKey ?? ""}|anon:${prompt.text}|${prompt.images.length}|${prompt.referenceDraft?.references.length ?? 0}|steer:${steeredCount}`;
}

/** Tracks structural transcript changes to distinguish earlier-turn prepends from tail growth. */
function createTranscriptFollowTracker(scrollController: TranscriptScrollController) {
  let lastStructureKey = "";
  let lastTailKey = "";
  let lastStructuralCount = 0;

  return {
    reset() {
      lastStructureKey = "";
      lastTailKey = "";
      lastStructuralCount = 0;
    },
    observe(params: {
      sessionId: string | null;
      deviceId: string;
      blocks: TranscriptBlockProjection;
      liveTurnId: string;
      liveRoundCount: number;
      liveStepCount: number;
      steeredCount: number;
      awaitingResponse: boolean;
    }) {
      const nextTailKey = [
        params.sessionId ?? "",
        params.deviceId,
        params.blocks.lastStructuralRowKey,
        params.liveTurnId,
        params.liveRoundCount,
        params.liveStepCount,
        params.steeredCount,
        params.awaitingResponse ? 1 : 0,
      ].join("|");
      const nextFollowKey = `${nextTailKey}|${params.blocks.structuralRowCount}`;
      if (nextFollowKey === lastStructureKey) return;
      const prependedOnly =
        lastStructureKey !== "" &&
        nextTailKey === lastTailKey &&
        params.blocks.structuralRowCount > lastStructuralCount;
      lastStructureKey = nextFollowKey;
      lastTailKey = nextTailKey;
      lastStructuralCount = params.blocks.structuralRowCount;
      if (prependedOnly) {
        scrollController.notifyPrepended();
      } else {
        scrollController.notifyContentChanged();
      }
    },
  };
}

interface ComposerSlashPane {
  id: SessionPaneId;
  index: 0 | 1;
  isBtw?: boolean;
  sessionId: () => string | null;
  sessionKey: () => string | null;
  deviceId: () => string;
  workspaceId: () => string | null;
  workspace: () => WorkspaceRecord | null;
  draft: Signal<string>;
  images: () => ImageAttachment[];
  files: () => FileAttachment[];
  references: () => readonly SessionReferenceCandidate[];
  running: () => string | null;
  pending: () => unknown;
  handoff?: () => unknown;
  anchor: () => ViewRef | null;
  modelAnchor: () => ViewRef | null;
  getInputRef: () => ComposerInputHandle | undefined;
  focus: () => void;
  focused: () => boolean;
  error: (message: string) => void;
  reloadTurns: (sessionId: string) => void;
  send: (text: string, policy?: "immediate" | "queue", expansion?: ExternalCommandSubmission) => Promise<void>;
}

function composerSlashScope(pane: ComposerSlashPane): ExternalSlashScope | null {
  const sessionId = pane.sessionId();
  const sessionKey = pane.sessionKey();
  const device = pane.deviceId();
  const agent = agentTypeOf(sessionId, device);
  if (!sessionId || !sessionKey || agent.startsWith("acp:")) return null;
  const fleet = fleetActive();
  const workspaceId = pane.workspaceId();
  if (!workspaceId) return null;
  const owner = fleet ? fleetWorkspaceByKey({ deviceId: device, workspaceId }) : null;
  if (owner) {
    if (owner.kind !== "local" && owner.kind !== "assistant") return null;
  } else {
    const workspace = pane.workspace();
    if (!workspace || workspace.id !== workspaceId
      || !["local", "normal", "assistant"].includes(workspace.workspaceKind?.toLowerCase() ?? "normal")
      || (workspace.sshHost && workspace.sshHost !== "localhost") || workspace.connectionId) return null;
  }
  const workspaceRoot = owner?.rootPath ?? pane.workspace()?.rootPath ?? "";
  return { pane: pane.index, key: JSON.stringify([sessionKey, workspaceId, workspaceRoot, agent]), workspaceId, workspaceRoot,
    route: fleet && device ? { target: device } : undefined };
}

function showUsageForPane(sessionId: string, pane: ComposerSlashPane): Promise<void> {
  const key = pane.sessionKey();
  const workspaceId = pane.workspaceId();
  const deviceId = pane.deviceId();
  const fleet = fleetActive();
  const owner = fleet && workspaceId ? fleetWorkspaceByKey({ deviceId, workspaceId }) : null;
  const record = pane.workspace();
  const workspace = owner ?? (record && (record.id === workspaceId || (!fleet && !workspaceId)) ? record : null);
  const remote = owner ? owner.kind === "remote_ssh" : isRemoteWorkspace(record);
  const request = {
    session_id: sessionId,
    ...(workspaceId ? { workspace_id: workspaceId } : {}),
    workspace_path: workspace?.rootPath ?? "",
    ...(remote && workspace?.connectionId ? { remote_connection_id: workspace.connectionId } : {}),
    ...(remote && workspace?.sshHost ? { remote_ssh_host: workspace.sshHost } : {}),
  };
  return openSessionUsage(request, fleet && deviceId ? { target: deviceId } : undefined,
    () => pane.sessionKey() === key && pane.workspaceId() === workspaceId);
}

/** Resolves `/model [query]`: opens the model picker or switches directly to a unique match. */
async function runModelSlashCommand(arg: string, pane: ComposerSlashPane): Promise<void> {
  pane.draft.set("");
  ensureModelsLoaded();
  const target = { sessionId: pane.sessionId(), deviceId: pane.deviceId(), workspaceId: pane.workspaceId() };
  const query = arg.trim();
  const openPicker = () => {
    modelPickerRequestedSearch.set(query);
    modelPickerTarget.set(pane.isBtw ? { kind: "btw" } : { kind: "session", ...target });
    modelPickerAnchor.set(pane.modelAnchor() ?? pane.anchor());
    closePickers("model");
    modelPickerOpen.set(true);
  };
  if (!query) {
    openPicker();
    return;
  }
  const owner = alternateModelCatalogOwner(target.deviceId);
  const groups = owner ? await readModelPickerCatalog(owner).catch(() => []) : modelPickerCatalog(chatModels(), fleetModelGroups());
  if (pane.sessionId() !== target.sessionId || pane.deviceId() !== target.deviceId || pane.workspaceId() !== target.workspaceId) return;
  const matches = findModelPickerMatches(groups, query);
  if (matches.length === 1) {
    const { row, device } = matches[0]!;
    if (pane.isBtw) {
      modelPickerTarget.set({ kind: "btw" });
      selectModelForPickerTarget(row.ref);
    } else {
      await chooseModel(row.ref, target);
    }
    const label = device && !device.isThisDevice ? tr("models.onDevice", { model: row.label, device: device.name }) : row.label;
    pushToast(tr("sessions.modelLabel", { name: label }), "success");
    return;
  }
  openPicker();
}

type SlashPickerRow = { kind: "command"; item: SlashCommand }
  | { kind: "acp"; item: AcpAvailableCommand }
  | { kind: "skill"; item: SlashSkillItem }
  | { kind: "mcp"; item: McpPromptEntry }
  | { kind: "external"; item: ExternalSlashItem };

function slashCommandIcon(id: string): IconName {
  switch (id) {
    case "goal":
      return "circle-dot";
    case "btw":
      return "message-circle";
    case "model":
      return "cpu";
    case "review":
      return "search";
    case "usage":
      return "sliders";
    default:
      return "command";
  }
}

function slashPickerRowContent(row: SlashPickerRow): { id: string; icon: IconName; title: string; subtitle: string } {
  switch (row.kind) {
    case "command":
      return {
        id: "slash-command-" + row.item.id,
        icon: slashCommandIcon(row.item.id),
        title: [row.item.command, row.item.argHint].filter(Boolean).join(" "),
        subtitle: slashCommandLabel(row.item),
      };
    case "acp":
      return {
        id: "slash-acp-" + row.item.name,
        icon: "agent",
        title: "/" + row.item.name + (row.item.inputHint ? ` ${row.item.inputHint}` : ""),
        subtitle: row.item.description || "",
      };
    case "external":
      return {
        id: "slash-external-" + row.item.id, icon: "command", title: "/" + row.item.name,
        subtitle: [row.item.source, externalSlashItemDetail(row.item)].filter(Boolean).join(" · "),
      };
    case "mcp":
      return {
        id: "mcp-prompt-" + row.item.serverId + "-" + row.item.name, icon: "plug",
        title: row.item.title ?? row.item.name, subtitle: row.item.description ?? row.item.serverName,
      };
    case "skill":
      return {
        id: "slash-skill-" + row.item.name, icon: "sparkles", title: "/" + row.item.name,
        subtitle: row.item.description || row.item.argumentHint || "",
      };
  }
}

function createComposerSlash(pane: ComposerSlashPane) {
  const catalog = createSlashCommandCatalog();
  const mcp = createMcpPromptCatalog();
  const scope = computed(() => composerSlashScope(pane));
  const handoff = () => Boolean(!pane.isBtw && pane.handoff?.());
  const placement = signal<Placement>("top");
  const selectedIndex = signal(0);
  const dismissed = signal(false);
  const picked = signal<{ key: string; name: string; id: string; version?: string } | null>(null);
  const tokenOpen = computed(() => /^\/\S*$/.test(pane.draft()));
  const caret = signal<{ text: string; end: number } | null>(null);
  const setCaret = (text: string, end: number) => caret.set({ text, end });
  const inlineToken = computed(() => {
    const text = pane.draft();
    const selection = caret();
    const end = selection?.text === text ? selection.end : text.length;
    // A leading slash belongs to the command picker. Only inspect the
    // candidate at the caret, without copying the rest of a pasted draft.
    const start = text.lastIndexOf("/", end - 1);
    if (start <= 0 || !/\s/.test(text[start - 1]!)) return null;
    const token = text.slice(start, end);
    if (/\s/.test(token)) return null;
    const suffix = /[^\s/]*/y;
    suffix.lastIndex = end;
    suffix.test(text);
    return {
      start,
      end: suffix.lastIndex,
      query: token,
    };
  });
  const unsupported = () => !inlineToken() && catalog.unsupported();
  const scopeKey = computed(() => scope()?.key);
  const matches = {
    commands: computed(() => inlineToken() ? [] : slashCommandsFor(pane.draft(), Boolean(pane.running()), catalog.commands())),
    acp: computed(() => {
      if (inlineToken() || !isAcpAgentType(agentTypeOf(pane.sessionId(), pane.deviceId()))) return [];
      const draft = pane.draft().trim();
      if (!draft.startsWith("/")) return [];
      const query = draft.slice(1).toLowerCase();
      return acpCommandsForSession(pane.sessionId(), pane.deviceId()).filter(
        cmd => !query || cmd.name.toLowerCase().includes(query) || cmd.description.toLowerCase().includes(query),
      );
    }),
    skills: computed(() => slashSkillsFor(inlineToken()?.query ?? pane.draft(), catalog.skills())),
    prompts: computed(() => inlineToken() ? [] : mcpPromptsFor(pane.draft(), mcp.prompts())),
    external: computed(() => inlineToken() ? [] : externalSlashMatches(scope(), pane.draft())),
  };
  const sections = computed(() => {
    const groups: { label: MessageKey; rows: SlashPickerRow[] }[] = [
      { label: "sessions.acpSlashSection", rows: matches.acp().map(item => ({ kind: "acp", item })) },
      { label: "chat.slash.title", rows: matches.commands().map(item => ({ kind: "command", item })) },
      { label: "chat.externalSlash.title", rows: matches.external().map(item => ({ kind: "external", item })) },
      { label: "mcpPrompts.title", rows: matches.prompts().map(item => ({ kind: "mcp", item })) },
      { label: "sessions.slashSkillsSection", rows: matches.skills().map(item => ({ kind: "skill", item })) },
    ];
    let offset = 0;
    return groups.filter(group => group.rows.length > 0 && (!handoff() || inlineToken()
      || group.label === "sessions.acpSlashSection")).map(group => {
      const section = { ...group, offset };
      offset += group.rows.length;
      return section;
    });
  });
  const rows = computed(() => sections().flatMap(section => section.rows));
  const visible = () => Boolean(pane.sessionKey())
    && ((pane.id === "btw" && compactLayout() && sideQuestionOpen()) || focusedSessionPaneId() === pane.id)
    && !searchOpen()
    && (tokenOpen() || Boolean(inlineToken())) && !mentionOpen() && !dismissed();
  const dismiss = () => dismissed.set(true);
  const cancel = () => {
    if (inlineToken()) dismiss();
    else pane.draft.set("");
  };
  const model = () => agentTypeOf(pane.sessionId(), pane.deviceId());
  const root = () => pane.workspace()?.rootPath ?? "";
  const notice = (message: string) => pushToast(localizeHostError(message), "warning");
  let revision = 0;
  let lastDraft = "";
  let lastKey: string | null = null;
  let lastScope: string | undefined;

  function recordDraft(): number {
    const text = pane.draft();
    const key = pane.sessionKey();
    const owner = scopeKey();
    if (lastDraft !== text || lastKey !== key || lastScope !== owner) {
      revision += 1;
      lastDraft = text;
      lastKey = key;
      lastScope = owner;
    }
    return revision;
  }

  function currentDraft(): () => boolean {
    const stamp = recordDraft();
    const images = pane.images();
    const files = pane.files();
    const references = pane.references();
    return () => stamp === recordDraft() && pane.images() === images && pane.files() === files && pane.references() === references;
  }

  function target(sessionId: string): ReviewTarget {
    const key = pane.sessionKey();
    const deviceId = pane.deviceId();
    const workspaceId = pane.workspaceId();
    return {
      sessionId, deviceId, workspaceId, workspacePath: root(),
      ...(pane.index === 1 ? { openChild: (id: string) => {
        if (pane.sessionKey() === key) selectSecondarySession(id, deviceId, workspaceId ?? undefined);
      } } : {}),
    };
  }

  function loadNative(sessionId: string | null, workspaceId = pane.workspaceId(), path = root()) {
    const device = pane.deviceId();
    return Promise.all([
      catalog.loadCommands(sessionId, device),
      catalog.loadSkills(device, model(), workspaceId, path),
      mcp.load(device),
    ]);
  }

  async function execute(command: SlashCommand, args = ""): Promise<void> {
    const sessionId = pane.sessionId();
    if (!sessionId) return;
    const invoking = target(sessionId);
    const key = pane.sessionKey();
    if (command.local) {
      if (command.id === "model") {
        await runModelSlashCommand(args, pane);
        return;
      }
      if (command.id === "goal" || command.id === "btw") {
        pane.draft.set("");
        runExtrasCommand([command.command, args].filter(Boolean).join(" "), invoking);
        return;
      }
      if (command.id === "review") {
        if (args) await runReview("/review " + args);
        else {
          pane.draft.set("");
          openReviewLauncher({ target: invoking });
        }
        return;
      }
      if (command.id === "usage") {
        pane.draft.set("");
        await showUsageForPane(sessionId, pane);
        return;
      }
    }
    if (command.idleOnly && pane.running()) {
      pushToast(tr("sessions.steeringRunning"), "info");
      return;
    }
    pane.draft.set("");
    const result = await runSlashCommand(sessionId, command, args, invoking.workspaceId ?? null, invoking.deviceId);
    if (pane.sessionKey() !== key) return;
    if (!result.ok) {
      pane.error(result.message);
      return;
    }
    pushToast(result.message, "success");
    if (result.outcome === "compaction_started") pane.reloadTurns(sessionId);
    if (result.outcome === "reloaded") {
      void catalog.loadSkills(invoking.deviceId, model(), invoking.workspaceId ?? null, invoking.workspacePath ?? "", true);
    }
  }

  function nativeRow(row: Exclude<SlashPickerRow, { kind: "external" } | { kind: "acp" }>, args = ""): NativeSlashItem {
    if (row.kind === "command") {
      const command = row.item;
      const kind = "action";
      return {
        descriptor: {
          commandName: command.command.slice(1).toLowerCase(),
          candidateId: "openbitfun.desktop:" + kind + ":" + command.id,
          behaviorVersion: JSON.stringify({ kind, id: command.id, command: command.command }),
        },
        label: tr("chat.externalSlash.builtIn"),
        description: slashCommandLabel(command),
        run: () => execute(command, args),
      };
    }
    if (row.kind === "skill") {
      const skill = row.item;
      const id = skill.key ?? skill.name;
      const kind = "skill";
      return {
        descriptor: {
          commandName: skill.name.toLowerCase(),
          candidateId: "openbitfun.desktop:" + kind + ":" + id,
          behaviorVersion: JSON.stringify({ kind, id, skillName: skill.name }),
        },
        label: tr("sessions.slashSkillsSection"),
        description: skill.description,
        run: () => {
          pane.draft.set(skillPromptToken(skill.name) + " " + args);
          pane.focus();
        },
      };
    }
    const prompt = row.item;
    return {
      descriptor: {
        commandName: mcpPromptSlug(prompt),
        candidateId: "openbitfun.desktop:mcpPrompt:" + prompt.serverId + ":" + prompt.name,
        behaviorVersion: JSON.stringify({
          kind: "mcpPrompt", serverId: prompt.serverId, promptName: prompt.name,
          arguments: prompt.arguments.map(({ name, required }) => ({ name, required })),
        }),
      },
      label: prompt.serverName,
      description: prompt.description || prompt.title || prompt.name,
      run: () => chooseMcpPrompt(prompt, { deviceId: pane.deviceId(), current: currentDraft(), insert: pane.draft.set }),
    };
  }

  function nativeCandidates(line: NonNullable<ReturnType<typeof externalSlashInvocation>>, draft: string): NativeSlashItem[] {
    const parsed = parseSlashCommand(draft, catalog.commands());
    const commands = catalog.commands().filter(command => command.command.toLowerCase() === "/" + line.name);
    if (parsed && !commands.some(command => command.id === parsed.command.id)) commands.push(parsed.command);
    return [
      ...commands.map(command => {
        const item = nativeRow({ kind: "command", item: command }, parsed?.command.id === command.id ? parsed.arg : line.args);
        item.descriptor.commandName = line.name;
        if (command.id === "review" && isReviewCommand(draft)) {
          item.run = () => runReview(draft);
        }
        return item;
      }),
      ...catalog.skills().filter(item => item.name.toLowerCase() === line.name).map(item => nativeRow({ kind: "skill", item }, line.args)),
      ...mcp.prompts().filter(item => mcpPromptSlug(item) === line.name).map(item => nativeRow({ kind: "mcp", item })),
    ].map(item => ({
      ...item,
      run: () => {
        if (pane.references().length) {
          notice(tr("chat.externalSlash.nativeContext"));
          return;
        }
        picked.set(null);
        return item.run();
      },
    }));
  }

  async function runReview(draft: string): Promise<void> {
    const sessionId = pane.sessionId();
    if (!sessionId) return;
    const invoking = target(sessionId);
    const owner = scope()?.key;
    pane.draft.set("");
    const consumed = await launchReviewFromCommand(draft, invoking);
    if (!consumed && owner === scope()?.key && pane.sessionId() === sessionId && !pane.draft()) {
      pane.draft.set(draft);
    }
  }

  function insertInlineSkill(row: SlashPickerRow): boolean {
    const token = inlineToken();
    if (!token || row.kind !== "skill") return false;
    const input = pane.getInputRef();
    const text = pane.draft();
    const after = text.slice(token.end);
    const replacement = skillPromptToken(row.item.name) + (/^\s/.test(after) ? "" : " ");
    if (input) {
      input.setSelection(token.start, token.end);
      input.insertText(replacement);
    } else {
      pane.draft.set(text.slice(0, token.start) + replacement + after);
    }
    pane.focus();
    return true;
  }

  function stage(row: SlashPickerRow): void {
    if (insertInlineSkill(row)) return;
    if (row.kind === "acp") {
      pane.draft.set("/" + row.item.name + " ");
      pane.focus();
      return;
    }
    const owner = scope();
    if (row.kind === "external") {
      if (!owner || row.item.availability.state !== "available") {
        notice(externalSlashItemDetail(row.item));
        return;
      }
      pane.draft.set("/" + row.item.name + " ");
      picked.set({ key: owner.key, name: row.item.name.toLowerCase(), id: row.item.id, version: row.item.version });
    } else {
      const item = nativeRow(row);
      if (owner || row.kind === "command") {
        const { commandName: name, candidateId: id } = item.descriptor;
        pane.draft.set("/" + name + " ");
        picked.set(owner ? { key: owner.key, name, id } : null);
      } else {
        void item.run();
      }
    }
    pane.focus();
  }

  function select(row: SlashPickerRow): void {
    if (insertInlineSkill(row)) return;
    if (row.kind === "acp" || row.kind === "external") stage(row);
    else if (!scope()) void nativeRow(row).run();
    else {
      pane.focus();
      void submit(undefined, nativeRow(row).descriptor);
    }
  }

  function handleKey(key: string): boolean {
    if (!visible()) return false;
    const items = rows();
    if (!items.length && !unsupported()) return false;
    if (key === "Escape") {
      cancel();
      return true;
    }
    if (items.length && (key === "ArrowDown" || key === "ArrowUp")) {
      const delta = key === "ArrowDown" ? 1 : -1;
      selectedIndex.update(index => (index + delta + items.length) % items.length);
      return true;
    }
    if (key === "Tab" && items.length) {
      stage(items[Math.min(selectedIndex(), items.length - 1)]!);
      return true;
    }
    return false;
  }

  async function submit(policy?: "immediate" | "queue", choice?: NativeSlashItem["descriptor"]): Promise<void> {
    if (insertSelectedMention(pane.id)) return;
    if (!pane.sessionId() || externalSlashDialog()?.current()) return;
    if (externalSlashDialog()) dismissExternalSlashDialog();
    if (!choice && visible() && inlineToken()) {
      const row = rows()[Math.min(selectedIndex(), rows().length - 1)];
      if (row && insertInlineSkill(row)) return;
    }
    if (!choice && visible() && selectedIndex() > 0) {
      const row = rows()[selectedIndex()];
      if (row) {
        select(row);
        return;
      }
    }
    if (handoff()) {
      if (messagePaneHasWork(pane.index)) {
        notice(tr("sessions.handoffBusy"));
        return;
      }
      // A command for the new recipient must reach it verbatim, even when a
      // local slash command happens to have the same name.
      if (pane.draft().trimStart().startsWith("/")) {
        await pane.send(pane.draft(), policy);
        return;
      }
    }
    // Resolve a chosen native row without inserting an intermediate slash command into the undo history.
    const draft = choice ? "/" + choice.commandName : pane.draft();
    const owner = scope();
    const line = externalSlashInvocation(draft);
    const current = currentDraft();
    if (owner && line) {
      const selected = picked();
      const pick = choice ? { id: choice.candidateId } :
        selected?.key === owner.key && selected.name === line.name ? selected : undefined;
      const handled = await submitExternalSlash({
        scope: owner, line, pick, current, notice,
        native: async () => {
          await loadNative(pane.sessionId(), owner.workspaceId, owner.workspaceRoot);
          return current() ? nativeCandidates(line, draft) : [];
        },
        canSend: execution => {
          if (execution.kind === "inline") return true;
          if (pane.running() || pane.pending()) {
            notice(tr("chat.externalSlash.freshBusy"));
            return false;
          }
          if (pane.images().length || pane.files().length || pane.references().length) {
            notice(tr("chat.externalSlash.freshContext"));
            return false;
          }
          return true;
        },
        send: async (text, execution) => {
          picked.set(null);
          await pane.send(text, policy, { invocation: draft, execution });
        },
      });
      if (handled || !current()) return;
      const native = pick && nativeCandidates(line, draft).find(item => item.descriptor.candidateId === pick.id);
      if (native) {
        await native.run();
        return;
      }
    }
    if (choice) {
      notice(tr("chat.externalSlash.changed"));
      return;
    }
    if (!pane.references().length && (line || tokenOpen())) {
      await loadNative(pane.sessionId());
      if (!current()) return;
      if (isReviewCommand(draft)) {
        await runReview(draft);
        return;
      }
      const parsed = parseSlashCommand(draft, catalog.commands());
      if (parsed) {
        await execute(parsed.command, parsed.arg);
        return;
      }
      if (tokenOpen()) {
        const items = rows();
        const row = items[Math.min(selectedIndex(), items.length - 1)];
        if (row) {
          select(row);
          return;
        }
      }
    }
    if (line?.name === "prune") {
      notice(tr(pane.references().length ? "chat.externalSlash.nativeContext" : "chat.slash.hostUpdateRequired"));
      return;
    }
    await pane.send(draft, policy);
  }

  function mount(): void {
    effect(() => {
      const id = pane.sessionId();
      const device = pane.deviceId();
      if (id) {
        void catalog.loadCommands(id, device);
        void mcp.load(device);
      } else {
        catalog.reset();
        mcp.reset();
      }
    });
    const slashStarted = computed(() => Boolean(pane.sessionId()) && /^\s*\//.test(pane.draft()));
    effect(() => {
      if (!pane.sessionId() || (!slashStarted() && !inlineToken())) return;
      void catalog.loadSkills(pane.deviceId(), model(), pane.workspaceId(), root());
    });
    effect(() => {
      if (!slashStarted() || !scopeKey()) return;
      const owner = untracked(scope);
      if (!owner) return;
      untracked(() => prefetchExternalSlashCatalog(owner, true));
      const poll = setInterval(() => prefetchExternalSlashCatalog(owner, false), 1500);
      cleanup(() => clearInterval(poll));
    });
    effect(() => {
      // Dismiss only until the next edit or session change, even if the same text returns.
      pane.sessionKey();
      pane.draft();
      dismissed.set(false);
      selectedIndex.set(0);
    });
    effect(() => {
      recordDraft();
      const dialog = externalSlashDialog();
      if (dialog && !dialog.current()) dismissExternalSlashDialog();
      const pick = picked();
      if (pick && (pick.key !== scopeKey() || pick.name !== externalSlashInvocation(pane.draft())?.name)) picked.set(null);
    });
    cleanup(() => {
      revision += 1;
      const dialog = externalSlashDialog();
      if (dialog && !dialog.current()) dismissExternalSlashDialog();
      picked.set(null);
      catalog.reset();
      mcp.reset();
      resetExternalSlashCatalog(pane.index);
    });
  }

  return { pane, sections, rows, visible, dismiss, cancel, unsupported, selectedIndex, placement, handleKey, select, submit, mount, setCaret };
}

function submitSideQuestionPrompt(rawText?: string): void {
  const parent = currentSideQuestionParent();
  if (!parent || sideQuestionClosing() || sideQuestionStopping() || sideQuestionUnsupported()) return;
  if (sideQuestion()?.state === "running") return;
  const text = rawText !== undefined ? rawText : sideQuestionDraft();
  if (
    !text.trim() &&
    sideQuestionImageAttachments().length === 0 &&
    sideQuestionFileAttachments().length === 0 &&
    sideQuestionSessionReferences().length === 0
  ) {
    return;
  }
  const hasReasoningOverride = sideQuestionReasoningOverride() !== undefined;
  const explicitModel = sideQuestionModelOverride();
  const contextOverride = sideQuestionContextLengthOverride(btwEffectiveModelId());
  const modelId = explicitModel ?? (hasReasoningOverride || contextOverride !== null ? btwEffectiveModelId() : null);
  void askSideQuestion(
    {
      ...parent,
      modelId,
      hasExplicitReasoning: hasReasoningOverride,
      reasoningPreset: sideQuestionReasoningOverride() ?? null,
      contextWindowOverride: contextOverride ?? (explicitModel
        ? contextOverrideForModelPick(parent.sessionId, parent.deviceId, explicitModel)
        : undefined),
    },
    text,
  );
}

type ComposerSlash = ReturnType<typeof createComposerSlash>;

/** Shown under a typed `/` when the host offers no session commands at all. */
function SlashCommandsUnavailable(props: { placement: Placement; dismiss: () => void }) {
  const motion = usePopoverMotion(() => props.placement, "start", props.dismiss);
  return (
    <View
      style={[
        overlayPopoverStyle(340, true),
        {
          padding: space.md,
          transformOrigin: popoverOrigin(props.placement, "start"),
        },
        motion.style,
      ]}
    >
      <Text
        style={{
          color: palette().textMuted,
          fontSize: textSize(12),
          lineHeight: textLineHeight(12, 1.4),
        }}
      >
        {tr("chat.slash.hostUpdateRequired")}
      </Text>
    </View>
  );
}

function usePopoverRowReveal(selected: () => boolean, axis: "vertical" | "horizontal" = "vertical") {
  let rowRef: ViewRef | null = null;
  let laidOut = false;
  const revealSelected = () => {
    if (selected() && laidOut) {
      rowRef?.reveal(axis === "horizontal" ? { horizontal: "nearest", animated: false } : { vertical: "nearest", animated: false });
    }
  };
  effect(revealSelected);
  return {
    ref: (node: ViewRef | null) => { rowRef = node; },
    onLayout: () => {
      laidOut = true;
      revealSelected();
    },
  };
}

function SlashCommandRow(props: {
  selected: () => boolean;
  accessibilityLabel: string;
  onPress: () => void;
  children: JSX.Element;
}) {
  const { ref, onLayout } = usePopoverRowReveal(props.selected);
  return (
    <View
      ref={ref}
      onLayout={onLayout}
      role="button"
      accessibilityLabel={props.accessibilityLabel}
      accessibilityState={{ selected: props.selected() }}
      onPress={props.onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm + 2,
        height: compactLayout() ? layout.touchTarget : 36,
        paddingHorizontal: space.md,
        borderRadius: radii.pill,
        borderCurve: "continuous",
        backgroundColor: props.selected() ? listRowHoverBg() : "transparent",
        cursor: "pointer",
        userSelect: "none",
        ...paintTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={popoverRowHoverStyle()}
      activeStyle={popoverRowActiveStyle()}
    >
      {props.children}
    </View>
  );
}

function SlashCommandSurface(props: { placement: Placement; slash: ComposerSlash; sections: ReturnType<ComposerSlash["sections"]>; unsupported: boolean }) {
  const slash = props.slash;
  const prefix = slash.pane.index === 1 ? "secondary-" : "";
  const motion = usePopoverMotion(() => props.placement, "start", slash.cancel);
  const sheetWidth = () => Math.min(432, Math.max(260, windowSize().width - 32));
  return (
    <View
      style={[
        overlayPopoverStyle(432, true),
        {
          width: sheetWidth(),
          padding: space.sm,
          gap: space.xs,
          transformOrigin: popoverOrigin(props.placement, "start"),
        },
        motion.style,
      ]}
    >
      <Scroll wheelLineHeight={desktopWheelLineHeight()} testID={`${prefix}slash-command-list`} smoothWheel style={{ maxHeight: 312, minHeight: 0 }} contentStyle={{ paddingBottom: space.xs }} scrollbar={true}>
        <View style={{ gap: space.hair }}>
          <Each of={props.sections} key={section => section.label}>
            {section => (
              <View style={{ gap: space.hair }}>
                <PopoverSectionHeader label={tr(section().label)} first={section().offset === 0} compact />
                <Each of={section().rows} key={row => row.kind === "mcp"
                  ? JSON.stringify([row.item.serverId, row.item.name]) : slashPickerRowContent(row).id}>
                  {(row, index) => {
                    const content = () => slashPickerRowContent(row());
                    const selected = () => section().offset + index() === slash.selectedIndex();
                    return (
                      <SlashCommandRow accessibilityLabel={prefix + content().id}
                        selected={selected}
                        onPress={() => slash.select(row())}>
                        <Icon
                          name={content().icon}
                          size={14}
                          color={selected() ? palette().accent : palette().textMuted}
                        />
                        <Text
                          style={{
                            flexShrink: 0,
                            color: palette().text,
                            fontSize: textSize(13),
                            lineHeight: textLineHeight(13, 1.3),
                            fontWeight: uiFontWeight("500"),
                            numberOfLines: 1,
                          }}
                        >
                          {content().title}
                        </Text>
                        <If when={content().subtitle}>
                          <Text
                            style={{
                              flex: 1,
                              minWidth: 0,
                              color: palette().textMuted,
                              fontSize: textSize(12),
                              lineHeight: textLineHeight(12, 1.3),
                              numberOfLines: 1,
                              textOverflow: "ellipsis",
                            }}
                          >
                            {content().subtitle}
                          </Text>
                        </If>
                        <If when={selected()}>
                          <PopoverKeycap label={"↵"} elevated />
                        </If>
                      </SlashCommandRow>
                    );
                  }}
                </Each>
              </View>
            )}
          </Each>
          <If when={props.unsupported}>
            <Text style={{
              paddingHorizontal: space.sm + 2, paddingTop: space.xs, paddingBottom: space.hair,
              color: palette().textMuted, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.4),
            }}>
              {tr("chat.slash.hostUpdateRequired")}
            </Text>
          </If>
        </View>
      </Scroll>
      <If when={!compactLayout()}>
        <PopoverKeyHintBar text={tr("sessions.slashFooterHint")} />
      </If>
    </View>
  );
}

function mentionInputRef(): ComposerInputHandle | undefined {
  return paneRuntimeFor(mentionPane())?.inputRef();
}

const mentionSourceRows = [
  { id: "files", label: "sessions.mentionFiles", icon: "folder" },
  { id: "workspaces", label: "sessions.mentionWorkspaces", icon: "folder-open" },
  { id: "devices", label: "sessions.mentionDevices", icon: "laptop" },
  { id: "models", label: "sessions.mentionModels", icon: "cpu" },
  { id: "acp", label: "sessions.mentionAcp", icon: "agent" },
  { id: "skills", label: "sessions.slashSkillsSection", icon: "sparkles" },
  { id: "mcp", label: "sessions.mentionMcp", icon: "plug" },
  { id: "sessions", label: "sessions.mentionSessions", icon: "message-circle" },
  { id: "images", label: "chat.attach.pickImages", icon: "image" },
] as const;

const mentionInlineTabs: ReadonlyArray<{ value: MentionSource; label: MessageKey; testID: string }> = [
  { value: "all", label: "common.all", testID: "mention-source-all" },
  { value: "folders", label: "sessions.mentionFolders", testID: "mention-source-folders" },
  { value: "files", label: "sessions.mentionFiles", testID: "mention-source-files" },
  ...mentionSourceRows
    .filter((row): row is Exclude<typeof mentionSourceRows[number], { id: "images" | "files" }> =>
      row.id !== "images" && row.id !== "files")
    .map(row => ({ value: row.id, label: row.label, testID: `mention-source-${row.id}` })),
];

function mentionHitIcon(hit: MentionHit): IconName {
  switch (hit.prompt?.kind) {
    case "mcp":
      return "plug";
    case "skills":
      return "sparkles";
    case "workspaces":
      return "folder-open";
    case "devices":
      return "laptop";
    case "models":
      return "cpu";
    case "acp":
      return "agent";
    default:
      return hit.session ? "message-circle" : hit.directory ? "folder" : "file-code";
  }
}

function mentionEmptyMessageKey(source: MentionSource): MessageKey {
  switch (source) {
    case "folders":
      return "sessions.mentionFoldersEmpty";
    case "sessions":
      return "sessions.mentionSessionsEmpty";
    case "workspaces":
      return "sessions.mentionWorkspacesEmpty";
    case "devices":
      return "sessions.mentionDevicesEmpty";
    case "models":
      return "sessions.mentionModelsEmpty";
    case "acp":
      return "sessions.mentionAcpEmpty";
    case "mcp":
      return "sessions.mentionMcpEmpty";
    case "skills":
      return "sessions.mentionSkillsEmpty";
    default:
      return "sessions.mentionEmptyDir";
  }
}

function selectMentionSourceRow(id: typeof mentionSourceRows[number]["id"]): void {
  if (id !== "images") {
    selectMentionSource(id);
    return;
  }
  if (!mentionOwnerCurrent()) return;
  const runtime = paneRuntimeFor(mentionPane());
  closeMentionPopover();
  if (!runtime) return;
  runtime.model.onFocusPane();
  runtime.model.pickImages();
}

function insertSelectedMention(pane: "primary" | "secondary" | "btw"): boolean {
  if (!mentionOpen() || !mentionInline() || mentionPane() !== pane) return false;
  return insertHighlightedMention();
}

function insertHighlightedMention(): boolean {
  const hits = mentionHits();
  if (hits.length === 0) return false;
  const idx = Math.max(0, Math.min(mentionHitIndex(), hits.length - 1));
  const chosen = hits[idx] ?? hits[0];
  if (!chosen) return false;
  mentionSelectedIndex.set(0);
  insertMention(chosen, mentionInputRef());
  return true;
}

function cycleMentionTab(delta: 1 | -1): void {
  if (!mentionOpen() || !mentionInline() || !mentionOwnerCurrent()) return;
  const current = mentionSource();
  const idx = mentionInlineTabs.findIndex(tab => tab.value === current);
  const nextIndex = idx < 0 ? 0 : (idx + delta + mentionInlineTabs.length) % mentionInlineTabs.length;
  const next = mentionInlineTabs[nextIndex];
  if (!next) return;
  if (mentionBrowseDir()) mentionBrowseDir.set("");
  selectMentionSource(next.value);
  mentionSelectedIndex.set(0);
}

function handleMentionKeyNavigation(key: string): void {
  if (!mentionOpen()) return;
  if ((key === "Tab" || key === "Shift-Tab") && mentionInline()) {
    cycleMentionTab(key === "Shift-Tab" ? -1 : 1);
    return;
  }
  const hits = mentionHits();
  const sourceList = mentionResultSource() === "sources";
  const count = sourceList ? mentionSourceRows.length : hits.length;
  if (key === "Escape") {
    closeMentionPopover();
    return;
  }
  if (key === "ArrowLeft" && !mentionQuery().trim()) {
    if (mentionBrowseDir()) browseMentionParent();
    else if (!mentionInline() && !sourceList) selectMentionSource("sources");
    return;
  }
  if (count <= 0) return;
  if (key === "ArrowDown" || key === "ArrowUp") {
    const index = sourceList ? mentionSelectedIndex() : mentionHitIndex();
    const next = (index + (key === "ArrowDown" ? 1 : -1) + count) % count;
    if (sourceList) mentionSelectedIndex.set(next);
    else mentionSelectedPath.set(hits[next]!.path);
  } else if (key === "ArrowRight" && !sourceList) {
    const chosen = hits[Math.max(0, Math.min(mentionHitIndex(), count - 1))];
    if (chosen?.directory) browseMentionDir(chosen.path);
  }
}

/** Unified desktop composer toolbar rhythm: 34 px capsules, 26 px inner targets, and 15 px icon scale. */
const COMPOSER_CAPSULE_HEIGHT = 34;
const COMPOSER_INNER_CONTROL_SIZE = 26;
const COMPOSER_CONTROL_HEIGHT = COMPOSER_CAPSULE_HEIGHT;
const COMPOSER_CONTROL_ICON_SIZE = 15;

function ComposerCapsuleDivider(props: { hidden?: () => boolean; testID?: string } = {}) {
  return (
    <View
      testID={props.testID}
      accessibilityElementsHidden
      style={{
        width: 1,
        height: space.md,
        flexShrink: 0,
        backgroundColor: palette().borderSubtle,
        opacity: props.hidden?.() ? 0 : 1,
        ...paintTransition(MOTION_DURATION.fast),
      }}
    />
  );
}

/** Unified Floating 3-Band `ChatInput` dock with paste, file drop, and caret-anchored @ mentions. */
const permissionPillAnchor = signal<ViewRef | null>(null);
const permissionModeAlign = signal<"start" | "end">("end");
const contextRingAnchor = signal<ViewRef | null>(null);
const contextUsageAlign = signal<"start" | "end">("end");
const contextPopoverOpen = signal(false);

const PERMISSION_MODE_ROWS: ReadonlyArray<{
  mode: "ask" | "auto" | "full_access" | null;
  icon: IconName;
  labelKey: MessageKey;
  detailKey: MessageKey;
}> = [
  { mode: null, icon: "shield-half", labelKey: "chat.permissionMode.default", detailKey: "chat.permissionMode.defaultDesc" },
  { mode: "ask", icon: "shield", labelKey: "chat.permissionMode.ask", detailKey: "chat.permissionMode.askDesc" },
  { mode: "auto", icon: "shield-check", labelKey: "chat.permissionMode.auto", detailKey: "chat.permissionMode.autoDesc" },
  { mode: "full_access", icon: "shield-alert", labelKey: "chat.permissionMode.fullAccess", detailKey: "chat.permissionMode.fullAccessDesc" },
];

function permissionModeLabel(mode: "ask" | "auto" | "full_access"): string {
  return mode === "full_access"
    ? tr("chat.permissionMode.fullAccess")
    : mode === "auto"
      ? tr("chat.permissionMode.auto")
      : tr("chat.permissionMode.ask");
}

function permissionModeIcon(mode: "ask" | "auto" | "full_access"): IconName {
  return mode === "full_access"
    ? "shield-alert"
    : mode === "auto"
      ? "shield-check"
      : "shield";
}

function permissionModeTint(mode: "ask" | "auto" | "full_access", neutral: string): string {
  return mode === "full_access"
    ? palette().warning
    : mode === "auto"
      ? palette().accent
      : neutral;
}

/**
 * Shared session permission-mode button rendered in both Primary and Secondary composers.
 * Uses a cohesive shield icon family and semantic tint: `ask` -> neutral shield,
 * `auto` -> accent shield-check, `full_access` -> warning amber shield-alert.
 */
function ComposerPermissionShield(props: {
  deviceId?: () => string;
  pane: 0 | 1 | "btw";
  sessionId: () => string | null;
  compact?: () => boolean;
  embedded?: boolean;
  showLabel?: boolean;
  accessibilityLabel: string;
  warningAccessibilityLabel: string;
  onPress: (anchor: ViewRef | null) => void;
  onHoverChange?: (hovered: boolean) => void;
}) {
  let triggerRef: ViewRef | null = null;
  cleanup(() => props.onHoverChange?.(false));
  const mode = () => {
    if (props.pane === "btw" && !sideQuestionChildId()) {
      const override = sideQuestionPermissionOverride();
      if (override !== undefined) return override ?? permissionMode() ?? "ask";
    }
    const id = props.sessionId();
    return effectivePermissionMode(id, props.deviceId?.());
  };
  const isFullAccess = () => mode() === "full_access";
  const touch = () => compactLayout() || Boolean(props.compact?.());
  const boxSize = () => touch() ? layout.touchTarget : props.embedded ? COMPOSER_INNER_CONTROL_SIZE : COMPOSER_CONTROL_HEIGHT;
  const pickerActive = () =>
    permissionModePickerOpen() &&
    (props.pane === "btw"
      ? Boolean(permissionModeTarget()?.btw)
      : props.pane === 1
        ? !permissionModeTarget()?.btw && permissionModeTarget()?.sessionId === props.sessionId()
        : !permissionModeTarget());
  return (
    <If when={permissionModeControl() === true && permissionModeSupported(props.sessionId(), props.deviceId?.())}>
      <View
        ref={el => {
          triggerRef = el;
        }}
        role="button"
        accessibilityLabel={isFullAccess() ? props.warningAccessibilityLabel : props.accessibilityLabel}
        tooltip={
          <TooltipBubble
            shape="pill"
            text={`${permissionModeLabel(mode())} · ${tr("chat.permissionMode.tooltip")}`}
          />
        }
        onPress={() => props.onPress(triggerRef)}
        onMouseEnter={() => props.onHoverChange?.(true)}
        onMouseLeave={() => props.onHoverChange?.(false)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
          width: props.showLabel ? undefined : boxSize(),
          paddingHorizontal: props.showLabel ? space.sm : undefined,
          gap: props.showLabel ? space.xs : undefined,
          minHeight: boxSize(),
          borderRadius: radii.pill,
          backgroundColor: pickerActive()
            ? props.embedded && !touch() ? palette().panelRaised : palette().surfaceSubtle
            : "transparent",
          cursor: "pointer",
          userSelect: "none",
          ...pressTransition(MOTION_DURATION.fast),
        }}
        hoverStyle={{
          backgroundColor: props.embedded && !touch() ? palette().panelRaised : palette().surfaceSubtle,
        }}
        activeStyle={tactileActiveStyle(0.95)}
        focusVisibleStyle={focusRingStyle()}
      >
        <MorphSlot
          morphKey={mode}
          mode="scale"
          duration={MOTION_DURATION.fast}
          style={{ alignItems: "center", justifyContent: "center" }}
        >
          <View
            testID={`permission-mode-icon-${permissionModeIcon(mode())}`}
            style={{ alignItems: "center", justifyContent: "center" }}
          >
            <Icon
              name={permissionModeIcon(mode())}
              size={COMPOSER_CONTROL_ICON_SIZE}
              color={permissionModeTint(mode(), palette().textMuted)}
            />
          </View>
        </MorphSlot>
        <If when={props.showLabel}>
          <Text style={textStyle("caption", { color: palette().textSecondary })}>{permissionModeLabel(mode())}</Text>
        </If>
      </View>
    </If>
  );
}

function PermissionModeSurface(props: { placement: Placement; align: "start" | "end" }) {
  const motion = usePopoverMotion(() => props.placement, props.align, () => {
    permissionModePickerOpen.set(false);
    permissionModeTarget.set(null);
    permissionModePlacement.set("top");
  });
  const hoveredKey = signal<string | null>(null);
  const rowRects = createRowMetrics();
  const targetSessionId = () => permissionModeTarget()?.sessionId ?? activeSessionId();
  const targetDevice = () => permissionModeTarget()?.deviceId ?? activeSessionDevice();
  const isPreCreatedBtw = () => Boolean(permissionModeTarget()?.btw) && !sideQuestionChildId();
  const permissionRowCurrent = (mode: (typeof PERMISSION_MODE_ROWS)[number]["mode"]) => {
    if (isPreCreatedBtw()) {
      const override = sideQuestionPermissionOverride();
      if (override !== undefined) return override === mode;
    }
    const id = targetSessionId();
    const device = targetDevice();
    return followsDefaultMode(id, device) ? mode === null : effectivePermissionMode(id, device) === mode;
  };
  return (
    <View
      testID="permission-mode-surface"
      accessibilityLabel={`permission-mode-popover-${props.align}`}
      style={[
        overlayPopoverStyle(296, true),
        {
          padding: POPOVER_PADDING,
          gap: POPOVER_ROW_GAP,
          transformOrigin: popoverOrigin(props.placement, props.align),
        },
        motion.style,
      ]}
    >
      <View
        onMouseLeave={() => hoveredKey.set(null)}
        style={{ position: "relative", gap: POPOVER_ROW_GAP }}
      >
        <SlidingRowHighlight
          activeRect={() => rowRects.rect(hoveredKey())}
          backgroundColor={listRowHoverBg}
          radius={radii.pill}
        />
        <Each of={PERMISSION_MODE_ROWS} key={row => String(row.mode)}>
          {row => {
            const key = String(row().mode);
            const detail = () => tr(row().detailKey);
            return (
              <View
                role="button"
                accessibilityLabel={`permission-mode-${row().mode ?? "default"}`}
                accessibilityDescription={detail()}
                tooltip={<TooltipBubble shape="soft" text={detail()} placement={props.align === "end" ? "left" : "right"} />}
                onMouseEnter={() => hoveredKey.set(key)}
                onLayout={event => rowRects.set(key, event.bounds.origin.y, event.bounds.size.height)}
                onPress={() => {
                  const target = permissionModeTarget();
                  permissionModeTarget.set(null);
                  if (target?.btw && !sideQuestionChildId()) {
                    sideQuestionPermissionOverride.set(row().mode);
                    permissionModePickerOpen.set(false);
                    permissionModePlacement.set("top");
                    return;
                  }
                  void chooseSessionPermissionMode(row().mode, target ?? undefined);
                }}
                style={popoverPillRowStyle()}
                activeStyle={popoverRowActiveStyle()}
                focusVisibleStyle={focusRingStyle(-1)}
              >
                <ListRowContent
                  icon={row().icon}
                  iconColor={
                    row().mode === null
                      ? palette().textSecondary
                      : permissionModeTint(row().mode!, palette().textSecondary)
                  }
                  title={
                    row().mode === null
                      ? tr("chat.permissionMode.defaultWith", { mode: permissionModeLabel(permissionMode() ?? "ask") })
                      : tr(row().labelKey)
                  }
                  titleWeight={permissionRowCurrent(row().mode) ? selectedRowFontWeight() : "400"}
                  trailing={permissionRowCurrent(row().mode) ? <PopoverCheck /> : undefined}
                />
              </View>
            );
          }}
        </Each>
      </View>
      <If when={permissionModeNotice()}>
        {notice => (
          <FloatingNotice tone="info" message={notice()} />
        )}
      </If>
    </View>
  );
}

const contextTargetSessionId = signal<string | null>(null);
const contextTargetDeviceId = signal<string>("");
const contextTargetIsBtw = signal(false);
const contextTargetPane = signal<0 | 1 | "btw">(0);

const CONTEXT_COMPACT_COMMAND: SlashCommand = {
  id: "compact",
  command: "/compact",
  labelKey: "chat.slash.compact",
  description: "Compact conversation",
  idleOnly: true,
  available: true,
  args: [],
};

function resolveContextTarget(pane = contextTargetPane(), sessionIdOverride?: string | null, deviceIdOverride?: string, btwOverride?: boolean) {
  const isBtw = btwOverride ?? contextTargetIsBtw();
  const paneId: SessionPaneId = isBtw ? "btw" : pane === 1 ? "secondary" : "primary";
  const runtime = paneRuntimeFor(paneId);
  const sessionId = sessionIdOverride !== undefined ? sessionIdOverride : (contextTargetSessionId() ?? runtime?.model.contextSessionId() ?? activeSessionId());
  const deviceId = deviceIdOverride !== undefined ? deviceIdOverride : (contextTargetDeviceId() || runtime?.model.deviceId() || activeSessionDevice());
  const workspaceId = runtime
    ? runtime.model.workspaceId()
    : isBtw
      ? currentSideQuestionParent()?.workspaceId ?? activeWorkspaceId()
      : pane === 1
        ? secondaryWorkspaceId()
        : activeWorkspaceId();
  const record = runtime
    ? runtime.model.workspace()
    : isBtw
      ? btwParentWorkspaceRecord()
      : pane === 1
        ? secondaryWorkspaceRecord()
        : activeWorkspace();
  const fleet = fleetActive();
  const owner = fleet && workspaceId ? fleetWorkspaceByKey({ deviceId, workspaceId }) : null;
  const workspace = owner ?? (record && (record.id === workspaceId || (!fleet && !workspaceId)) ? record : null);
  const remote = owner ? owner.kind === "remote_ssh" : isRemoteWorkspace(record);
  const running = isBtw ? false : Boolean(runtime ? runtime.model.running() : pane === 1 ? secondaryRunningTurnId() : runningTurnId());
  const isAcp = sessionId ? isAcpAgentType(agentTypeOf(sessionId, deviceId)) : false;
  const route = fleet && deviceId ? { target: deviceId } : undefined;
  const request = sessionId
    ? {
        session_id: sessionId,
        ...(workspaceId ? { workspace_id: workspaceId } : {}),
        workspace_path: workspace?.rootPath ?? "",
        ...(remote && workspace?.connectionId ? { remote_connection_id: workspace.connectionId } : {}),
        ...(remote && workspace?.sshHost ? { remote_ssh_host: workspace.sshHost } : {}),
      }
    : null;
  return { pane, sessionId, deviceId, workspaceId, isBtw, running, isAcp, route, request };
}

function closeContextPopover(): void {
  contextPopoverOpen.set(false);
  contextTargetSessionId.set(null);
  contextUsagePlacement.set("top");
  clearContextComposition();
}

function openContextPopoverFor(options: {
  pane: 0 | 1 | "btw";
  sessionId: string | null;
  deviceId: string;
  btw: boolean;
  anchor: ViewRef | null;
  align: "start" | "end";
}): void {
  const sameTarget =
    contextPopoverOpen() &&
    contextTargetPane() === options.pane &&
    contextTargetSessionId() === options.sessionId &&
    contextTargetDeviceId() === options.deviceId &&
    contextTargetIsBtw() === options.btw;
  if (sameTarget) {
    closeContextPopover();
    return;
  }
  closePickers();
  contextTargetPane.set(options.pane);
  contextTargetSessionId.set(options.sessionId);
  contextTargetDeviceId.set(options.deviceId);
  contextTargetIsBtw.set(options.btw);
  contextRingAnchor.set(options.anchor);
  contextUsageAlign.set(options.align);
  contextPopoverOpen.set(true);
  const target = resolveContextTarget(options.pane, options.sessionId, options.deviceId, options.btw);
  if (target.request && !target.isAcp) {
    void loadContextComposition(target.request, target.route);
  }
}

function contextUsageFor(sessionId: string | null, deviceId?: string, btw = false) {
  let usage = sessionId ? contextUsage()[sessionKey(sessionId, deviceId)] : undefined;
  if (!usage && btw) {
    const parent = currentSideQuestionParent();
    if (parent) usage = contextUsage()[sessionKey(parent.sessionId, parent.deviceId)];
  }
  if (!usage) return null;
  const explicitOverride = btw ? btwExplicitContextLength() : explicitContextLengthForSession(sessionId, deviceId);
  const fallbackMax =
    explicitOverride ??
    (btw ? btwEffectiveContextLength() : modelContextForSession({ sessionId, deviceId })?.contextWindow) ??
    null;
  const max = explicitOverride ?? usage.max ?? fallbackMax;
  return { ...usage, max, ratio: max && max > 0 ? Math.min(1, usage.used / max) : null };
}

const activeContextUsage = computed(() => contextUsageFor(activeSessionId(), activeSessionDevice()));

const popoverContextUsage = computed(() => {
  const targetId = contextTargetSessionId();
  if (targetId || contextTargetIsBtw()) return contextUsageFor(targetId, contextTargetDeviceId() || undefined, contextTargetIsBtw());
  return activeContextUsage();
});

/** How full the context window is, with details on hover, focus or press. */
function ContextUsageRing(props: {
  pane?: 0 | 1 | "btw";
  sessionId?: () => string | null;
  deviceId?: () => string;
  btw?: boolean;
  embedded?: boolean;
  accessibilityLabel?: string;
  onFocusPane?: () => void;
  onHoverChange?: (hovered: boolean) => void;
} = {}) {
  let triggerRef: ViewRef | null = null;
  let buttonRef: ViewRef | null = null;
  const hovered = signal(false);
  cleanup(() => {
    hovered.set(false);
    props.onHoverChange?.(false);
  });
  const usageForPane = computed(() =>
    props.sessionId
      ? contextUsageFor(props.sessionId(), props.deviceId?.(), Boolean(props.btw))
      : activeContextUsage(),
  );
  const paneId = (): 0 | 1 | "btw" => props.pane ?? (props.btw ? "btw" : 0);
  const ringActive = () => contextPopoverOpen() && contextTargetPane() === paneId();
  const expanded = () => Boolean(props.embedded) && (hovered() || ringActive());
  const boxSize = () => props.embedded ? COMPOSER_INNER_CONTROL_SIZE : COMPOSER_CONTROL_HEIGHT;
  const animatePillMorph = () => {
    if (!props.embedded || isHeadlessMotionSync() || motionReduced()) return;
    buttonRef?.animateLayout({ type: "linear", duration: MOTION_DURATION.fast });
  };
  return (
    <If when={usageForPane()}>
      {usage => {
        const ratio = () => Math.min(1, Math.max(0, usage().ratio ?? 0));
        const danger = () => ratio() > 0.9;
        const warn = () => !danger() && ratio() > 0.75;
        const fillPercent = () => {
          const r = ratio();
          if (r <= 0) return 0;
          return Math.min(100, Math.max(8, Math.round(r * 100)));
        };
        const pillLabel = () => {
          const max = usage().max;
          return max && max > 0 ? formatContextLengthLabel(max) : formatTokens(usage().used);
        };
        return (
          <View
            ref={el => {
              triggerRef = el;
              if (!props.onFocusPane) contextRingAnchor.set(el);
            }}
            style={{ flexShrink: 0 }}
          >
            <View
              ref={el => {
                buttonRef = el;
              }}
              role="button"
              accessibilityLabel={props.accessibilityLabel ?? "context-usage"}
              tooltip={contextPopoverOpen() ? undefined : (
                <TooltipBubble shape="soft" align="end">
                  <ContextUsageDetails usage={usage()} />
                </TooltipBubble>
              )}
              onPress={() => {
                props.onFocusPane?.();
                animatePillMorph();
                openContextPopoverFor({
                  pane: paneId(),
                  sessionId: props.sessionId ? props.sessionId() : activeSessionId(),
                  deviceId: props.deviceId ? props.deviceId() : activeSessionDevice(),
                  btw: Boolean(props.btw),
                  anchor: triggerRef,
                  align: "end",
                });
              }}
              onMouseEnter={() => {
                if (!hovered()) animatePillMorph();
                hovered.set(true);
                props.onHoverChange?.(true);
              }}
              onMouseLeave={() => {
                if (hovered()) animatePillMorph();
                hovered.set(false);
                props.onHoverChange?.(false);
              }}
              style={{
                position: "relative",
                width: expanded() ? undefined : boxSize(),
                minWidth: boxSize(),
                minHeight: boxSize(),
                paddingHorizontal: expanded() ? 3 : 0,
                alignItems: "center",
                justifyContent: "center",
                borderRadius: radii.pill,
                backgroundColor: props.embedded
                  ? "transparent"
                  : ringActive()
                    ? palette().surfaceSubtle
                    : "transparent",
                cursor: "pointer",
                userSelect: "none",
                ...pressTransition(MOTION_DURATION.fast),
              }}
              hoverStyle={props.embedded ? undefined : { backgroundColor: palette().surfaceSubtle }}
              activeStyle={tactileActiveStyle(0.95)}
              focusVisibleStyle={focusRingStyle()}
            >
              <If
                when={expanded()}
                else={
                  <Canvas
                    style={{ width: 15, height: 15, pointerEvents: "none" }}
                    draw={(cx, size) => {
                      const r = ratio();
                      const x = size.width / 2;
                      const y = size.height / 2;
                      const rOuter = Math.min(size.width, size.height) / 2 - 1.25;
                      const rInner = Math.max(1.5, rOuter - 2.1);
                      cx.lineWidth = 1.25;
                      cx.strokeStyle = danger() ? palette().danger : warn() ? palette().warning : palette().borderStrong;
                      cx.beginPath();
                      cx.arc(x, y, rOuter, 0, Math.PI * 2);
                      cx.stroke();
                      if (r > 0) {
                        cx.fillStyle = danger() ? palette().danger : warn() ? palette().warning : palette().textSecondary;
                        cx.beginPath();
                        cx.moveTo(x, y);
                        cx.arc(x, y, rInner, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.min(0.999, Math.max(0.03, r)));
                        cx.closePath();
                        cx.fill();
                      }
                    }}
                  />
                }
              >
                <View
                  testID="context-usage-pill"
                  style={{
                    position: "relative",
                    overflow: "hidden",
                    minHeight: 20,
                    minWidth: 42,
                    paddingHorizontal: space.sm,
                    alignItems: "center",
                    justifyContent: "center",
                    borderRadius: radii.pill,
                    borderCurve: "continuous",
                    backgroundColor: palette().panelRaised,
                    boxShadow: palette().shadowCard,
                    pointerEvents: "none",
                  }}
                >
                  <View
                    testID="context-usage-pill-fill"
                    accessibilityElementsHidden
                    style={{
                      position: "absolute",
                      left: 0,
                      top: 0,
                      bottom: 0,
                      width: `${fillPercent()}%`,
                      backgroundColor: danger()
                        ? palette().dangerBorder
                        : warn()
                          ? palette().warningBorder
                          : palette().successBorder,
                      pointerEvents: "none",
                      ...paintTransition(MOTION_DURATION.fast),
                    }}
                  />
                  <Text
                    testID="context-usage-pill-label"
                    style={{
                      color: danger()
                        ? palette().danger
                        : warn()
                          ? palette().warning
                          : palette().text,
                      fontSize: textSize(11),
                      lineHeight: textLineHeight(11, 1.2),
                      fontWeight: "400",
                      fontVariant: ["tabular-nums"],
                      numberOfLines: 1,
                      pointerEvents: "none",
                    }}
                  >
                    {pillLabel()}
                  </Text>
                </View>
              </If>
            </View>
          </View>
        );
      }}
    </If>
  );
}

interface ContextBreakdownSegment {
  id: "systemRules" | "toolsSkills" | "summary" | "conversation";
  label: string;
  tokens: number;
  color: string;
  opacity?: number;
}

function ContextUsageSurface(props: { usage: NonNullable<ReturnType<typeof popoverContextUsage>>; placement: Placement; align: "start" | "end" }) {
  const motion = usePopoverMotion(() => props.placement, props.align, closeContextPopover);
  const compacting = signal(false);
  const hoveredSegmentId = signal<ContextBreakdownSegment["id"] | null>(null);
  const target = computed(() => resolveContextTarget());
  const targetKey = () => {
    const t = target();
    return t.sessionId ? sessionKey(t.sessionId, t.route?.target) : null;
  };
  effect(() => {
    targetKey();
    hoveredSegmentId.set(null);
  });
  const composition = computed(() => {
    const state = contextCompositionState();
    return state.sessionKey === targetKey() ? state : null;
  });
  const ratio = () => props.usage.ratio;
  const fillColor = () => {
    const r = ratio() ?? 0;
    return r > 0.9 ? palette().danger : r > 0.75 ? palette().warning : palette().accent;
  };
  const segmentMeter = computed<{ segments: ContextBreakdownSegment[]; filledPct: number }>(() => {
    const b = composition()?.breakdown;
    if (!b) return { segments: [], filledPct: 0 };
    const candidates: ContextBreakdownSegment[] = [
      {
        id: "systemRules",
        label: tr("chat.context.segmentSystemRules"),
        tokens: b.systemPrompt + b.rules,
        color: palette().textMuted,
        opacity: 0.62,
      },
      {
        id: "toolsSkills",
        label: tr("chat.context.segmentToolsSkills"),
        tokens: b.toolDefinitions + b.mcpTools + b.skills + b.subagentDefinitions,
        color: palette().warning,
      },
      {
        id: "summary",
        label: tr("chat.context.segmentSummary"),
        tokens: b.summarizedConversation,
        color: palette().success,
      },
      {
        id: "conversation",
        label: tr("chat.context.segmentConversation"),
        tokens: b.conversation,
        color: palette().accent,
      },
    ];
    const active = candidates.filter(seg => seg.tokens > 0);
    if (active.length === 0) return { segments: [], filledPct: 0 };
    const total = active.reduce((sum, seg) => sum + seg.tokens, 0);
    const denom = Math.max(props.usage.max ?? b.contextWindow ?? total, total, 1);
    const rawPct = (total / denom) * 100;
    const minPct = Math.min(100, Math.max(2, active.length * 1.6));
    const filledPct = Number(Math.min(100, Math.max(minPct, rawPct)).toFixed(2));
    return { segments: active, filledPct };
  });
  const segments = () => segmentMeter().segments;
  const canCompact = () => {
    const t = target();
    return Boolean(t.sessionId) && !t.isBtw && !t.isAcp;
  };
  const canSwitchContextWindow = () => {
    const t = target();
    return !t.isAcp && (t.isBtw || Boolean(t.sessionId));
  };
  const sessionModelTarget = (): SessionModelTarget => {
    const t = target();
    return {
      sessionId: t.sessionId,
      deviceId: t.deviceId,
      workspaceId: t.workspaceId,
    };
  };
  const currentContextTokens = () => {
    const t = target();
    return t.isBtw
      ? btwEffectiveContextLength()
      : contextLengthForSession(t.sessionId, t.deviceId);
  };
  const savingContextWindow = () => !target().isBtw && modelChangePending(sessionModelTarget());
  const contextWindowOptions = CONTEXT_LENGTH_PRESETS.map(preset => ({
    value: String(preset.tokens),
    label: preset.label,
    accessibilityLabel: `context-popover-option-${preset.tokens}`,
  }));
  const compactDisabled = () => compacting() || target().running;
  const triggerCompact = async () => {
    const t = target();
    if (!t.sessionId || compactDisabled()) return;
    compacting.set(true);
    try {
      const result = await runSlashCommand(t.sessionId, CONTEXT_COMPACT_COMMAND, "", t.workspaceId, t.deviceId);
      if (result.ok) {
        closeContextPopover();
        pushToast(result.message, "info");
      } else {
        pushToast(localizeHostError(result.message), "warning");
      }
    } finally {
      compacting.set(false);
    }
  };
  return (
    <View
      testID="context-usage-surface"
      style={[
        overlayPopoverStyle(280, true),
        {
          width: 276,
          padding: space.sm + 4,
          gap: space.sm + 2,
          transformOrigin: popoverOrigin(props.placement, props.align),
        },
        motion.style,
      ]}
    >
      <View style={{ gap: space.xs }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
          <Text style={{ color: palette().text, fontSize: textSize(13), lineHeight: textLineHeight(13, 1.3), fontWeight: uiFontWeight("600") }}>
            {tr("chat.context.title")}
          </Text>
          <If when={ratio() !== null}>
            <Text
              style={{
                color: fillColor(),
                fontSize: textSize(12),
                lineHeight: textLineHeight(12, 1.3),
                fontWeight: "500",
                fontFamily: fontMono(),
                fontVariant: ["tabular-nums"],
              }}
            >
              {formatPercent(ratio())}
            </Text>
          </If>
        </View>
        <Text style={{ color: palette().textSecondary, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.4), fontVariant: ["tabular-nums"] }}>
          {props.usage.max
            ? tr("chat.context.usedOf", {
                used: formatTokens(props.usage.used),
                max: formatTokens(props.usage.max ?? 0),
                percent: formatPercent(props.usage.ratio),
              })
            : tr("chat.context.used", { used: formatTokens(props.usage.used) })}
        </Text>
      </View>

      <If when={segments().length > 0 || ratio() !== null}>
        <View
          testID="context-usage-meter"
          onMouseLeave={() => hoveredSegmentId.set(null)}
          style={{
            height: 6,
            width: "100%",
            borderRadius: radii.pill,
            backgroundColor: palette().surfaceTertiary,
            overflow: "hidden",
            flexDirection: "row",
          }}
        >
          <If
            when={segments().length > 0}
            else={
              <View
                style={{
                  height: "100%",
                  width: `${Math.max(2, Math.round((ratio() ?? 0) * 100))}%`,
                  borderRadius: radii.pill,
                  backgroundColor: fillColor(),
                }}
              />
            }
          >
            <View
              testID="context-usage-meter-fill"
              style={{
                height: "100%",
                width: `${segmentMeter().filledPct}%`,
                borderRadius: radii.pill,
                overflow: "hidden",
                flexDirection: "row",
                gap: 1,
              }}
            >
              <Each of={segments()} key={seg => seg.id}>
                {seg => {
                  const focused = () => hoveredSegmentId() === seg().id;
                  const dimmed = () => hoveredSegmentId() !== null && hoveredSegmentId() !== seg().id;
                  return (
                    <View
                      testID={`context-meter-seg-${seg().id}`}
                      accessibilityState={{ selected: focused() }}
                      hitSlop={4}
                      onMouseEnter={() => hoveredSegmentId.set(seg().id)}
                      onMouseLeave={() => { if (hoveredSegmentId() === seg().id) hoveredSegmentId.set(null); }}
                      style={{
                        height: "100%",
                        flexGrow: seg().tokens,
                        flexShrink: 1,
                        flexBasis: 0,
                        minWidth: 1,
                        backgroundColor: seg().color,
                        opacity: dimmed() ? 0.24 : focused() ? 1 : (seg().opacity ?? 1),
                        cursor: "pointer",
                        ...paintTransition(MOTION_DURATION.fast),
                      }}
                    />
                  );
                }}
              </Each>
            </View>
          </If>
        </View>
      </If>

      <If when={segments().length > 0}>
        <View
          testID="context-breakdown-list"
          onMouseLeave={() => hoveredSegmentId.set(null)}
          style={{ gap: space.hair }}
        >
          <Each of={segments()} key={seg => seg.id}>
            {seg => {
              const focused = () => hoveredSegmentId() === seg().id;
              const dimmed = () => hoveredSegmentId() !== null && hoveredSegmentId() !== seg().id;
              return (
                <View
                  testID={`context-breakdown-${seg().id}`}
                  accessibilityState={{ selected: focused() }}
                  onMouseEnter={() => hoveredSegmentId.set(seg().id)}
                  onMouseLeave={() => { if (hoveredSegmentId() === seg().id) hoveredSegmentId.set(null); }}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: space.sm,
                    marginHorizontal: -space.sm,
                    paddingHorizontal: space.sm,
                    paddingVertical: space.xs,
                    borderRadius: radii.pill,
                    borderCurve: "continuous",
                    backgroundColor: focused() ? palette().surfaceSubtle : "transparent",
                    opacity: dimmed() ? 0.45 : 1,
                    cursor: "pointer",
                    userSelect: "none",
                    ...paintTransition(MOTION_DURATION.fast),
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: space.chip + 1, flex: 1, minWidth: 0 }}>
                    <View
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: radii.pill,
                        backgroundColor: seg().color,
                        opacity: focused() ? 1 : (seg().opacity ?? 1),
                        flexShrink: 0,
                        ...paintTransition(MOTION_DURATION.fast),
                      }}
                    />
                    <Text
                      style={{
                        color: focused() ? palette().text : palette().textMuted,
                        fontSize: textSize(12),
                        lineHeight: textLineHeight(12, 1.35),
                        fontWeight: focused() ? selectedRowFontWeight() : "400",
                        numberOfLines: 1,
                        textOverflow: "ellipsis",
                      }}
                    >
                      {seg().label}
                    </Text>
                  </View>
                  <Text
                    style={{
                      color: focused() ? palette().text : palette().textSecondary,
                      fontSize: textSize(11),
                      lineHeight: textLineHeight(11, 1.35),
                      fontWeight: focused() ? "500" : "400",
                      fontFamily: fontMono(),
                      fontVariant: ["tabular-nums"],
                      flexShrink: 0,
                    }}
                  >
                    {formatTokens(seg().tokens)}
                  </Text>
                </View>
              );
            }}
          </Each>
        </View>
      </If>

      <If when={composition()?.loading && segments().length === 0}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <BrandSpinner size={10} color={palette().textMuted} variant="matrix" />
          <Text style={{ color: palette().textMuted, fontSize: textSize(11), lineHeight: textLineHeight(11, 1.35) }}>
            {tr("chat.context.loadingBreakdown")}
          </Text>
        </View>
      </If>

      <If when={canSwitchContextWindow()}>
        <View style={{ gap: space.chip, paddingTop: space.xs, borderTopWidth: 1, borderColor: palette().borderSubtle }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
            <Text
              style={{
                color: palette().textMuted,
                fontSize: textSize(12),
                lineHeight: textLineHeight(12, 1.3),
                fontWeight: "400",
              }}
            >
              {tr("models.contextLength")}
            </Text>
            <If when={isCustomContextLength(currentContextTokens())}>
              <Text
                style={{
                  color: palette().textSecondary,
                  fontSize: textSize(11),
                  lineHeight: textLineHeight(11, 1.3),
                  fontWeight: "400",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {formatContextLengthLabel(currentContextTokens())}
              </Text>
            </If>
          </View>
          <ModelParamRail
            options={contextWindowOptions}
            value={isCustomContextLength(currentContextTokens()) ? "" : String(currentContextTokens())}
            compact={compactLayout()}
            disabled={savingContextWindow()}
            tabular={true}
            onSelect={value => {
              const tokens = Number(value);
              if (!Number.isFinite(tokens) || tokens <= 0) return;
              if (target().isBtw) {
                setSideQuestionContextLength(btwEffectiveModelId(), tokens);
                return;
              }
              void chooseContextLength(tokens, sessionModelTarget(), { keepOpen: true });
            }}
          />
        </View>
      </If>

      <If when={canCompact()}>
        <View
          role="button"
          testID="context-compact-button"
          accessibilityLabel="context-compact-button"
          accessibilityState={{ disabled: compactDisabled() }}
          disabled={compactDisabled()}
          onPress={() => { if (!compactDisabled()) void triggerCompact(); }}
          style={{
            minHeight: compactLayout() ? layout.touchTarget : 32,
            width: "100%",
            paddingHorizontal: space.md,
            borderRadius: radii.pill,
            borderCurve: "continuous",
            backgroundColor: palette().surfaceTertiary,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: space.chip,
            opacity: compactDisabled() ? 0.5 : 1,
            cursor: compactDisabled() ? "not-allowed" : "pointer",
            userSelect: "none",
            ...pressTransition(MOTION_DURATION.fast),
          }}
          hoverStyle={compactDisabled() ? undefined : { backgroundColor: palette().buttonSecondaryHover }}
          activeStyle={compactDisabled() ? undefined : tactileActiveStyle(0.97)}
          focusVisibleStyle={focusRingStyle(-1)}
        >
          <If
            when={compacting()}
            else={<Icon name="minimize" size={13} color={compactDisabled() ? palette().textMuted : palette().text} />}
          >
            <BrandSpinner size={12} color={palette().accent} variant="matrix" />
          </If>
          <Text
            style={{
              color: compactDisabled() ? palette().textMuted : palette().text,
              fontSize: textSize(12),
              lineHeight: textLineHeight(12, 1.3),
              fontWeight: uiFontWeight("500"),
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {compacting()
              ? tr("chat.slash.compactStarted")
              : target().running
                ? tr("chat.context.compactBusy")
                : tr("chat.context.compactAction")}
          </Text>
        </View>
      </If>
    </View>
  );
}

function ContextUsageDetails(props: { usage: NonNullable<ReturnType<typeof popoverContextUsage>> }) {
  return (
    <View style={{ gap: space.xs }}>
      <Text style={{ color: palette().text, fontSize: textSize(13), lineHeight: textLineHeight(13, 1.35), fontWeight: uiFontWeight("600") }}>
        {tr("chat.context.title")}
      </Text>
      <Text style={{ color: palette().textSecondary, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.45), fontVariant: ["tabular-nums"] }}>
        {props.usage.max
          ? tr("chat.context.usedOf", {
              used: formatTokens(props.usage.used),
              max: formatTokens(props.usage.max ?? 0),
              percent: formatPercent(props.usage.ratio),
            })
          : tr("chat.context.used", { used: formatTokens(props.usage.used) })}
      </Text>
    </View>
  );
}

/**
 * A 44 pt touch target around a 34 pt round control, for the narrow (phone)
 * composer: the whole square takes the press, the circle is only drawn.
 */
function TouchTargetButton(props: {
  icon: IconName;
  tone: "ghost" | "active" | "primary" | "subtle";
  accessibilityLabel: string;
  testID?: string;
  expanded?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityState={{
        disabled: Boolean(props.disabled),
        expanded: props.expanded,
      }}
      onPress={() => {
        if (!props.disabled) props.onPress();
      }}
      style={{
        width: layout.touchTarget,
        height: layout.touchTarget,
        alignItems: "center",
        justifyContent: "center",
        cursor: props.disabled ? "default" : "pointer",
        userSelect: "none",
        ...pressTransition(MOTION_DURATION.fast),
      }}
      activeStyle={props.disabled ? undefined : tactileActiveStyle(0.97)}
      focusVisibleStyle={focusRingStyle(-4)}
    >
      <View
        style={{
          width: 34,
          height: 34,
          borderRadius: radii.pill,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor:
            props.tone === "primary"
              ? palette().actionPrimaryBg
              : props.tone === "active"
                ? palette().surfaceSubtle
                : props.tone === "subtle"
                  ? palette().surfaceSubtle
                  : "transparent",
          pointerEvents: "none",
          ...paintTransition(MOTION_DURATION.fast),
        }}
      >
        <Icon
          name={props.icon}
          size={18}
          color={
            props.tone === "primary"
              ? palette().actionPrimaryFg
              : props.tone === "subtle"
                ? palette().textMuted
                : palette().textSecondary
          }
        />
      </View>
    </View>
  );
}

const DOC_FILE_EXTENSIONS = new Set(["MD", "DOC", "DOCX", "PDF", "RTF", "RST"]);
const CODE_FILE_EXTENSIONS = new Set([
  "TS",
  "TSX",
  "JS",
  "JSX",
  "MJS",
  "CJS",
  "RS",
  "PY",
  "GO",
  "JAVA",
  "KT",
  "SWFT",
  "JSON",
  "YAML",
  "YML",
  "TOML",
  "CSS",
  "SCSS",
  "HTML",
  "XML",
  "SQL",
  "SH",
  "ZSH",
  "BASH",
  "C",
  "CPP",
  "H",
  "HPP",
]);

function fileExtensionBadge(name: string): { label: string; tone: "doc" | "code" | "neutral" } {
  const dot = name.lastIndexOf(".");
  if (dot > 0 && dot < name.length - 1) {
    const raw = name.slice(dot + 1).replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
    if (raw.length > 0) {
      const label = raw.length > 4 ? raw.slice(0, 4) : raw;
      if (DOC_FILE_EXTENSIONS.has(label)) return { label, tone: "doc" };
      if (CODE_FILE_EXTENSIONS.has(label)) return { label, tone: "code" };
      return { label, tone: "neutral" };
    }
  }
  return { label: "FILE", tone: "neutral" };
}

function fileChipDisplayName(entry: FileAttachment): string {
  if (entry.isDirectory) return entry.name;
  const dot = entry.name.lastIndexOf(".");
  if (dot > 0 && dot < entry.name.length - 1) {
    const ext = entry.name.slice(dot + 1);
    if (/^[a-zA-Z0-9]{1,4}$/.test(ext)) {
      return entry.name.slice(0, dot);
    }
  }
  return entry.name;
}

/**
 * Unified Antigravity-style attachment strip shared across all session composers.
 * Keeps images (34×34) and file/folder chips (34px height, compact 164px maxWidth)
 * pixel-identical in height with no divider above the editor text.
 */
function ComposerAttachmentStrip(props: {
  images: () => ReadonlyArray<ImageAttachment>;
  files: () => ReadonlyArray<FileAttachment>;
  notice?: () => string;
  onRemoveImage: (id: string) => void;
  onRemoveFile: (id: string) => void;
  references?: () => readonly SessionReferenceCandidate[];
  onRemoveReference?: (key: string) => void;
  idPrefix?: string;
}) {
  const prefix = props.idPrefix ?? "";
  const noticeText = () => props.notice?.() ?? "";
  const pane = prefix === "secondary-" || prefix === "btw-" ? 1 : 0;
  const previewOwner = () => sessionFileOwner(pane);
  return (
    <>
      <FloatingNotice tone="warning" message={noticeText() ? localizeHostError(noticeText()) : ""} />
    <If when={props.images().length > 0 || props.files().length > 0 || (props.references?.().length ?? 0) > 0}>
      <View
        style={{
          paddingHorizontal: 0,
          paddingTop: 0,
          paddingBottom: space.sm,
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: space.chip,
        }}
      >
        <Each of={props.images()} key={entry => entry.id}>
          {entry => (
            <View
              style={{
                boxSizing: "border-box",
                position: "relative",
                width: 34,
                height: 34,
                minHeight: 34,
                maxHeight: 34,
                borderRadius: radii.md,
                borderCurve: "continuous",
                backgroundColor: palette().surfaceTertiary,
                overflow: "hidden",
                flexShrink: 0,
              }}
            >
              <If
                when={attachmentPreviewSrc(entry(), previewOwner())}
                else={
                  <View
                    style={{
                      width: "100%",
                      height: "100%",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <Icon name="image" size={14} color={palette().textSecondary} />
                  </View>
                }
              >
                {src => {
                  let thumbRef: ViewRef | null = null;
                  return (
                  <View
                    ref={el => { thumbRef = el; }}
                    role="button"
                    testID={`${prefix}attachment-image-preview`}
                    accessibilityLabel={`${prefix}attachment-preview-${entry().id}`}
                    onPress={() => void openImageLightboxFromRef({ src: () => src(), title: entry().name }, thumbRef)}
                    style={{
                      width: "100%",
                      height: "100%",
                      cursor: "pointer",
                      ...pressTransition(MOTION_DURATION.fast),
                    }}
                    hoverStyle={{ opacity: 0.9 }}
                    activeStyle={tactileActiveStyle(0.96)}
                    focusVisibleStyle={focusRingStyle(-1)}
                  >
                    <Image
                      src={src()}
                      accessibilityLabel={`${prefix}attachment-thumb-${entry().id}`}
                      style={{ width: "100%", height: "100%", objectFit: "cover" }}
                    />
                  </View>
                  );
                }}
              </If>
              <View
                role="button"
                hitSlop={compactLayout() ? 6 : 4}
                accessibilityLabel={`${prefix}remove-attachment-${entry().id}`}
                onPress={() => props.onRemoveImage(entry().id)}
                style={{
                  position: "absolute",
                  top: 2,
                  right: 2,
                  width: 14,
                  height: 14,
                  borderRadius: radii.pill,
                  backgroundColor: palette().scrimBg,
                  alignItems: "center",
                  justifyContent: "center",
                  cursor: "pointer",
                  userSelect: "none",
                  ...pressTransition(MOTION_DURATION.fast),
                }}
                hoverStyle={{ backgroundColor: palette().danger }}
                activeStyle={tactileActiveStyle(0.92)}
                focusVisibleStyle={focusRingStyle()}
              >
                <Icon name="close" size={8} color={palette().actionPrimaryFg} />
              </View>
            </View>
          )}
        </Each>

        <Each of={props.files()} key={entry => entry.id}>
          {entry => {
            const badge = () => fileExtensionBadge(entry().name);
            return (
              <View
                accessibilityLabel={`${prefix}file-attachment-${entry().name}`}
                style={{
                  boxSizing: "border-box",
                  flexDirection: "row",
                  alignItems: "center",
                  maxWidth: 164,
                  minHeight: 34,
                  maxHeight: 34,
                  gap: space.xs,
                  paddingLeft: space.chip,
                  paddingRight: space.chip,
                  borderRadius: radii.pill,
                  borderCurve: "continuous",
                  backgroundColor: palette().surfaceTertiary,
                  flexShrink: 0,
                  ...paintTransition(MOTION_DURATION.fast),
                }}
                hoverStyle={{ backgroundColor: palette().panelHover }}
              >
                <View
                  role="button"
                  accessibilityLabel={`${prefix}file-attachment-open-${entry().id}`}
                  onPress={() => {
                    if (!entry().isDirectory && entry().path) openSessionPath(entry().path, pane);
                    else openInAuxPane("files", undefined, pane);
                  }}
                  onContextMenu={event => showSessionFileMenu(event, sessionPathTarget(entry().path, pane))}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.chip,
                    flexShrink: 1,
                    minWidth: 0,
                    cursor: "pointer",
                    userSelect: "none",
                  }}
                >
                  <If
                    when={Boolean(entry().isDirectory)}
                    else={
                      <View
                        style={{
                          minHeight: 22,
                          minWidth: 28,
                          paddingHorizontal: space.chip,
                          borderRadius: radii.pill,
                          borderCurve: "continuous",
                          alignItems: "center",
                          justifyContent: "center",
                          flexShrink: 0,
                          backgroundColor:
                            badge().tone === "doc"
                              ? palette().accentSoft
                              : badge().tone === "code"
                                ? palette().successSoft
                                : palette().chip,
                        }}
                      >
                        <Text
                          style={{
                            fontSize: textSize(9.5),
                            lineHeight: textLineHeight(9.5, 1.15),
                            fontWeight: "700",
                            letterSpacing: 0.3,
                            color:
                              badge().tone === "doc"
                                ? palette().accent
                                : badge().tone === "code"
                                  ? palette().success
                                  : palette().textSecondary,
                          }}
                        >
                          {badge().label}
                        </Text>
                      </View>
                    }
                  >
                    <View
                      style={{
                        width: 22,
                        height: 22,
                        borderRadius: radii.pill,
                        borderCurve: "continuous",
                        alignItems: "center",
                        justifyContent: "center",
                        flexShrink: 0,
                        backgroundColor: palette().accentSoft,
                      }}
                    >
                      <Icon name="folder" size={12} color={palette().accent} />
                    </View>
                  </If>
                  <Text
                    style={{
                      flexShrink: 1,
                      minWidth: 0,
                      color: palette().text,
                      fontSize: textSize(12),
                      lineHeight: textLineHeight(12, 1.35),
                      fontWeight: "400",
                      numberOfLines: 1,
                      textOverflow: "ellipsis",
                    }}
                  >
                    {fileChipDisplayName(entry())}
                  </Text>
                </View>
                <View
                  role="button"
                  hitSlop={compactLayout() ? 6 : 4}
                  accessibilityLabel={`${prefix}remove-file-attachment-${entry().id}`}
                  onPress={() => props.onRemoveFile(entry().id)}
                  style={{
                    flexShrink: 0,
                    width: 18,
                    height: 18,
                    borderRadius: radii.pill,
                    alignItems: "center",
                    justifyContent: "center",
                    cursor: "pointer",
                    userSelect: "none",
                    ...pressTransition(MOTION_DURATION.fast),
                  }}
                  hoverStyle={{ backgroundColor: palette().panelHover }}
                  activeStyle={tactileActiveStyle(0.92)}
                  focusVisibleStyle={focusRingStyle()}
                >
                  <Icon name="close" size={11} color={palette().textMuted} />
                </View>
              </View>
            );
          }}
        </Each>

        <Each of={props.references?.() ?? []} key={sessionReferenceKey}>
          {reference => <SessionReferenceChip reference={reference()}
            label={`${prefix}session-reference-${reference().sessionName}`}
            onRemove={() => props.onRemoveReference?.(sessionReferenceKey(reference()))} />}
        </Each>
      </View>
    </If>
    </>
  );
}

/** Positions the shared composer on the same reading column as its transcript. */
function ComposerDockLayout(props: {
  padX?: () => number;
  bottomInset?: number;
  onLayoutWidth?: (width: number) => void;
  onFileDragEnter?: () => void;
  onFileDragLeave?: () => void;
  onFileDrop?: (event: ComposerDropEvent) => void;
  aboveCard?: JSX.Element;
  belowCard?: JSX.Element;
  children?: JSX.Element;
}) {
  const contentWidth = SessionColumnWidth();
  return (
    <View
      onLayout={
        props.onLayoutWidth
          ? event => {
              const w = event.bounds.size.width;
              if (w > 0) props.onLayoutWidth!(w);
            }
          : undefined
      }
      onFileDragEnter={props.onFileDragEnter}
      onFileDragLeave={props.onFileDragLeave}
      onFileDrop={props.onFileDrop}
      style={{
        paddingHorizontal: props.padX ? props.padX() : sessionsPadX(),
        paddingTop: space.chip,
        paddingBottom: props.bottomInset ?? (compactLayout()
          ? Math.max(space.sm, keyboardFrame().height > 0 ? 0 : safeArea().bottom)
          : space.lg),
        gap: space.chip,
      }}
    >
      <View
        style={{
          width: "100%",
          maxWidth: contentWidth(),
          alignSelf: "center",
          gap: space.chip,
        }}
      >
        {props.aboveCard}
        {props.children}
        {props.belowCard}
      </View>
    </View>
  );
}

/**
 * Shared Send / Stop primary action button used by Primary, Secondary Split, and BTW composers.
 */
function ComposerSubmitAction(props: {
  running: () => boolean;
  canSend: () => boolean;
  willQueue?: () => boolean;
  disabled?: () => boolean;
  compact?: () => boolean;
  embedded?: boolean;
  sendLabel?: string;
  stopLabel?: string;
  onSend: () => void;
  onStop: () => void;
}) {
  const showStop = () => props.running() && !props.canSend();
  const isDisabled = () => Boolean(props.disabled?.()) || !props.canSend();
  const useTouch = () => Boolean(props.compact?.()) || compactLayout();
  const disabled = () => !showStop() && isDisabled();
  const queueMode = () => !showStop() && !disabled() && Boolean(props.willQueue?.());
  const submitSize = () => props.embedded ? COMPOSER_INNER_CONTROL_SIZE : COMPOSER_CAPSULE_HEIGHT;
  const submitIconSize = () => props.embedded ? 14 : COMPOSER_CONTROL_ICON_SIZE;
  const icon = () => showStop() ? "stop" : "arrow-up";
  const label = () => showStop() ? props.stopLabel ?? "Stop" : props.sendLabel ?? "Send";
  const tooltipKey = () => showStop()
    ? "sessions.stopTurn"
    : props.willQueue?.()
      ? "sessions.queuedUntilFinish"
      : "sessions.sendMessage";
  const activate = () => {
    if (useTouch()) Haptics.impact("light");
    if (showStop()) props.onStop();
    else props.onSend();
  };
  return (
    <MorphSlot
      morphKey={() => (showStop() ? "stop" : queueMode() ? "queue" : "send")}
      mode="scale"
      duration={140}
      style={{ flexShrink: 0 }}
    >
      <If when={useTouch()} else={
        <If
          when={queueMode()}
          else={
            <IconCircleButton
              icon={icon()}
              variant="primary"
              size={submitSize()}
              iconSize={submitIconSize()}
              accessibilityLabel={label()}
              tooltip={<TooltipBubble shape="pill" text={tr(tooltipKey())} />}
              disabled={disabled()}
              style={{ borderWidth: 0 }}
              onPress={activate}
            />
          }
        >
          <View
            role="button"
            accessibilityLabel={label()}
            tooltip={<TooltipBubble shape="pill" text={tr(tooltipKey())} />}
            onPress={activate}
            style={{
              width: submitSize(),
              height: submitSize(),
              flexShrink: 0,
              borderRadius: radii.pill,
              backgroundColor: palette().accentSoft,
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
              userSelect: "none",
              ...pressTransition(MOTION_DURATION.fast),
            }}
            hoverStyle={{ opacity: 0.88 }}
            activeStyle={tactileActiveStyle(0.95)}
            focusVisibleStyle={focusRingStyle()}
          >
            <Icon name="arrow-up" size={submitIconSize()} color={palette().accent} />
          </View>
        </If>
      }>
        <TouchTargetButton
          icon={icon()}
          tone={disabled() ? "subtle" : "primary"}
          disabled={disabled()}
          accessibilityLabel={label()}
          onPress={activate}
        />
      </If>
    </MorphSlot>
  );
}

/** Shared file-URI drop handler for the secondary and side-question composers. */
interface SessionComposerProps {
  pane: 0 | 1 | "btw";
  paneId: SessionPaneId;
  slash: ComposerSlash;
  modelAnchor: Signal<ViewRef | null>;
  handoff?: typeof primaryComposerDraft.acpHandoff;
  padX?: () => number;
  sessionId: () => string | null;
  deviceId?: () => string;
  workspaceId?: () => string | null;
  workspacePath?: () => string | undefined;
  draft: Signal<string>;
  placeholder: () => string;
  disabled?: () => boolean;
  running: () => boolean;
  canSend: () => boolean;
  compact?: () => boolean;
  images: () => ImageAttachment[];
  files: () => FileAttachment[];
  attachmentNotice?: () => string;
  attachmentIdPrefix?: string;
  onRemoveImage: (id: string) => void;
  onRemoveFile: (id: string) => void;
  references?: () => readonly SessionReferenceCandidate[];
  onRemoveReference?: (key: string) => void;
  onSubmit: () => void;
  onSteer?: () => void;
  onStop: () => void;
  onFocusPane?: () => void;
  onFocusChange?: (focused: boolean) => void;
  onPaste?: (event: ComposerPaste, insertText: (text: string) => void) => void;
  dragActive?: Signal<boolean>;
  onFileDrop?: (event: ComposerDropEvent) => void;
  cardRef?: (el: ViewRef | null) => void;
  inputRef?: (el: ComposerInputHandle | undefined) => void;
  autoFocus?: boolean;
  inputAccessibilityLabel: string;
  promptRefPrefix?: string;
  acceptSuggestionLabel?: string;
  acpSteerTestID?: string;
  sendAccessibilityLabel: string;
  stopAccessibilityLabel: string;
  plusAccessibilityLabel: string;
  agentAccessibilityLabel?: string;
  modelAccessibilityLabel?: string;
  reasoningAccessibilityLabel?: string;
  permissionAccessibilityLabel?: string;
  permissionWarningAccessibilityLabel?: string;
  contextAccessibilityLabel?: string;
  plusOpen?: Signal<boolean>;
  plusAnchor?: Signal<ViewRef | null>;
  onTogglePlus?: () => void;
  onPlusAnchorEl?: (el: ViewRef | null) => void;
  plusItems: (compact: boolean, anchor: () => ViewRef | null, close: () => void) => DropdownMenuItem[];
  showAgentPicker?: boolean;
  agentHidden?: () => boolean;
  agentLocked?: () => boolean;
  showModelPicker?: boolean;
  showReasoning?: boolean;
  showPermissionShield?: boolean;
  onOpenPermissionPicker?: (anchor: ViewRef | null) => void;
  showContextRing?: boolean;
  promptSuggestion?: () => string;
  onAcceptPromptSuggestion?: () => void;
  onInputChange?: (value: string, caret: number) => void;
  onSelectionChange?: (end: number) => void;
  onCaretMove?: (bounds: Bounds) => void;
  onKeyPress?: (key: string) => void;
  header?: JSX.Element;
  aboveCard?: JSX.Element;
  belowCard?: JSX.Element;
}

/**
 * Single unified composer component shared by Primary, Secondary Split, and BTW panes.
 * The shared ChatComposer owns layout while this component supplies session controls.
 */
function SessionComposer(props: SessionComposerProps) {
  const handoff = props.handoff;
  const handoffBusy = () => props.pane !== "btw" && messagePaneHasWork(props.pane);
  const showInlineAgent = () => props.pane !== "btw" && isAcpAgentType(agentTypeOf(props.sessionId(), props.deviceId?.()));
  const acpRunning = () => showInlineAgent() && props.running() && Boolean(props.onSteer);
  const submit = () => {
    if (acpRunning()) props.onSteer?.();
    else props.onSubmit();
  };
  const paneWidth = signal(0);
  const localDrag = props.dragActive ?? signal(false);
  const localComposing = signal(false);
  const localPlusOpen = props.plusOpen ?? signal(false);
  const localPlusAnchor = props.plusAnchor ?? signal<ViewRef | null>(null);
  const leftPlusHovered = signal(false);
  const leftAgentHovered = signal(false);
  const rightModelHovered = signal(false);
  const rightContextHovered = signal(false);
  // Single source of truth across Primary, Secondary Split, and BTW panes:
  // touch sizing only follows compact/mobile viewports; inline tool collapsing follows
  // this pane's own measured width so every session pane looks and behaves identically.
  const isTouch = () => compactLayout();
  const collapseInline = () =>
    compactLayout() || (paneWidth() > 0 && paneWidth() <= 490);
  const composerInset = () => props.padX?.() ?? sessionsPadX();
  const isDisabled = () => Boolean(props.disabled?.());
  const policyDevice = () => props.deviceId?.() || fleetDeviceContext();
  const placeholder = () => {
    if (props.pane === "btw" || !props.running() || isDisabled()) return props.placeholder();
    if (acpRunning()) return tr("session.placeholderRunning");
    const policy = midTurnSendPolicy(policyDevice());
    if (props.references?.().length || policy === "queue") return tr("sessions.composerQueuePlaceholder");
    return tr(policy === "immediate" ? "session.placeholderRunning" : "session.placeholder");
  };
  effect(() => {
    if (props.pane === "btw" || !props.sessionId()) return;
    const device = policyDevice();
    return untracked(() => runAfterInitialHydration(() => ensureSendPolicy(device)));
  });
  const editorFontSize = () => isTouch() ? Math.max(16, textSize(chatComposerMetrics.textSize)) : textSize(chatComposerMetrics.textSize);
  const editorLineHeight = () => Math.round(editorFontSize() * 1.5);
  const compactSuggestionCap = () => collapseInline() && !props.draft() && Boolean(props.promptSuggestion?.());
  const editorMaxHeight = () =>
    lineBoxHeight(editorLineHeight() * (shortTypingViewport() ? 1 : compactSuggestionCap() ? 2 : CHAT_COMPOSER_MAX_LINES));
  // Text, selections and undo history belong to this pane's draft owner.
  const editorOwner = computed(() =>
    JSON.stringify([
      props.deviceId?.(),
      props.pane === "btw" ? currentSideQuestionParent()?.sessionId ?? null : props.sessionId(),
      props.workspaceId?.(),
    ]),
  );
  let inputHandle: ComposerInputHandle | undefined;
  const slash = props.slash;
  const mentionPaneId = props.paneId;
  const pickerOpen = () => Boolean(slash && !localComposing() && (
    (slash.visible() && slash.rows().length) ||
    (mentionOpen() && mentionInline() && mentionPane() === mentionPaneId)
  ));
  const pickerDrillOpen = () => Boolean(
    !localComposing() &&
    mentionOpen() &&
    mentionInline() &&
    mentionPane() === mentionPaneId &&
    !mentionQuery().trim() &&
    (mentionSource() === "all" || mentionSource() === "files" || mentionSource() === "folders"),
  );
  const suggestionActive = () => Boolean(props.promptSuggestion?.()) && !isDisabled()
    && !localComposing() && !props.draft();
  const acceptPromptSuggestion = () => {
    if (suggestionActive()) props.onAcceptPromptSuggestion?.();
  };
  const applyDraftValue = (next: string, caret: number) => {
    slash?.setCaret(next, caret);
    if (props.onInputChange) props.onInputChange(next, caret);
    else props.draft.set(next);
  };
  const insertTextAtSelection = (rawText: string) => {
    if (isDisabled()) return;
    const text = rawText.replace(/\r\n?/g, "\n");
    if (!text) return;
    const input = inputHandle;
    if (input) {
      input.insertText(text);
      return;
    }
    const cur = props.draft();
    const next = `${cur}${text}`;
    applyDraftValue(next, next.length);
  };

  const closePlus = () => localPlusOpen.set(false);
  const togglePlus = () => {
    props.onFocusPane?.();
    if (props.onTogglePlus) {
      props.onTogglePlus();
    } else {
      localPlusOpen.update(v => !v);
    }
  };
  const plusMenuItems = () => {
    const collapsed = collapseInline();
    const items = props.plusItems(collapsed, localPlusAnchor, closePlus);
    if (!collapsed || !props.showContextRing) return items;
    const btw = props.pane === "btw";
    const usage = contextUsageFor(props.sessionId(), props.deviceId?.(), btw);
    if (usage) items.push({
      id: "context",
      icon: "activity",
      label: tr("chat.context.tooltip"),
      trailingHint: usage.ratio !== null ? formatPercent(usage.ratio) : formatTokens(usage.used),
      accessibilityLabel: props.contextAccessibilityLabel ?? "context-usage",
      onSelect: () => {
        closePlus();
        props.onFocusPane?.();
        openContextPopoverFor({
          pane: props.pane,
          sessionId: props.sessionId(),
          deviceId: props.deviceId?.() ?? "",
          btw,
          anchor: localPlusAnchor(),
          align: "start",
        });
      },
    });
    return items;
  };
  const showAgentTrigger = () => (!collapseInline() || showInlineAgent()) && props.showAgentPicker !== false;
  const canSend = () => props.canSend() && (props.pane === "btw" || !handoff?.()
    || (handoff?.()?.status === "ready" && !handoffBusy()));
  // ACP follow-ups are explicit live steering. Keep Stop independently
  // reachable while the user is typing, including in a narrow split pane.
  const canSubmit = () => !acpRunning() && canSend();
  const steerAction = () => (
    <If when={acpRunning() && canSend()}>
      <Button label={tr("sessions.steer")} size="sm" variant="secondary"
        testID={props.acpSteerTestID ?? "acp-steer"}
        disabled={isDisabled()} onPress={submit} />
    </If>
  );
  const showModelTrigger = () => props.showModelPicker !== false;
  const showPermissionTrigger = () =>
    Boolean(props.showPermissionShield) &&
    permissionModeControl() === true &&
    permissionModeSupported(props.sessionId(), props.deviceId?.());
  const showContextTrigger = () =>
    Boolean(props.showContextRing) &&
    !collapseInline() &&
    Boolean(contextUsageFor(props.sessionId(), props.deviceId?.(), props.pane === "btw"));
  const showEngineCapsule = () => showModelTrigger() || showContextTrigger();
  const agentOpenHere = () => agentPickerOpen() && (agentPickerTarget()?.pane ?? 0) === props.pane;
  const modelOpenHere = () => {
    if (!modelPickerOpen()) return false;
    const t = modelPickerTarget();
    if (!t) return props.pane === 0;
    if (props.pane === "btw") return t.kind === "btw";
    return t.kind === "session" && t.sessionId === props.sessionId();
  };
  const contextOpenHere = () => contextPopoverOpen() && contextTargetPane() === props.pane;
  const hideLeftDivider = () =>
    localPlusOpen() || leftPlusHovered() || leftAgentHovered() || agentOpenHere();
  const hideRightDivider = () =>
    rightModelHovered() ||
    modelOpenHere() ||
    (showContextTrigger() && (rightContextHovered() || contextOpenHere()));
  const permissionTrigger = (embedded: boolean) => (
    <If when={Boolean(props.showPermissionShield)}>
      <ComposerPermissionShield pane={props.pane} sessionId={props.sessionId} deviceId={props.deviceId} compact={isTouch}
        embedded={embedded} showLabel={false} accessibilityLabel={props.permissionAccessibilityLabel ?? "permission-mode-pill"}
        warningAccessibilityLabel={props.permissionWarningAccessibilityLabel ?? "permission-mode-warning"}
        onPress={anchor => props.onOpenPermissionPicker?.(anchor)} />
    </If>
  );
  const contextTrigger = (embedded: boolean) => (
    <If when={Boolean(props.showContextRing) && !collapseInline()}>
      <ContextUsageRing pane={props.pane} sessionId={props.sessionId} deviceId={props.deviceId} btw={props.pane === "btw"}
        embedded={embedded} accessibilityLabel={props.contextAccessibilityLabel} onFocusPane={props.onFocusPane}
        onHoverChange={embedded ? hovered => rightContextHovered.set(hovered) : undefined} />
    </If>
  );

  return (
    <View>
      <ComposerDockLayout
        padX={composerInset}
        onLayoutWidth={w => {
          if (Math.abs(w - paneWidth()) > 1) paneWidth.set(w);
        }}
        onFileDragEnter={props.onFileDrop ? () => localDrag.set(true) : undefined}
        onFileDragLeave={props.onFileDrop ? () => localDrag.set(false) : undefined}
        onFileDrop={
          props.onFileDrop
            ? event => {
                localDrag.set(false);
                props.onFocusPane?.();
                props.onFileDrop!(event);
              }
            : undefined
        }
        aboveCard={<>
          {props.aboveCard}
          <If when={props.pane !== "btw" && Boolean(handoff?.())}>
            <AcpHandoffPreview draft={handoff!} message={props.draft} busy={handoffBusy} />
          </If>
        </>}
        belowCard={props.belowCard}
      >
        <ChatComposer
          cardRef={props.cardRef}
          dragging={localDrag()}
          compact={shortTypingViewport()}
          header={props.header}
          attachmentStrip={
            <ComposerAttachmentStrip
              images={props.images}
              files={props.files}
              notice={props.attachmentNotice}
              idPrefix={props.attachmentIdPrefix}
              onRemoveImage={props.onRemoveImage}
              onRemoveFile={props.onRemoveFile}
              references={props.references}
              onRemoveReference={props.onRemoveReference}
            />
          }
          editor={
            <View
              testID={props.inputAccessibilityLabel + "-draft"}
              accessibilityLabel={placeholder()}
              accessibilityState={{ disabled: isDisabled() }}
              accessibilityValue={{ text: props.draft() }}
              style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm }}
            >
              <Each of={[editorOwner()]} key={owner => owner}>
                {() => {
                  let mountedHandle: ComposerInputHandle | undefined;
                  const isActiveInstance = () => !mountedHandle || inputHandle === mountedHandle;
                  return (
                    <PromptReferenceEditor
                      draft={props.draft}
                      inputLabel={props.inputAccessibilityLabel}
                      labelPrefix={props.promptRefPrefix}
                      placeholder={placeholder()}
                      disabled={isDisabled()}
                      fontSize={editorFontSize()}
                      lineHeight={editorLineHeight()}
                      minHeight={lineBoxHeight(editorLineHeight())}
                      maxHeight={editorMaxHeight()}
                      autoFocus={props.autoFocus}
                      pickerOpen={pickerOpen}
                      pickerDrillOpen={pickerDrillOpen}
                      suggestionActive={suggestionActive}
                      onAcceptSuggestion={acceptPromptSuggestion}
                      onChange={applyDraftValue}
                      onSelection={selection => {
                        if (selection.text !== props.draft()) return;
                        slash?.setCaret(selection.text, selection.end);
                        props.onSelectionChange?.(selection.end);
                      }}
                      onCaretMove={props.onCaretMove}
                      onFocus={() => {
                        props.onFocusPane?.();
                        props.onFocusChange?.(true);
                      }}
                      onBlur={() => {
                        if (!isActiveInstance()) return;
                        localComposing.set(false);
                        props.onFocusChange?.(false);
                      }}
                      onComposition={composing => {
                        if (!isActiveInstance()) return;
                        localComposing.set(composing);
                      }}
                      onMount={handle => {
                        if (handle) {
                          mountedHandle = handle;
                          inputHandle = handle;
                          props.inputRef?.(handle);
                        } else if (mountedHandle && inputHandle === mountedHandle) {
                          mountedHandle = undefined;
                          inputHandle = undefined;
                          localComposing.set(false);
                          props.inputRef?.(undefined);
                        }
                      }}
                      onSubmit={submit}
                      onPickerKey={props.onKeyPress}
                      onPaste={event => {
                        if (!isDisabled()) props.onPaste?.(event, insertTextAtSelection);
                      }}
                    />
                  );
                }}
              </Each>
              <If when={suggestionActive()}>
                <View style={{ height: lineBoxHeight(editorLineHeight()), justifyContent: "center", flexShrink: 0 }}>
                  <IconButton
                    icon="arrow-right"
                    shape="circle"
                    boxSize={COMPOSER_INNER_CONTROL_SIZE}
                    iconSize={COMPOSER_CONTROL_ICON_SIZE}
                    focusable={false}
                    accessibilityLabel={props.acceptSuggestionLabel ?? "accept-prompt-suggestion"}
                    tooltip={tr("sessions.promptSuggestionAcceptTooltip")}
                    onPress={acceptPromptSuggestion}
                  />
                </View>
              </If>
            </View>
          }
          startActions={
            <If
              when={isTouch()}
              else={
                <View
                  testID="composer-left-capsule"
                  style={{
                    minHeight: COMPOSER_CAPSULE_HEIGHT,
                    width: showAgentTrigger() ? undefined : COMPOSER_CAPSULE_HEIGHT,
                    paddingHorizontal: showAgentTrigger() ? space.xs : 0,
                    borderRadius: radii.pill,
                    backgroundColor: "transparent",
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: showAgentTrigger() ? "flex-start" : "center",
                    minWidth: 0,
                    gap: space.xs,
                  }}
                >
                  <View
                    ref={el => {
                      localPlusAnchor.set(el);
                      props.onPlusAnchorEl?.(el);
                    }}
                    style={{ flexShrink: 0 }}
                  >
                    <View
                      role="button"
                      accessibilityLabel={props.plusAccessibilityLabel}
                      accessibilityState={{ expanded: localPlusOpen() }}
                      tooltip={<TooltipBubble shape="pill" text={tr("chat.polish.moreControls")} />}
                      onPress={togglePlus}
                      onMouseEnter={() => leftPlusHovered.set(true)}
                      onMouseLeave={() => leftPlusHovered.set(false)}
                      style={{
                        width: showAgentTrigger() ? COMPOSER_INNER_CONTROL_SIZE : COMPOSER_CAPSULE_HEIGHT,
                        height: showAgentTrigger() ? COMPOSER_INNER_CONTROL_SIZE : COMPOSER_CAPSULE_HEIGHT,
                        borderRadius: radii.pill,
                        backgroundColor: localPlusOpen() ? palette().panelRaised : "transparent",
                        alignItems: "center",
                        justifyContent: "center",
                        cursor: "pointer",
                        userSelect: "none",
                        ...pressTransition(MOTION_DURATION.fast),
                      }}
                      hoverStyle={{
                        backgroundColor: showAgentTrigger() ? palette().panelRaised : palette().panelHover,
                      }}
                      activeStyle={tactileActiveStyle(0.95)}
                      focusVisibleStyle={focusRingStyle()}
                    >
                      <Icon
                        name="plus"
                        size={COMPOSER_CONTROL_ICON_SIZE}
                        color={localPlusOpen() ? palette().text : palette().textSecondary}
                      />
                    </View>
                  </View>
                  <If when={showAgentTrigger()}>
                    <ComposerCapsuleDivider testID="composer-left-divider" hidden={hideLeftDivider} />
                    <AgentPickerTrigger
                      pane={props.pane}
                      paneId={props.paneId}
                      compact={collapseInline}
                      embedded
                      sessionId={props.pane === "btw" ? () => currentSideQuestionParent()?.sessionId ?? null : props.sessionId}
                      deviceId={props.deviceId}
                      workspaceId={props.workspaceId}
                      workspacePath={props.workspacePath}
                      hidden={props.agentHidden}
                      locked={props.agentLocked}
                      accessibilityLabel={props.agentAccessibilityLabel}
                      onFocusPane={props.onFocusPane}
                      onHoverChange={hovered => leftAgentHovered.set(hovered)}
                    />
                  </If>
                </View>
              }
            >
              <View style={{ flexDirection: "row", alignItems: "center", minWidth: 0, gap: space.xs }}>
                <If when={shortTypingViewport()}>
                  <TouchTargetButton
                    icon="chevron-down"
                    tone="ghost"
                    testID="composer-dismiss-keyboard"
                    accessibilityLabel={tr("common.done")}
                    onPress={() => Keyboard.dismiss()}
                  />
                </If>
                <View
                  ref={el => {
                    localPlusAnchor.set(el);
                    props.onPlusAnchorEl?.(el);
                  }}
                  style={{ flexShrink: 0 }}
                >
                  <TouchTargetButton
                    icon="plus"
                    tone={localPlusOpen() || nativeIOSPhone() ? "active" : "ghost"}
                    accessibilityLabel={props.plusAccessibilityLabel}
                    onPress={togglePlus}
                  />
                </View>
                <If when={showAgentTrigger()}>
                  <AgentPickerTrigger
                    pane={props.pane}
                    paneId={props.paneId}
                    compact={collapseInline}
                    sessionId={props.pane === "btw" ? () => currentSideQuestionParent()?.sessionId ?? null : props.sessionId}
                    deviceId={props.deviceId}
                    workspaceId={props.workspaceId}
                    workspacePath={props.workspacePath}
                    hidden={props.agentHidden}
                    locked={props.agentLocked}
                    accessibilityLabel={props.agentAccessibilityLabel}
                    onFocusPane={props.onFocusPane}
                  />
                </If>
              </View>
            </If>
          }
          endActions={
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                flexShrink: 1,
                minWidth: 0,
                maxWidth: "100%",
                gap: isTouch() ? space.hair : space.chip,
              }}
            >
              <If
                when={isTouch()}
                else={
                  <>
                    <If when={showEngineCapsule()}>
                      <View
                        testID="composer-right-capsule"
                        style={{
                          minHeight: COMPOSER_CAPSULE_HEIGHT,
                          paddingHorizontal: space.xs,
                          borderRadius: radii.pill,
                          backgroundColor: "transparent",
                          flexDirection: "row",
                          alignItems: "center",
                          flexShrink: 1,
                          minWidth: 0,
                          maxWidth: "100%",
                          gap: space.xs,
                        }}
                      >
                        <If when={showModelTrigger()}>
                          <ModelReasoningCapsule
                            primary={props.pane === 0}
                            modelAnchor={props.modelAnchor}
                            compact={collapseInline}
                            embedded
                            sessionId={props.sessionId}
                            deviceId={props.deviceId}
                            workspaceId={props.workspaceId}
                            btwMode={props.pane === "btw"}
                            showReasoning={props.showReasoning}
                            modelAccessibilityLabel={props.modelAccessibilityLabel}
                            onFocusPane={props.onFocusPane}
                            onHoverChange={hovered => rightModelHovered.set(hovered)}
                          />
                        </If>
                        <If when={showModelTrigger() && showContextTrigger()}>
                          <ComposerCapsuleDivider testID="composer-right-divider" hidden={hideRightDivider} />
                        </If>
                        {contextTrigger(true)}
                      </View>
                    </If>
                    <View
                      testID="composer-action-capsule"
                      style={{
                        minHeight: COMPOSER_CAPSULE_HEIGHT,
                        width: showPermissionTrigger() || (acpRunning() && canSend()) ? undefined : COMPOSER_CAPSULE_HEIGHT,
                        paddingHorizontal: showPermissionTrigger() ? space.xs : 0,
                        borderRadius: radii.pill,
                        backgroundColor: "transparent",
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: showPermissionTrigger() ? "flex-start" : "center",
                        flexShrink: 0,
                        gap: space.xs,
                      }}
                    >
                      {permissionTrigger(true)}
                      {steerAction()}
                      <ComposerSubmitAction
                        running={props.running}
                        canSend={canSubmit}
                        willQueue={() => props.pane !== "btw" && props.running()
                          && (Boolean(props.references?.().length) || midTurnSendPolicy(policyDevice()) === "queue")}
                        disabled={props.disabled}
                        compact={isTouch}
                        embedded
                        sendLabel={props.sendAccessibilityLabel}
                        stopLabel={props.stopAccessibilityLabel}
                        onSend={props.onSubmit}
                        onStop={props.onStop}
                      />
                    </View>
                  </>
                }
              >
                <If when={showModelTrigger()}>
                  <ModelReasoningCapsule
                    primary={props.pane === 0}
                    modelAnchor={props.modelAnchor}
                    compact={collapseInline}
                    sessionId={props.sessionId}
                    deviceId={props.deviceId}
                    workspaceId={props.workspaceId}
                    btwMode={props.pane === "btw"}
                    showReasoning={props.showReasoning}
                    modelAccessibilityLabel={props.modelAccessibilityLabel}
                    onFocusPane={props.onFocusPane}
                  />
                </If>
                {contextTrigger(false)}
                {permissionTrigger(false)}
                {steerAction()}
                <ComposerSubmitAction
                  running={props.running}
                  canSend={canSubmit}
                  willQueue={() => props.pane !== "btw" && props.running()
                    && (Boolean(props.references?.().length) || midTurnSendPolicy(policyDevice()) === "queue")}
                  disabled={props.disabled}
                  compact={isTouch}
                  sendLabel={props.sendAccessibilityLabel}
                  stopLabel={props.stopAccessibilityLabel}
                  onSend={props.onSubmit}
                  onStop={props.onStop}
                />
              </If>
            </View>
          }
        />
      </ComposerDockLayout>

      <DropdownMenu
        open={localPlusOpen()}
        anchor={localPlusAnchor()}
        items={plusMenuItems()}
        placement="top"
        align="start"
        itemShape="pill"
        onClose={closePlus}
      />
    </View>
  );
}

/** Shared anchored composer popovers rendered once at scene level for Primary, Split, and BTW panes. */
function ComposerSlashOverlay(props: { slash: ComposerSlash }) {
  const slash = props.slash;
  const dismiss = slash.cancel;
  return (
    <PopupPresence when={slash.visible() && (slash.rows().length || slash.unsupported())
      ? { sections: slash.sections(), unsupported: slash.unsupported() } : null}>
      {result => <PopupOverlay anchor={slash.pane.anchor()} placement="top" align="start" offset={8} margin={8}
        onPosition={pos => slash.placement.set(pos.placement)} onPressOutside={() => slash.dismiss()} onCancel={dismiss}>
        <If when={result().sections.length > 0}
          else={<SlashCommandsUnavailable placement={slash.placement()} dismiss={dismiss} />}>
          <SlashCommandSurface placement={slash.placement()} slash={slash} sections={result().sections} unsupported={result().unsupported} />
        </If>
      </PopupOverlay>}
    </PopupPresence>
  );
}

function ComposerOverlays() {
  effect(() => {
    if (permissionModeControl() !== true) {
      permissionModePickerOpen.set(false);
      permissionModeTarget.set(null);
      permissionModePlacement.set("top");
    }
  });
  effect(() => {
    if (mentionOpen() && !mentionOwnerCurrent()) closeMentionPopover();
  });
  effect(() => {
    if (!agentPickerOpen()) return;
    const target = agentPickerTarget();
    if (
      isAgentPickerTargetHidden() ||
      (target?.pane === 1 && !splitPaneOpen()) ||
      (target?.pane === "btw" && !sideQuestionOpen())
    ) {
      agentPickerOpen.set(false);
      agentPickerTarget.set(null);
    }
  });
  effect(() => {
    mentionQuery();
    mentionSource();
    mentionBrowseDir();
    mentionOpen();
    mentionSelectedIndex.set(0);
    mentionSelectedPath.set(null);
  });
  const mentionAnchor = () => paneRuntimeFor(mentionPane())?.cardAnchor() ?? null;
  return (
    <>
      <PopupPresence when={mentionOpen()}>
        <PopupOverlay
          anchor={mentionAnchor()}
          placement="top"
          align="start"
          offset={8}
          margin={8}
          onPosition={pos => mentionPlacement.set(pos.placement)}
          onPressOutside={closeMentionPopover}
          onCancel={closeMentionPopover}
        >
          <MentionPopoverSurface placement={mentionPlacement()} />
          <ToastHost inOverlay />
        </PopupOverlay>
      </PopupPresence>

      <PopupPresence when={quickActionMenuOpen()}>
        <PopupOverlay
          anchor={quickActionsAnchor()}
          placement="top"
          align="start"
          offset={6}
          margin={8}
          onPosition={pos => quickActionsPlacement.set(pos.placement)}
          onPressOutside={() => closePickers()}
          onCancel={() => closePickers()}
        >
          <QuickActionsSurface placement={quickActionsPlacement()} />
        </PopupOverlay>
      </PopupPresence>

      <PopupPresence when={agentPickerOpen() && !isAgentPickerTargetHidden()}>
        <PopupOverlay
          anchor={agentPickerAnchor()}
          placement="top"
          align="start"
          offset={6}
          margin={8}
          onPosition={pos => agentPickerPlacement.set(pos.placement)}
          onPressOutside={() => closePickers()}
          onCancel={() => closePickers()}
        >
          <If when={acpPickerTarget()} else={<AgentPickerSurface placement={agentPickerPlacement()} />}>
            {target => <AcpHandoffPicker target={target()} placement={agentPickerPlacement()} />}
          </If>
          <ToastHost inOverlay />
        </PopupOverlay>
      </PopupPresence>

      <PopupPresence when={modelPickerOpen()}>
        <ModelPickerOverlay />
      </PopupPresence>

      <PopupPresence when={permissionModePickerOpen()}>
        <PopupOverlay
          anchor={permissionPillAnchor()}
          placement="top"
          align={permissionModeAlign()}
          offset={6}
          margin={8}
          onPosition={pos => permissionModePlacement.set(pos.placement)}
          onPressOutside={() => {
            permissionModePickerOpen.set(false);
            permissionModeTarget.set(null);
            permissionModePlacement.set("top");
          }}
          onCancel={() => {
            permissionModePickerOpen.set(false);
            permissionModeTarget.set(null);
            permissionModePlacement.set("top");
          }}
        >
          <PermissionModeSurface placement={permissionModePlacement()} align={permissionModeAlign()} />
        </PopupOverlay>
      </PopupPresence>

      <PopupPresence when={contextPopoverOpen() ? popoverContextUsage() : null}>
        {usage => <PopupOverlay
          anchor={contextRingAnchor()}
          placement="top"
          align={contextUsageAlign()}
          offset={6}
          margin={8}
          onPosition={pos => contextUsagePlacement.set(pos.placement)}
          onPressOutside={closeContextPopover}
          onCancel={closeContextPopover}
        >
          <ContextUsageSurface usage={usage()} placement={contextUsagePlacement()} align={contextUsageAlign()} />
        </PopupOverlay>}
      </PopupPresence>
    </>
  );
}

/** Shared outer pane shell reused identically by Primary, Secondary Split, and BTW sessions. */
function SessionPaneShell(props: {
  column: ReturnType<typeof createSessionColumn>;
  widthSession: () => string | null;
  testID?: string;
  controlsTestID?: string;
  accessibilityLabel?: string;
  style: () => ViewStyle;
  controlInsets?: () => ViewStyle;
  interactive?: () => boolean;
  onInteract?: () => void;
  header?: JSX.Element;
  banners?: JSX.Element;
  transcript: JSX.Element;
  preComposer?: JSX.Element;
  composer?: JSX.Element;
}) {
  const active = () => (props.interactive ? props.interactive() : true);
  return (
    <View
      onLayout={event => props.column.pane.set(event.bounds.size.width)}
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      focusable={false}
      style={{
        minHeight: 0,
        flexDirection: "column",
        backgroundColor: palette().canvas,
        ...props.style(),
      }}
    >
      <View style={props.controlInsets?.()}>
        {props.header}
      </View>
      <View
        focusable={false}
        onTouchStartCapture={active() ? props.onInteract : undefined}
        onPressDown={active() ? props.onInteract : undefined}
        onMouseUp={active() ? props.onInteract : undefined}
        onKeyDown={active() ? props.onInteract : undefined}
        style={{ flex: 1, minHeight: 0, flexDirection: "column" }}
      >
        <View style={props.controlInsets?.()}>
          {props.banners}
        </View>
        {props.transcript}
        <View testID={props.controlsTestID}
          style={props.controlInsets?.()}>
          {props.preComposer}
          {props.composer}
        </View>
      </View>
      <SessionWidthHandles column={props.column} session={props.widthSession} id={props.testID ?? "compact-session-pane"} />
    </View>
  );
}

function isAgentPickerTargetHidden(): boolean {
  const target = agentPickerTarget();
  if (target?.hidden) return target.hidden();
  return agentPickerHidden();
}

function agentPickerTargetWorkspacePath(target: AgentPickerTarget): string | undefined {
  return target.workspacePath?.() || undefined;
}

function agentPickerUsesAlternateCatalog(target: AgentPickerTarget | null): boolean {
  if (!target || target.pane === 0) return false;
  const wsId = target.workspaceId?.() ?? null;
  if (!wsId) return false;
  const dev = target.deviceId?.() ?? "";
  return wsId !== activeWorkspaceId() || dev !== activeSessionDevice();
}

function openAgentPickerFor(target: AgentPickerTarget, anchor: ViewRef | null): void {
  agentPickerAnchor.set(anchor);
  agentPickerTarget.set(target);
  closePickers("agent");
  if (target.pane !== 0) {
    const wsId = target.workspaceId?.();
    if (wsId) {
      void loadAgentModesForTarget({
        workspaceId: wsId,
        workspacePath: agentPickerTargetWorkspacePath(target),
        sessionId: target.sessionId(),
        deviceId: target.deviceId?.() || undefined,
      });
    }
  }
  agentPickerOpen.set(true);
}

function AgentPickerTrigger(props: {
  pane: 0 | 1 | "btw";
  paneId: SessionPaneId;
  compact: () => boolean;
  embedded?: boolean;
  sessionId?: () => string | null;
  deviceId?: () => string;
  workspaceId?: () => string | null;
  workspacePath?: () => string | undefined;
  hidden?: () => boolean;
  locked?: () => boolean;
  accessibilityLabel?: string;
  onFocusPane?: () => void;
  onHoverChange?: (hovered: boolean) => void;
}) {
  let triggerRef: ViewRef | null = null;
  cleanup(() => props.onHoverChange?.(false));
  const sessionId = props.sessionId ?? activeSessionId;
  const locked = props.locked ?? (() => false);
  const modeType = () => props.pane === "btw" ? agentTypeOf(sessionId(), props.deviceId?.())
    : composerAgentType(sessionId(), props.deviceId?.());
  const label = props.accessibilityLabel ?? "agent-picker";
  const openHere = () => agentPickerOpen() && (agentPickerTarget()?.pane ?? 0) === props.pane;
  return (
    <View
      ref={el => {
        triggerRef = el;
        if (props.pane === 0) agentPickerAnchor.set(el);
      }}
      role="button"
      accessibilityLabel={label}
      onMouseEnter={() => props.onHoverChange?.(true)}
      onMouseLeave={() => props.onHoverChange?.(false)}
      onPress={() => {
        props.onFocusPane?.();
        if (openHere()) {
          closePickers();
          return;
        }
        openAgentPickerFor(
          {
            pane: props.pane,
            paneId: props.paneId,
            sessionId,
            deviceId: props.deviceId,
            workspaceId: props.workspaceId,
            workspacePath: props.workspacePath,
            hidden: props.hidden,
            locked,
          },
          triggerRef,
        );
      }}
      style={{
        minHeight: props.embedded ? COMPOSER_INNER_CONTROL_SIZE : COMPOSER_CONTROL_HEIGHT,
        minWidth: 0,
        flexShrink: 1,
        maxWidth: props.compact() ? 128 : 160,
        paddingLeft: props.embedded ? space.sm : space.sm + 2,
        paddingRight: space.sm + 2,
        borderRadius: radii.pill,
        backgroundColor: openHere()
          ? props.embedded ? palette().panelRaised : palette().surfaceSubtle
          : "transparent",
        flexDirection: "row",
        alignItems: "center",
        gap: space.chip,
        cursor: "pointer",
        userSelect: "none",
        ...pressTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={{
        backgroundColor: props.embedded ? palette().panelRaised : palette().surfaceSubtle,
      }}
      activeStyle={tactileActiveStyle(0.96)}
      focusVisibleStyle={focusRingStyle(-1)}
    >
      <Icon name={agentModeIcon(modeType())} size={COMPOSER_CONTROL_ICON_SIZE} color={openHere() ? palette().accent : palette().textMuted} />
      <Text
        style={{
          flexShrink: 1,
          minWidth: 0,
          color: props.embedded ? palette().text : palette().textSecondary,
          fontSize: textSize(13),
          lineHeight: textLineHeight(13, 1.3),
          fontWeight: "400",
          numberOfLines: 1,
          textOverflow: "ellipsis",
        }}
      >
        {agentLabel(modeType())}
      </Text>
    </View>
  );
}

type ComposerModelTarget =
  | { kind: "session"; sessionId: string | null; deviceId?: string; workspaceId?: string | null }
  | { kind: "btw" };

const modelPickerTarget = signal<ComposerModelTarget | null>(null);
const modelPickerRequestedSearch = signal("");
const modelPickerSearch = signal("");
const modelConfigHoverId = signal<string | null>(null);
const modelConfigPinnedId = signal<string | null>(null);
const modelCustomContextOpen = signal(false);
const modelCustomContextText = signal("");
const modelCustomContextError = signal("");
const modelReasoningError = signal("");

let modelConfigHoverTimer: ReturnType<typeof setTimeout> | null = null;

function alternateModelCatalogOwner(deviceId: string | undefined): string | null {
  return fleetActive() && deviceId && deviceId !== activeSessionDevice() ? deviceId : null;
}

function pickerTargetDeviceId(): string {
  const target = modelPickerTarget();
  if (target?.kind === "btw") return currentSideQuestionParent()?.deviceId ?? activeSessionDevice();
  if (target?.kind === "session" && target.deviceId !== undefined) return target.deviceId;
  return activeSessionDevice();
}

function cancelModelConfigHoverLeave(): void {
  if (modelConfigHoverTimer !== null) {
    clearTimeout(modelConfigHoverTimer);
    modelConfigHoverTimer = null;
  }
}

function scheduleModelConfigHoverLeave(): void {
  cancelModelConfigHoverLeave();
  modelConfigHoverTimer = setTimeout(() => {
    modelConfigHoverTimer = null;
    if (modelCustomContextOpen()) return;
    modelConfigHoverId.set(null);
  }, 210);
}

function hoverModelForConfig(modelId: string): void {
  if (compactLayout()) return;
  cancelModelConfigHoverLeave();
  if (modelConfigHoverId() !== modelId) {
    modelCustomContextOpen.set(false);
    modelCustomContextError.set("");
  }
  modelConfigHoverId.set(modelId);
  modelReasoningError.set("");
  void ensureReasoningChoicesForModel(modelId, pickerTargetDeviceId());
}

function resetModelPickerTransientState(): void {
  cancelModelConfigHoverLeave();
  modelPickerSearch.set("");
  modelConfigHoverId.set(null);
  modelConfigPinnedId.set(null);
  modelCustomContextOpen.set(false);
  modelCustomContextText.set("");
  modelCustomContextError.set("");
  modelReasoningError.set("");
}

const activeModelConfigId = computed<string | null>(() => modelConfigHoverId() ?? modelConfigPinnedId());

function pickerTargetIsBtw(): boolean {
  return modelPickerTarget()?.kind === "btw";
}

function pickerTargetSession(): SessionModelTarget | undefined {
  const target = modelPickerTarget();
  return target?.kind === "session"
    ? { sessionId: target.sessionId, deviceId: target.deviceId, workspaceId: target.workspaceId }
    : undefined;
}

function btwParentSession(): { sessionId: string | null; deviceId: string } {
  const parent = currentSideQuestionParent();
  return {
    sessionId: parent?.sessionId ?? activeSessionId(),
    deviceId: parent?.deviceId ?? activeSessionDevice(),
  };
}

function btwEffectiveModelId(): string | null {
  const override = sideQuestionModelOverride();
  if (override) return override;
  const parent = btwParentSession();
  return modelIdForSession(parent.sessionId, parent.deviceId);
}

function btwEffectiveReasoningId(): string | null {
  const override = sideQuestionReasoningOverride();
  if (override !== undefined) return override;
  const parent = btwParentSession();
  return reasoningIdForSession(parent.sessionId, parent.deviceId);
}

function btwEffectiveReasoningLabel(): string {
  const id = btwEffectiveReasoningId();
  if (!id) return tr("common.auto");
  const modelId = btwEffectiveModelId();
  const deviceId = btwParentSession().deviceId;
  const match = modelId ? reasoningChoicesForModel(modelId, deviceId)?.find(choice => choice.id === id) : undefined;
  return match ? reasoningPresetLabel(match) : id;
}

function btwEffectiveContextLength(modelId = btwEffectiveModelId()): number {
  const parent = btwParentSession();
  return sideQuestionContextLengthOverride(modelId)
    ?? contextLengthForSession(parent.sessionId, parent.deviceId, modelId);
}

function btwExplicitContextLength(): number | null {
  const modelId = btwEffectiveModelId();
  const parent = btwParentSession();
  return sideQuestionContextLengthOverride(modelId)
    ?? explicitContextLengthForSession(parent.sessionId, parent.deviceId, modelId);
}

function pickerTargetModelId(): string | null {
  const target = modelPickerTarget();
  if (target?.kind === "btw") return btwEffectiveModelId();
  if (target?.kind === "session") {
    return modelIdForSession(target.sessionId, target.deviceId);
  }
  return activeModelId();
}

function pickerTargetReasoningId(): string | null {
  const target = modelPickerTarget();
  if (target?.kind === "btw") return btwEffectiveReasoningId();
  if (target?.kind === "session") {
    return reasoningIdForSession(target.sessionId, target.deviceId);
  }
  return activeReasoningId();
}

function pickerTargetReasoningLabel(): string {
  const target = modelPickerTarget();
  if (target?.kind === "btw") return btwEffectiveReasoningLabel();
  if (target?.kind === "session") {
    return reasoningLabelForSession(target.sessionId, target.deviceId);
  }
  return activeReasoningLabel();
}

function pickerTargetContextLength(modelId: string): number {
  const target = modelPickerTarget();
  if (target?.kind === "btw") return btwEffectiveContextLength(modelId);
  if (target?.kind === "session") {
    return contextLengthForSession(target.sessionId, target.deviceId, modelId);
  }
  return contextLengthForSession(activeSessionId(), activeSessionDevice(), modelId);
}

function selectModelForPickerTarget(
  modelId: string,
  options?: { reasoningPreset?: string | null; contextWindowOverride?: number | null; keepOpen?: boolean },
): void {
  const target = modelPickerTarget();
  if (target?.kind === "btw") {
    const deviceId = pickerTargetDeviceId();
    const switching = modelId !== btwEffectiveModelId();
    sideQuestionModelOverride.set(modelId);
    if (options && "reasoningPreset" in options) {
      sideQuestionReasoningOverride.set(options.reasoningPreset ?? null);
    } else if (switching) {
      const choices = reasoningChoicesForModel(modelId, deviceId);
      if (Array.isArray(choices)) {
        const defaultHigh = defaultReasoningPresetFor(modelId, choices, deviceId);
        if (defaultHigh !== null) {
          sideQuestionReasoningOverride.set(defaultHigh);
        } else {
          const current = btwEffectiveReasoningId();
          const currentChoice = choices.find(choice => choice.id === current);
          sideQuestionReasoningOverride.set(currentChoice && !currentChoice.manualOnly ? currentChoice.id : null);
        }
      } else {
        sideQuestionReasoningOverride.set(undefined);
        void ensureReasoningChoicesForModel(modelId, deviceId).then(loaded => {
          if (sideQuestionModelOverride() !== modelId) return;
          if (untracked(sideQuestionReasoningOverride) !== undefined) return;
          const defaultHigh = defaultReasoningPresetFor(modelId, loaded, deviceId);
          if (defaultHigh !== null) sideQuestionReasoningOverride.set(defaultHigh);
        });
      }
    }
    if (options && "contextWindowOverride" in options) {
      setSideQuestionContextLength(modelId, options.contextWindowOverride ?? DEFAULT_SESSION_CONTEXT_TOKENS);
    }
    if (!options?.keepOpen) {
      modelPickerOpen.set(false);
      modelPickerTarget.set(null);
      resetModelPickerTransientState();
    }
    return;
  }
  const sessionTarget = pickerTargetSession();
  if (!options?.keepOpen) {
    modelPickerTarget.set(null);
    resetModelPickerTransientState();
  }
  void chooseModel(modelId, sessionTarget, options);
}

function selectContextForPickerTarget(modelId: string, tokens: number): void {
  modelConfigPinnedId.set(modelId);
  modelCustomContextError.set("");
  if (pickerTargetIsBtw()) {
    selectModelForPickerTarget(modelId, { contextWindowOverride: tokens, keepOpen: true });
    return;
  }
  const sessionTarget = pickerTargetSession();
  void chooseContextLength(tokens, sessionTarget, { modelId, keepOpen: true });
}

async function selectReasoningForPickerTarget(modelId: string, presetId: string | null): Promise<void> {
  modelConfigPinnedId.set(modelId);
  modelReasoningError.set("");
  if (pickerTargetIsBtw()) {
    const switching = modelId !== btwEffectiveModelId();
    if (switching) {
      selectModelForPickerTarget(modelId, { reasoningPreset: presetId, keepOpen: true });
    } else {
      sideQuestionReasoningOverride.set(presetId);
    }
    return;
  }
  const sessionTarget = pickerTargetSession();
  if (modelId === pickerTargetModelId()) {
    try {
      await chooseReasoning(presetId, sessionTarget, { keepOpen: true });
    } catch (error) {
      modelReasoningError.set(localizeHostError(error instanceof Error ? error.message : String(error)));
    }
    return;
  }
  selectModelForPickerTarget(modelId, { reasoningPreset: presetId, keepOpen: true });
}

/** Compact Model pill (reasoning & context settings live inside its picker). */
function ModelReasoningCapsule(props: {
  primary: boolean;
  modelAnchor?: Signal<ViewRef | null>;
  compact: () => boolean;
  embedded?: boolean;
  sessionId?: () => string | null;
  deviceId?: () => string;
  workspaceId?: () => string | null;
  btwMode?: boolean;
  showReasoning?: boolean;
  modelAccessibilityLabel?: string;
  reasoningAccessibilityLabel?: string;
  onFocusPane?: () => void;
  onHoverChange?: (hovered: boolean) => void;
}) {
  let modelTriggerRef: ViewRef | null = null;
  cleanup(() => {
    props.onHoverChange?.(false);
    if (props.modelAnchor?.() === modelTriggerRef) props.modelAnchor?.set(null);
  });
  const acpAgentType = computed(() => {
    if (props.btwMode) return null;
    const sid = props.sessionId ? props.sessionId() : activeSessionId();
    const dev = props.deviceId ? props.deviceId() : activeSessionDevice();
    const agent = composerAgentType(sid, dev);
    return isAcpAgentType(agent) ? agent : null;
  });
  const resolvedLabel = computed(() => {
    if (props.btwMode) {
      const parent = btwParentSession();
      const override = sideQuestionModelOverride();
      if (override) {
        return catalogModelText(override, parent.deviceId)?.label
          ?? tr("settings.defaultModels.choose");
      }
      return modelTextForSession(parent.sessionId, parent.deviceId).label;
    }
    const acpAgent = acpAgentType();
    if (acpAgent) {
      const sid = props.sessionId ? props.sessionId() : activeSessionId();
      const dev = props.deviceId ? props.deviceId() : activeSessionDevice();
      return acpModelLabelForSession(
        sid,
        tr("sessions.acpManagedModel", { name: agentLabel(acpAgent) }),
        dev,
      );
    }
    return props.sessionId
      ? modelTextForSession(props.sessionId(), props.deviceId?.()).label
      : activeModelLabel();
  });
  const reasoningId = computed(() =>
    props.showReasoning === false
      ? null
      : props.btwMode
        ? btwEffectiveReasoningId()
        : props.sessionId
          ? reasoningIdForSession(props.sessionId(), props.deviceId?.())
          : activeReasoningId(),
  );
  const reasoningLabel = computed(() =>
    props.btwMode
      ? btwEffectiveReasoningLabel()
      : props.sessionId
        ? reasoningLabelForSession(props.sessionId(), props.deviceId?.())
        : activeReasoningLabel(),
  );
  const reasoningElevated = computed(() => {
    const id = reasoningId();
    return Boolean(id && id !== "default");
  });
  const metaBadge = computed(() => {
    if (props.compact() || acpAgentType()) return "";
    return reasoningElevated() ? reasoningLabel() : "";
  });
  const currentTarget = (): ComposerModelTarget =>
    props.btwMode
      ? { kind: "btw" }
      : {
          kind: "session",
          sessionId: props.sessionId ? props.sessionId() : activeSessionId(),
          deviceId: props.deviceId ? props.deviceId() : activeSessionDevice(),
          workspaceId: props.workspaceId ? props.workspaceId() : activeWorkspaceId(),
        };
  const modelNameMaxWidth = () =>
    Math.round((props.compact() ? 140 : 248) * (textSize(13) / 13));
  return (
    <View
      style={{
        flexShrink: 1,
        minWidth: 0,
        maxWidth: props.compact() ? 184 : 340,
        flexDirection: "row",
        alignItems: "center",
      }}
    >
      <View
        ref={el => {
          modelTriggerRef = el;
          props.modelAnchor?.set(el);
        }}
        role="button"
        accessibilityLabel={props.modelAccessibilityLabel ?? "bot-capsule-trigger"}
        onMouseEnter={() => props.onHoverChange?.(true)}
        onMouseLeave={() => props.onHoverChange?.(false)}
        onPress={() => {
          props.onFocusPane?.();
          modelPickerTarget.set(currentTarget());
          modelPickerAnchor.set(modelTriggerRef);
          const next = !modelPickerOpen();
          closePickers(next ? "model" : undefined);
          modelPickerOpen.set(next);
          if (next) {
            const target = currentTarget();
            const acpAgent = acpAgentType();
            if (acpAgent && target.kind === "session") {
              void observeAcpSessionOptions(target.sessionId, acpAgent, target.workspaceId ?? null, target.deviceId ?? "");
              return;
            }
            resetModelPickerTransientState();
            // Other devices' models may have come or gone since the last read.
            void refreshFleetModels();
            const currentId = pickerTargetModelId();
            const targetDevice = pickerTargetDeviceId();
            if (currentId) void ensureReasoningChoicesForModel(currentId, targetDevice);
          }
        }}
        style={{
          minHeight: compactLayout() ? layout.touchTarget : props.embedded ? COMPOSER_INNER_CONTROL_SIZE : COMPOSER_CONTROL_HEIGHT,
          minWidth: 0,
          flexShrink: 1,
          maxWidth: props.compact() ? 184 : 340,
          paddingHorizontal: compactLayout() ? space.md : space.sm + 2,
          borderRadius: radii.pill,
          flexDirection: "row",
          alignItems: "center",
          gap: space.chip,
          backgroundColor: (() => {
            if (compactLayout() || !modelPickerOpen()) return "transparent";
            const t = modelPickerTarget();
            const openHere = !t
              ? props.primary
              : props.btwMode
                ? t.kind === "btw"
                : t.kind === "session" && t.sessionId === (props.sessionId ? props.sessionId() : activeSessionId());
            if (!openHere) return "transparent";
            return props.embedded ? palette().panelRaised : palette().surfaceSubtle;
          })(),
          cursor: "pointer",
          userSelect: "none",
          ...pressTransition(MOTION_DURATION.fast),
        }}
        hoverStyle={compactLayout() ? undefined : { backgroundColor: props.embedded ? palette().panelRaised : palette().surfaceSubtle }}
        activeStyle={tactileActiveStyle(0.96)}
        focusVisibleStyle={focusRingStyle(-1)}
      >
        <If when={compactLayout()}>
          <ControlBackground maxHeight={layout.phoneActionHeight} style={{ backgroundColor: palette().surfaceSubtle, borderRadius: radii.pill }} />
        </If>
        <Text
          style={{
            flexShrink: 1,
            minWidth: 0,
            color: palette().text,
            maxWidth: modelNameMaxWidth(),
            fontSize: textSize(13),
            lineHeight: textLineHeight(13, 1.3),
            fontWeight: "400",
            numberOfLines: 1,
            // DirectWrite can end a clamped line at the space before a long device name.
            // Middle truncation measures the visible characters against the full width.
            textOverflow: "ellipsis-middle",
          }}
        >
          {resolvedLabel().replace(/\s+/g, " ").trim()}
        </Text>
        <If when={metaBadge()}>
          {meta => (
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.chip, flexShrink: 0 }}>
              <View
                accessibilityElementsHidden
                style={{
                  width: 3,
                  height: 3,
                  borderRadius: radii.pill,
                  backgroundColor: palette().borderStrong,
                  flexShrink: 0,
                }}
              />
              <Text
                style={{
                  flexShrink: 0,
                  color: palette().textMuted,
                  fontSize: textSize(12),
                  lineHeight: textLineHeight(12, 1.3),
                  fontWeight: "400",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {meta()}
              </Text>
            </View>
          )}
        </If>
      </View>
    </View>
  );
}

type MentionCategory = "folders" | "files" | "workspaces" | "devices" | "models" | "acp" | "sessions" | "skills" | "mcp";

function mentionHitCategory(hit: MentionHit): MentionCategory {
  if (hit.prompt?.kind) return hit.prompt.kind;
  if (hit.session) return "sessions";
  return hit.directory ? "folders" : "files";
}

function mentionCategoryLabelKey(category: MentionCategory): MessageKey {
  switch (category) {
    case "folders":
      return "sessions.mentionFolders";
    case "files":
      return "sessions.mentionFiles";
    case "workspaces":
      return "sessions.mentionWorkspaces";
    case "devices":
      return "sessions.mentionDevices";
    case "models":
      return "sessions.mentionModels";
    case "acp":
      return "sessions.mentionAcp";
    case "skills":
      return "sessions.slashSkillsSection";
    case "mcp":
      return "sessions.mentionMcp";
    case "sessions":
      return "sessions.mentionSessions";
  }
}

function mentionHitIconTint(hit: MentionHit, selected: boolean): string {
  if (hit.directory) return palette().warning;
  switch (hit.prompt?.kind) {
    case "workspaces":
      return palette().accent;
    case "devices":
      return palette().success;
    case "skills":
    case "mcp":
      return selected ? palette().accent : palette().textSecondary;
    case "models":
    case "acp":
      return selected ? palette().accent : palette().textSecondary;
    default:
      return selected ? palette().accent : palette().textMuted;
  }
}

function mentionHitInlineMeta(hit: MentionHit): string {
  if (hit.prompt || hit.session) return (hit.relativePath ?? "").trim();
  const rel = (hit.relativePath ?? "").replace(/[\\/]+$/, "");
  if (!rel || rel === hit.name) return "";
  const sep = Math.max(rel.lastIndexOf("/"), rel.lastIndexOf("\\"));
  return sep > 0 ? rel.slice(0, sep) : "";
}

function MentionHitRow(props: {
  hit: () => MentionHit;
  selected: () => boolean;
  open: () => boolean;
  onSelect: () => void;
  onBrowse: () => void;
}) {
  const { ref, onLayout } = usePopoverRowReveal(() => props.selected() && props.open());
  const meta = () => mentionHitInlineMeta(props.hit());
  return (
    <View
      ref={ref}
      onLayout={onLayout}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.hair,
        borderRadius: radii.pill,
        borderCurve: "continuous",
        backgroundColor: props.selected() ? listRowHoverBg() : "transparent",
        ...paintTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={{ backgroundColor: listRowHoverBg() }}
    >
      <View
        role="button"
        focusable={false}
        accessibilityLabel={`mention-option-${props.hit().name}`}
        accessibilityState={{ selected: props.selected() }}
        onPress={props.onSelect}
        style={{
          flex: 1,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm + 2,
          minHeight: compactLayout() ? layout.touchTarget : 36,
          paddingLeft: space.md,
          paddingRight: props.hit().directory ? space.xs : space.md,
          cursor: "pointer",
          userSelect: "none",
        }}
        activeStyle={{ opacity: 0.9 }}
      >
        <Icon
          name={mentionHitIcon(props.hit())}
          size={14}
          color={mentionHitIconTint(props.hit(), props.selected())}
        />
        <Text
          style={{
            flexShrink: 1,
            minWidth: 0,
            color: palette().text,
            fontSize: textSize(13),
            lineHeight: textLineHeight(13, 1.3),
            fontWeight: uiFontWeight("500"),
            numberOfLines: 1,
            textOverflow: "ellipsis",
          }}
        >
          {props.hit().directory ? `${props.hit().name}/` : props.hit().name}
        </Text>
        <If when={meta()}>
          <Text
            style={{
              flex: 1,
              minWidth: 0,
              color: tintedInk(palette().textMuted, 0.72),
              fontSize: textSize(12),
              lineHeight: textLineHeight(12, 1.3),
              numberOfLines: 1,
              textOverflow: "ellipsis-middle",
            }}
          >
            {meta()}
          </Text>
        </If>
        <If when={props.selected() && !props.hit().directory}>
          <PopoverKeycap label={"↵"} elevated />
        </If>
      </View>
      <If when={props.hit().directory}>
        <View
          style={{
            alignSelf: "center",
            paddingRight: space.xs,
          }}
        >
          <IconButton
            icon="chevron-right"
            size="xs"
            focusable={false}
            accessibilityLabel={`mention-browse-${props.hit().name}`}
            tooltip={tr("sessions.mentionBrowseDir")}
            onPress={props.onBrowse}
          />
        </View>
      </If>
    </View>
  );
}

function MentionPopoverSurface(props: { placement: Placement }) {
  // Inline completions use the shared opacity fade without moving away from the caret.
  const open = usePopupOpen();
  // Closing clears the store immediately. Keep the outgoing result view
  // intact until its fade ends, instead of flashing the narrower source menu.
  function whileOpen<T>(read: () => T) {
    return computed<T>((previous: T | undefined) => open() || previous === undefined ? read() : previous);
  }
  const inline = whileOpen(mentionInline);
  const source = whileOpen(mentionResultSource);
  const query = whileOpen(mentionQuery);
  const directory = whileOpen(mentionBrowseDir);
  const breadcrumbs = whileOpen(mentionBrowseBreadcrumbs);
  const loading = whileOpen(mentionLoading);
  const queryFocused = signal(false);
  const queryComposing = signal(false);
  let motion: { style: ViewStyle } | null = null;
  if (inline()) {
    effect(() => open() ? registerEscapeDismiss(closeMentionPopover) : undefined);
  } else {
    motion = usePopoverMotion(() => props.placement, "start", closeMentionPopover);
  }
  const isDirectoryBrowseSource = () => source() === "files" || source() === "folders";
  const drilledIn = () => directory().length > 0 && !query().trim();
  const browsedSource = () => inline() || directory()
    ? undefined : mentionSourceRows.find(row => row.id === source());
  const hitSections = computed(() => {
    const hits = mentionHits();
    const groups: Array<{ key: string; category: MentionCategory; offset: number; hits: MentionHit[] }> = [];
    const seen = new Map<MentionCategory, number>();
    let offset = 0;
    for (const hit of hits) {
      const category = mentionHitCategory(hit);
      const last = groups[groups.length - 1];
      if (last && last.category === category) {
        last.hits.push(hit);
      } else {
        const run = seen.get(category) ?? 0;
        seen.set(category, run + 1);
        groups.push({ key: `${category}:${run}`, category, offset, hits: [hit] });
      }
      offset += 1;
    }
    return groups;
  });
  const showSectionHeaders = () => {
    const groups = hitSections();
    if (groups.length > 1) return true;
    return groups.length === 1 && source() === "all" && !drilledIn();
  };
  const rootLabel = () =>
    paneRuntimeFor(mentionPane())?.model.workspace()?.name || tr("sessions.mentionRootLabel");
  const confirmHighlighted = () => {
    if (source() === "sources") {
      const row = mentionSourceRows[mentionSelectedIndex()];
      if (row) selectMentionSourceRow(row.id);
    } else {
      insertHighlightedMention();
    }
  };
  // The inline picker receives keys from its own RichEditor plugin. A detached
  // picker navigates from its query field only while that field owns the focus.
  const hasOptions = () => source() === "sources" || mentionHits().length > 0;
  const queryActive = () => open() && !inline() && queryFocused();
  bindPickerNavigation(queryActive, queryComposing, hasOptions, {
    up: () => handleMentionKeyNavigation("ArrowUp"),
    down: () => handleMentionKeyNavigation("ArrowDown"),
  });
  effect(() => {
    if (!queryActive() || queryComposing()) return;
    if (hasOptions()) cleanup(keymap.bind("tab", confirmHighlighted, { when: "always", overFocused: true }));
    if (query()) return;
    if (directory() || source() !== "sources") {
      cleanup(keymap.bind("left", () => handleMentionKeyNavigation("ArrowLeft"), { when: "always", overFocused: true }));
    }
    if (source() !== "sources" && mentionHits()[mentionHitIndex()]?.directory) {
      cleanup(keymap.bind("right", () => handleMentionKeyNavigation("ArrowRight"), { when: "always", overFocused: true }));
    }
  });
  const sheetWidth = () => {
    const cap = source() === "sources" ? 300 : 464;
    const avail = Math.max(240, windowSize().width - 32);
    return Math.min(cap, avail);
  };
  // Detached search replaces the whole source list with loading, results
  // or an empty state. Keep the field anchored above the composer as it does.
  const filtering = () => !inline() && Boolean(query().trim());
  const browseHeight = signal(0);
  return (
    <View
      testID="mention-popover-surface"
      onLayout={event => {
        if (!inline() && !filtering()) browseHeight.set(event.bounds.size.height);
      }}
      style={[
        overlayPopoverStyle(464, true),
        {
          width: sheetWidth(),
          minHeight: filtering() ? Math.min(browseHeight(), Math.max(0, windowSize().height - 16)) : 0,
          gap: space.xs,
          padding: space.sm,
          transformOrigin: popoverOrigin(props.placement, "start"),
        },
        motion ? motion.style : undefined,
      ]}
    >
      <If when={!inline()}>
        <InputBox
          value={query()}
          autoFocus={true}
          size="sm"
          leadingIcon="search"
          placeholder={tr("sessions.mentionSearchReferences")}
          accessibilityLabel="mention-query"
          onChange={value => setMentionQuery(value)}
          onFocus={() => queryFocused.set(true)}
          onBlur={() => { queryFocused.set(false); queryComposing.set(false); }}
          onCompositionChange={active => queryComposing.set(active)}
          onKeyPress={event => { if (event.key === "Escape") closeMentionPopover(); }}
          onSubmit={() => {
            if (queryComposing()) return;
            confirmHighlighted();
          }}
        />
      </If>
      <If when={inline() && !drilledIn()}>
        <Scroll wheelLineHeight={desktopWheelLineHeight()} testID="mention-tab-strip" horizontal smoothWheel scrollbar={false} style={{ width: "100%", minWidth: 0, flexShrink: 0 }}
          contentStyle={{ flexDirection: "row", alignItems: "center", gap: space.hair, paddingHorizontal: space.xs, paddingVertical: space.hair }}>
          <Each of={mentionInlineTabs} key={tab => tab.value}>
            {tab => {
              const active = () => mentionSource() === tab().value;
              const { ref, onLayout } = usePopoverRowReveal(() => active() && open(), "horizontal");
              return (
                <View
                  ref={ref}
                  onLayout={onLayout}
                  role="button"
                  focusable={false}
                  testID={tab().testID}
                  accessibilityLabel={tr(tab().label)}
                  accessibilityState={{ selected: active() }}
                  onPress={() => {
                    selectMentionSource(tab().value);
                    mentionSelectedIndex.set(0);
                    if (inline()) mentionInputRef()?.focus();
                  }}
                  style={{
                    minHeight: compactLayout() ? layout.touchTarget : 26,
                    paddingHorizontal: space.sm + 1,
                    borderRadius: radii.pill,
                    borderCurve: "continuous",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                    backgroundColor: active() && !compactLayout() ? palette().surfaceTertiary : "transparent",
                    cursor: "pointer",
                    userSelect: "none",
                    ...paintTransition(MOTION_DURATION.fast),
                  }}
                  hoverStyle={compactLayout() ? undefined : { backgroundColor: active() ? palette().surfaceTertiary : palette().surfaceSubtle }}
                  activeStyle={tactileActiveStyle(0.96)}
                >
                  <If when={compactLayout() && active()}>
                    <ControlBackground maxHeight={layout.phoneTabHeight} style={{ backgroundColor: palette().surfaceTertiary, borderRadius: radii.md }} />
                  </If>
                  <Text
                    style={{
                      color: active() ? palette().text : palette().textMuted,
                      fontSize: textSize(12),
                      lineHeight: textLineHeight(12, 1.3),
                      fontWeight: active() ? selectedRowFontWeight() : "400",
                      numberOfLines: 1,
                    }}
                  >
                    {tr(tab().label)}
                  </Text>
                </View>
              );
            }}
          </Each>
        </Scroll>
      </If>
      <If when={source() === "sources"}>
        <Scroll wheelLineHeight={desktopWheelLineHeight()} testID="mention-source-list" smoothWheel style={{ maxHeight: 312, minHeight: 0 }} scrollbar={true}>
          <View style={{ gap: POPOVER_ROW_GAP }}>
            <Each of={mentionSourceRows} key={row => row.id}>
              {(row, idx) => {
                const selected = () => idx() === mentionSelectedIndex();
                const { ref, onLayout } = usePopoverRowReveal(() => selected() && open());
                return (
                  <View role="button" focusable={false} testID={`mention-source-${row().id}`}
                    ref={ref} onLayout={onLayout}
                    accessibilityLabel={tr(row().label)} onPress={() => selectMentionSourceRow(row().id)}
                    accessibilityState={{ selected: selected() }}
                    style={{
                      ...popoverPillRowStyle(selected()),
                      gap: space.sm,
                    }}
                    hoverStyle={popoverRowHoverStyle()}
                    activeStyle={popoverRowActiveStyle()}
                  >
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <ListRowContent title={tr(row().label)} icon={row().icon} iconColor={palette().textSecondary} titleWeight="400" />
                    </View>
                    <If when={row().id !== "images"}><Icon name="chevron-right" size={12} color={palette().textMuted} /></If>
                  </View>
                );
              }}
            </Each>
          </View>
        </Scroll>
      </If>
      <If when={browsedSource()}>
        {row => <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.sm }}>
          <IconButton icon="arrow-left" size="xs" focusable={false} accessibilityLabel="mention-source-back"
            tooltip={tr("common.back")} onPress={() => selectMentionSource("sources")} />
          <Text style={textStyle("label")}>{tr(row().label)}</Text>
        </View>}
      </If>
      <If when={drilledIn()}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.xs,
            paddingHorizontal: space.xs,
            paddingVertical: space.hair,
            minHeight: 30,
            minWidth: 0,
          }}
        >
          <IconButton
            icon="arrow-left"
            size="xs"
            focusable={false}
            accessibilityLabel="mention-browse-up"
            tooltip={tr("common.back")}
            onPress={browseMentionParent}
          />
          <Scroll wheelLineHeight={desktopWheelLineHeight()} horizontal smoothWheel scrollbar={false} style={{ flex: 1, minWidth: 0 }}
            contentStyle={{ flexDirection: "row", alignItems: "center", gap: space.hair }}>
            <View
              role="button"
              focusable={false}
              accessibilityLabel="mention-breadcrumb-root"
              onPress={() => browseMentionDir("")}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: space.xs,
                paddingHorizontal: space.xs,
                paddingVertical: space.hair,
                borderRadius: radii.sm,
                cursor: "pointer",
                userSelect: "none",
              }}
              hoverStyle={{ backgroundColor: palette().surfaceSubtle }}
            >
              <Icon name="folder" size={12} color={palette().textMuted} />
              <Text
                style={{
                  color: palette().textMuted,
                  fontSize: textSize(12),
                  lineHeight: textLineHeight(12, 1.3),
                  fontWeight: uiFontWeight("500"),
                  numberOfLines: 1,
                }}
              >
                {rootLabel()}
              </Text>
            </View>
            <Each of={breadcrumbs()} key={crumb => crumb.path}>
              {(crumb, index) => {
                const isLast = () => index() === breadcrumbs().length - 1;
                return (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: space.hair, flexShrink: 0 }}>
                    <Text style={{ color: tintedInk(palette().textMuted, 0.45), fontSize: textSize(11), lineHeight: textLineHeight(11, 1.2) }}>
                      {"›"}
                    </Text>
                    <View
                      role="button"
                      focusable={false}
                      accessibilityLabel={`mention-breadcrumb-${crumb().label}`}
                      onPress={() => { if (!isLast()) browseMentionDir(crumb().path); }}
                      style={{
                        paddingHorizontal: space.xs,
                        paddingVertical: space.hair,
                        borderRadius: radii.sm,
                        cursor: isLast() ? "default" : "pointer",
                        userSelect: "none",
                      }}
                      hoverStyle={isLast() ? undefined : { backgroundColor: palette().surfaceSubtle }}
                    >
                      <Text
                        style={{
                          color: isLast() ? palette().text : palette().textMuted,
                          fontSize: textSize(12),
                          lineHeight: textLineHeight(12, 1.3),
                          fontWeight: uiFontWeight("500"),
                          numberOfLines: 1,
                        }}
                      >
                        {crumb().label}
                      </Text>
                    </View>
                  </View>
                );
              }}
            </Each>
          </Scroll>
          <View
            role="button"
            focusable={false}
            accessibilityLabel="mention-attach-current-dir"
            onPress={() => attachCurrentMentionDir(mentionInputRef())}
            style={{
              flexShrink: 0,
              minHeight: 24,
              paddingHorizontal: space.sm + 1,
              borderRadius: radii.pill,
              borderCurve: "continuous",
              backgroundColor: palette().accentSoft,
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
              userSelect: "none",
              ...paintTransition(MOTION_DURATION.fast),
            }}
            hoverStyle={{ opacity: 0.88 }}
            activeStyle={tactileActiveStyle(0.95)}
          >
            <Text
              style={{
                color: palette().accent,
                fontSize: textSize(11),
                lineHeight: textLineHeight(11, 1.25),
                fontWeight: uiFontWeight("500"),
                numberOfLines: 1,
              }}
            >
              {tr("sessions.mentionAttachCurrentDir")}
            </Text>
          </View>
        </View>
      </If>
      <If when={loading()}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.sm + 2 }}>
          <BrandSpinner size={12} color={palette().accent} variant="matrix" />
          <Text
            style={{
              color: palette().textElevatedMuted,
              fontSize: textSize(12),
              lineHeight: textLineHeight(12, 1.35),
            }}
          >
            {tr(source() === "all" ? "sessions.mentionSearchingReferences"
              : source() === "sessions" ? "sessions.mentionSearchingSessions"
              : isDirectoryBrowseSource() ? "sessions.searchingFiles" : "common.loading")}
          </Text>
        </View>
      </If>
      <If when={mentionNotice().length > 0}>
        <FloatingNotice tone="warning" message={localizeHostError(mentionNotice())} persistent={mentionRetryable()}
          action={<If when={mentionRetryable()}>
            <Button label={tr("common.retry")} size="sm" variant="secondary" focusable={false}
              accessibilityLabel="mention-retry-catalog" onPress={retryMentionCatalog} />
          </If>} />
      </If>
      <If
        when={
          !loading() &&
          !mentionNotice() &&
          mentionSearched() &&
          query().trim().length > 0 &&
          mentionHits().length === 0
        }
      >
        <Text
          style={{
            paddingHorizontal: space.sm + 2,
            color: palette().textElevatedMuted,
            fontSize: textSize(12),
            lineHeight: textLineHeight(12, 1.35),
          }}
        >
            {tr(isDirectoryBrowseSource() ? "sessions.mentionNoMatch"
              : source() === "sessions" ? "sessions.mentionSessionsNoMatch"
              : "sessions.mentionReferencesNoMatch",
            { query: query().trim() })}
        </Text>
      </If>
      <If
        when={
          !loading() &&
          !mentionNotice() &&
          source() !== "sources" &&
          !query().trim() &&
          mentionHits().length === 0
        }
      >
        <Text
          style={{
            paddingHorizontal: space.sm + 2,
            color: palette().textElevatedMuted,
            fontSize: textSize(12),
            lineHeight: textLineHeight(12, 1.35),
          }}
        >
          {tr(mentionEmptyMessageKey(source()))}
        </Text>
      </If>
      <If when={mentionTruncated()}>
        <Text
          style={{
            paddingHorizontal: space.sm + 2,
            color: palette().textElevatedMuted,
            fontSize: textSize(11),
            lineHeight: textLineHeight(11, 1.3),
          }}
        >
          {tr("sessions.moreMatchesHint")}
        </Text>
      </If>
      <If when={mentionHits().length > 0}>
        <Scroll wheelLineHeight={desktopWheelLineHeight()} testID="mention-result-list" smoothWheel style={{ maxHeight: 312, minHeight: 0 }} scrollbar={true}>
          <View style={{ gap: space.hair }}>
            <Each of={hitSections()} key={section => section.key}>
              {(section, sectionIdx) => (
                <View style={{ gap: space.hair }}>
                  <If when={showSectionHeaders()}>
                    <PopoverSectionHeader
                      testID={`mention-section-${section().category}`}
                      label={tr(mentionCategoryLabelKey(section().category))}
                      first={sectionIdx() === 0}
                      compact
                    />
                  </If>
                  <Each of={section().hits} key={hit => hit.path}>
                    {(hit, idx) => (
                      <MentionHitRow
                        hit={hit}
                        selected={() => section().offset + idx() === mentionHitIndex()}
                        open={open}
                        onSelect={() => insertMention(hit(), mentionInputRef())}
                        onBrowse={() => browseMentionDir(hit().path)}
                      />
                    )}
                  </Each>
                </View>
              )}
            </Each>
          </View>
        </Scroll>
      </If>
      <If when={!compactLayout() && source() !== "sources"}>
        <PopoverKeyHintBar
          text={tr((drilledIn() || ((source() === "all" || isDirectoryBrowseSource()) && !query().trim()))
            ? "sessions.mentionFooterBrowseHint"
            : "sessions.mentionFooterHint")}
        />
      </If>
    </View>
  );
}

function QuickActionsSurface(props: { placement: Placement }) {
  const motion = usePopoverMotion(() => props.placement, "start", () => closePickers());
  const target = () => quickActionTarget() ?? focusedPaneRuntime();
  return (
    <View
      style={[
        overlayPopoverStyle(320, true),
        {
          gap: space.sm,
          padding: space.md,
          transformOrigin: popoverOrigin(props.placement, "start"),
        },
        motion.style,
      ]}
    >
      <Text
        style={{
          color: palette().textMuted,
          fontSize: textSize(12),
          lineHeight: textLineHeight(12, 1.3),
          fontWeight: uiFontWeight("500"),
        }}
      >
        {tr("sessions.quickActions")}
      </Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.chip }}>
        <Each of={enabledQuickActions()} key={action => action.id}>
          {action => (
            <Button
              label={action().label}
              variant="secondary"
              size="xs"
              pill={true}
              style={compactLayout() ? { minHeight: layout.touchTarget } : undefined}
              onPress={() => void runQuickAction(action().id, target())}
            />
          )}
        </Each>
      </View>
      <Text
        style={{
          color: palette().textElevatedMuted,
          fontSize: textSize(12),
          lineHeight: textLineHeight(12, 1.35),
        }}
      >
        {target()?.model.running()
          ? tr("sessions.quickActionWaitHint")
          : tr("sessions.quickActionHint")}
      </Text>
    </View>
  );
}

type AgentSubmenuKind = "builtin" | "external";

function AgentRow(props: {
  onHandoff?: (choice: AgentChoice) => void;
  onChoose?: (modeId: string) => void;
  choice: AgentChoice;
  currentModeId: () => string;
  locked: () => boolean;
  settingsDeviceId: () => string;
  tooltipPlacement?: Placement;
  onHover?: () => void;
  onRowLayout?: (y: number, height: number) => void;
  slidingHighlight?: boolean;
}) {
  const current = () => agentIdsMatch(props.currentModeId(), props.choice.id);
  const label = () => agentLabel(props.choice.id, props.choice.label);
  const needsSetup = () =>
    props.choice.availability === "needs_setup" || props.choice.availability === "unavailable";
  const running = () => !needsSetup() && props.choice.statusHint === "running";
  const detail = () =>
    needsSetup() && props.choice.statusHint
      ? props.choice.statusHint
      : agentDescription(props.choice).trim();
  const rowDisabled = () =>
    props.locked() || (!props.onHandoff && !current() && !needsSetup() && props.choice.switchable === false);
  const rowDimmed = () => rowDisabled() && !current();
  return (
    <View
      role="button"
      disabled={rowDisabled()}
      accessibilityLabel={`agent-option-${props.choice.id}`}
      accessibilityDescription={detail() || undefined}
      accessibilityState={{ selected: current(), disabled: rowDisabled() }}
      tooltip={detail() ? <TooltipBubble shape="soft" text={detail()} placement={props.tooltipPlacement ?? "right"} /> : undefined}
      onMouseEnter={props.onHover}
      onLayout={props.onRowLayout ? event => props.onRowLayout?.(event.bounds.origin.y, event.bounds.size.height) : undefined}
      onPress={() => {
        if (rowDisabled()) return;
        if (needsSetup()) {
          closePickers();
          openDeviceSettings("external-agents", props.settingsDeviceId());
          return;
        }
        if (props.onHandoff) props.onHandoff(props.choice);
        else if (props.onChoose) props.onChoose(props.choice.id);
        else void chooseAgentMode(props.choice.id);
      }}
      style={{
        ...popoverPillRowStyle(false, rowDimmed()),
        cursor: rowDisabled() ? (current() ? "default" : "not-allowed") : "pointer",
      }}
      hoverStyle={props.slidingHighlight || rowDisabled() ? undefined : popoverRowHoverStyle()}
      activeStyle={rowDisabled() ? {} : popoverRowActiveStyle()}
      focusVisibleStyle={focusRingStyle(-1)}
    >
      <ListRowContent
        leading={<Icon name={agentModeIcon(props.choice.id)} size={POPOVER_ICON_SIZE} color={palette().textMuted} />}
        title={label()}
        titleWeight={current() ? selectedRowFontWeight() : "400"}
        trailing={
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 0 }}>
            <If when={needsSetup()}>
              <Badge label={tr("sessions.agentNeedsSetup")} size="xs" />
            </If>
            <If when={running()}>
              <Badge label={tr("sessions.agentRunning")} size="xs" />
            </If>
            <If when={current()}>
              <View accessibilityLabel={`✓ ${label()}`} style={{ flexShrink: 0 }}>
                <PopoverCheck />
              </View>
            </If>
          </View>
        }
      />
    </View>
  );
}

function AgentSubmenuTriggerRow(props: {
  kind: AgentSubmenuKind;
  icon: IconName;
  label: string;
  selected: boolean;
  expanded: boolean;
  onRef: (el: ViewRef | null) => void;
  onRowLayout: (y: number, height: number) => void;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onPress: () => void;
}) {
  return (
    <View
      ref={props.onRef}
      role="button"
      accessibilityLabel={`agent-submenu-${props.kind}`}
      accessibilityState={{ expanded: props.expanded, selected: props.selected }}
      onMouseEnter={props.onMouseEnter}
      onMouseLeave={props.onMouseLeave}
      onLayout={event => props.onRowLayout(event.bounds.origin.y, event.bounds.size.height)}
      onPress={props.onPress}
      style={popoverPillRowStyle()}
      activeStyle={popoverRowActiveStyle()}
      focusVisibleStyle={focusRingStyle(-1)}
    >
      <ListRowContent
        icon={props.icon}
        title={props.label}
        titleWeight={props.selected ? selectedRowFontWeight() : "400"}
        trailing={
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 0 }}>
            <If when={props.selected}>
              <PopoverCheck />
            </If>
            <Icon
              name="chevron-right"
              size={12}
              color={props.expanded || props.selected ? palette().textSecondary : palette().textMuted}
            />
          </View>
        }
      />
    </View>
  );
}

function AgentSubmenuContent(props: {
  onHandoff?: (choice: AgentChoice) => void;
  onChoose?: (modeId: string) => void;
  kind: () => AgentSubmenuKind;
  builtinChoices: () => AgentChoice[];
  externalChoices: () => AgentChoice[];
  currentModeId: () => string;
  locked: () => boolean;
  settingsDeviceId: () => string;
  tooltipPlacement?: () => Placement;
}) {
  const hoveredKey = signal<string | null>(null);
  const rowRects = createRowMetrics();
  effect(() => {
    props.kind();
    hoveredKey.set(null);
    rowRects.clear();
  });
  const choices = () => (props.kind() === "builtin" ? props.builtinChoices() : props.externalChoices());
  const isExternal = () => props.kind() === "external";
  const hasChoices = () => choices().length > 0;
  const tooltipSide = (): Placement => (props.tooltipPlacement?.() === "left" ? "left" : "right");
  return (
    <View style={{ gap: POPOVER_ROW_GAP }}>
      <If when={hasChoices()}>
        <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel style={{ maxHeight: 320, minHeight: 0 }} scrollbar={true}>
          <View
            onMouseLeave={() => hoveredKey.set(null)}
            style={{ position: "relative", gap: POPOVER_ROW_GAP }}
          >
            <SlidingRowHighlight
              activeRect={() => props.locked() ? null : rowRects.rect(hoveredKey())}
              backgroundColor={listRowHoverBg}
              radius={radii.pill}
            />
            <Each of={choices()} key={choice => choice.id}>
              {choice => (
                <AgentRow
                  choice={choice()}
                  currentModeId={props.currentModeId}
                  locked={props.locked}
                  settingsDeviceId={props.settingsDeviceId}
                  onHandoff={props.onHandoff}
                  onChoose={props.onChoose}
                  tooltipPlacement={tooltipSide()}
                  slidingHighlight
                  onRowLayout={(y, height) => rowRects.set(choice().id, y, height)}
                  onHover={() => hoveredKey.set(props.locked() ? null : choice().id)}
                />
              )}
            </Each>
          </View>
        </Scroll>
      </If>
      <If when={isExternal() && !hasChoices()}>
        <View
          style={{
            paddingHorizontal: POPOVER_ROW_PADDING_X,
            paddingVertical: space.sm,
          }}
        >
          <Text
            style={{
              color: palette().textMuted,
              fontSize: textSize(12),
              lineHeight: textLineHeight(12, 1.4),
            }}
          >
            {tr("settings.acp.empty")}
          </Text>
        </View>
      </If>
      <If when={isExternal()}>
        <View
          style={{
            height: 1,
            backgroundColor: palette().borderSubtle,
            marginVertical: space.xs,
            marginHorizontal: POPOVER_ROW_PADDING_X,
          }}
        />
        <View
          role="button"
          accessibilityLabel="agent-picker-manage-acp"
          onPress={() => {
            closePickers();
            openDeviceSettings("external-agents", props.settingsDeviceId());
          }}
          style={popoverPillRowStyle()}
          hoverStyle={popoverRowHoverStyle()}
          activeStyle={popoverRowActiveStyle()}
          focusVisibleStyle={focusRingStyle(-1)}
        >
          <ListRowContent
            icon="settings"
            title={tr("sessions.agentManageExternal")}
            titleWeight="400"
          />
        </View>
      </If>
    </View>
  );
}

function AgentSubmenuSurface(props: {
  kind: () => AgentSubmenuKind;
  builtinChoices: () => AgentChoice[];
  externalChoices: () => AgentChoice[];
  currentModeId: () => string;
  locked: () => boolean;
  settingsDeviceId: () => string;
  onChoose?: (modeId: string) => void;
  placement: () => Placement;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onClose: () => void;
}) {
  const motion = usePopoverMotion(props.placement, "start", props.onClose);
  return (
    <View
      testID="agent-picker-submenu"
      accessibilityLabel={`agent-submenu-panel-${props.kind()}`}
      onMouseEnter={props.onMouseEnter}
      onMouseLeave={props.onMouseLeave}
      style={[
        overlayPopoverStyle(296, true),
        {
          minWidth: 196,
          gap: POPOVER_ROW_GAP,
          padding: POPOVER_PADDING,
          transformOrigin: popoverOrigin(props.placement(), "start"),
        },
        motion.style,
      ]}
    >
      <AgentSubmenuContent
        kind={props.kind}
        builtinChoices={props.builtinChoices}
        externalChoices={props.externalChoices}
        currentModeId={props.currentModeId}
        locked={props.locked}
        settingsDeviceId={props.settingsDeviceId}
        onChoose={props.onChoose}
        tooltipPlacement={props.placement}
      />
    </View>
  );
}

function acpPickerTarget(): AgentPickerTarget | null {
  const target = agentPickerTarget();
  if (!target || target.pane === "btw" || !target.locked()) return null;
  const id = target.sessionId();
  const device = target.deviceId?.() ?? activeSessionDevice();
  if (!id || !isAcpAgentType(agentTypeOf(id, device)) || isSubagentSession(sessionKey(id, device))) return null;
  return target;
}

/** After the first turn, offer a recipient for the next message. The normal
 * update_session_mode operation stays locked, including for older hosts. */
function AcpHandoffPicker(props: { target: AgentPickerTarget; placement: Placement }) {
  const target = props.target;
  const sessionId = target.sessionId()!;
  const deviceId = target.deviceId?.() ?? activeSessionDevice();
  const workspaceId = target.workspaceId?.() ?? "";
  const owner = agentTypeOf(sessionId, deviceId);
  const fromClientId = acpClientIdOf(owner)!;
  const status = signal<"loading" | "ready" | "unsupported" | "failed">("loading");
  const motion = usePopoverMotion(() => props.placement, "start", () => closePickers());
  const choices = computed(() => partitionAgentChoices(
    agentPickerUsesAlternateCatalog(target) ? secondaryAgentChoices() : agentChoices(),
  ).external);
  const busy = () => target.pane !== "btw" && messagePaneHasWork(target.pane);
  const changed = () => !workspaceId || target.sessionId() !== sessionId || target.workspaceId?.() !== workspaceId
    || (target.deviceId?.() ?? activeSessionDevice()) !== deviceId || agentTypeOf(sessionId, deviceId) !== owner;
  const locked = () => busy() || changed() || status() !== "ready";
  const header = () => {
    if (changed()) return tr("sessions.handoffStale");
    if (busy()) return tr("sessions.handoffBusy");
    if (status() === "loading") return tr("common.loading");
    if (status() === "failed") return tr("sessions.handoffFailed");
    if (status() === "unsupported") return tr("sessions.handoffUnsupported");
    return tr("sessions.handoffNext");
  };
  void observeAcpSessionOptions(sessionId, owner, workspaceId, deviceId, true).then(options => {
    status.set(!options ? "failed" : options.supportsAgentHandoff ? "ready" : "unsupported");
  });
  const choose = (choice: AgentChoice) => {
    const toClientId = acpClientIdOf(choice.id);
    if (locked() || !toClientId) return;
    closePickers();
    if (toClientId === fromClientId) {
      const composer = target.pane === 1 ? secondaryComposerDraft : primaryComposerDraft;
      composer.acpHandoff.set(undefined);
    } else {
      void previewAcpHandoff({
        sessionId, deviceId, workspaceId, fromClientId, toClientId,
        fromLabel: agentLabel(owner, choices().find(entry => entry.id === owner)?.label),
        toLabel: choice.label,
      });
    }
    paneRuntimeFor(target.paneId)?.focusInput();
  };
  return (
    <View testID="agent-picker-popover" style={[
      overlayPopoverStyle(280),
      { minWidth: 176, gap: POPOVER_ROW_GAP, padding: POPOVER_PADDING, transformOrigin: popoverOrigin(props.placement, "start") },
      motion.style,
    ]}>
      <Text style={{ ...textStyle("caption"), paddingHorizontal: POPOVER_ROW_PADDING_X, paddingVertical: space.xs }}>
        {header()}
      </Text>
      <AgentSubmenuContent kind={() => "external"} builtinChoices={() => []} externalChoices={choices}
        currentModeId={() => composerAgentType(sessionId, deviceId)} locked={locked}
        settingsDeviceId={() => deviceId || deviceContext()} onHandoff={choose} />
    </View>
  );
}

function AgentPickerSurface(props: { placement: Placement }) {
  const hoveredKey = signal<string | null>(null);
  const rowRects = createRowMetrics();
  const hoveredSubmenu = signal<AgentSubmenuKind | null>(null);
  const pinnedSubmenu = signal<AgentSubmenuKind | null>(null);
  const mobileSubmenu = signal<AgentSubmenuKind | null>(null);
  const submenuPlacement = signal<Placement>("right");
  const triggerRefs = new Map<AgentSubmenuKind, ViewRef>();
  let submenuLeaveTimer: ReturnType<typeof setTimeout> | null = null;

  const isCompact = () => compactLayout() || sessionsCompact();
  const cancelSubmenuLeave = () => {
    if (submenuLeaveTimer !== null) {
      clearTimeout(submenuLeaveTimer);
      submenuLeaveTimer = null;
    }
  };
  const scheduleSubmenuLeave = () => {
    cancelSubmenuLeave();
    submenuLeaveTimer = setTimeout(() => {
      submenuLeaveTimer = null;
      hoveredSubmenu.set(null);
    }, 180);
  };
  const closeSubmenu = () => {
    cancelSubmenuLeave();
    hoveredSubmenu.set(null);
    pinnedSubmenu.set(null);
  };
  cleanup(() => cancelSubmenuLeave());

  const motion = usePopoverMotion(() => props.placement, "start", () => {
    if (isCompact() && mobileSubmenu()) {
      mobileSubmenu.set(null);
      return;
    }
    closeSubmenu();
    closePickers();
  });


  const target = () => agentPickerTarget();
  const targetCatalog = () => {
    const currentTarget = target();
    if (!currentTarget || currentTarget.pane === 0) return null;
    const wsId = currentTarget.workspaceId?.();
    if (!wsId) return null;
    return agentCatalogForTarget({
      workspaceId: wsId,
      sessionId: currentTarget.sessionId(),
      deviceId: currentTarget.deviceId?.(),
    });
  };
  const useAlternateCatalog = () => agentPickerUsesAlternateCatalog(target());
  const activeChoices = () => {
    const cat = targetCatalog();
    if (cat?.answered) return cat.choices;
    return useAlternateCatalog() ? secondaryAgentChoices() : agentChoices();
  };
  const partitioned = computed(() => partitionAgentChoices(activeChoices()));
  const profiles = () => partitioned().profiles;
  const builtinAgents = () => partitioned().builtinAgents;
  const externalAgents = () => partitioned().external;
  const pickerLocked = () => target()?.locked() ?? true;
  const settingsDeviceId = () => target()?.deviceId?.() || activeSessionDevice() || deviceContext();
  const catalogNotice = () => {
    const cat = targetCatalog();
    if (cat?.notice) return cat.notice;
    return useAlternateCatalog() ? secondaryAgentCatalogNotice() : agentCatalogNotice();
  };
  const actionNotice = () => (useAlternateCatalog() ? "" : agentNotice());
  const chooseForTarget = (modeId: string) => {
    const currentTarget = target();
    if (!currentTarget || currentTarget.pane === "btw") {
      void chooseAgentMode(modeId);
      return;
    }
    void chooseAgentMode(modeId, {
      sessionId: currentTarget.sessionId(),
      deviceId: currentTarget.deviceId?.() ?? "",
      workspaceId: currentTarget.workspaceId?.() ?? null,
      workspacePath: agentPickerTargetWorkspacePath(currentTarget),
      locked: currentTarget.locked(),
    });
  };

  const isAssistantOnly = () =>
    activeChoices().length === 1 && agentIdsMatch(activeChoices()[0]!.id, "Claw");
  const hasProfiles = () => profiles().length > 0;
  const hasOtherBuiltin = () => !isAssistantOnly() && builtinAgents().length > 0;
  const showExternalSubmenu = () => !isAssistantOnly();
  const hasSubmenus = () => hasOtherBuiltin() || showExternalSubmenu();
  const hasContent = () => hasProfiles() || hasSubmenus();
  const hasNotices = () => catalogNotice().length > 0 || actionNotice().length > 0;

  const currentModeId = () => {
    const currentTarget = target();
    return currentTarget
      ? agentTypeOf(currentTarget.sessionId(), currentTarget.deviceId?.())
      : agentTypeOf(activeSessionId(), activeSessionDevice());
  };
  const builtinSubmenuSelected = () =>
    builtinAgents().some(choice => agentIdsMatch(currentModeId(), choice.id));
  const externalSubmenuSelected = () =>
    externalAgents().some(choice => agentIdsMatch(currentModeId(), choice.id));

  const desktopSubmenu = computed<AgentSubmenuKind | null>(() => {
    if (isCompact()) return null;
    const active = hoveredSubmenu() ?? pinnedSubmenu();
    if (active === "builtin" && !hasOtherBuiltin()) return null;
    if (active === "external" && !showExternalSubmenu()) return null;
    return active;
  });

  const submenuRowKey = (kind: AgentSubmenuKind) => `__submenu_${kind}`;

  const hoverSubmenuTrigger = (kind: AgentSubmenuKind) => {
    hoveredKey.set(submenuRowKey(kind));
    if (isCompact()) return;
    cancelSubmenuLeave();
    hoveredSubmenu.set(kind);
    if (pinnedSubmenu() && pinnedSubmenu() !== kind) {
      pinnedSubmenu.set(null);
    }
  };

  const leaveSubmenuTrigger = () => {
    if (isCompact()) return;
    scheduleSubmenuLeave();
  };

  const pressSubmenuTrigger = (kind: AgentSubmenuKind) => {
    if (isCompact()) {
      mobileSubmenu.set(kind);
      return;
    }
    cancelSubmenuLeave();
    if (pinnedSubmenu() === kind) {
      pinnedSubmenu.set(null);
      hoveredSubmenu.set(null);
    } else {
      pinnedSubmenu.set(kind);
      hoveredSubmenu.set(null);
    }
  };

  const mobileSubmenuTitle = (kind: AgentSubmenuKind) =>
    kind === "builtin" ? tr("sessions.agentSubmenuBuiltin") : tr("sessions.agentGroupExternal");

  return (
    <View
      testID="agent-picker-popover"
      style={[
        overlayPopoverStyle(280, true),
        {
          minWidth: 176,
          gap: POPOVER_ROW_GAP,
          padding: POPOVER_PADDING,
          transformOrigin: popoverOrigin(props.placement, "start"),
        },
        motion.style,
      ]}
    >
      <If
        when={isCompact() ? mobileSubmenu() : null}
        else={
          <If when={hasContent()}>
            <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel style={{ maxHeight: 360, minHeight: 0 }} scrollbar={true}>
              <View
                onMouseLeave={() => hoveredKey.set(null)}
                style={{ position: "relative", gap: POPOVER_ROW_GAP }}
              >
                <SlidingRowHighlight
                  activeRect={() => {
                    const active = desktopSubmenu();
                    const hovered = hoveredKey();
                    const allowedHover = hovered && (!pickerLocked() || hovered.startsWith("__submenu_"))
                      ? hovered
                      : null;
                    const key = allowedHover ?? (active ? submenuRowKey(active) : null);
                    return rowRects.rect(key);
                  }}
                  backgroundColor={listRowHoverBg}
                  radius={radii.pill}
                />
                <If when={hasProfiles()}>
                  <Each of={profiles()} key={choice => choice.id}>
                    {choice => (
                      <AgentRow
                        choice={choice()}
                        currentModeId={currentModeId}
                        locked={pickerLocked}
                        settingsDeviceId={settingsDeviceId}
                        onChoose={chooseForTarget}
                        slidingHighlight
                        onRowLayout={(y, height) => rowRects.set(choice().id, y, height)}
                        onHover={() => {
                          hoveredKey.set(pickerLocked() ? null : choice().id);
                          closeSubmenu();
                        }}
                      />
                    )}
                  </Each>
                </If>
                <If when={hasProfiles() && hasSubmenus()}>
                  <View
                    style={{
                      height: 1,
                      backgroundColor: palette().borderSubtle,
                      marginVertical: space.xs,
                      marginHorizontal: POPOVER_ROW_PADDING_X,
                    }}
                  />
                </If>
                <If when={hasOtherBuiltin()}>
                  <AgentSubmenuTriggerRow
                    kind="builtin"
                    icon="layers"
                    label={tr("sessions.agentSubmenuBuiltin")}
                    selected={builtinSubmenuSelected()}
                    expanded={desktopSubmenu() === "builtin"}
                    onRef={el => {
                      if (el) triggerRefs.set("builtin", el);
                      else triggerRefs.delete("builtin");
                    }}
                    onRowLayout={(y, height) => rowRects.set(submenuRowKey("builtin"), y, height)}
                    onMouseEnter={() => hoverSubmenuTrigger("builtin")}
                    onMouseLeave={leaveSubmenuTrigger}
                    onPress={() => pressSubmenuTrigger("builtin")}
                  />
                </If>
                <If when={showExternalSubmenu()}>
                  <AgentSubmenuTriggerRow
                    kind="external"
                    icon="agent"
                    label={tr("sessions.agentGroupExternal")}
                    selected={externalSubmenuSelected()}
                    expanded={desktopSubmenu() === "external"}
                    onRef={el => {
                      if (el) triggerRefs.set("external", el);
                      else triggerRefs.delete("external");
                    }}
                    onRowLayout={(y, height) => rowRects.set(submenuRowKey("external"), y, height)}
                    onMouseEnter={() => hoverSubmenuTrigger("external")}
                    onMouseLeave={leaveSubmenuTrigger}
                    onPress={() => pressSubmenuTrigger("external")}
                  />
                </If>
              </View>
            </Scroll>
          </If>
        }
      >
        {activeMobile => (
          <View style={{ gap: POPOVER_ROW_GAP }}>
            <View
              role="button"
              accessibilityLabel="agent-submenu-back"
              onPress={() => mobileSubmenu.set(null)}
              style={popoverPillRowStyle()}
              hoverStyle={popoverRowHoverStyle()}
              activeStyle={popoverRowActiveStyle()}
              focusVisibleStyle={focusRingStyle(-1)}
            >
              <ListRowContent
                icon="chevron-left"
                title={mobileSubmenuTitle(activeMobile())}
                titleWeight="500"
              />
            </View>
            <View
              style={{
                height: 1,
                backgroundColor: palette().borderSubtle,
                marginVertical: space.xs,
                marginHorizontal: POPOVER_ROW_PADDING_X,
              }}
            />
            <AgentSubmenuContent
              kind={activeMobile}
              builtinChoices={builtinAgents}
              externalChoices={externalAgents}
              currentModeId={currentModeId}
              locked={pickerLocked}
              settingsDeviceId={settingsDeviceId}
              onChoose={chooseForTarget}
            />
          </View>
        )}
      </If>
      <If when={hasNotices()}>
        <View
          style={{
            paddingHorizontal: POPOVER_ROW_PADDING_X,
            paddingTop: hasContent() ? space.sm : space.xs,
            paddingBottom: space.xs,
            ...(hasContent()
              ? {
                  borderTopWidth: 1,
                  borderColor: palette().borderSubtle,
                }
              : {}),
            gap: space.chip,
          }}
        >
          <If when={catalogNotice().length > 0}>
            <FloatingNotice
              tone="warning"
              message={localizeHostError(catalogNotice())}
              actionLabel={tr("common.reload")}
              onAction={() => {
                const currentTarget = target();
                if (currentTarget && useAlternateCatalog()) {
                  const wsId = currentTarget.workspaceId?.();
                  if (wsId) {
                    reloadAgentModesForTarget({
                      workspaceId: wsId,
                      workspacePath: agentPickerTargetWorkspacePath(currentTarget),
                      sessionId: currentTarget.sessionId(),
                      deviceId: currentTarget.deviceId?.() || undefined,
                    });
                    return;
                  }
                }
                reloadAgentModes();
              }}
            />
          </If>
          <If when={actionNotice().length > 0}>
            <FloatingNotice tone="info" message={localizeHostError(actionNotice())} />
          </If>
        </View>
      </If>
      <PopupPresence when={desktopSubmenu()}>
        {submenu => (
          <PopupOverlay
            anchor={triggerRefs.get(submenu())}
            placement="right"
            align="start"
            offset={POPOVER_PADDING + space.xs}
            margin={8}
            onPosition={pos => submenuPlacement.set(pos.placement)}
          >
            <AgentSubmenuSurface
              kind={submenu}
              builtinChoices={builtinAgents}
              externalChoices={externalAgents}
              currentModeId={currentModeId}
              locked={pickerLocked}
              settingsDeviceId={settingsDeviceId}
              onChoose={chooseForTarget}
              placement={submenuPlacement}
              onMouseEnter={cancelSubmenuLeave}
              onMouseLeave={scheduleSubmenuLeave}
              onClose={closeSubmenu}
            />
          </PopupOverlay>
        )}
      </PopupPresence>
    </View>
  );
}

function modelHeaderMeta(modelId: string, groups: ModelPickerGroup[]): { label: string; subtitle: string } {
  for (const group of groups) {
    const row = group.rows.find(item => item.ref === modelId);
    if (row) {
      const parts = [row.detail, group.device && !group.device.isThisDevice ? group.device.name : ""].filter(Boolean);
      return { label: row.label, subtitle: parts.join(" · ") };
    }
  }
  const remote = fleetChoiceOf(modelId);
  if (remote) {
    const text = fleetModelText(remote.choice);
    const parts = [text.detail, remote.device.isThisDevice ? "" : remote.device.name].filter(Boolean);
    return { label: text.label, subtitle: parts.join(" · ") };
  }
  const local = chatModels().find(option => option.id === modelId);
  if (local) return { label: local.label, subtitle: local.detail };
  return { label: modelId, subtitle: "" };
}

const MODEL_PICKER_MIN_WIDTH = 256;
const MODEL_PICKER_COMPACT_MIN_WIDTH = 288;
const MODEL_PICKER_MAX_WIDTH = 348;
const MODEL_PICKER_COMPACT_MAX_WIDTH = 360;
const MODEL_PICKER_INSET = space.chip;
const MODEL_PICKER_ROW_RADIUS = concentricRadius(radii.xl, MODEL_PICKER_INSET);
const MODEL_PICKER_ROW_PAD_X = 10;

/** Strips noisy `.local` Bonjour suffixes from Fleet device headings while keeping full names searchable. */
function formatModelPickerDeviceName(name: string): string {
  const cleaned = name.replace(/\.local$/i, "").trim();
  return cleaned || name;
}

/** Shows device section headers only when the catalog spans multiple devices or carries an availability notice. */
function shouldShowModelDeviceHeaders(groups: ReadonlyArray<ModelPickerGroup>): boolean {
  return groups.length > 1 || groups.some(group => Boolean(group.device?.unavailableReason));
}

/** Lightweight glyph-width estimate (px) so the model picker hugs its catalog without jittering on hover or search. */
function estimateModelPickerTextPx(text: string, fontSize: number): number {
  let width = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      width += fontSize * 1.02;
    } else if (
      code === 32 || code === 33 || code === 39 || code === 44 || code === 46 ||
      code === 58 || code === 59 || code === 73 || code === 105 || code === 108 ||
      code === 49 || code === 124
    ) {
      width += fontSize * 0.36;
    } else if (code === 77 || code === 87 || code === 64 || code === 37 || code === 38) {
      width += fontSize * 0.8;
    } else if (code >= 65 && code <= 90) {
      width += fontSize * 0.68;
    } else {
      width += fontSize * 0.56;
    }
  }
  return width;
}

function estimateModelPickerWidth(
  groups: ReadonlyArray<ModelPickerGroup>,
  opts: { compact: boolean; hasFilter: boolean; activeModelId?: string; activeBadge?: string },
): number {
  const minW = opts.compact ? MODEL_PICKER_COMPACT_MIN_WIDTH : MODEL_PICKER_MIN_WIDTH;
  const maxW = opts.compact ? MODEL_PICKER_COMPACT_MAX_WIDTH : MODEL_PICKER_MAX_WIDTH;
  const titleSize = textSize(13);
  const detailSize = textSize(12);
  const tagSize = textSize(11);
  const deviceSize = textSize(11);
  const showHeaders = shouldShowModelDeviceHeaders(groups);
  const chromePadding = MODEL_PICKER_INSET * 2 + MODEL_PICKER_ROW_PAD_X * 2;
  const primaryTagWidth = estimateModelPickerTextPx(tr("models.primary"), tagSize) + 10 + space.chip;
  const activeBadgeWidth = opts.activeBadge
    ? estimateModelPickerTextPx(opts.activeBadge, tagSize) + space.md
    : 0;
  const trailingCheckSlot = 18 + space.sm;
  const placeholder = showHeaders ? tr("models.searchPlaceholder") : `${tr("sessions.modelSearch")}…`;

  let widest =
    estimateModelPickerTextPx(placeholder, textSize(13)) +
    space.md +
    space.sm +
    36 +
    (opts.hasFilter ? space.xs + 28 : 0);

  for (const group of groups) {
    if (showHeaders && group.device) {
      const displayName = formatModelPickerDeviceName(group.device.name);
      const heading = group.device.isThisDevice
        ? `${displayName} · ${tr("models.thisDevice")}`
        : displayName;
      const note = deviceModelsNote(group.device);
      const trailingHeader = note
        ? estimateModelPickerTextPx(note, tagSize) + space.sm
        : !group.device.isThisDevice && group.rows.length > 0
          ? estimateModelPickerTextPx(String(group.rows.length), tagSize) + 16
          : 0;
      widest = Math.max(
        widest,
        chromePadding + (!group.device.isThisDevice ? 11 : 0) + estimateModelPickerTextPx(heading, deviceSize) + space.md + trailingHeader,
      );
    }
    for (const row of group.rows) {
      const line1 =
        estimateModelPickerTextPx(row.label, titleSize) + (row.primary ? primaryTagWidth : 0) + trailingCheckSlot;
      const badgeExtra = row.ref === opts.activeModelId ? activeBadgeWidth : 0;
      const line2 = (row.detail ? estimateModelPickerTextPx(row.detail, detailSize) : 0) + badgeExtra;
      widest = Math.max(widest, chromePadding + Math.max(line1, line2));
    }
  }

  return Math.max(minW, Math.min(maxW, Math.ceil(widest)));
}

function ModelPickerOverlay() {
  const provider = signal<string | null>(null);
  const filterOpen = signal(false);
  const composingSearch = signal(false);
  const availableWidth = signal(0);
  let lastDismiss = -Infinity;
  const open = usePopupOpen();
  effect(() => {
    if (!open()) return;
    const initialQuery = untracked(modelPickerRequestedSearch);
    if (initialQuery) {
      modelPickerRequestedSearch.set("");
      modelPickerSearch.set(initialQuery);
    }
    provider.set(null);
    filterOpen.set(false);
    composingSearch.set(false);
    lastDismiss = -Infinity;
  });
  const close = () => {
    modelPickerTarget.set(null);
    resetModelPickerTransientState();
    closePickers();
  };
  const dismiss = () => {
    if (composingSearch() || Date.now() - lastDismiss < 150) return;
    lastDismiss = Date.now();
    if (modelCustomContextOpen()) {
      modelCustomContextOpen.set(false);
      modelCustomContextError.set("");
      return;
    }
    if (filterOpen()) {
      filterOpen.set(false);
      return;
    }
    if (modelPickerSearch() || provider()) {
      modelPickerSearch.set("");
      provider.set(null);
      return;
    }
    close();
  };
  const acpSessionTarget = computed(() => {
    const target = modelPickerTarget();
    if (!target || target.kind !== "session") return null;
    const agent = composerAgentType(target.sessionId, target.deviceId);
    if (!isAcpAgentType(agent)) return null;
    return { ...target, agentType: agent };
  });
  return (
    <PopupOverlay
      anchor={modelPickerAnchor()}
      placement="top"
      align="start"
      offset={6}
      margin={8}
      onPosition={pos => {
        modelPickerPlacement.set(pos.placement);
        if (pos.available.width > 0) availableWidth.set(pos.available.width);
      }}
      onPressOutside={close}
      onCancel={dismiss}
    >
      <If
        when={acpSessionTarget()}
        else={
          <ModelPickerSurface
            placement={modelPickerPlacement()}
            availableWidth={availableWidth()}
            provider={provider()}
            onProviderChange={provider.set}
            filterOpen={filterOpen()}
            onFilterOpen={open => {
              if (!open) lastDismiss = Date.now();
              filterOpen.set(open);
            }}
            onCompositionChange={composingSearch.set}
            onDismiss={dismiss}
          />
        }
      >
        {target => (
          <AcpOptionsSurface
            placement={modelPickerPlacement()}
            sessionId={target().sessionId}
            deviceId={target().deviceId ?? ""}
            workspaceId={target().workspaceId ?? null}
            agentType={target().agentType}
            onDismiss={close}
          />
        )}
      </If>
    </PopupOverlay>
  );
}

function AcpOptionsSurface(props: {
  placement: Placement;
  sessionId: string | null;
  deviceId: string;
  workspaceId: string | null;
  agentType: string;
  onDismiss: () => void;
}) {
  const motion = usePopoverMotion(() => props.placement, "start", props.onDismiss);
  const name = () => agentLabel(props.agentType);
  const options = () => acpOptionsForSession(props.sessionId, props.deviceId);
  const extraOptions = () => acpExtraConfigOptions(options());
  const mutation = () => acpOptionMutation(props.sessionId, props.deviceId, props.agentType);
  const loading = () => Boolean(mutation()?.loading);
  const needsConnect = () => {
    const opts = options();
    if (!opts) return true;
    return Boolean(opts.agentDisconnected && opts.availableModels.length === 0 && extraOptions().length === 0);
  };
  return (
    <View
      testID="acp-options-popover"
      style={[
        overlayPopoverStyle(320),
        {
          gap: space.sm,
          padding: POPOVER_PADDING,
          transformOrigin: popoverOrigin(props.placement, "start"),
        },
        motion.style,
      ]}
    >
      <View style={{ paddingHorizontal: POPOVER_ROW_PADDING_X, paddingTop: space.xs }}>
        <Text style={{ ...textStyle("label", { color: palette().text }), fontWeight: uiFontWeight("500") }}>
          {tr("sessions.acpOptionsTitle", { name: name() })}
        </Text>
      </View>
      <If when={mutation()?.error}>
        {err => <FloatingNotice tone="danger" message={localizeHostError(err())} />}
      </If>
      <If
        when={needsConnect()}
        else={
          <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel style={{ maxHeight: 340, minHeight: 0 }} scrollbar={true}>
            <View style={{ gap: POPOVER_ROW_GAP }}>
              <If
                when={(options()?.availableModels.length ?? 0) > 0}
                else={
                  <View style={{ paddingHorizontal: POPOVER_ROW_PADDING_X, paddingVertical: space.xs }}>
                    <Text style={textStyle("caption", { color: palette().textMuted })}>
                      {tr("sessions.acpNoSelectableModels", { name: name() })}
                    </Text>
                  </View>
                }
              >
                <Each of={options()?.availableModels ?? []} key={m => m.id}>
                  {model => {
                    const selected = () => options()?.currentModelId === model().id;
                    return (
                      <View
                        role="button"
                        accessibilityLabel={`acp-model-option-${model().id}`}
                        accessibilityState={{ selected: selected() }}
                        onPress={() => {
                          if (!loading()) {
                            void selectAcpSessionModel(
                              props.sessionId,
                              props.agentType,
                              model().id,
                              props.workspaceId,
                              props.deviceId,
                            );
                          }
                        }}
                        style={popoverRowStyle()}
                        hoverStyle={popoverRowHoverStyle()}
                        activeStyle={popoverRowActiveStyle()}
                        focusVisibleStyle={focusRingStyle(-1)}
                      >
                        <ListRowContent
                          icon="cpu"
                          title={model().name || model().id}
                          titleWeight={selected() ? selectedRowFontWeight() : "400"}
                          subtitle={model().description || model().providerName || ""}
                          trailing={selected() ? <PopoverCheck /> : undefined}
                        />
                      </View>
                    );
                  }}
                </Each>
              </If>
              <If when={extraOptions().length > 0}>
                <PopoverSectionHeader label={tr("sessions.acpConfigOptions")} first={false} />
                <Each of={extraOptions()} key={opt => opt.id}>
                  {opt => (
                    <View style={{ gap: space.hair }}>
                      <If when={opt().type === "boolean"}>
                        <View
                          role="button"
                          accessibilityLabel={`acp-config-bool-${opt().id}`}
                          onPress={() => {
                            const item = opt();
                            if (item.type !== "boolean" || loading()) return;
                            void updateAcpSessionConfig(
                              props.sessionId,
                              props.agentType,
                              item.id,
                              { type: "boolean", value: !item.currentValue },
                              props.workspaceId,
                              props.deviceId,
                            );
                          }}
                          style={popoverRowStyle()}
                          hoverStyle={popoverRowHoverStyle()}
                          activeStyle={popoverRowActiveStyle()}
                          focusVisibleStyle={focusRingStyle(-1)}
                        >
                          <ListRowContent
                            title={opt().name}
                            subtitle={opt().description || ""}
                            trailing={
                              <Badge
                                label={opt().type === "boolean" && opt().currentValue ? tr("common.enabled") : tr("common.disabled")}
                                size="xs"
                              />
                            }
                          />
                        </View>
                      </If>
                      <If when={opt().type === "select"}>
                        <View style={{ paddingHorizontal: POPOVER_ROW_PADDING_X, paddingTop: space.xs, gap: space.xs }}>
                          <Text style={textStyle("caption", { color: palette().textMuted })}>{opt().name}</Text>
                          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                            <Each
                              of={(() => {
                                const item = opt();
                                return item.type === "select" ? item.options : [];
                              })()}
                              key={choice => choice.value}
                            >
                              {choice => {
                                const selected = () => {
                                  const item = opt();
                                  return item.type === "select" && item.currentValue === choice().value;
                                };
                                return (
                                  <Button
                                    label={choice().name || choice().value}
                                    size="sm"
                                    variant={selected() ? "primary" : "secondary"}
                                    disabled={loading()}
                                    accessibilityLabel={`acp-config-${opt().id}-${choice().value}`}
                                    onPress={() => {
                                      void updateAcpSessionConfig(
                                        props.sessionId,
                                        props.agentType,
                                        opt().id,
                                        { type: "select", value: choice().value },
                                        props.workspaceId,
                                        props.deviceId,
                                      );
                                    }}
                                  />
                                );
                              }}
                            </Each>
                          </View>
                        </View>
                      </If>
                    </View>
                  )}
                </Each>
              </If>
              <If when={Boolean(options()?.agentDisconnected) && Boolean(props.sessionId)}>
                <View style={{ paddingHorizontal: POPOVER_ROW_PADDING_X, paddingTop: space.sm }}>
                  <Button
                    label={loading() ? tr("sessions.acpConnecting") : tr("sessions.acpConnectNow")}
                    size="sm"
                    variant="secondary"
                    disabled={loading()}
                    accessibilityLabel="acp-options-connect"
                    onPress={() => {
                      void connectAcpSessionOptions(
                        props.sessionId,
                        props.agentType,
                        props.workspaceId,
                        props.deviceId,
                      );
                    }}
                  />
                </View>
              </If>
            </View>
          </Scroll>
        }
      >
        <View style={{ paddingHorizontal: POPOVER_ROW_PADDING_X, paddingBottom: space.xs, gap: space.sm }}>
          <Text style={textStyle("caption", { color: palette().textMuted })}>
            {tr("sessions.acpNotConnected", { name: name() })}
          </Text>
          <If when={Boolean(props.sessionId)}>
            <Button
              label={loading() ? tr("sessions.acpConnecting") : tr("sessions.acpConnectNow")}
              size="sm"
              variant="primary"
              disabled={loading()}
              accessibilityLabel="acp-options-connect"
              onPress={() => {
                void connectAcpSessionOptions(
                  props.sessionId,
                  props.agentType,
                  props.workspaceId,
                  props.deviceId,
                );
              }}
            />
          </If>
        </View>
      </If>
    </View>
  );
}

function ModelPickerSurface(props: {
  placement: Placement;
  availableWidth: number;
  provider: string | null;
  onProviderChange: (id: string | null) => void;
  filterOpen: boolean;
  onFilterOpen: (open: boolean) => void;
  onCompositionChange: (active: boolean) => void;
  onDismiss: () => void;
}) {
  const open = usePopupOpen();
  const motion = usePopoverMotion(() => props.placement, "start", props.onDismiss);
  cleanup(() => cancelModelConfigHoverLeave());

  const highlighted = signal<string | null>(null);
  const submenuPlacement = signal<Placement>("right");
  const expandedDevices = signal<ReadonlySet<string>>(new Set());
  effect(() => { if (open()) expandedDevices.set(new Set()); });
  const toggleDevice = (deviceId: string) => {
    highlighted.set(null);
    expandedDevices.update(current => {
      const next = new Set(current);
      if (next.has(deviceId)) next.delete(deviceId);
      else next.add(deviceId);
      return next;
    });
  };
  const inputFocused = signal(false);
  const composing = signal(false);
  const rowRefs = new Map<string, ViewRef>();
  let input: InputRef | null = null;
  effect(() => { if (open() && !compactLayout()) input?.focus(); });

  const targetDevice = computed(() => pickerTargetDeviceId());
  const savingModel = () => !pickerTargetIsBtw() && modelChangePending(pickerTargetSession());
  const alternateOwner = computed(() => alternateModelCatalogOwner(
    pickerTargetIsBtw() ? currentSideQuestionParent()?.deviceId : pickerTargetSession()?.deviceId,
  ));
  const alternateCatalog = signal<{ owner: string; groups: ModelPickerGroup[] | null } | null>(null);
  effect(() => {
    const owner = alternateOwner();
    if (!open() || !owner) return;
    let cancelled = false;
    void readModelPickerCatalog(owner).then(groups => {
      if (!cancelled) alternateCatalog.set({ owner, groups });
    }, () => {
      if (!cancelled) alternateCatalog.set({ owner, groups: null });
    });
    return () => { cancelled = true; };
  });
  const catalog = computed(() => {
    const owner = alternateOwner();
    if (!owner) return modelPickerCatalog(chatModels(), fleetModelGroups());
    const resolved = alternateCatalog();
    return resolved?.owner === owner ? resolved.groups ?? [] : [];
  });
  const catalogStatus = computed(() => {
    const owner = alternateOwner();
    if (!owner) return "ready";
    const resolved = alternateCatalog();
    if (resolved?.owner !== owner) return "loading";
    return resolved.groups ? "ready" : "unavailable";
  });
  const showDeviceHeaders = computed(() => shouldShowModelDeviceHeaders(catalog()));
  const search = computed<string>((previous: string | undefined) => open() ? modelPickerSearch() : previous ?? "");
  const providers = computed(() => modelPickerProviders(catalog()));
  const activeProvider = computed(() => providers().find(item => item.id === props.provider));
  const visible = computed(() => {
    const query = search().trim();
    const providerId = activeProvider()?.id ?? null;
    return filterModelPickerCatalog(catalog(), query, providerId).map(group => {
      const device = group.device;
      const collapsible = !!device && !device.isThisDevice && group.rows.length > 0 && !query && !providerId;
      return { ...group, collapsible, expanded: !collapsible || expandedDevices().has(device.deviceId) };
    });
  });
  const selectable = computed(() => visible().filter(group => group.expanded).flatMap(group => group.rows.filter(row => row.selectable)));

  const move = (offset: number) => {
    const rows = selectable();
    if (!rows.length) return;
    const index = rows.findIndex(row => row.ref === highlighted());
    const next = index === -1 && offset < 0 ? rows.at(-1) : rows[Math.max(0, Math.min(rows.length - 1, index + offset))];
    if (!next) return;
    highlighted.set(next.ref);
    rowRefs.get(next.ref)?.reveal({ vertical: "nearest", animated: false });
  };
  bindPickerNavigation(inputFocused, composing,
    () => open() && !props.filterOpen && !savingModel() && selectable().length > 0,
    { down: () => move(1), up: () => move(-1) });
  cleanup(() => {
    inputFocused.set(false);
    composing.set(false);
    props.onCompositionChange(false);
  });

  const submitSearch = () => {
    if (savingModel() || composing() || props.filterOpen) return;
    const rows = selectable();
    const next = rows.find(row => row.ref === highlighted()) ?? rows[0];
    if (next) selectModelForPickerTarget(next.ref);
  };
  const selectProvider = (id: string | null) => {
    props.onProviderChange(id);
    props.onFilterOpen(false);
    highlighted.set(null);
    input?.focus();
  };

  const desktopSideModelId = computed(() =>
    !compactLayout() ? activeModelConfigId() : null,
  );
  const mobileTrayModelId = computed(() =>
    compactLayout() ? (modelConfigPinnedId() ?? "") : "",
  );
  const activePickerBadge = computed(() => {
    const rId = pickerTargetReasoningId();
    return rId && rId !== "default" ? pickerTargetReasoningLabel() : "";
  });
  const contentPanelWidth = computed(() =>
    estimateModelPickerWidth(catalog(), {
      compact: compactLayout(),
      hasFilter: providers().length > 0,
      activeModelId: pickerTargetModelId() ?? undefined,
      activeBadge: activePickerBadge(),
    }),
  );
  const panelWidth = () => {
    const target = contentPanelWidth();
    return props.availableWidth > 0 ? Math.min(target, Math.floor(props.availableWidth)) : target;
  };

  return (
    <View
      testID="model-picker"
      style={[
        {
          borderRadius: radii.xl,
          borderCurve: "continuous",
          borderWidth: 1,
          borderColor: palette().borderSubtle,
          backgroundColor: palette().popoverBg,
          boxShadow: palette().shadowOverlay,
          width: panelWidth(),
          padding: 0,
          overflow: "hidden",
          transformOrigin: popoverOrigin(props.placement, "start"),
        },
        motion.style,
      ]}
    >
      {/* Seamless Command-Palette Search Header */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.xs,
          minHeight: compactLayout() ? 44 : 40,
          paddingLeft: space.md,
          paddingRight: space.sm,
          borderBottomWidth: 1,
          borderColor: palette().borderSubtle,
        }}
      >
        <SearchField
          value={search()}
          variant="embedded"
          size="sm"
          autoFocus={!compactLayout()}
          inputRef={node => { input = node; }}
          placeholder={showDeviceHeaders() ? tr("models.searchPlaceholder") : `${tr("sessions.modelSearch")}…`}
          clearLabel={tr("common.clear")}
          accessibilityLabel="model-picker-search"
          accessibilityActiveDescendant={rowRefs.get(highlighted() ?? "") ?? null}
          onFocus={() => inputFocused.set(true)}
          onBlur={() => {
            inputFocused.set(false);
            composing.set(false);
            props.onCompositionChange(false);
          }}
          onCompositionChange={active => { composing.set(active); props.onCompositionChange(active); }}
          onSubmit={submitSearch}
          onChange={value => {
            modelPickerSearch.set(value);
            highlighted.set(null);
          }}
          style={{ flex: 1 }}
        />
        <If when={providers().length > 0}>
          <If
            when={activeProvider()}
            else={
              <IconButton
                icon="filter"
                size="xs"
                accessibilityLabel="model-picker-provider-filter"
                tooltip={tr("sessions.modelFilterProvider")}
                active={props.filterOpen}
                disabled={savingModel()}
                onPress={() => props.onFilterOpen(!props.filterOpen)}
              />
            }
          >
            {selected => (
              <View
                role="button"
                accessibilityLabel="model-picker-provider-filter"
                accessibilityState={{ expanded: props.filterOpen, disabled: savingModel() }}
                disabled={savingModel()}
                tooltip={resolveTooltip(tr("sessions.modelFilterProvider"))}
                onPress={() => props.onFilterOpen(!props.filterOpen)}
                style={{
                  minHeight: 24,
                  maxWidth: 112,
                  paddingHorizontal: space.sm + 1,
                  borderRadius: radii.pill,
                  borderCurve: "continuous",
                  backgroundColor: palette().accentSoft,
                  flexDirection: "row",
                  alignItems: "center",
                  flexShrink: 0,
                  cursor: savingModel() ? "not-allowed" : "pointer",
                  userSelect: "none",
                  ...paintTransition(MOTION_DURATION.fast),
                }}
                focusVisibleStyle={focusRingStyle(-1)}
              >
                <Text
                  style={{
                    color: palette().accent,
                    fontSize: textSize(11),
                    lineHeight: textLineHeight(11, 1.3),
                    fontWeight: uiFontWeight("500"),
                    numberOfLines: 1,
                    textOverflow: "ellipsis",
                  }}
                >
                  {selected().label}
                </Text>
              </View>
            )}
          </If>
        </If>
      </View>

      {/* Inline Provider Filter Strip (replaces detached third-level dropdown) */}
      <If when={props.filterOpen && providers().length > 0}>
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: space.xs,
            paddingHorizontal: space.sm,
            paddingVertical: space.chip,
            backgroundColor: palette().canvasSubtle,
            borderBottomWidth: 1,
            borderColor: palette().borderSubtle,
          }}
        >
          <View
            role="button"
            accessibilityLabel="model-provider-all"
            accessibilityState={{ selected: !activeProvider() }}
            onPress={() => selectProvider(null)}
            style={{
              minHeight: 24,
              paddingHorizontal: space.sm + 2,
              borderRadius: radii.pill,
              borderCurve: "continuous",
              backgroundColor: !activeProvider() ? palette().segmentedThumbBg : "transparent",
              boxShadow: !activeProvider() ? palette().shadowCard : undefined,
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
              userSelect: "none",
            }}
            hoverStyle={!activeProvider() ? undefined : { backgroundColor: listRowHoverBg() }}
            focusVisibleStyle={focusRingStyle(-1)}
          >
            <Text
              style={{
                color: !activeProvider() ? palette().text : palette().textMuted,
                fontSize: textSize(12),
                lineHeight: textLineHeight(12, 1.3),
                fontWeight: !activeProvider() ? selectedRowFontWeight() : "400",
              }}
            >
              {tr("sessions.modelAllProviders")}
            </Text>
          </View>
          <Each of={providers()} key={item => item.id}>
            {item => {
              const selected = () => activeProvider()?.id === item().id;
              return (
                <View
                  role="button"
                  accessibilityLabel={`model-provider-${item().id}`}
                  accessibilityState={{ selected: selected() }}
                  onPress={() => selectProvider(item().id)}
                  style={{
                    minHeight: 24,
                    paddingHorizontal: space.sm + 2,
                    borderRadius: radii.pill,
                    borderCurve: "continuous",
                    backgroundColor: selected() ? palette().segmentedThumbBg : "transparent",
                    boxShadow: selected() ? palette().shadowCard : undefined,
                    alignItems: "center",
                    justifyContent: "center",
                    cursor: "pointer",
                    userSelect: "none",
                  }}
                  hoverStyle={selected() ? undefined : { backgroundColor: listRowHoverBg() }}
                  focusVisibleStyle={focusRingStyle(-1)}
                >
                  <Text
                    style={{
                      color: selected() ? palette().text : palette().textMuted,
                      fontSize: textSize(12),
                      lineHeight: textLineHeight(12, 1.3),
                      fontWeight: selected() ? selectedRowFontWeight() : "400",
                    }}
                  >
                    {item().label}
                  </Text>
                </View>
              );
            }}
          </Each>
        </View>
      </If>

      {/* Scrollable Model List */}
      <If
        when={catalogStatus() !== "ready"}
        else={
          <ModelPickerList
            groups={visible()}
            filtering={Boolean(search().trim())}
            showDeviceHeaders={showDeviceHeaders()}
            submenuPlacement={submenuPlacement()}
            onToggleDevice={toggleDevice}
            disabled={savingModel()}
            highlighted={highlighted()}
            rowRefs={rowRefs}
          />
        }
      >
        <Text style={{ ...textStyle("caption", { color: palette().textMuted }), padding: space.md }}>
          {tr(catalogStatus() === "loading" ? "common.loading" : "sessions.modelCatalogUnavailable")}
        </Text>
      </If>

      {/* Editorial Footer */}
      <View
        style={{
          padding: MODEL_PICKER_INSET,
          borderTopWidth: 1,
          borderColor: palette().borderSubtle,
        }}
      >
        <View
          role="button"
          accessibilityLabel="model-picker-manage"
          onPress={() => {
            const device = targetDevice();
            props.onDismiss();
            openDeviceSettings("models", device, "models");
          }}
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: space.md,
            minHeight: compactLayout() ? layout.touchTarget : 32,
            borderRadius: radii.pill,
            borderCurve: "continuous",
            cursor: "pointer",
            userSelect: "none",
            ...paintTransition(MOTION_DURATION.fast),
          }}
          hoverStyle={popoverRowHoverStyle()}
          activeStyle={popoverRowActiveStyle()}
          focusVisibleStyle={focusRingStyle(-1)}
        >
          <Text
            style={{
              color: palette().textSecondary,
              fontSize: textSize(12),
              lineHeight: textLineHeight(12, 1.35),
              fontWeight: "400",
            }}
          >
            {tr("models.manageModels")}
          </Text>
          <Icon name="arrow-up-right" size={12} color={palette().textMuted} />
        </View>
      </View>

      {/* Mobile / Compact Inline Config Tray (shown after tapping a model) */}
      <If when={mobileTrayModelId()}>
        {modelId => (
          <View
            testID="model-config-inline-panel"
            style={{
              borderTopWidth: 1,
              borderColor: palette().borderSubtle,
              backgroundColor: palette().canvasSubtle,
              padding: space.md,
              gap: space.md,
            }}
          >
            <ModelConfigPanelContent modelId={modelId()} compact={true} deviceId={targetDevice()} groups={catalog()} />
          </View>
        )}
      </If>

      {/* Hover-triggered side parameter submenu tightly anchored to the inspected row */}
      <PopupPresence when={desktopSideModelId()}>
        {modelId => (
          <PopupOverlay
            anchor={rowRefs.get(modelId())}
            placement="right"
            align="start"
            offset={MODEL_PICKER_INSET + space.chip}
            margin={8}
            onPosition={pos => submenuPlacement.set(pos.placement)}
          >
            <View
              testID="model-config-side-panel"
              onMouseEnter={cancelModelConfigHoverLeave}
              onMouseLeave={scheduleModelConfigHoverLeave}
              style={[
                overlayPopoverStyle(260, true),
                {
                  width: 260,
                  padding: space.md,
                  gap: space.md,
                },
              ]}
            >
              <ModelConfigPanelContent modelId={modelId()} compact={false} deviceId={targetDevice()} groups={catalog()} />
            </View>
          </PopupOverlay>
        )}
      </PopupPresence>
    </View>
  );
}

function ModelSearchEmptyState() {
  return (
    <View
      style={{
        paddingVertical: space.lg,
        paddingHorizontal: space.md,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Text
        style={{
          color: palette().textMuted,
          fontSize: textSize(12),
          lineHeight: textLineHeight(12, 1.4),
        }}
      >
        {tr("models.noSearchResults")}
      </Text>
    </View>
  );
}

/** Why a device's models cannot be picked, as the backend said (`unavailableReason`). */
function deviceModelsNote(device: FleetModelsDevice): string {
  switch (device.unavailableReason) {
    case "device_offline":
      return tr("models.deviceOffline");
    case "device_requires_update":
      return tr("models.deviceRequiresUpdate");
    case "no_model":
      return tr("models.deviceNoModel");
    default:
      return "";
  }
}

/** Preserves the catalog's order and simplified multi-device headings (hidden when single local device). */
function ModelPickerList(props: {
  filtering: boolean;
  groups: (ModelPickerGroup & { collapsible: boolean; expanded: boolean })[];
  showDeviceHeaders: boolean;
  submenuPlacement: Placement;
  onToggleDevice: (deviceId: string) => void;
  disabled: boolean;
  highlighted: string | null;
  rowRefs: Map<string, ViewRef>;
}) {
  const hasVisibleGroups = () => props.groups.some(group => group.rows.length > 0 || Boolean(group.device));
  // The picker opens above the composer. Shrinking its list while typing
  // moves the search field out from under the pointer.
  const unfilteredHeight = signal(0);
  const maxHeight = () => compactLayout() ? 228 : 340;
  return (
    <Scroll
      wheelLineHeight={desktopWheelLineHeight()}
      smoothWheel
      onLayout={event => {
        if (!props.filtering) unfilteredHeight.set(event.bounds.size.height);
      }}
      style={{ maxHeight: maxHeight(), minHeight: props.filtering ? Math.min(unfilteredHeight(), maxHeight()) : 0 }}
      scrollbar={true}
    >
      <View style={{ padding: MODEL_PICKER_INSET, gap: space.hair }}>
        <If when={hasVisibleGroups()} else={<ModelSearchEmptyState />}>
          <Each of={props.groups} key={group => group.device?.deviceId ?? ""}>
            {(group, idx) => (
              <View
                testID={group().device ? `model-device-${group().device!.deviceId}` : undefined}
                style={{
                  gap: space.hair,
                  ...(idx() > 0
                    ? {
                        marginTop: space.xs,
                        paddingTop: space.chip,
                        borderTopWidth: 1,
                        borderColor: palette().borderSubtle,
                      }
                    : {}),
                }}
              >
                <If when={props.showDeviceHeaders && group().device ? group().device : null}>
                  {device => {
                    const displayName = () => formatModelPickerDeviceName(device().name);
                    return (
                      <View
                        testID={`model-device-toggle-${device().deviceId}`}
                        role={group().collapsible ? "button" : undefined}
                        accessibilityLabel={group().collapsible ? device().name : undefined}
                        accessibilityState={group().collapsible ? { expanded: group().expanded } : undefined}
                        tooltip={resolveTooltip(displayName() !== device().name ? device().name : undefined)}
                        onPress={group().collapsible ? () => props.onToggleDevice(device().deviceId) : undefined}
                        hoverStyle={popoverRowHoverStyle(!group().collapsible)}
                        focusVisibleStyle={focusRingStyle(-1)}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: space.chip,
                          minHeight: 24,
                          paddingHorizontal: MODEL_PICKER_ROW_PAD_X,
                          borderRadius: radii.sm,
                          cursor: group().collapsible ? "pointer" : "default",
                          userSelect: "none",
                        }}
                      >
                        <If when={!device().isThisDevice}>
                          <View
                            style={{
                              width: 5,
                              height: 5,
                              borderRadius: radii.pill,
                              flexShrink: 0,
                              backgroundColor: device().online ? palette().success : palette().textMuted,
                              opacity: device().online ? 1 : 0.45,
                            }}
                          />
                        </If>
                        <Text
                          style={{
                            flexShrink: 1,
                            minWidth: 0,
                            color: palette().textMuted,
                            fontSize: textSize(11),
                            lineHeight: textLineHeight(11, 1.3),
                            fontWeight: uiFontWeight("500"),
                            numberOfLines: 1,
                            textOverflow: "ellipsis",
                          }}
                        >
                          {device().isThisDevice
                            ? `${displayName()} · ${tr("models.thisDevice")}`
                            : displayName()}
                        </Text>
                        <If when={deviceModelsNote(device())}>
                          <Text
                            testID={`model-device-note-${device().deviceId}`}
                            style={{
                              flexShrink: 0,
                              marginLeft: "auto",
                              color: palette().textMuted,
                              fontSize: textSize(11),
                              lineHeight: textLineHeight(11, 1.3),
                            }}
                          >
                            {deviceModelsNote(device())}
                          </Text>
                        </If>
                        <If when={!deviceModelsNote(device()) && group().collapsible}>
                          <View style={{ marginLeft: "auto", flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 0 }}>
                            <If when={!group().expanded && group().rows.length > 0}>
                              <Text
                                style={{
                                  color: palette().textMuted,
                                  fontSize: textSize(11),
                                  lineHeight: textLineHeight(11, 1.3),
                                  fontVariant: ["tabular-nums"],
                                }}
                              >
                                {String(group().rows.length)}
                              </Text>
                            </If>
                            <Icon name={group().expanded ? "chevron-down" : "chevron-right"} size={11} color={palette().textMuted} />
                          </View>
                        </If>
                      </View>
                    );
                  }}
                </If>
                <Each of={group().expanded ? group().rows : []} key={choice => choice.ref}>
                  {choice => (
                    <ModelPickerRow
                      choice={choice()}
                      disabled={props.disabled}
                      highlighted={choice().ref === props.highlighted}
                      submenuPlacement={props.submenuPlacement}
                      refs={props.rowRefs}
                    />
                  )}
                </Each>
              </View>
            )}
          </Each>
        </If>
      </View>
    </Scroll>
  );
}

/**
 * Monochrome-first Swiss-balanced model row:
 * Line 1: full-width model name (+ subtle primary micro-tag) and single check (or direction-aware hover chevron).
 * Line 2: subtle provider caption on left, quiet tabular active parameters on right for the selected model.
 */
function ModelPickerRow(props: {
  choice: ModelPickerGroup["rows"][number];
  disabled: boolean;
  highlighted: boolean;
  submenuPlacement: Placement;
  refs: Map<string, ViewRef>;
}) {
  const ref = props.choice.ref;
  cleanup(() => {
    props.refs.delete(ref);
    if (modelConfigHoverId() === ref) modelConfigHoverId.set(null);
    if (modelConfigPinnedId() === ref) modelConfigPinnedId.set(null);
  });
  const active = () => ref === pickerTargetModelId();
  const disabled = () => props.disabled || !props.choice.selectable;
  const inspected = () => activeModelConfigId() === ref;
  const activeConfigBadge = () => {
    if (!active()) return "";
    const rId = pickerTargetReasoningId();
    return rId && rId !== "default" ? pickerTargetReasoningLabel() : "";
  };

  return (
    <View
      ref={node => { props.refs.set(ref, node); }}
      role="button"
      accessibilityLabel={`model-option-${ref}`}
      disabled={disabled()}
      accessibilityState={{ disabled: disabled(), selected: active() }}
      onMouseEnter={() => {
        if (!disabled()) hoverModelForConfig(ref);
      }}
      onMouseLeave={() => {
        if (!disabled()) scheduleModelConfigHoverLeave();
      }}
      onPress={() => {
        if (disabled()) return;
        modelConfigPinnedId.set(ref);
        modelCustomContextOpen.set(false);
        modelCustomContextError.set("");
        modelReasoningError.set("");
        void ensureReasoningChoicesForModel(ref, pickerTargetDeviceId());
        if (!active()) {
          selectModelForPickerTarget(ref, { keepOpen: true });
        }
      }}
      style={{
        flexDirection: "column",
        gap: space.hair,
        paddingHorizontal: MODEL_PICKER_ROW_PAD_X,
        paddingVertical: compactLayout() ? 10 : space.sm,
        borderRadius: MODEL_PICKER_ROW_RADIUS,
        borderCurve: "continuous",
        backgroundColor: props.highlighted || inspected()
          ? listRowHoverBg()
          : active()
            ? palette().surfaceSubtle
            : "transparent",
        opacity: disabled() ? 0.45 : 1,
        cursor: disabled() ? "not-allowed" : "pointer",
        userSelect: "none",
        ...paintTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={popoverRowHoverStyle(disabled())}
      activeStyle={disabled() ? {} : popoverRowActiveStyle()}
      focusVisibleStyle={focusRingStyle(-1)}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm, minWidth: 0 }}>
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.chip }}>
          <Text
            style={{
              flexShrink: 1,
              minWidth: 0,
              color: palette().text,
              fontSize: textSize(13),
              lineHeight: listRowTitleLineHeight(),
              fontWeight: uiFontWeight(active() ? "600" : "400"),
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {props.choice.label}
          </Text>
          <If when={Boolean(props.choice.primary)}>
            <Text
              style={{
                flexShrink: 0,
                color: palette().textMuted,
                fontSize: textSize(11),
                lineHeight: textLineHeight(11, 1.25),
                fontWeight: uiFontWeight("500"),
                paddingHorizontal: space.chip + 1,
                paddingVertical: 1,
                borderRadius: radii.pill,
                backgroundColor: palette().surfaceSubtle,
              }}
            >
              {tr("models.primary")}
            </Text>
          </If>
        </View>
        <If when={active()}>
          <PopoverCheck />
        </If>
        <If when={!active() && inspected() && !compactLayout() && props.choice.selectable}>
          <View style={{ opacity: 0.65, flexShrink: 0 }}>
            <Icon
              name={props.submenuPlacement === "left" ? "chevron-left" : "chevron-right"}
              size={11}
              color={palette().textMuted}
            />
          </View>
        </If>
      </View>

      <If when={Boolean(props.choice.detail || activeConfigBadge())}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm, minWidth: 0 }}>
          <Text
            style={{
              flexShrink: 1,
              minWidth: 0,
              color: tintedInk(palette().textMuted, 0.8),
              fontSize: textSize(12),
              lineHeight: textLineHeight(12, 1.3),
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {props.choice.detail || ""}
          </Text>
          <If when={activeConfigBadge()}>
            {badge => (
              <Text
                style={{
                  flexShrink: 0,
                  color: palette().textMuted,
                  fontSize: textSize(11),
                  lineHeight: textLineHeight(11, 1.3),
                  fontVariant: ["tabular-nums"],
                }}
              >
                {badge()}
              </Text>
            )}
          </If>
        </View>
      </If>
    </View>
  );
}

interface ModelParamRailOption {
  value: string;
  label: string;
  accessibilityLabel: string;
}

/** Compact single-row segmented track for reasoning & context parameters. */
function ModelParamRail(props: {
  options: ReadonlyArray<ModelParamRailOption>;
  value: string;
  compact: boolean;
  disabled: boolean;
  tabular?: boolean;
  onSelect: (value: string) => void;
}) {
  const frames = signal<Readonly<Record<string, { x: number; width: number }>>>({});
  const thumbRef = signal<ViewRef | null>(null);
  const wrap = () => props.options.length > 6;
  const optionSignature = computed(() => props.options.map(item => item.value).join("|"));
  effect(() => {
    optionSignature();
    frames.set({});
  });
  const activeFrame = () => (!wrap() && props.value ? frames()[props.value] : undefined);
  const segHeight = () => Math.max(props.compact ? 30 : 26, lineBoxHeight(textLineHeight(12, 1.3)));
  const trackRadius = () => (wrap() ? radii.md : radii.pill);
  const segRadius = () => (wrap() ? radii.sm : radii.pill);

  return (
    <View
      role="group"
      style={{
        position: "relative",
        flexDirection: "row",
        flexWrap: wrap() ? "wrap" : undefined,
        alignItems: "center",
        padding: 3,
        gap: wrap() ? 2 : 0,
        borderRadius: trackRadius(),
        borderCurve: "continuous",
        backgroundColor: palette().segmentedTrackBg,
        opacity: props.disabled ? 0.55 : 1,
      }}
    >
      <If when={activeFrame()}>
        {frame => (
          <View
            ref={node => thumbRef.set(node)}
            accessibilityElementsHidden
            style={{
              position: "absolute",
              left: frame().x,
              top: 3,
              width: frame().width,
              height: segHeight(),
              borderRadius: segRadius(),
              borderCurve: "continuous",
              backgroundColor: palette().segmentedThumbBg,
              boxShadow: palette().shadowCard,
              pointerEvents: "none",
            }}
          />
        )}
      </If>
      <Each of={props.options} key={opt => opt.value}>
        {opt => {
          const selected = () => props.value === opt().value;
          return (
            <View
              role="button"
              disabled={props.disabled}
              accessibilityLabel={opt().accessibilityLabel}
              accessibilityState={{ selected: selected(), pressed: selected(), disabled: props.disabled }}
              onPress={() => {
                if (props.disabled) return;
                if (activeFrame() && opt().value !== props.value && !isHeadlessMotionSync() && !motionReduced()) {
                  thumbRef()?.animateLayout({ type: "linear", duration: MOTION_DURATION.fast });
                }
                props.onSelect(opt().value);
              }}
              onLayout={wrap() ? undefined : event => {
                const { origin, size } = event.bounds;
                const prior = frames()[opt().value];
                if (prior?.x === origin.x && prior.width === size.width) return;
                frames.update(all => ({ ...all, [opt().value]: { x: origin.x, width: size.width } }));
              }}
              style={{
                flex: wrap() ? undefined : 1,
                flexGrow: wrap() ? 1 : undefined,
                minWidth: wrap() ? 48 : 0,
                height: segHeight(),
                paddingHorizontal: 2,
                borderRadius: segRadius(),
                borderCurve: "continuous",
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: selected() && !activeFrame() ? palette().segmentedThumbBg : "transparent",
                boxShadow: selected() && !activeFrame() ? palette().shadowCard : undefined,
                cursor: props.disabled ? "not-allowed" : "pointer",
                userSelect: "none",
                ...paintTransition(MOTION_DURATION.fast),
              }}
              focusVisibleStyle={focusRingStyle(-1)}
            >
              <Text
                style={{
                  color: selected() ? palette().text : palette().textMuted,
                  fontSize: textSize(12),
                  lineHeight: textLineHeight(12, 1.3),
                  fontWeight: selected() ? selectedRowFontWeight() : "400",
                  ...(props.tabular ? { fontVariant: ["tabular-nums"] } : {}),
                  numberOfLines: 1,
                  textOverflow: "ellipsis",
                }}
              >
                {opt().label}
              </Text>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

interface ReasoningRailChoice {
  value: string;
  preset: string | null;
  label: string;
  accessibilityLabel: string;
}

function modelReasoningEquivalence(preset: ReasoningChoice): string {
  const effort = reasoningEffort(preset);
  if (preset.source !== "model_config") {
    if (effort === "off" || effort === "none") return "effort:off";
    if (preset.effective_effort) return `effort:${preset.effective_effort}`;
  }
  return `preset:${preset.id}`;
}

/** Deduplicates redundant `default` + `auto` reasoning choices into one clean single-row rail. */
function modelReasoningPresentation(
  choices: ReasoningChoice[],
  selectedId: string | null,
): { options: ReasoningRailChoice[]; selectedValue: string; activeLabel: string } {
  const groups = new Map<string, ReasoningChoice>();
  for (const choice of choices) {
    const key = modelReasoningEquivalence(choice);
    const canonical =
      choice.effective_effort &&
      choice.actions.some(action => action.type === "effort" && action.value === choice.effective_effort);
    if (!groups.has(key) || canonical) groups.set(key, choice);
  }
  const presets = [...groups.values()];
  const hasIntensity = presets.some(
    choice =>
      ["minimal", "low", "medium", "high", "xhigh", "max"].includes(reasoningEffort(choice) ?? "") ||
      choice.actions.some(action => action.type === "budget_tokens"),
  );
  const automaticChoices = presets.filter(isAutomaticReasoning);
  const autoChoice =
    automaticChoices.find(choice => reasoningEffort(choice) !== "on") ??
    (hasIntensity ? undefined : automaticChoices[0]);

  const autoOption: ReasoningRailChoice = {
    value: "auto",
    preset: autoChoice?.id ?? null,
    label: tr("common.auto"),
    accessibilityLabel: "reasoning-option-default",
  };
  const options: ReasoningRailChoice[] = [];
  let autoInserted = false;
  for (const choice of presets) {
    if (isAutomaticReasoning(choice)) {
      if (!autoInserted) {
        options.push(autoOption);
        autoInserted = true;
      }
    } else {
      options.push({
        value: modelReasoningEquivalence(choice),
        preset: choice.id,
        label: reasoningPresetLabel(choice),
        accessibilityLabel: `reasoning-option-${choice.id}`,
      });
    }
  }
  if (!autoInserted) {
    const firstEffort = options.length > 0 && options[0].value === "effort:off" ? 1 : 0;
    options.splice(firstEffort, 0, autoOption);
  }

  const selected = choices.find(choice => choice.id === selectedId);
  const selectedValue = selected
    ? isAutomaticReasoning(selected)
      ? "auto"
      : modelReasoningEquivalence(selected)
    : selectedId === null
      ? "auto"
      : "";
  const activeLabel = options.find(item => item.value === selectedValue)?.label ?? "";
  return { options, selectedValue, activeLabel };
}

/**
 * Sculptural Reasoning Intensity + Context Length secondary parameter panel.
 * Rendered as a tightly anchored hover submenu on desktop and inline bottom tray on mobile.
 */
function ModelConfigPanelContent(props: {
  modelId: string;
  compact: boolean;
  deviceId: string;
  groups: ModelPickerGroup[];
}) {
  const header = () => modelHeaderMeta(props.modelId, props.groups);
  const isCurrentModel = () => props.modelId === pickerTargetModelId();
  const choices = () => reasoningChoicesForModel(props.modelId, props.deviceId);
  const loadingReasoning = () => isReasoningLoadingForModel(props.modelId, props.deviceId);
  const saving = () => modelChangePending(pickerTargetSession());
  const effectiveReasoningId = () => {
    if (isCurrentModel()) return pickerTargetReasoningId();
    return defaultReasoningPresetFor(props.modelId, choices(), props.deviceId);
  };
  const reasoningView = computed(() => modelReasoningPresentation(choices(), effectiveReasoningId()));
  const currentContextTokens = () => pickerTargetContextLength(props.modelId);
  const customActive = () => isCustomContextLength(currentContextTokens());
  const contextOptions = CONTEXT_LENGTH_PRESETS.map(preset => ({
    value: String(preset.tokens),
    label: preset.label,
    accessibilityLabel: `context-option-${preset.tokens}`,
  }));

  const applyCustomContext = () => {
    const parsed = parseContextLengthInput(modelCustomContextText());
    if (parsed === null) {
      modelCustomContextError.set(tr("models.contextCustomInvalid"));
      return;
    }
    modelCustomContextError.set("");
    modelCustomContextOpen.set(false);
    selectContextForPickerTarget(props.modelId, parsed);
  };

  return (
    <View style={{ gap: space.md }}>
      {/* Minimal Typographic Header: model name + current/preview status */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space.sm,
          paddingBottom: space.sm,
          borderBottomWidth: 1,
          borderColor: palette().borderSubtle,
        }}
      >
        <Text
          style={{
            flex: 1,
            minWidth: 0,
            color: palette().text,
            fontSize: textSize(13),
            lineHeight: textLineHeight(13, 1.3),
            fontWeight: uiFontWeight("600"),
            numberOfLines: 1,
            textOverflow: "ellipsis",
          }}
        >
          {header().label}
        </Text>
        <If
          when={isCurrentModel()}
          else={
            <Text
              style={{
                flexShrink: 0,
                color: palette().textMuted,
                fontSize: textSize(11),
                lineHeight: textLineHeight(11, 1.3),
              }}
            >
              {tr("models.clickToSwitch")}
            </Text>
          }
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 0 }}>
            <View
              style={{
                width: 5,
                height: 5,
                borderRadius: radii.pill,
                backgroundColor: palette().accent,
              }}
            />
            <Text
              style={{
                color: palette().accent,
                fontSize: textSize(11),
                lineHeight: textLineHeight(11, 1.3),
                fontWeight: uiFontWeight("500"),
              }}
            >
              {tr("common.current")}
            </Text>
          </View>
        </If>
      </View>

      {/* Section 1: Reasoning Intensity */}
      <View style={{ gap: space.chip }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
          <Text
            style={{
              color: palette().textMuted,
              fontSize: textSize(12),
              lineHeight: textLineHeight(12, 1.3),
              fontWeight: uiFontWeight("500"),
            }}
          >
            {tr("sessions.reasoning")}
          </Text>
          <If when={!loadingReasoning() && choices().length > 0 && reasoningView().activeLabel ? reasoningView().activeLabel : ""}>
            {label => (
              <Text
                style={{
                  color: isCurrentModel() ? palette().accent : palette().textSecondary,
                  fontSize: textSize(11),
                  lineHeight: textLineHeight(11, 1.3),
                  fontWeight: uiFontWeight("500"),
                }}
              >
                {label()}
              </Text>
            )}
          </If>
        </View>

        <If when={loadingReasoning()}>
          <View
            style={{
              minHeight: props.compact ? 36 : 32,
              paddingHorizontal: space.md,
              borderRadius: radii.pill,
              backgroundColor: palette().segmentedTrackBg,
              justifyContent: "center",
            }}
          >
            <Text
              style={{
                color: palette().textMuted,
                fontSize: textSize(12),
                lineHeight: textLineHeight(12, 1.3),
              }}
            >
              {tr("models.loadingOptions")}
            </Text>
          </View>
        </If>

        <If when={!loadingReasoning() && choices().length === 0}>
          <View
            style={{
              minHeight: props.compact ? 36 : 32,
              paddingHorizontal: space.md,
              borderRadius: radii.pill,
              backgroundColor: palette().segmentedTrackBg,
              justifyContent: "center",
            }}
          >
            <Text
              style={{
                color: palette().textMuted,
                fontSize: textSize(12),
                lineHeight: textLineHeight(12, 1.3),
              }}
            >
              {tr("models.reasoningUnsupported")}
            </Text>
          </View>
        </If>

        <If when={!loadingReasoning() && choices().length > 0}>
          <ModelParamRail
            options={reasoningView().options}
            value={reasoningView().selectedValue}
            compact={props.compact}
            disabled={saving()}
            onSelect={value => {
              const target = reasoningView().options.find(item => item.value === value);
              if (target) void selectReasoningForPickerTarget(props.modelId, target.preset);
            }}
          />
        </If>

        <If when={modelReasoningError()}>
          {err => (
            <Text
              style={{
                color: palette().danger,
                fontSize: textSize(11),
                lineHeight: textLineHeight(11, 1.35),
              }}
            >
              {err()}
            </Text>
          )}
        </If>
      </View>

      {/* Section 2: Context Length (symmetrical 5-slot rail + zero-shift in-place custom morph) */}
      <View style={{ gap: space.chip }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
          <Text
            style={{
              color: palette().textMuted,
              fontSize: textSize(12),
              lineHeight: textLineHeight(12, 1.3),
              fontWeight: uiFontWeight("500"),
            }}
          >
            {tr("models.contextLength")}
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
            <Text
              style={{
                color: customActive() ? palette().accent : palette().textSecondary,
                fontSize: textSize(11),
                lineHeight: textLineHeight(11, 1.3),
                fontWeight: uiFontWeight("500"),
                fontVariant: ["tabular-nums"],
              }}
            >
              {formatContextLengthLabel(currentContextTokens())}
            </Text>
            <Text
              style={{
                color: tintedInk(palette().textMuted, 0.5),
                fontSize: textSize(11),
                lineHeight: textLineHeight(11, 1.3),
              }}
            >
              {"·"}
            </Text>
            <View
              role="button"
              disabled={saving()}
              accessibilityLabel="context-option-custom"
              accessibilityState={{ selected: modelCustomContextOpen() || customActive(), disabled: saving() }}
              onPress={() => {
                if (saving()) return;
                modelConfigPinnedId.set(props.modelId);
                const next = !modelCustomContextOpen();
                modelCustomContextOpen.set(next);
                modelCustomContextError.set("");
                if (next) {
                  modelCustomContextText.set(
                    customActive() ? formatContextLengthLabel(currentContextTokens()) : "",
                  );
                }
              }}
              style={{
                paddingHorizontal: space.chip,
                paddingVertical: 1,
                borderRadius: radii.pill,
                cursor: saving() ? "not-allowed" : "pointer",
                userSelect: "none",
                ...paintTransition(MOTION_DURATION.fast),
              }}
              hoverStyle={saving() ? undefined : { backgroundColor: listRowHoverBg() }}
              focusVisibleStyle={focusRingStyle(-1)}
            >
              <Text
                style={{
                  color: modelCustomContextOpen() || customActive() ? palette().accent : palette().textMuted,
                  fontSize: textSize(11),
                  lineHeight: textLineHeight(11, 1.3),
                  fontWeight: uiFontWeight("500"),
                }}
              >
                {modelCustomContextOpen() ? tr("models.contextPresets") : tr("models.contextCustom")}
              </Text>
            </View>
          </View>
        </View>

        <If
          when={modelCustomContextOpen()}
          else={
            <ModelParamRail
              options={contextOptions}
              value={customActive() ? "" : String(currentContextTokens())}
              compact={props.compact}
              disabled={saving()}
              tabular={true}
              onSelect={value => {
                const tokens = Number(value);
                if (!Number.isFinite(tokens) || tokens <= 0) return;
                modelCustomContextOpen.set(false);
                modelCustomContextError.set("");
                selectContextForPickerTarget(props.modelId, tokens);
              }}
            />
          }
        >
          <View style={{ gap: space.xs }}>
            <View
              style={{
                height: Math.max(props.compact ? 36 : 32, lineBoxHeight(textLineHeight(12, 1.3)) + space.hair),
                paddingLeft: space.md,
                paddingRight: 3,
                borderRadius: radii.pill,
                borderCurve: "continuous",
                borderWidth: 1,
                borderColor: palette().borderFocus,
                backgroundColor: palette().canvasSubtle,
                flexDirection: "row",
                alignItems: "center",
                gap: space.xs,
              }}
            >
              <Input
                value={modelCustomContextText()}
                autoFocus={true}
                placeholder={tr("models.contextCustomPlaceholder")}
                accessibilityLabel="context-custom-input"
                onChange={event => {
                  modelCustomContextText.set(event.value);
                  if (modelCustomContextError()) modelCustomContextError.set("");
                }}
                onSubmit={applyCustomContext}
                style={{
                  flex: 1,
                  minWidth: 0,
                  height: "100%",
                  color: palette().text,
                  placeholderColor: palette().textMuted,
                  caretColor: palette().accent,
                  fontFamily: inputFontSans(),
                  fontSize: textSize(12),
                  lineHeight: textLineHeight(12, 1.3),
                }}
              />
              <Button
                label={tr("models.apply")}
                variant="primary"
                size="xs"
                accessibilityLabel="context-custom-apply"
                onPress={applyCustomContext}
              />
            </View>
            <If when={modelCustomContextError()}>
              {err => (
                <Text
                  style={{
                    color: palette().danger,
                    fontSize: textSize(11),
                    lineHeight: textLineHeight(11, 1.35),
                  }}
                >
                  {err()}
                </Text>
              )}
            </If>
          </View>
        </If>
      </View>
    </View>
  );
}


const rejectingPermission = signal<string | null>(null);
const rejectFeedback = signal("");

/** A pending request as the prompt the attention atoms draw (the session's own store keeps it). */
function permissionAsPrompt(request: PermissionRequestView): FleetPrompt {
  return {
    deviceId: request.deviceId,
    workspaceId: activeWorkspaceId() ?? "",
    sessionId: request.sessionId,
    kind: "permission",
    promptId: request.requestId,
    revision: 0,
    title: request.action,
    payload: { action: request.action, resources: request.resources },
    payloadTruncated: false,
    answerable: true,
  };
}

/** Answers through `permissionStore`, which drops the request from its list. */
async function sendSessionPermission(prompt: FleetPrompt, answer: PromptAnswer): Promise<void> {
  if (answer.kind !== "permission") return;
  await answerPermission(prompt.promptId, answer.reply);
}

/**
 * The session's blocked prompts, above the composer: one `PromptAttention`
 * per request in a radius-12 hairline box (spec §3 AttentionItem, composer
 * placement). The reason field and "Allow all" stay for this session's own
 * requests.
 */
function PermissionCard(props: { requests: () => PermissionRequestView[] }) {
  const contentWidth = SessionColumnWidth();
  const motion = enterMotion("fadeInUp", MOTION_DURATION.fast);
  const items = props.requests;
  return (
    <View
      style={[
        { width: "100%", maxWidth: contentWidth(), alignSelf: "center", gap: space.sm },
        motion.style,
      ]}
    >
      <Each of={items()} key={request => `${request.deviceId}/${request.requestId}`}>
        {(request, idx) => (
          <PromptAttention
            prompt={permissionAsPrompt(request())}
            placement="composer"
            source={isAcpAgentType(request().agentId) ? agentLabel(request().agentId) : ""}
            device={sessionAttentionDevice(request().deviceId)}
            send={sendSessionPermission}
            testID={`session-prompt-${request().requestId}`}
            extraActions={
              <>
                <Button
                  label={tr("chat.permission.rejectWithReason")}
                  variant="ghost"
                  size="sm"
                  accessibilityLabel={`reject-with-reason-${request().requestId}`}
                  onPress={() => {
                    rejectFeedback.set("");
                    rejectingPermission.set(rejectingPermission() === request().requestId ? null : request().requestId);
                  }}
                />
                <If when={idx() === 0 && items().length > 1}>
                  <Button
                    label={tr("chat.permission.allowAll", { count: items().length })}
                    variant="ghost"
                    size="sm"
                    accessibilityLabel="allow-all-permissions"
                    loading={answeringPermission()?.reply === "batch-once"}
                    disabled={Boolean(answeringPermission())}
                    onPress={() => void answerPermissionBatch(request().requestId, "once")}
                  />
                </If>
              </>
            }
          >
            <If when={rejectingPermission() === request().requestId}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                <InputBox
                  value={rejectFeedback()}
                  placeholder={tr("chat.permission.reasonPlaceholder")}
                  size="sm"
                  autoFocus={true}
                  accessibilityLabel={`reject-reason-${request().requestId}`}
                  style={{ flex: 1, minWidth: 0 }}
                  onChange={value => rejectFeedback.set(value)}
                  onSubmit={() => {
                    const id = request().requestId;
                    const reason = rejectFeedback().trim();
                    rejectingPermission.set(null);
                    rejectFeedback.set("");
                    void answerPermission(id, "reject", reason || undefined);
                  }}
                />
                <Button
                  label={tr("chat.permission.sendReject")}
                  variant="secondary"
                  size="sm"
                  onPress={() => {
                    const id = request().requestId;
                    const reason = rejectFeedback().trim();
                    rejectingPermission.set(null);
                    rejectFeedback.set("");
                    void answerPermission(id, "reject", reason || undefined);
                  }}
                />
              </View>
            </If>
          </PromptAttention>
        )}
      </Each>
    </View>
  );
}

function SessionOfflineNotice(props: { deviceId: () => string; accessibilityLabel: string }) {
  return <FloatingNotice persistent accessibilityLabel={props.accessibilityLabel} tone="warning" message={offlineNoticeTextFor(props.deviceId())} />;
}

/** "{count} notes · Send to agent" above the composer while this session has review notes. */
function SessionReviewNotes(props: {
  sessionKey: () => string | null;
  padX: () => number;
  sendMessage: (text: string) => Promise<unknown>;
}) {
  const contentWidth = SessionColumnWidth();
  const notes = computed(() => reviewNotesFor(props.sessionKey()).filter(note => note.text.trim()));
  return (
    <If when={notes().length > 0}>
      <View style={{ paddingHorizontal: props.padX(), paddingTop: space.sm }}>
        <View style={{ width: "100%", maxWidth: contentWidth(), alignSelf: "center" }}>
          <ReviewNotesBar
            count={notes().length}
            sending={sendingReviewNotes()}
            onSend={() => {
              const key = props.sessionKey();
              if (key) void sendReviewNotes(key, text => props.sendMessage(text));
            }}
          />
        </View>
      </View>
    </If>
  );
}

function PermissionPrompts(props: { sessionId: () => string | null; deviceId?: () => string; padX: () => number }) {
  const items = () => permissionsForSession(props.sessionId(), props.deviceId?.());
  return (
    <If when={items().length > 0}>
      <View style={{ paddingHorizontal: props.padX(), paddingTop: space.sm }}>
        <PermissionCard requests={items} />
      </View>
    </If>
  );
}

function QuestionPrompts(props: { items: () => QuestionPrompt[]; device: () => AttentionDevice | null; padX: () => number }) {
  const contentWidth = SessionColumnWidth();
  return (
    <If when={props.items().length > 0}>
      <View style={{ paddingHorizontal: props.padX(), paddingTop: space.chip }}>
        <View style={{ width: "100%", maxWidth: contentWidth(), alignSelf: "center", gap: space.sm }}>
          <Each of={props.items()} key={prompt => JSON.stringify([questionPromptKey(prompt), prompt.seenAt])}>
            {prompt => <SessionQuestionCard prompt={prompt} device={props.device} />}
          </Each>
        </View>
      </View>
    </If>
  );
}

function SessionQuestionCard(props: { prompt: () => QuestionPrompt; device: () => AttentionDevice | null }) {
  const prompt = props.prompt;
  const nowMs = signal(Date.now());
  let expiredTriggered = false;

  effect(() => {
    const deadline = prompt().localDeadlineMs;
    if (!deadline || prompt().interactionStarted) return;
    nowMs.set(Date.now());
    const timer = setInterval(() => {
      const current = Date.now();
      nowMs.set(current);
      if (current >= deadline && !expiredTriggered) {
        expiredTriggered = true;
        const source = prompt();
        void loadQuestionMailbox(source.sessionId, source.deviceId);
      }
    }, 1000);
    cleanup(() => clearInterval(timer));
  });

  const remaining = computed(() => {
    const source = prompt();
    if (!source.localDeadlineMs || source.interactionStarted) return null;
    return Math.max(0, Math.ceil((source.localDeadlineMs - nowMs()) / 1000));
  });
  const urgent = () => remaining() !== null && remaining()! <= 30;
  const countdown = () => {
    const seconds = remaining() ?? 0;
    return `${formatCount(Math.floor(seconds / 60))}:${formatCount(seconds % 60).padStart(2, "0")}`;
  };

  return (
    <AskUser id={prompt().toolId} questions={prompt().questions} draft={prompt().draft}
      busy={prompt().submitting} submitting={prompt().submitting}
      error={prompt().error ? localizeHostError(prompt().error) : undefined}
      onChange={update => updateQuestionDraft(prompt(), update)}
      onSubmit={() => void submitQuestion(prompt())}
      leading={
        <If when={props.device()}>
          {device => <DeviceBadge name={device().name} kind={device().kind} exception={device().exception}
            onPress={compactLayout() ? undefined : device().onPress} />}
        </If>
      }
      trailing={
        <If when={remaining() !== null} else={
          <If when={prompt().unboundedWait && !prompt().interactionStarted}>
            <Text style={{ ...textStyle("caption"), flexShrink: 1, numberOfLines: 1 }}>
              {tr("chat.question.unlimitedWait")}
            </Text>
          </If>
        }>
          <Button label={countdown()} leadingIcon="clock" size="xs" variant="ghost"
            testID={`question-countdown-${prompt().toolId}`}
            tooltip={tr("sessions.questionAutoProceed", { remaining: countdown() })}
            accessibilityLabel={tr("sessions.pauseQuestionCountdown")}
            disabled={prompt().submitting}
            style={{ paddingHorizontal: space.xs, minHeight: compactLayout() ? layout.touchTarget : undefined,
              backgroundColor: urgent() ? palette().warningSoft : undefined }}
            onPress={() => pauseQuestionCountdown(prompt())} />
        </If>
      }
    />
  );
}

async function runQuickAction(id: string, target = focusedPaneRuntime()): Promise<void> {
  if (!target || !target.model.ownSessionId() || target.model.running()) return;
  const action = quickActions().find(entry => entry.id === id);
  if (!action) return;
  closePickers();
  target.jumpToEnd(false);
  await target.model.sendMessage(action.prompt, undefined, undefined, target);
}

function queuedStatusLabel(status: string): string {
  if (status === "steering_pending") return tr("sessions.steeringStatus");
  if (status === "blocked") return tr("sessions.queuedBlocked");
  return status;
}

/** A host without the queue: said while a turn runs on this pane's session. */
function SessionQueueHostNotice(props: { model: SessionPaneModel }) {
  const queuedCount = computed(() => {
    const sid = props.model.ownSessionId();
    if (!sid) return 0;
    const bubbles = steeringBubblesFor(props.model.ownSessionKey());
    return queueForSession(sid, props.model.deviceId()).filter(
      item => !bubbles.some(bubble => bubble.turnId === item.id),
    ).length;
  });
  const reason = () => queueFallbackReasonFor(props.model.ownSessionId(), props.model.deviceId());
  return (
    <If when={queuedCount() === 0 && Boolean(props.model.runningTurnId()) && reason().length > 0}>
      <FloatingNotice accessibilityLabel={props.model.ids.queueHostNoticeLabel} message={localizeHostError(reason())} />
    </If>
  );
}

/** Unified per-pane message queue tray shared identically across every session pane. */
function SessionQueuedPanel(props: { model: SessionPaneModel; runtime: SessionPaneRuntime }) {
  const { model, runtime } = props;
  const target = (): QueueSessionTarget => ({
    sessionId: model.ownSessionId(),
    deviceId: model.deviceId(),
    activeTurnId: model.runningTurnId(),
  });
  const queuedItems = computed(() => {
    const sid = model.ownSessionId();
    if (!sid) return [];
    const bubbles = steeringBubblesFor(model.ownSessionKey());
    return queueForSession(sid, model.deviceId()).filter(
      item => !bubbles.some(bubble => bubble.turnId === item.id),
    );
  });
  const canReorder = (source: "host" | "local"): boolean =>
    source === "local" || hostQueueReorderSupportedFor(model.ownSessionId(), model.deviceId()) === true;
  const fallbackReason = () => queueFallbackReasonFor(model.ownSessionId(), model.deviceId());
  const notice = () => queueNoticeFor(model.ownSessionId(), model.deviceId());

  return (
    <If when={queuedItems().length > 0}>
      {() => {
        const enter = isHeadlessMotionSync() ? null : liveBlockEnterMotion({ travel: 4, duration: 170 });
        return (
          <ChatComposerQueue
            integrated
            label={model.ids.queuedPanelLabel}
            toggleLabel={model.ids.queuedToggleLabel}
            title={tr("sessions.queuedSummary", { count: formatCount(queuedItems().length) })}
            count={formatCount(queuedItems().length)}
            controlHeight={compactLayout() ? layout.touchTarget : 28}
            leading={<Icon name="clock" size={14} color={palette().textMuted} testID={model.ids.queuedLeadingIconTestID} />}
            actions={
              <If when={queuedItems().length > 1}>
                <View
                  role="button"
                  accessibilityLabel={model.ids.queuedClearLabel}
                  onPress={() => {
                    model.onFocusPane();
                    void clearQueuedForSession(target());
                  }}
                  style={{
                    paddingHorizontal: space.sm,
                    paddingVertical: space.xs,
                    borderRadius: radii.pill,
                    cursor: "pointer",
                    userSelect: "none",
                    ...paintTransition(MOTION_DURATION.fast),
                  }}
                  hoverStyle={{ backgroundColor: palette().surfaceSubtle }}
                  activeStyle={tactileActiveStyle(0.95)}
                  focusVisibleStyle={focusRingStyle(-1)}
                >
                  <Text
                    style={{
                      color: palette().textMuted,
                      fontSize: textSize(11),
                      lineHeight: textLineHeight(11, 1.3),
                      fontWeight: uiFontWeight("500"),
                    }}
                  >
                    {tr("sessions.queuedClearAll")}
                  </Text>
                </View>
              </If>
            }
            open={!runtime.queueCollapsed()}
            onOpenChange={open => runtime.queueCollapsed.set(!open)}
            style={enter?.style}
          >
            <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel style={{ maxHeight: 168, minHeight: 0 }} scrollbar={true}>
              <View style={{ gap: space.hair }}>
                <Each of={queuedItems()} key={item => item.id}>
                  {(item, index) => (
                    <ChatComposerQueueItem
                      integrated
                      leading={
                        <View
                          testID={`${model.ids.queuedItemIndexPrefix}${index() + 1}`}
                          style={{
                            minWidth: space.lg,
                            minHeight: space.lg,
                            borderRadius: radii.xs,
                            backgroundColor: palette().surfaceSubtle,
                            alignItems: "center",
                            justifyContent: "center",
                            flexShrink: 0,
                          }}
                        >
                          <Text
                            style={{
                              color: palette().textMuted,
                              fontSize: textSize(10.5),
                              lineHeight: textLineHeight(10.5, 1.2),
                              fontWeight: uiFontWeight("600"),
                              fontVariant: ["tabular-nums"],
                              textAlign: "center",
                            }}
                          >
                            {String(index() + 1)}
                          </Text>
                        </View>
                      }
                      message={<PromptReferenceText
                        labelPrefix={model.ids.queuedReferencePrefix}
                        text={composerReferenceDisplayText(item().referenceDraft, item().content) || formatPlural(
                          item().attachments?.length ?? item().attachmentCount ?? 1,
                          "format.imageOne",
                          "format.imageOther",
                        )}
                        style={{
                          minWidth: 0,
                          color: item().content ? palette().text : palette().textMuted,
                          fontSize: textSize(12),
                          lineHeight: textLineHeight(12, 1.4),
                          numberOfLines: 2,
                          textOverflow: "ellipsis",
                        }}
                      />}
                      actions={<View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          flexShrink: 0,
                          gap: space.hair,
                        }}
                      >
                        <If when={(item().attachments?.length ?? item().attachmentCount ?? 0) > 0}>
                          <View
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              gap: 3,
                              paddingHorizontal: space.chip,
                              paddingVertical: 2,
                              borderRadius: radii.sm,
                              backgroundColor: palette().surfaceSubtle,
                            }}
                          >
                            <Icon name="image" size={11} color={palette().textMuted} />
                            <Text
                              style={{
                                color: palette().textMuted,
                                fontSize: textSize(11),
                                lineHeight: textLineHeight(11, 1.2),
                                fontVariant: ["tabular-nums"],
                              }}
                            >
                              {String(item().attachments?.length ?? item().attachmentCount ?? 0)}
                            </Text>
                          </View>
                        </If>
                        <If when={item().status !== "queued"}>
                          <Badge label={queuedStatusLabel(item().status)} tone="warning" />
                        </If>
                        <If when={canReorder(item().source) && queuedItems().length > 1}>
                          <IconButton
                            icon="chevron-up"
                            size="xs"
                            variant="annotation"
                            disabled={index() === 0}
                            tooltip={tr("common.up")}
                            accessibilityLabel={tr("common.up")}
                            onPress={() => {
                              model.onFocusPane();
                              void moveQueued(item().id, -1, target());
                            }}
                          />
                          <IconButton
                            icon="chevron-down"
                            size="xs"
                            variant="annotation"
                            disabled={index() === queuedItems().length - 1}
                            tooltip={tr("common.down")}
                            accessibilityLabel={tr("common.down")}
                            onPress={() => {
                              model.onFocusPane();
                              void moveQueued(item().id, 1, target());
                            }}
                          />
                        </If>
                        <IconButton
                          icon="arrow-up"
                          size="xs"
                          variant="annotation"
                          disabled={item().status === "steering_pending"}
                          tooltip={tr("sessions.sendNow")}
                          accessibilityLabel={tr("sessions.sendNow")}
                          onPress={() => {
                            model.onFocusPane();
                            void sendQueuedNow(item().id, target());
                          }}
                        />
                        <IconButton
                          icon="edit"
                          size="xs"
                          variant="annotation"
                          tooltip={tr("common.edit")}
                          accessibilityLabel={tr("common.edit")}
                          onPress={() => {
                            model.onFocusPane();
                            model.stageQueuedEdit?.(item(), runtime);
                          }}
                        />
                        <IconButton
                          icon="trash"
                          size="xs"
                          variant="annotation"
                          tone="danger"
                          tooltip={tr("common.delete")}
                          accessibilityLabel={tr("common.delete")}
                          onPress={() => {
                            model.onFocusPane();
                            void removeQueued(item().id, target());
                          }}
                        />
                      </View>}
                    >
                      <If when={item().reason.length > 0}>
                        <Text style={{
                          color: palette().warning,
                          fontSize: textSize(12),
                          lineHeight: textLineHeight(12, 1.35),
                        }}>
                          {tr("sessions.queuedWaiting", { reason: localizeHostError(item().reason) })}
                        </Text>
                      </If>
                    </ChatComposerQueueItem>
                  )}
                </Each>
                <If when={fallbackReason().length > 0}>
                  <View
                    style={{
                      paddingHorizontal: space.sm,
                      paddingVertical: space.xs,
                    }}
                  >
                    <Text
                      style={{
                        color: palette().textMuted,
                        fontSize: textSize(12),
                        lineHeight: textLineHeight(12, 1.35),
                      }}
                    >
                      {localizeHostError(fallbackReason())}
                    </Text>
                  </View>
                </If>
                <If when={notice().length > 0}>
                  <FloatingNotice tone="info" message={localizeHostError(notice())} />
                </If>
              </View>
            </Scroll>
          </ChatComposerQueue>
        );
      }}
    </If>
  );
}

/**
 * Global search publishes the turn a message hit belongs to; once that session
 * is open in any mounted pane and the turn is rendered, scroll it into view.
 */
function followSearchRevealRequests(): void {
  let revealTimer: ReturnType<typeof setTimeout> | null = null;
  cleanup(() => {
    if (revealTimer) {
      clearTimeout(revealTimer);
      revealTimer = null;
    }
  });
  effect(() => {
    const request = searchRevealTurn();
    if (!request) return;
    let targetRuntime: SessionPaneRuntime | undefined;
    for (const rt of paneRuntimes.values()) {
      if (
        rt.model.ownSessionId() === request.sessionId &&
        rt.model.turns().some(turn => turnKeyOf(turn) === request.turnId)
      ) {
        targetRuntime = rt;
        break;
      }
    }
    if (!targetRuntime) return;
    const runtime = targetRuntime;
    if (revealTimer) clearTimeout(revealTimer);
    revealTimer = setTimeout(() => {
      revealTimer = null;
      if (runtime.revealTurnId(request.turnId)) {
        searchRevealTurn.set(null);
      }
    }, 0);
  });
}

// ── Unified Session Pane Architecture (Browser-Tab Model) ───────────────────

interface PaneTranscriptProjection {
  blocks: () => TranscriptBlockProjection;
  visibleTurnRows: () => TurnRow[];
  railTurnRows: () => TurnRow[];
  padX: (compact?: boolean) => number;
  liveDisplayBlocks: () => LiveDisplayBlock[];
  awaitingResponse: () => boolean;
  liveUserPrompt: () => ResolvedLiveUserPrompt;
  showWelcome: () => boolean;
  isEmpty: () => boolean;
  liveRoundCount: () => number;
  liveStepCount: () => number;
  steeredCount: () => number;
  matchingLiveTurnId: () => string;
}

interface RegularSessionSlot {
  id: "primary" | "secondary";
  paneIndex: 0 | 1;
  ids: SessionPaneIds;
  sessionId: () => string | null;
  sessionKey: () => string | null;
  deviceId: () => string;
  workspaceId: () => string | null;
  workspace: () => WorkspaceRecord | null;
  workspaceRoot: () => string;
  workspaceFallbackName: () => string;
  sessionSummary: () => SessionSummary | null;
  turns: () => ReadonlyArray<TranscriptTurnView>;
  turnsLoading: () => boolean;
  hasEarlier: () => boolean;
  loadingEarlier: () => boolean;
  canLoadEarlierNow: (options?: { force?: boolean }) => boolean;
  loadEarlier: (options?: { force?: boolean }) => Promise<void>;
  loadTurns: (sessionId: string, options?: { silent?: boolean }) => Promise<unknown>;
  registerAutoBackfillGuard: (guard: (() => boolean) | null) => void;
  resumeAutoBackfill: (options?: { onlyIfPaused?: boolean }) => void;
  liveTurn: () => LiveTurnState | null;
  pendingTurnState: () => PendingTurnState | null;
  runningTurnId: () => string | null;
  turnError: Signal<string>;
  sendNotice: Signal<string>;
  transcriptNotice: () => string;
  draftStore: typeof primaryComposerDraft;
  draft: Signal<string>;
  images: () => ImageAttachment[];
  files: () => FileAttachment[];
  references: () => readonly SessionReferenceCandidate[];
  removeImage: (id: string) => void;
  removeFile: (id: string) => void;
  removeReference: (key: string) => void;
  attachmentNotice?: () => string;
  externalHistory: typeof primaryExternalHistory;
  mentionOwner?: MentionOwner;
  sendTurn: (text: string, sendDuringTurn?: "immediate" | "queue", options?: SendTurnOptions) => Promise<"started" | "queued" | "steered" | "failed" | null>;
  stopTurn: () => Promise<void>;
  selectSession: (id: string, deviceId?: string, workspaceId?: string | null) => void;
  allowPhoneHeader: boolean;
  enableMiniAppClaim: boolean;
  emptyPickerWhenNoSession: boolean;
  syncPrimaryAcpOptions: boolean;
}

interface SessionPaneModel {
  id: SessionPaneId;
  paneIndex: 0 | 1;
  composerPane: 0 | 1 | "btw";
  isBtw: boolean;
  ephemeral: boolean;
  livePane: LivePane;
  ids: SessionPaneIds;
  ownSessionId: () => string | null;
  ownSessionKey: () => string | null;
  contextSessionId: () => string | null;
  contextSessionKey: () => string | null;
  deviceId: () => string;
  workspaceId: () => string | null;
  workspace: () => WorkspaceRecord | null;
  workspaceRoot: () => string;
  workspaceLabel: () => string;
  deviceLabel: () => AttentionDevice | null;
  sessionSummary: () => SessionSummary | null;
  title: () => string;
  subtitle?: () => string;
  leadingIcon?: IconName;
  origin: () => SessionOrigin | null;
  importedSource: () => string;
  hasSession: () => boolean;
  allowPhoneHeader: boolean;
  enableMiniAppClaim: boolean;
  stageKey: () => string;
  turns: () => ReadonlyArray<TranscriptTurnView>;
  turnsLoading: () => boolean;
  hasEarlier: () => boolean;
  loadingEarlier: () => boolean;
  canLoadEarlierNow: (options?: { force?: boolean }) => boolean;
  loadEarlier: (options?: { force?: boolean }) => Promise<void>;
  reloadTurns: (sessionId: string) => void;
  registerAutoBackfillGuard: (guard: (() => boolean) | null) => void;
  resumeAutoBackfill: (options?: { onlyIfPaused?: boolean }) => void;
  liveTurn: () => LiveTurnState | null;
  pendingTurnState: () => PendingTurnState | null;
  runningTurnId: () => string | null;
  running: () => boolean;
  getTurnError: () => string;
  setTurnError: (message: string) => void;
  clearTurnError: () => void;
  sendNotice: () => string;
  clearSendNotice: () => void;
  transcriptNotice: () => string;
  createProjection: () => PaneTranscriptProjection;
  emptyView: (loading: () => boolean, isPrimarySlot: boolean) => JSX.Element;
  showEmptyPicker: () => boolean;
  canSearch: () => boolean;
  draft: Signal<string>;
  images: () => ImageAttachment[];
  files: () => FileAttachment[];
  references: () => readonly SessionReferenceCandidate[];
  removeImage: (id: string) => void;
  removeFile: (id: string) => void;
  removeReference: (key: string) => void;
  attachmentNotice?: () => string;
  handoff?: typeof primaryComposerDraft.acpHandoff;
  externalHistory?: typeof primaryExternalHistory;
  mentionOwner?: MentionOwner;
  handlePaste: (event: ComposerPaste, insertText: (text: string) => void, runtime: SessionPaneRuntime) => Promise<void>;
  handleFileDrop: (event: ComposerDropEvent, runtime: SessionPaneRuntime) => void;
  pickFiles: (runtime: SessionPaneRuntime) => void;
  pickImages: () => void;
  canSend: () => boolean;
  composerDisabled: () => boolean;
  composerPlaceholder: (projection: PaneTranscriptProjection) => string;
  promptSuggestion: () => string;
  acceptPromptSuggestion: (runtime: SessionPaneRuntime) => boolean;
  agentHidden: () => boolean;
  agentLocked: () => boolean;
  supportsQueue: boolean;
  supportsGoal: boolean;
  supportsReviews: boolean;
  supportsAcpResumeBanner: boolean;
  supportsWhiteboard: boolean;
  supportsQuickActions: boolean;
  autoFocusComposer?: boolean;
  sendMessage: (
    text: string,
    policy?: "immediate" | "queue",
    externalCommand?: ExternalCommandSubmission,
    runtime?: SessionPaneRuntime,
  ) => Promise<void>;
  stopTurn: () => Promise<void>;
  stageQueuedEdit?: (entry: ReturnType<typeof queueForSession>[number], runtime: SessionPaneRuntime) => void;
  onFocusPane: () => void;
  selectSession: (id: string, deviceId?: string, workspaceId?: string | null) => void;
  onOpenPermissionPicker: (anchor: ViewRef | null) => void;
  mountEffects: (runtime: SessionPaneRuntime) => void;
  buildHeaderActions?: (runtime: SessionPaneRuntime) => JSX.Element | null;
  buildBanners: (runtime: SessionPaneRuntime, compact: boolean) => JSX.Element | null;
  buildThreadMenuItems: (
    runtime: SessionPaneRuntime,
    copyTimerRef: { current: ReturnType<typeof setTimeout> | null },
  ) => DropdownMenuItem[];
  buildNewSessionPlusItem?: (fromPlus: (fn: () => void) => () => void) => DropdownMenuItem | null;
}

function createRegularTranscriptProjection(slot: RegularSessionSlot): PaneTranscriptProjection {
  const isSecondary = slot.paneIndex === 1;
  const cardPrefix = isSecondary ? "sec-" : "";
  const imageIdPrefix = isSecondary ? "sec-pending-img" : "pending-img";
  const nextImageIdPrefix = isSecondary ? "sec-pending-next-img" : "pending-next-img";

  const permissions = computed(() => permissionsForSession(slot.sessionId(), slot.deviceId()));
  const questions = computed(() => questionsForSession(slot.sessionId(), slot.deviceId()));
  const liveRounds = computed<LiveModelRound[]>(() => slot.liveTurn()?.rounds ?? []);
  const liveDisplayBlocks = computed<LiveDisplayBlock[]>(() => buildLiveDisplayBlocks(liveRounds(), slot.paneIndex));

  const matchingLiveTurnId = computed<string>(() => {
    const live = slot.liveTurn();
    return live?.turnId && live.sessionId === slot.sessionId() && (live.deviceId ?? "") === slot.deviceId()
      ? live.turnId
      : "";
  });

  const liveUserPrompt = computed<ResolvedLiveUserPrompt>(() => {
    const pending = slot.pendingTurnState();
    const sid = slot.sessionId();
    const openKey = slot.sessionKey();
    const pendingMatches = Boolean(
      pending &&
        (!sid || !pending.sessionId || pending.sessionId === sid) &&
        (!pending.sessionKey || !openKey || pending.sessionKey === openKey),
    );
    const live = slot.liveTurn();
    const liveMatches = Boolean(matchingLiveTurnId());
    return resolveLiveUserPrompt({
      pending,
      pendingMatches,
      live,
      liveMatches,
      persistedTurns: slot.turns(),
      imageIdPrefix,
    });
  });

  const waitingPlacement = computed<"none" | "trailing-group" | "indicator">(() => {
    if (slot.turnError()) return "none";
    if (permissions().length > 0 || questions().length > 0) return "none";
    const live = slot.liveTurn();
    if (live?.settling) return "none";
    const prompt = liveUserPrompt();
    const hasPending = Boolean(prompt.text || prompt.images.length > 0 || prompt.referenceDraft?.references.length);
    const hasRunning = Boolean(slot.runningTurnId());
    if (!hasPending && !hasRunning) return "none";
    return liveWaitingPlacement(true, liveDisplayBlocks(), liveRounds(), slot.paneIndex);
  });

  const awaitingResponse = computed<boolean>(() => waitingPlacement() === "indicator");
  const trailingGroupAwaitingNext = computed<boolean>(() => waitingPlacement() === "trailing-group");
  const waitingStartedAt = computed<number | undefined>(() => {
    const sid = slot.sessionId();
    return liveUserPrompt().createdAt ?? (sid ? turnStartedAt(sid) : undefined);
  });
  const reserveFooterSpace = computed<boolean>(() =>
    shouldReserveLiveFooterSpace(Boolean(slot.liveTurn()?.settling), liveDisplayBlocks()),
  );

  // Per-pane stable TurnRow cache so settled turns never re-render when reloads
  // arrive, and "Load earlier" keeps visible rows anchored in place.
  let turnRowCache = new Map<string, { row: TurnRow; signature: string }>();
  let turnRowSession: string | null = null;

  const stableTurnRows = computed<TurnRow[]>(() => {
    const turns = slot.turns();
    const sessionKeyId = slot.sessionKey() ?? slot.sessionId();
    if (sessionKeyId !== turnRowSession) {
      turnRowSession = sessionKeyId;
      turnRowCache = new Map();
    }
    const next = new Map<string, { row: TurnRow; signature: string }>();
    const rows = turns.map((turn, index) => {
      const id = turnKeyOf(turn);
      const key =
        id && !next.has(`${sessionKeyId}|turn:${id}`)
          ? `${sessionKeyId}|turn:${id}`
          : `${sessionKeyId}|index:${index}`;
      const previous = turnRowCache.get(key);
      if (previous && previous.row.turn === turn) {
        next.set(key, previous);
        return previous.row;
      }
      const signature = turnSignature(turn);
      const row = previous && previous.signature === signature ? previous.row : { key, turn, sessionKey: sessionKeyId };
      next.set(key, { row, signature });
      return row;
    });
    turnRowCache = next;
    return rows;
  });

  const visibleTurnRows = computed<TurnRow[]>(() => {
    const rows = stableTurnRows();
    const liveId = matchingLiveTurnId();
    if (!liveId) return rows;
    return rows.filter(row => turnKeyOf(row.turn) !== liveId);
  });

  const blocks = computed<TranscriptBlockProjection>(() => {
    const live = slot.liveTurn();
    const liveId = matchingLiveTurnId();
    const liveMatches = Boolean(liveId);
    const pending = slot.pendingTurnState();
    const sid = slot.sessionId();
    const openKey = slot.sessionKey();
    const pendingMatches = Boolean(
      pending &&
        (!sid || !pending.sessionId || pending.sessionId === sid) &&
        (!pending.sessionKey || !openKey || pending.sessionKey === openKey),
    );
    const pendingIsDistinctNextTurn = Boolean(
      liveMatches && pendingMatches && liveId && pending?.turnId && pending.turnId !== liveId,
    );
    const activeUserPrompt = pendingIsDistinctNextTurn
      ? resolveLiveUserPrompt({
          pending: null,
          pendingMatches: false,
          live,
          liveMatches: true,
          persistedTurns: slot.turns(),
          imageIdPrefix,
        })
      : liveUserPrompt();
    const trailingPendingTurn = pendingIsDistinctNextTurn && pending
      ? {
          turnId: pending.turnId ?? "",
          userPrompt: resolveLiveUserPrompt({
            pending,
            pendingMatches: true,
            live: null,
            liveMatches: false,
            persistedTurns: slot.turns(),
            imageIdPrefix: nextImageIdPrefix,
          }),
          awaitingResponse: !slot.turnError(),
          waitingStartedAt: () => pending.createdAt,
        }
      : undefined;
    return buildTranscriptBlockProjection(visibleTurnRows(), isSecondary, liveStreamedTurnIds, {
      pane: slot.paneIndex,
      sessionKeyId: openKey ?? sid,
      liveTurnId: liveId,
      pendingTurnId: pendingIsDistinctNextTurn ? "" : pendingMatches ? pending?.turnId ?? "" : "",
      userPrompt: activeUserPrompt,
      ...(trailingPendingTurn ? { trailingPendingTurn } : {}),
      steeringBubbles: steeringBubblesFor(openKey),
      steeredMessages: liveMatches ? live?.steeredMessages : undefined,
      liveDisplayBlocks: liveDisplayBlocks(),
      awaitingResponse: awaitingResponse(),
      trailingGroupAwaitingNext: trailingGroupAwaitingNext(),
      waitingStartedAt,
      reserveFooterSpace: reserveFooterSpace(),
      cardPrefix,
    });
  });

  const railTurnRows = computed<TurnRow[]>(() => blocks().railTurnRows);
  const padX = () => paneColumnPadX(railTurnRows().length >= 2);

  const showWelcome = computed(
    () =>
      (slot.paneIndex === 0 || Boolean(slot.sessionId())) &&
      slot.turns().length === 0 &&
      !slot.transcriptNotice() &&
      !slot.pendingTurnState() &&
      !slot.runningTurnId() &&
      !(slot.paneIndex === 0 ? hasLiveContent() : Boolean(slot.liveTurn())),
  );
  const isEmpty = computed(() => showWelcome() && !slot.turnsLoading());

  return {
    blocks,
    visibleTurnRows,
    railTurnRows,
    padX,
    liveDisplayBlocks,
    awaitingResponse,
    liveUserPrompt,
    showWelcome,
    isEmpty,
    liveRoundCount: () => (matchingLiveTurnId() ? liveRounds().length : 0),
    liveStepCount: () =>
      matchingLiveTurnId()
        ? liveRounds().reduce((sum, round) => sum + round.tools.length + (round.thinking ? 1 : 0), 0)
        : 0,
    steeredCount: () => (matchingLiveTurnId() ? slot.liveTurn()?.steeredMessages?.length ?? 0 : 0),
    matchingLiveTurnId,
  };
}

function createRegularSessionPaneModel(slot: RegularSessionSlot): SessionPaneModel {
  const deviceLabel = computed(() => sessionAttentionDevice(slot.deviceId()));
  const workspaceLabel = () =>
    sessionWorkspaceNameFor(slot.sessionId(), slot.deviceId(), slot.workspace(), slot.workspaceFallbackName());
  const origin = computed(() => sessionOriginFor(slot.sessionId(), slot.deviceId()));
  const importedSource = computed(() => sessionImportedSourceFor(slot.sessionId(), slot.deviceId(), slot.sessionSummary()));

  const title = () => {
    const summary = slot.sessionSummary();
    if (summary) return sessionTitle(summary);
    const id = slot.sessionId();
    if (id) {
      const row = fleetSessionRow(slot.deviceId(), id);
      if (row?.title) return row.title;
      return id;
    }
    return slot.paneIndex === 1
      ? secondarySessionTitle()
      : slot.workspace()?.name || tr("sessions.newConversation");
  };

  const running = () => Boolean(slot.runningTurnId() || runningTurns()[slot.sessionKey() ?? ""]);
  const offline = () => deviceOfflineInfo(slot.deviceId()) !== null;
  const followed = () => slot.externalHistory.history()?.kind === "source";
  const creating = () => Boolean(slot.sessionKey() && slot.externalHistory.creating() === slot.sessionKey());
  const composerDisabled = () => !slot.sessionId() || offline() || creating();

  const promptSuggestion = computed<string>(() => {
    const sid = slot.sessionId();
    if (
      !sid ||
      followed() ||
      composerDisabled() ||
      slot.runningTurnId() ||
      slot.pendingTurnState() ||
      slot.draft().length > 0 ||
      slot.images().length > 0
    ) {
      return "";
    }
    const entry = promptSuggestionForSession(sid, slot.deviceId());
    if (!entry) return "";
    const turns = slot.turns();
    const latestTurn = turns[turns.length - 1];
    if (!latestTurn || latestTurn.turnId !== entry.sourceTurnId || !isCompletedTurnStatus(latestTurn.status)) {
      return "";
    }
    return entry.suggestion;
  });

  const acceptPromptSuggestion = (runtime: SessionPaneRuntime): boolean => {
    const suggestion = promptSuggestion();
    if (!suggestion) return false;
    slot.draft.set(suggestion);
    queueMicrotask(() => {
      runtime.inputRef()?.focus();
      runtime.inputRef()?.setSelection(suggestion.length, suggestion.length);
    });
    return true;
  };

  const attachmentTarget = (runtime: SessionPaneRuntime, draftTarget = slot.draftStore.capture()): ComposerAttachmentTarget => {
    const deviceId = slot.deviceId() || deviceContext();
    const workspace = slot.workspace();
    return {
      workspaceId: slot.workspaceId() ?? undefined,
      workspaceRoot: slot.workspaceRoot(),
      deviceId,
      isRemote: isRemoteWorkspace(workspace),
      allowLocalPath: isLocalAttachmentPathAllowed(slot.paneIndex === 1 ? { deviceId, workspace } : undefined),
      connection: draftTarget.connection,
      ...(slot.paneIndex === 1 ? { idPrefix: "sec-" } : {}),
      isVisible: draftTarget.isVisible,
      onAddImage: item => attachImageToDraft(draftTarget, item),
      onAddFile: item => attachFileToDraft(draftTarget, item),
      onInsertText: text => {
        if (draftTarget.isVisible()) {
          insertDroppedText(runtime.inputRef(), slot.draft, slot.draft.set, text);
        } else {
          draftTarget.update(draft => ({ ...draft, text: appendDroppedText(draft.text, text) }));
        }
      },
      onNotice: (message, tone = "error") => {
        if (!draftTarget.isVisible()) return;
        if (tone === "error" && slot.paneIndex === 0) attachmentNotice.set(message);
        pushToast(localizeHostError(message), tone);
      },
      onFocus: () => {
        if (draftTarget.isVisible()) runtime.focusInput();
      },
    };
  };

  const onFocusPane = () => {
    if (anyRightSplitOpen()) focusPane(slot.paneIndex);
  };

  const agentHidden = computed(() => {
    const wsId = slot.workspaceId();
    const cat = slot.paneIndex === 1 && wsId
      ? agentCatalogForTarget({ workspaceId: wsId, sessionId: slot.sessionId(), deviceId: slot.deviceId() })
      : null;
    if (slot.paneIndex === 0) return agentPickerHidden();
    return isAssistantSessionContext({
      workspace: slot.workspace(),
      sessionId: slot.sessionId(),
      deviceId: slot.deviceId(),
      ...(cat ? { catalogEntries: cat.choices, catalogAnswered: cat.answered } : {}),
    });
  });

  const agentLocked = computed(() =>
    isSessionAgentLocked({
      sessionId: slot.sessionId(),
      deviceId: slot.deviceId(),
      workspaceId: slot.workspaceId(),
      hasPendingOrRunning: Boolean(slot.pendingTurnState() || slot.runningTurnId()),
      turnsCount: slot.turns().length,
      messageCount: slot.sessionSummary()?.messageCount,
      isPrimary: slot.paneIndex === 0,
    }),
  );

  const actionTarget = (): SessionActionTarget | null => {
    const id = slot.sessionId();
    if (!id) return null;
    const summary = slot.sessionSummary();
    const dev = slot.deviceId();
    const row = fleetSessionRow(dev, id);
    return {
      sessionId: id,
      deviceId: dev,
      workspaceId: slot.workspaceId() ?? summary?.workspaceId ?? row?.workspaceId ?? "",
      title: summary ? sessionTitle(summary) : row?.title || id,
      archived: summary ? isArchived(summary) : Boolean(row && isArchived(row)),
      followsSource: followed(),
    };
  };

  const resolvedWorkspaceId = () =>
    (fleetActive() && fleetSessionRow(slot.deviceId(), slot.sessionId() ?? "")?.workspaceId) ||
    slot.sessionSummary()?.workspaceId ||
    slot.workspaceId() ||
    null;

  return {
    id: slot.id,
    paneIndex: slot.paneIndex,
    composerPane: slot.paneIndex,
    isBtw: false,
    ephemeral: false,
    livePane: slot.paneIndex,
    ids: slot.ids,
    ownSessionId: slot.sessionId,
    ownSessionKey: slot.sessionKey,
    contextSessionId: slot.sessionId,
    contextSessionKey: slot.sessionKey,
    deviceId: slot.deviceId,
    workspaceId: resolvedWorkspaceId,
    workspace: slot.workspace,
    workspaceRoot: slot.workspaceRoot,
    workspaceLabel,
    deviceLabel,
    sessionSummary: slot.sessionSummary,
    title,
    origin,
    importedSource,
    hasSession: () => Boolean(slot.sessionId()),
    allowPhoneHeader: slot.allowPhoneHeader,
    enableMiniAppClaim: slot.enableMiniAppClaim,
    stageKey: () => slot.sessionKey() || (slot.paneIndex === 0 ? "welcome" : "empty"),
    turns: slot.turns,
    turnsLoading: slot.turnsLoading,
    hasEarlier: slot.hasEarlier,
    loadingEarlier: slot.loadingEarlier,
    canLoadEarlierNow: slot.canLoadEarlierNow,
    loadEarlier: slot.loadEarlier,
    reloadTurns: id => { void slot.loadTurns(id, { silent: true }); },
    registerAutoBackfillGuard: slot.registerAutoBackfillGuard,
    resumeAutoBackfill: slot.resumeAutoBackfill,
    liveTurn: slot.liveTurn,
    pendingTurnState: slot.pendingTurnState,
    runningTurnId: slot.runningTurnId,
    running,
    getTurnError: slot.turnError,
    setTurnError: slot.turnError.set,
    clearTurnError: () => slot.turnError.set(""),
    sendNotice: slot.sendNotice,
    clearSendNotice: () => slot.sendNotice.set(""),
    transcriptNotice: slot.transcriptNotice,
    createProjection: () => createRegularTranscriptProjection(slot),
    emptyView: (loading, isPrimarySlot) => {
      if (isPrimarySlot && !compactLayout() && !slot.sessionId()) {
        return <DesktopWelcome />;
      }
      return (
        <ConversationWelcome
          loading={loading()}
          sessionId={slot.sessionId}
          deviceId={slot.deviceId}
          testID={slot.ids.welcomeTestID}
          greetingTestID={slot.ids.greetingTestID}
        />
      );
    },
    showEmptyPicker: () => slot.emptyPickerWhenNoSession && !slot.sessionId(),
    canSearch: () => Boolean(slot.sessionId()),
    draft: slot.draft,
    images: slot.images,
    files: slot.files,
    references: slot.references,
    removeImage: slot.removeImage,
    removeFile: slot.removeFile,
    removeReference: slot.removeReference,
    attachmentNotice: slot.attachmentNotice,
    handoff: slot.draftStore.acpHandoff,
    externalHistory: slot.externalHistory,
    mentionOwner: slot.mentionOwner,
    handlePaste: async (event, insertText, runtime) => {
      onFocusPane();
      const draft = slot.draftStore.capture();
      await intakeComposerPaste(
        event,
        text => insertIntoDraft(draft, insertText, text),
        attachmentTarget(runtime, draft),
      );
    },
    handleFileDrop: (event, runtime) => {
      runtime.fileDragActive.set(false);
      intakeComposerDrop(event, attachmentTarget(runtime));
    },
    pickFiles: runtime => {
      onFocusPane();
      void attachFilesFromPicker(attachmentTarget(runtime));
    },
    pickImages: () => {
      onFocusPane();
      const target = slot.draftStore.capture();
      void attachImagesFromPicker(image => attachImageToDraft(target, image), target.isVisible);
    },
    canSend: () => {
      const history = slot.externalHistory.history();
      if (history?.kind === "source" && (!history.viewedTurnId || creating())) return false;
      return Boolean(slot.sessionId()) &&
        (slot.draft().trim().length > 0 ||
          slot.images().length > 0 ||
          slot.files().length > 0 ||
          slot.references().length > 0);
    },
    composerDisabled,
    composerPlaceholder: projection => {
      if (!slot.sessionId() || offline()) {
        return offlineNoticeTextFor(slot.deviceId()) || tr("sessions.noSessionSelected");
      }
      if (followed()) return tr("sessions.externalHistoryComposer");
      if (slot.enableMiniAppClaim) {
        const claim = activeMiniAppChat();
        const inSidebar = claim && claim.hostMode() === "sidebar" && auxPaneOpen() && auxPaneTab() === "space";
        const inCompact = claim && compactChatOpen() && compactChatMode() === "miniapp";
        if (claim && (inSidebar || inCompact) && !miniAppChatDetached() && claim.placeholder) {
          return claim.placeholder;
        }
      }
      return promptSuggestion() ||
        tr(!compactLayout() && projection.showWelcome() ? "welcome.assistant.placeholder" : "session.placeholder");
    },
    promptSuggestion,
    acceptPromptSuggestion,
    agentHidden,
    agentLocked,
    supportsQueue: true,
    supportsGoal: true,
    supportsReviews: true,
    supportsAcpResumeBanner: true,
    supportsWhiteboard: true,
    supportsQuickActions: true,
    sendMessage: async (text, policy, externalCommand, runtime) => {
      const hasPayload = Boolean(
        text.trim() || slot.images().length || slot.files().length || slot.references().length,
      );
      if (hasPayload && !slot.runningTurnId()) runtime?.jumpToEnd(false);
      const outcome = await slot.sendTurn(text, policy, {
        ...(externalCommand ? { externalCommand } : {}),
        useAcpHandoff: true,
      });
      if (outcome === "steered" && hasPayload) runtime?.jumpToEnd(false);
    },
    stopTurn: slot.stopTurn,
    stageQueuedEdit: (entry, runtime) => {
      const targetDraft = slot.draftStore.capture();
      const draft = targetDraft.read();
      const referenceDraft = entry.referenceDraft;
      const content = referenceDraft?.text ?? entry.content;
      const queuedAttachments = [...(entry.attachments ?? [])];
      const text = draft.text.trim()
        ? content ? `${draft.text.trimEnd()}\n${content}` : draft.text
        : content;
      const rollback = stageComposerChange(targetDraft, {
        text,
        ...(queuedAttachments.length ? { images: [...draft.images, ...queuedAttachments] } : {}),
        ...(referenceDraft ? { references: mergeSessionReferences(draft.references, referenceDraft.references) } : {}),
      });
      runtime.focusInput();
      void takeQueuedEntry(entry.id, {
        sessionId: slot.sessionId(),
        deviceId: slot.deviceId(),
        activeTurnId: slot.runningTurnId(),
      }).then(taken => {
        if (!taken) rollback();
      });
    },
    onFocusPane,
    selectSession: slot.selectSession,
    onOpenPermissionPicker: anchor => {
      const id = slot.sessionId();
      if (!id) return;
      onFocusPane();
      permissionModeTarget.set(
        slot.paneIndex === 0
          ? null
          : {
              sessionId: id,
              deviceId: slot.deviceId(),
              workspaceId: slot.workspaceId(),
              workspacePath: slot.workspaceRoot(),
              turnId: slot.runningTurnId(),
            },
      );
      permissionPillAnchor.set(anchor);
      permissionModeAlign.set("end");
      const next = !permissionModePickerOpen();
      closePickers();
      permissionModePickerOpen.set(next);
    },
    mountEffects: () => {
      cleanup(runAfterInitialHydration(() => {
        ensureModelsLoaded();
        ensureQuickActions();
        ensurePromptSuggestionSettingLoaded();
      }));
      subscribeContextUsage();
      subscribeAcpSessionEvents();
      effect(() => {
        const id = slot.sessionId();
        const dev = slot.deviceId();
        const wsId = slot.workspaceId();
        const agent = agentTypeOf(id, dev);
        if (slot.syncPrimaryAcpOptions) {
          return untracked(() => runAfterInitialHydration(() => syncActiveAcpSessionOptions()));
        }
        if (id && isAcpAgentType(agent)) {
          return untracked(() => runAfterInitialHydration(() => void observeAcpSessionOptions(id, agent, wsId, dev)));
        }
      });
      effect(() => {
        const id = slot.sessionId();
        const deviceId = slot.deviceId();
        const turnId = slot.runningTurnId();
        const wsId = slot.workspaceId();
        const wsRoot = slot.workspaceRoot();
        if (id) {
          return untracked(() => runAfterInitialHydration(() => {
            if (slot.sessionId() === id && slot.deviceId() === deviceId) {
              void loadSessionPermissionMode(id, {
                deviceId,
                ...(slot.paneIndex === 1 ? { workspaceId: wsId, workspacePath: wsRoot } : {}),
                turnId,
              });
            }
          }));
        }
      });
      effect(() => {
        const id = slot.sessionId();
        const deviceId = slot.deviceId();
        if (id) {
          return untracked(() => runAfterInitialHydration(() => {
            if (slot.sessionId() === id && slot.deviceId() === deviceId) {
              void loadQueueForSession(id, false, deviceId);
            }
          }));
        }
      });
      effect(() => {
        const id = slot.sessionId();
        const wsId = slot.workspaceId();
        const wsRoot = slot.workspaceRoot();
        const dev = slot.deviceId();
        if (slot.paneIndex === 0) {
          return untracked(() => runAfterInitialHydration(() => ensureAgentModes()));
        }
        if (id && wsId) {
          return untracked(() => runAfterInitialHydration(() => {
            if (slot.sessionId() === id && slot.workspaceId() === wsId && slot.deviceId() === dev) {
              void loadAgentModesForTarget({
                workspaceId: wsId,
                workspacePath: wsRoot || undefined,
                sessionId: id,
                deviceId: dev || undefined,
              });
            }
          }));
        }
      });
      effect(() => {
        const id = slot.sessionId();
        const dev = slot.deviceId();
        const wsId = slot.workspaceId();
        if (slot.paneIndex === 0) {
          activeModelId();
          return untracked(() => runAfterInitialHydration(() => void ensureReasoningLoaded()));
        }
        if (!id) return;
        modelIdForSession(id, dev);
        return untracked(() => runAfterInitialHydration(() => void ensureReasoningLoaded({
          sessionId: id,
          deviceId: dev,
          workspaceId: wsId,
        })));
      });
    },
    buildBanners: () => (
      <RemoteWorkspaceStatusBanner
        compact={anyRightSplitOpen()}
        workspace={slot.workspace}
      />
    ),
    buildThreadMenuItems: (runtime, copyTimerRef) => {
      const target = actionTarget();
      if (!target) return [];
      const items: DropdownMenuItem[] = [];
      if (splitPaneOpen() && activeSessionId() && secondarySessionId()) {
        items.push({
          id: `${slot.id}-swap-panes`,
          label: tr("sessions.splitSwap"),
          icon: "arrow-left-right",
          accessibilityLabel: slot.ids.swapPanesLabel,
          onSelect: () => swapSplitPanes(),
        });
      }
      items.push(
        {
          id: `${slot.id}-thread-rename`,
          icon: "edit",
          label: tr("common.rename"),
          separator: items.length > 0,
          onSelect: () => {
            runtime.renameValue.set(slot.sessionSummary()?.sessionName || target.title || "");
            runtime.renaming.set(true);
          },
        },
        {
          id: `${slot.id}-thread-archive`,
          icon: target.archived ? "undo" : "layers",
          label: target.archived ? tr("sessions.restore") : tr("sessions.archive"),
          onSelect: () => {
            void setSessionArchived(target, !target.archived);
          },
        },
      );

      const showSearch = !runtime.projection.isEmpty() || runtime.search.open();
      if (showSearch) {
        items.push({
          id: `${slot.id}-thread-search-transcript`,
          icon: "search",
          label: tr("sessions.searchTranscript"),
          accessibilityLabel: slot.ids.searchToggleLabel,
          separator: true,
          onSelect: () => runtime.search.toggleSearch(),
        });
      }
      items.push(
        {
          id: `${slot.id}-thread-duplicate`,
          icon: "git-branch",
          label: tr("sessions.duplicate"),
          separator: !showSearch,
          onSelect: () => {
            const viewingKey = slot.sessionKey();
            void copySessionForPane(
              { sessionId: target.sessionId, deviceId: target.deviceId, workspaceId: target.workspaceId },
              {
                isStillViewing: () => slot.sessionKey() === viewingKey,
                onOpenCopy: (copiedId, dev, ws) => slot.selectSession(copiedId, dev, ws),
              },
            );
          },
        },
        {
          id: `${slot.id}-thread-review`,
          icon: "eye",
          label: tr("review.open"),
          accessibilityLabel: slot.ids.reviewLaunchLabel,
          onSelect: () => {
            openReviewLauncher({ target: reviewParentTarget(slot.paneIndex) ?? undefined });
          },
        },
      );

      const hasTurns = slot.turns().length > 0;
      if (hasTurns) {
        items.push({
          id: `${slot.id}-thread-copy-transcript`,
          icon: runtime.copiedTranscript() ? "check" : "copy",
          label: tr("sessions.copyTranscript"),
          accessibilityLabel: slot.ids.copyTranscriptLabel,
          separator: true,
          onSelect: () => {
            void copyTranscriptTurns(slot.turns(), runtime.copiedTranscript, copyTimerRef);
          },
        });
      }

      const extraItems = sessionMenuItems(target, { omit: ["rename", "archive", "delete", "split"] });
      extraItems.forEach((item, index) => {
        items.push(index === 0 && !hasTurns ? { ...item, separator: true } : item);
      });

      items.push({
        id: slot.ids.deleteMenuItemId,
        icon: "trash",
        label: tr(followed() ? "sessions.externalHistoryRemove" : "common.delete"),
        danger: true,
        separator: true,
        confirmDelete: true,
        accessibilityLabel: slot.ids.deleteTriggerLabel,
        cancelAccessibilityLabel: slot.ids.deleteCancelLabel,
        confirmAccessibilityLabel: slot.ids.deleteConfirmLabel,
        onSelect: () => {
          void deleteSessionTarget(target);
        },
      });

      return items;
    },
    buildNewSessionPlusItem: fromPlus => {
      const targetWorkspaceId = slot.sessionSummary()?.workspaceId || slot.workspaceId() || activeWorkspaceId();
      if (!targetWorkspaceId) return null;
      const targetDeviceId = slot.deviceId() || deviceContext();
      return {
        id: `${slot.id}-new-session`,
        icon: "plus",
        label: tr("search.cmdNewSession"),
        separator: true,
        accessibilityLabel: slot.ids.plusNewSessionLabel,
        onSelect: fromPlus(() => {
          onFocusPane();
          void newSessionHere(targetWorkspaceId, targetDeviceId);
        }),
      };
    },
  };
}

const PRIMARY_SLOT: RegularSessionSlot = {
  id: "primary",
  paneIndex: 0,
  ids: PRIMARY_PANE_IDS,
  sessionId: activeSessionId,
  sessionKey: activeSessionKey,
  deviceId: activeSessionDevice,
  workspaceId: activeWorkspaceId,
  workspace: () => {
    if (fleetActive() && activeWorkspaceKey()?.deviceId !== activeSessionDevice()) return null;
    return activeWorkspace();
  },
  workspaceRoot: activeWorkspaceRoot,
  workspaceFallbackName: () => activeWorkspace()?.name ?? "",
  sessionSummary: activeSession,
  turns: sessionTurns,
  turnsLoading,
  hasEarlier: hasEarlierTurns,
  loadingEarlier: loadingEarlierTurns,
  canLoadEarlierNow: canLoadEarlierTurnsNow,
  loadEarlier: loadEarlierTurns,
  loadTurns,
  registerAutoBackfillGuard: registerTranscriptAutoBackfillGuard,
  resumeAutoBackfill: resumePrimaryAutoBackfill,
  liveTurn,
  pendingTurnState,
  runningTurnId,
  turnError,
  sendNotice,
  transcriptNotice,
  draftStore: primaryComposerDraft,
  draft: composerText,
  images: imageAttachments,
  files: fileAttachments,
  references: sessionReferenceAttachments,
  removeImage: id => removeAttachment(id),
  removeFile: id => removeFileAttachment(id),
  removeReference: removeSessionReference,
  attachmentNotice,
  externalHistory: primaryExternalHistory,
  sendTurn,
  stopTurn: stopRunningTurn,
  selectSession: (id, device, workspace) => {
    selectSession(id, device, workspace ?? undefined);
    void refreshSessionsSilently();
  },
  allowPhoneHeader: true,
  enableMiniAppClaim: true,
  emptyPickerWhenNoSession: false,
  syncPrimaryAcpOptions: true,
};

const SECONDARY_SLOT: RegularSessionSlot = {
  id: "secondary",
  paneIndex: 1,
  ids: SECONDARY_PANE_IDS,
  sessionId: secondarySessionId,
  sessionKey: secondarySessionKey,
  deviceId: secondarySessionDevice,
  workspaceId: secondaryWorkspaceId,
  workspace: secondaryWorkspaceRecord,
  workspaceRoot: secondaryWorkspaceRoot,
  workspaceFallbackName: secondaryWorkspaceName,
  sessionSummary: secondarySessionSummary,
  turns: secondaryTurns,
  turnsLoading: secondaryTurnsLoading,
  hasEarlier: secondaryHasEarlierTurns,
  loadingEarlier: secondaryLoadingEarlierTurns,
  canLoadEarlierNow: canLoadSecondaryEarlierTurnsNow,
  loadEarlier: loadSecondaryEarlierTurns,
  loadTurns: loadSecondaryTurns,
  registerAutoBackfillGuard: registerSecondaryAutoBackfillGuard,
  resumeAutoBackfill: resumeSecondaryAutoBackfill,
  liveTurn: secondaryLiveTurn,
  pendingTurnState: secondaryPendingTurnState,
  runningTurnId: secondaryRunningTurnId,
  turnError: secondaryTurnError,
  sendNotice: secondarySendNotice,
  transcriptNotice: secondaryTranscriptNotice,
  draftStore: secondaryComposerDraft,
  draft: secondaryComposerText,
  images: secondaryImageAttachments,
  files: secondaryFileAttachments,
  references: secondarySessionReferences,
  removeImage: id => removeSecondaryImageAttachment(id),
  removeFile: id => removeSecondaryFileAttachment(id),
  removeReference: removeSecondarySessionReference,
  externalHistory: secondaryExternalHistory,
  mentionOwner: secondaryMentionOwner,
  sendTurn: sendSecondaryTurn,
  stopTurn: stopSecondaryTurn,
  selectSession: (id, device, workspace) => selectSecondarySession(id, device, workspace),
  allowPhoneHeader: false,
  enableMiniAppClaim: false,
  emptyPickerWhenNoSession: true,
  syncPrimaryAcpOptions: false,
};

function SecondaryEmptyPicker() {
  const candidates = computed(() => {
    const primaryKey = activeSessionKey();
    return sessions()
      .filter(row => !isSessionArchived(row) && `${row.deviceId ?? ""}/${row.sessionId}` !== primaryKey)
      .slice(0, 8);
  });
  return (
    <Scroll
      wheelLineHeight={desktopWheelLineHeight()}
      smoothWheel
      style={{ flex: 1, minHeight: 0 }}
      contentStyle={{
        flexGrow: 1,
        justifyContent: "center",
        alignItems: "center",
        padding: space.xxl,
      }}
    >
      <View
        accessibilityLabel="secondary-split-picker"
        style={{
          width: "100%",
          maxWidth: 380,
          alignItems: "center",
          gap: space.md,
        }}
      >
        <View
          style={{
            width: 40,
            height: 40,
            borderRadius: radii.lg,
            borderCurve: "continuous",
            backgroundColor: palette().surfaceTertiary,
            borderWidth: 1,
            borderColor: palette().borderSubtle,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon name="columns" size={18} color={palette().textSecondary} />
        </View>
        <View style={{ alignItems: "center", gap: space.xs }}>
          <Text style={textStyle("sectionTitle")}>{tr("sessions.splitPickTitle")}</Text>
          <Text style={{ ...textStyle("caption", { color: palette().textMuted }), textAlign: "center" }}>
            {tr("sessions.splitPickEmpty")}
          </Text>
        </View>
        <Button
          label={tr("nav.newSession")}
          variant="primary"
          size="sm"
          leadingIcon="plus"
          accessibilityLabel="secondary-new-session"
          onPress={() => void createSecondarySession()}
        />
        <If when={candidates().length > 0}>
          <View
            style={{
              width: "100%",
              marginTop: space.sm,
              gap: space.hair,
              borderTopWidth: 1,
              borderColor: palette().borderSubtle,
              paddingTop: space.sm,
            }}
          >
            <Each of={candidates()} key={row => row.sessionId}>
              {row => (
                <View
                  role="button"
                  accessibilityLabel={`secondary-pick-session-${row().sessionId}`}
                  onPress={() =>
                    selectSecondarySession(
                      row().sessionId,
                      row().deviceId,
                      row().workspaceId || activeWorkspaceId(),
                    )
                  }
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.sm,
                    paddingHorizontal: space.md,
                    paddingVertical: space.sm,
                    borderRadius: radii.md,
                    borderCurve: "continuous",
                    cursor: "pointer",
                    userSelect: "none",
                    ...pressTransition(MOTION_DURATION.fast),
                  }}
                  hoverStyle={{ backgroundColor: palette().panelHover }}
                  activeStyle={tactileActiveStyle(0.99)}
                >
                  <Icon name="message-circle" size={13} color={palette().textMuted} />
                  <Text
                    style={{
                      ...textStyle("label"),
                      flex: 1,
                      minWidth: 0,
                      numberOfLines: 1,
                      textOverflow: "ellipsis",
                    }}
                  >
                    {sessionTitle(row())}
                  </Text>
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>
    </Scroll>
  );
}

function reviewParentTarget(pane: 0 | 1): ReviewTarget | null {
  const sessionId = pane === 0 ? activeSessionId() : secondarySessionId();
  const deviceId = pane === 0 ? activeSessionDevice() : secondarySessionDevice();
  const workspaceId = pane === 0 ? activeSession()?.workspaceId ?? activeWorkspaceId() : secondaryWorkspaceId();
  if (!sessionId || !workspaceId) return null;
  return {
    sessionId, deviceId, workspaceId,
    ...(pane === 1 || (!compactLayout() && !splitPaneOpen()) ? {
      openChild: (id: string) => selectSecondarySession(id, deviceId, workspaceId),
    } : {}),
  };
}

function ComputerUseInPane(props: { pane: 0 | 1; padX: () => number }) {
  const secondary = props.pane === 1;
  const session = secondary ? secondarySessionId : activeSessionId;
  const device = secondary ? secondarySessionDevice : activeSessionDevice;
  const live = secondary ? secondaryLiveTurn : liveTurn;
  const turns = secondary ? secondaryTurns : sessionTurns;
  const current = computed(() => {
    const id = session();
    if (!id || isRemoteWorkspace(secondary ? secondaryWorkspaceRecord() : activeWorkspace())) return null;
    const turn = live();
    if (turn && turn.sessionId === id && (turn.deviceId ?? "") === device()) {
      if (turn.settling) return null;
      for (let i = turn.rounds.length - 1; i >= 0; i--) {
        const tool = turn.rounds[i].tools.findLast(item =>
          normalizeToolName(item.effectiveToolName || item.toolName) === "computeruse");
        if (tool) return tool;
      }
    }
    // A restored active turn can precede the next live event.
    const saved = turns().at(-1);
    if (!saved || saved.settled || saved.status !== "active" || (turn?.turnId && saved.turnId !== turn.turnId)) return null;
    const item = saved.items.findLast(entry => entry.kind === "tool" && normalizeToolName(entry.tool.name) === "computeruse");
    return item?.kind === "tool" ? item.tool : null;
  });
  const input = computed(() => toolInputRecord(current()?.input));
  const application = computed(() => computerWindowLabel(input(), current()?.result));
  // Split panes already reserve the inspector. A single transcript extends
  // underneath it, so keep floating controls in the remaining visible area.
  const inset = (side: "left" | "right") =>
    props.padX() + (!anyRightSplitOpen() && auxPaneSide() === side ? sessionOverlayWidth() : 0);
  return <If when={!!current()}>
    <ComputerUsePreview session={() => session() ?? ""} device={device} insets={() => ({ left: inset("left"), right: inset("right") })}
      application={application} action={() => String(input().action ?? "")} />
  </If>;
}

function ReviewProgressInPane(props: { pane: 0 | 1; padX: () => number }) {
  const contentWidth = SessionColumnWidth();
  const target = computed(() => reviewParentTarget(props.pane));
  const scope = computed(() => {
    const current = target();
    return current && agentTypeOf(current.sessionId, current.deviceId) === "DeepReview"
      ? sessionKey(current.sessionId, current.deviceId) : "";
  });
  const turns = props.pane === 1 ? secondaryTurns : sessionTurns;
  const live = computed(() => {
    const current = props.pane === 1 ? secondaryLiveTurn() : liveTurn();
    return current && sessionKey(current.sessionId, current.deviceId) === scope() ? current : null;
  });
  return <ReviewProgress scope={scope} turns={turns} liveTurnId={() => live()?.turnId}
    liveTools={() => live()?.reviewTools} padding={props.padX} width={contentWidth} />;
}

const syntheticBtwTurnCache = new WeakMap<SideQuestion, TranscriptTurnView>();

/**
 * Projects a settled/stopped ephemeral BTW entry into the exact `TranscriptTurnView`
 * consumed by `buildTranscriptBlockProjection` and `SessionTranscriptList`, so BTW
 * and normal sessions share a single virtualized transcript renderer end to end.
 */
function btwEntryToTranscriptTurn(entry: SideQuestion, turnIndex: number): TranscriptTurnView {
  if (entry.transcript) return entry.transcript;
  const cached = syntheticBtwTurnCache.get(entry);
  if (cached && cached.turnIndex === turnIndex) return cached;
  const items: ApiTranscriptItemView[] = [];
  entry.rounds.forEach((round, roundIndex) => {
    if (round.thinking.trim()) {
      items.push({
        kind: "thinking",
        id: round.roundId === "__default__" || entry.rounds.length === 1 ? "live-thinking" : `live-thinking-${round.roundId}`,
        roundIndex,
        text: round.thinking,
        ...(round.reasoningKind ? { reasoningKind: round.reasoningKind } : {}),
      });
    }
    let cursor = 0;
    let segment = 0;
    for (const tool of round.tools) {
      const offset = Math.max(cursor, tool.textOffset ?? 0);
      if (offset > cursor) {
        const slice = round.text.slice(cursor, offset);
        if (slice.trim()) {
          items.push({ kind: "text", id: `${round.roundId}-text-${segment}`, roundIndex, text: slice });
          segment += 1;
        }
        cursor = offset;
      }
      const settledStatus = ["queued", "waiting", "running", "confirmation"].includes(tool.status)
        ? "cancelled"
        : tool.status;
      items.push({
        kind: "tool",
        roundIndex,
        tool: {
          id: tool.toolId,
          name: tool.effectiveToolName || tool.toolName,
          status: settledStatus,
          ...(tool.input !== undefined ? { input: tool.input } : {}),
          ...(tool.result !== undefined ? { result: tool.result } : {}),
          ...(tool.resultForAssistant ? { resultForAssistant: tool.resultForAssistant } : {}),
          ...(tool.error !== undefined ? { error: tool.error } : {}),
          ...(tool.durationMs !== undefined ? { durationMs: tool.durationMs } : {}),
          ...(tool.startedAt !== undefined ? { startMs: tool.startedAt } : {}),
          ...(settledStatus === "completed" ? { success: true } : settledStatus === "failed" ? { success: false } : {}),
        },
      });
    }
    const tail = round.text.slice(cursor);
    if (tail.trim()) {
      items.push({ kind: "text", id: `${round.roundId}-text-${segment}`, roundIndex, text: tail });
    }
  });
  const view: TranscriptTurnView = {
    turnId: entry.turnId ?? `btw-turn-${entry.requestId}`,
    turnIndex,
    kind: "user_dialog",
    status: entry.state === "failed" ? "failed" : entry.state === "cancelled" ? "cancelled" : "done",
    settled: true,
    user: {
      id: `btw-user-${entry.requestId}`,
      text: entry.question,
      timestampMs: entry.startedAt,
      ...(entry.images?.length ? { images: entry.images } : {}),
      ...(entry.composerPresentation ? { composerPresentation: entry.composerPresentation } : {}),
    },
    items,
    ...(entry.error ? { error: entry.error } : {}),
    startTimeMs: entry.startedAt,
    assistantTimestampMs: entry.startedAt,
  };
  syntheticBtwTurnCache.set(entry, view);
  return view;
}

function currentSideQuestionParent(): SideQuestionTarget | null {
  const target = sideQuestionTarget();
  if (target) return target;
  const sessionId = activeSessionId();
  return sessionId ? {
    sessionId, deviceId: activeSessionDevice(), workspaceId: activeWorkspaceId(), workspacePath: activeWorkspaceRoot(),
  } : null;
}

export function SideQuestionCloseDialog() {
  const skipNextTime = signal(false);
  const action = () => sideQuestionCloseRequest()?.action;
  effect(() => {
    if (!action()) skipNextTime.set(false);
  });
  const title = () => action() === "reset" ? tr("btw.resetTitle")
    : action() === "replace" ? tr("btw.replaceTitle") : tr("btw.closeTitle");
  return (
    <ModalDialog
      open={Boolean(action())}
      title={title()}
      size="sm"
      accessibilityLabel="side-question-close-dialog"
      onClose={dismissSideQuestionClose}
      footer={<>
        <Button label={tr("common.cancel")} size="sm" variant="secondary"
          accessibilityLabel="side-question-close-cancel"
          disabled={sideQuestionClosing()} onPress={dismissSideQuestionClose} />
        <Button label={action() === "reset" ? tr("btw.resetAction")
          : action() === "replace" ? tr("btw.replaceAction") : tr("common.close")}
          size="sm" variant="danger" accessibilityLabel="side-question-close-confirm"
          loading={sideQuestionClosing()} onPress={() => void acceptSideQuestionClose(skipNextTime())} />
      </>}
    >
      <View style={{ gap: space.md }}>
        <Text style={{ ...textStyle("body"), color: palette().textSecondary }}>{tr("btw.closeBody")}</Text>
        <ChoiceCheckbox checked={skipNextTime()} onChange={checked => skipNextTime.set(checked)}
          disabled={sideQuestionClosing()} testID="side-question-skip-close"
          accessibilityLabel={tr("btw.skipClosePrompt")} style={{ minHeight: layout.touchTarget }}>
          <Text style={{ ...textStyle("label"), color: palette().text }}>{tr("btw.skipClosePrompt")}</Text>
        </ChoiceCheckbox>
        <If when={sideQuestionStopError()}>
          {error => <FloatingNotice tone="danger" message={tr("btw.stopFailed", { error: localizeHostError(error()) })} />}
        </If>
      </View>
    </ModalDialog>
  );
}

function quoteInSideQuestion(text: string): void {
  sideQuestionDraft.update(draft => appendTranscriptQuote(draft, text));
  paneRuntimeFor("btw")?.focusInput();
}

function createBtwTranscriptProjection(btwLivePane: LivePane): PaneTranscriptProjection {
  const history = () => sideQuestionHistory();
  const visibleTurnRows = computed<TurnRow[]>(() => {
    const entries = history();
    const rows: TurnRow[] = [];
    entries.forEach((entry, index) => {
      if (entry.state === "running") return;
      const turn = btwEntryToTranscriptTurn(entry, index);
      const childKey = sessionKey(entry.childSessionId, entry.deviceId);
      const turnId = turn.turnId || entry.turnId || `btw-turn-${entry.requestId}`;
      rows.push({
        key: `${childKey}|turn:${turnId}`,
        turn,
        sessionKey: childKey,
        ephemeral: true,
        accessibilityLabel: `btw-turn-${entry.requestId}`,
        cardPrefix: `btw-${entry.requestId}-`,
      });
    });
    return rows;
  });

  const runningEntry = computed(() => history().find(item => item.state === "running") ?? null);
  const liveDisplayBlocks = computed<LiveDisplayBlock[]>(() => {
    const active = runningEntry();
    return active ? buildLiveDisplayBlocks(active.rounds, btwLivePane) : [];
  });
  const awaitingResponse = computed<boolean>(() => {
    const active = runningEntry();
    if (!active) return false;
    return liveWaitingPlacement(true, liveDisplayBlocks(), active.rounds, btwLivePane) === "indicator";
  });

  const blocks = computed<TranscriptBlockProjection>(() => {
    const active = runningEntry();
    if (!active) {
      return buildTranscriptBlockProjection(visibleTurnRows(), true, liveStreamedTurnIds);
    }
    const rounds = active.rounds;
    const liveBlocks = liveDisplayBlocks();
    const waitingPlacement = liveWaitingPlacement(true, liveBlocks, rounds, btwLivePane);
    const turnId = active.turnId ?? `btw-turn-${active.requestId}`;
    const childKey = sessionKey(active.childSessionId, active.deviceId);
    const images: UserImage[] = (active.images ?? []).map((img, idx) => ({
      id: img.id || `btw-img-${idx}`,
      name: img.name,
      ...(img.dataUrl ? { dataUrl: img.dataUrl } : {}),
      ...(img.imagePath ? { imagePath: img.imagePath } : {}),
    }));
    return buildTranscriptBlockProjection(visibleTurnRows(), true, liveStreamedTurnIds, {
      pane: btwLivePane,
      sessionKeyId: childKey,
      liveTurnId: turnId,
      pendingTurnId: "",
      userPrompt: {
        text: active.question,
        images,
        ...(active.referenceDraft ? { referenceDraft: active.referenceDraft } : {}),
        createdAt: active.startedAt,
      },
      liveDisplayBlocks: liveBlocks,
      awaitingResponse: waitingPlacement === "indicator",
      trailingGroupAwaitingNext: waitingPlacement === "trailing-group",
      waitingStartedAt: () => active.startedAt,
      reserveFooterSpace: shouldReserveLiveFooterSpace(false, liveBlocks),
      cardPrefix: `btw-${active.requestId}-`,
      ephemeral: true,
      accessibilityLabel: `btw-turn-${active.requestId}`,
      waitingAccessibilityLabel: "side-question-state",
    });
  });

  const railTurnRows = computed<TurnRow[]>(() => blocks().railTurnRows);
  const showWelcome = () => history().length === 0;

  return {
    blocks,
    visibleTurnRows,
    railTurnRows,
    padX: compact => (compact ? space.lg : paneColumnPadX(railTurnRows().length >= 2)),
    liveDisplayBlocks,
    awaitingResponse,
    liveUserPrompt: () => {
      const active = runningEntry();
      return { text: active?.question ?? "", images: [], ...(active?.startedAt ? { createdAt: active.startedAt } : {}) };
    },
    showWelcome,
    isEmpty: showWelcome,
    liveRoundCount: () => runningEntry()?.rounds.length ?? 0,
    liveStepCount: () =>
      (runningEntry()?.rounds ?? []).reduce((sum, round) => sum + round.tools.length + (round.thinking ? 1 : 0), 0),
    steeredCount: () => 0,
    matchingLiveTurnId: () => {
      const active = runningEntry();
      return active ? (active.turnId ?? active.requestId) : "";
    },
  };
}

function createBtwSessionPaneModel(compact: boolean): SessionPaneModel {
  const btwLivePane: LivePane = () => sideQuestion()?.rounds ?? [];
  const current = () => sideQuestion();
  const history = () => sideQuestionHistory();
  const running = computed(() => current()?.state === "running");
  const supportsSave = computed(() => {
    const device = current()?.deviceId;
    return !fleetActive() || (transportKind() === "native" && device === entryDeviceId()) ||
      Boolean(device && fleetDeviceById(device)?.hostCapabilities?.includes("whole_session_copy_v1"));
  });
  const canSend = computed(
    () =>
      !running() && !sideQuestionClosing() && !sideQuestionStopping() &&
      (Boolean(sideQuestionDraft().trim()) ||
        sideQuestionImageAttachments().length > 0 ||
        sideQuestionFileAttachments().length > 0 ||
        sideQuestionSessionReferences().length > 0) &&
      Boolean(currentSideQuestionParent()) &&
      !sideQuestionUnsupported(),
  );
  const firstSubtitle = computed(() => {
    const first = history()[0]?.question ?? "";
    return first ? collapsedExcerpt(first, 40) : "";
  });
  const deviceId = () => currentSideQuestionParent()?.deviceId ?? "";
  const workspaceId = () => currentSideQuestionParent()?.workspaceId ?? null;
  const workspaceRoot = () => currentSideQuestionParent()?.workspacePath || btwParentWorkspaceRecord()?.rootPath || "";
  const contextSessionId = () => sideQuestionChildId() ?? currentSideQuestionParent()?.sessionId ?? null;
  const ownSessionKey = () => {
    const childId = sideQuestionChildId();
    return childId ? sessionKey(childId, current()?.deviceId ?? deviceId()) : null;
  };
  const contextSessionKey = () => {
    if (!sideQuestionOpen()) return null;
    const id = contextSessionId();
    return id ? sessionKey(id, deviceId()) : null;
  };
  const activateBtw = () => {
    if (!compact && sideQuestionOpen()) focusPane(1);
  };
  const attachmentTarget = (runtime: SessionPaneRuntime): ComposerAttachmentTarget => {
    const parent = currentSideQuestionParent();
    const ws = btwParentWorkspaceRecord();
    const isRemote = ws ? isRemoteWorkspace(ws)
      : parent?.workspaceId === activeWorkspaceId() && isRemoteActiveWorkspace();
    return {
      workspaceId: parent?.workspaceId || undefined,
      workspaceRoot: parent?.workspacePath || "",
      deviceId: parent?.deviceId ?? "",
      isRemote,
      allowLocalPath: isLocalAttachmentPathAllowed({ deviceId: parent?.deviceId ?? "", workspace: ws }),
      connection: backendConnection(),
      idPrefix: "btw-",
      onAddImage: addSideQuestionImageAttachment,
      onAddFile: addSideQuestionFileAttachment,
      onInsertText: text => insertDroppedText(runtime.inputRef(), sideQuestionDraft, sideQuestionDraft.set, text),
      onNotice: (message, tone = "error") => pushToast(localizeHostError(message), tone),
      onFocus: () => runtime.focusInput(),
    };
  };
  const btwTurns = computed<ReadonlyArray<TranscriptTurnView>>(() =>
    history().map((entry, idx) => btwEntryToTranscriptTurn(entry, idx)),
  );
  const agentHidden = computed(() => {
    const parent = currentSideQuestionParent();
    return isAssistantSessionContext({
      workspace: btwParentWorkspaceRecord(),
      sessionId: parent?.sessionId ?? null,
      deviceId: parent?.deviceId ?? "",
    });
  });

  return {
    id: "btw",
    paneIndex: 1,
    composerPane: "btw",
    isBtw: true,
    ephemeral: true,
    livePane: btwLivePane,
    ids: BTW_PANE_IDS,
    ownSessionId: sideQuestionChildId,
    ownSessionKey,
    contextSessionId,
    contextSessionKey,
    deviceId,
    workspaceId,
    workspace: btwParentWorkspaceRecord,
    workspaceRoot,
    workspaceLabel: () => "",
    deviceLabel: () => sessionAttentionDevice(current()?.deviceId ?? deviceId()),
    sessionSummary: () => null,
    title: () => tr("btw.title"),
    subtitle: firstSubtitle,
    leadingIcon: "sparkles",
    origin: () => null,
    importedSource: () => "",
    hasSession: () => true,
    allowPhoneHeader: false,
    enableMiniAppClaim: false,
    stageKey: () => {
      const parent = currentSideQuestionParent();
      return parent ? `btw:${parent.deviceId}/${parent.sessionId}` : "btw:empty";
    },
    turns: btwTurns,
    turnsLoading: () => false,
    hasEarlier: () => false,
    loadingEarlier: () => false,
    canLoadEarlierNow: () => false,
    loadEarlier: async () => {},
    reloadTurns: () => {},
    registerAutoBackfillGuard: () => {},
    resumeAutoBackfill: () => {},
    liveTurn: () => null,
    pendingTurnState: () => null,
    runningTurnId: () => (running() ? (current()?.turnId ?? current()?.requestId ?? "btw") : null),
    running,
    getTurnError: () =>
      !sideQuestionCloseRequest() && sideQuestionStopError()
        ? tr("btw.stopFailed", { error: localizeHostError(sideQuestionStopError()) })
        : "",
    setTurnError: message => pushToast(localizeHostError(message), "warning"),
    clearTurnError: () => sideQuestionStopError.set(""),
    sendNotice: () => "",
    clearSendNotice: () => {},
    transcriptNotice: () => "",
    createProjection: () => createBtwTranscriptProjection(btwLivePane),
    emptyView: () => (
      <If when={!sideQuestionUnsupported()}>
        <SessionEmptyFrame maxWidth={380}>
          <View style={{ alignItems: "center", gap: space.md }}>
            <View
              style={{
                width: 44,
                height: 44,
                borderRadius: radii.lg,
                borderCurve: "continuous",
                backgroundColor: palette().surfaceTertiary,
                borderWidth: 1,
                borderColor: palette().borderSubtle,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon name="sparkles" size={18} color={palette().accent} />
            </View>
            <Text
              style={{
                ...textStyle("label", { color: palette().textSecondary }),
                textAlign: "center",
                maxWidth: 320,
              }}
            >
              {tr("btw.body")}
            </Text>
          </View>
        </SessionEmptyFrame>
      </If>
    ),
    showEmptyPicker: () => false,
    canSearch: () => history().length > 0,
    draft: sideQuestionDraft,
    images: sideQuestionImageAttachments,
    files: sideQuestionFileAttachments,
    references: sideQuestionSessionReferences,
    removeImage: id => removeSideQuestionImageAttachment(id),
    removeFile: id => removeSideQuestionFileAttachment(id),
    removeReference: removeSideQuestionSessionReference,
    mentionOwner: btwMentionOwner,
    handlePaste: async (event, insertText, runtime) => {
      activateBtw();
      await intakeComposerPaste(event, insertText, attachmentTarget(runtime));
    },
    handleFileDrop: (event, runtime) => {
      runtime.fileDragActive.set(false);
      intakeComposerDrop(event, attachmentTarget(runtime));
    },
    pickFiles: runtime => {
      activateBtw();
      void attachFilesFromPicker(attachmentTarget(runtime));
    },
    pickImages: () => {
      activateBtw();
      void attachImagesFromPicker(addSideQuestionImageAttachment);
    },
    canSend,
    composerDisabled: () => !currentSideQuestionParent() || sideQuestionUnsupported(),
    composerPlaceholder: () => tr("btw.placeholder"),
    promptSuggestion: () => "",
    acceptPromptSuggestion: () => false,
    agentHidden,
    agentLocked: () => true,
    supportsQueue: false,
    supportsGoal: false,
    supportsReviews: false,
    supportsAcpResumeBanner: false,
    supportsWhiteboard: false,
    supportsQuickActions: false,
    autoFocusComposer: true,
    sendMessage: async (text, _policy, _externalCommand, runtime) => {
      if (!canSend()) return;
      runtime?.jumpToEnd(false);
      submitSideQuestionPrompt(text);
    },
    stopTurn: async () => {
      await cancelSideQuestion();
    },
    onFocusPane: activateBtw,
    selectSession: (id, dev, ws) => {
      if (compactLayout()) selectSession(id, dev, ws ?? undefined);
      else selectSecondarySession(id, dev, ws);
    },
    onOpenPermissionPicker: anchor => {
      const parent = currentSideQuestionParent();
      if (!parent) return;
      activateBtw();
      permissionModeTarget.set({
        sessionId: sideQuestionChildId() ?? parent.sessionId,
        deviceId: parent.deviceId,
        workspaceId: parent.workspaceId ?? null,
        workspacePath: parent.workspacePath ?? "",
        turnId: current()?.turnId ?? null,
        btw: true,
      });
      permissionPillAnchor.set(anchor);
      permissionModeAlign.set("end");
      const next = !permissionModePickerOpen();
      closePickers();
      permissionModePickerOpen.set(next);
    },
    mountEffects: () => {
      ensureModelsLoaded();
      subscribeContextUsage();
      effect(() => {
        const childId = sideQuestionChildId();
        const parent = currentSideQuestionParent();
        if (childId && parent) {
          void loadSessionPermissionMode(childId, {
            deviceId: parent.deviceId,
            workspaceId: parent.workspaceId ?? null,
            workspacePath: parent.workspacePath ?? "",
            turnId: current()?.turnId ?? null,
          });
        }
      });
      effect(() => {
        const parent = currentSideQuestionParent();
        if (!parent) return;
        btwEffectiveModelId();
        void ensureReasoningLoaded({
          sessionId: parent.sessionId,
          deviceId: parent.deviceId,
          workspaceId: parent.workspaceId ?? null,
        });
      });
    },
    buildHeaderActions: () => (
      <>
        <If when={history().length > 0}>
          <IconButton
            icon="plus"
            size="xs"
            accessibilityLabel="side-question-new"
            tooltip={tr("nav.newSession")}
            onPress={() => requestSideQuestionClose(undefined, "reset")}
          />
        </If>
        <If when={history().length > 0 && supportsSave() && !sideQuestionUnsupported()}>
          <IconButton
            icon="pin"
            size="xs"
            testID="side-question-save"
            accessibilityLabel={tr("btw.saveAsSession")}
            tooltip={tr("btw.saveAsSession")}
            disabled={running() || !current()?.workspaceId || sideQuestionClosing() || sideQuestionStopping()}
            onPress={() => void saveSideQuestionAsSession((id, dev, ws) => {
              if (compactLayout()) selectSession(id, dev, ws);
              else selectSecondarySession(id, dev, ws);
            }).catch(error => pushToast(tr("btw.saveFailed", { error: localizeHostError(error) }), "error"))}
          />
        </If>
        <IconButton
          icon="close"
          size="xs"
          accessibilityLabel="side-question-close"
          tooltip={tr("common.close")}
          onPress={() => requestSideQuestionClose()}
        />
      </>
    ),
    buildBanners: (runtime, isCompact) => (
      <If when={sideQuestionUnsupported()}>
        <View style={{ paddingHorizontal: runtime.projection.padX(isCompact), paddingTop: space.sm }}>
          <View style={{ width: "100%", maxWidth: SessionColumnWidth()(), alignSelf: "center" }}>
            <InlineBanner
              tone="warning"
              accessibilityLabel="side-question-unsupported"
              message={tr("btw.hostUpdate")}
            />
          </View>
        </View>
      </If>
    ),
    buildThreadMenuItems: (runtime, copyTimerRef) => {
      if (history().length === 0) return [];
      return [
        {
          id: "btw-search-transcript",
          icon: "search",
          label: tr("sessions.searchTranscript"),
          accessibilityLabel: BTW_PANE_IDS.searchToggleLabel,
          onSelect: () => runtime.search.toggleSearch(),
        },
        {
          id: "btw-copy-transcript",
          icon: runtime.copiedTranscript() ? "check" : "copy",
          label: tr("sessions.copyTranscript"),
          accessibilityLabel: BTW_PANE_IDS.copyTranscriptLabel,
          separator: true,
          onSelect: () => {
            void copyTranscriptTurns(btwTurns(), runtime.copiedTranscript, copyTimerRef);
          },
        },
      ];
    },
    buildNewSessionPlusItem: fromPlus => {
      if (history().length === 0) return null;
      return {
        id: "btw-new-thread",
        icon: "plus",
        label: tr("nav.newSession"),
        separator: true,
        accessibilityLabel: BTW_PANE_IDS.plusNewSessionLabel,
        onSelect: fromPlus(() => requestSideQuestionClose(undefined, "reset")),
      };
    },
  };
}

/**
 * Single unified header shared by every session pane (single, split left/right, and BTW).
 * Window-frame chrome (leading navigation, workbench tabs, split toggle, aux toggle)
 * is driven strictly by pane position (`isPrimarySlot`, `paneToRight`, `auxPaneHosted`),
 * while every session capability (background tasks, ⋯ menu, inline rename, in-conversation search)
 * is identical across panes.
 */
function SessionPaneHeader(props: {
  model: SessionPaneModel;
  runtime: SessionPaneRuntime;
  isPrimarySlot: boolean;
  paneToRight: () => boolean;
  auxPaneHosted?: boolean;
  compact: boolean;
}) {
  const contentWidth = SessionColumnWidth();
  const { model, runtime, isPrimarySlot, compact } = props;
  const copyTimerRef: { current: ReturnType<typeof setTimeout> | null } = { current: null };
  cleanup(() => {
    runtime.threadMenuOpen.set(false);
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  });

  const toggleMenu = () => {
    model.onFocusPane();
    closePickers();
    runtime.threadMenuOpen.update(open => !open);
  };
  const closeMenu = () => runtime.threadMenuOpen.set(false);

  const threadMenuItems = computed<DropdownMenuItem[]>(() => model.buildThreadMenuItems(runtime, copyTimerRef));
  const bgTarget = (): BackgroundCommandsTarget | null => {
    const id = model.ownSessionId();
    return id ? { sessionId: id, deviceId: model.deviceId() } : null;
  };

  const toggleSplit = () => {
    if (splitPaneOpen()) closeSplitPane(1);
    else openSplitPane();
  };
  const splitLabel = () => tr(splitPaneOpen() ? "sessions.splitClose" : "sessions.splitOpen");
  const toolsLabel = () => tr(auxPaneOpen() ? "nav.closeAuxPane" : "nav.openAuxPane");

  const showSplitToggle = () => isPrimarySlot && !splitPaneOpen() && Boolean(model.ownSessionId());
  const showAuxToggle = () => !compact && !props.paneToRight() && !(props.auxPaneHosted && auxPaneOpen());
  const showPaneClose = () => !model.isBtw && splitPaneOpen() && Boolean(model.ids.paneCloseLabel);
  const hasSessionActions = () =>
    Boolean(model.buildHeaderActions) ||
    threadMenuItems().length > 0 ||
    showPaneClose();
  const hasLayoutActions = () => showSplitToggle() || showAuxToggle();

  const desktopWelcome = () => isPrimarySlot && !compactLayout() && !model.ownSessionId();
  const hasMeta = () =>
    Boolean(model.subtitle?.()) ||
    (Boolean(model.ownSessionId()) && Boolean(model.workspaceLabel() || model.deviceLabel()));

  const commitInlineRename = () => {
    const id = model.ownSessionId();
    const next = runtime.renameValue().trim();
    if (id && next) {
      const summary = model.sessionSummary();
      const row = fleetSessionRow(model.deviceId(), id);
      void renameSessionTarget(
        {
          sessionId: id,
          deviceId: model.deviceId(),
          workspaceId: model.workspaceId() ?? summary?.workspaceId ?? row?.workspaceId ?? "",
          title: summary ? sessionTitle(summary) : row?.title || id,
        },
        next,
      );
    }
    runtime.renaming.set(false);
  };

  const menuTrigger = () => (
    <If when={threadMenuItems().length > 0}>
      <View ref={el => runtime.threadMenuAnchor.set(el)} style={{ flexShrink: 0 }}>
        <If
          when={compactLayout() && model.allowPhoneHeader}
          else={
            <IconButton
              icon="more"
              size="xs"
              active={runtime.threadMenuOpen()}
              accessibilityLabel={model.ids.threadActionsTrigger}
              tooltip={tr("nav.threadActions")}
              onPress={toggleMenu}
            />
          }
        >
          <TouchTargetButton
            icon="more"
            tone={runtime.threadMenuOpen() ? "active" : "ghost"}
            accessibilityLabel={model.ids.threadActionsTrigger}
            onPress={toggleMenu}
          />
        </If>
      </View>
    </If>
  );

  return (
    <View>
      <If when={!compact}>
        <If
          when={compactLayout() && model.allowPhoneHeader}
          else={
            <SessionHeaderBar
              testID={model.ids.headerTestID}
              workbenchTabs={isPrimarySlot && !anyRightSplitOpen()}
              paneToRight={props.paneToRight}
              leadingNavigation={isPrimarySlot}
              titleTestID={model.ids.titleTestID}
              title={() => (desktopWelcome() ? "" : model.title())}
              subtitle={model.subtitle}
              leadingIcon={model.leadingIcon}
              focused={() => anyRightSplitOpen() && focusedPane() === model.paneIndex}
              inactive={() => anyRightSplitOpen() && focusedPane() !== model.paneIndex}
              stacked={() => anyRightSplitOpen() && hasMeta()}
              bordered={() => anyRightSplitOpen() || runtime.scroll.scrolled()}
              tall={() => Boolean(model.origin() || model.importedSource())}
              hasMeta={hasMeta}
              focusAccessibilityLabel={() => (anyRightSplitOpen() ? model.ids.focusLabel : undefined)}
              onFocus={model.onFocusPane}
              breadcrumb={model.isBtw ? undefined : compactMeta => (
                <SessionBreadcrumb
                  device={model.deviceLabel}
                  deviceId={model.deviceId}
                  workspaceName={model.workspaceLabel}
                  deviceTestID={model.ids.breadcrumbDeviceTestID}
                  workspaceAccessibilityLabel={model.ids.breadcrumbWorkspaceLabel}
                  compact={compactMeta}
                />
              )}
              deviation={compactMeta => (
                <DeviationChip
                  sessionId={model.ownSessionId}
                  deviceId={model.deviceId}
                  accessibilityLabel={model.ids.deviationLabel}
                  compact={compactMeta}
                />
              )}
              actions={
                <>
                  <BackgroundCommandsButton target={bgTarget} onFocusPane={model.onFocusPane} />
                  {menuTrigger()}
                  {model.buildHeaderActions?.(runtime)}
                  <If when={showPaneClose()}>
                    <IconButton
                      icon="close"
                      size="xs"
                      accessibilityLabel={model.ids.paneCloseLabel}
                      tooltip={tr("sessions.splitClosePane")}
                      onPress={() => closeSplitPane(model.paneIndex)}
                    />
                  </If>
                  <If when={hasSessionActions() && hasLayoutActions()}>
                    <HeaderActionDivider />
                  </If>
                  <If when={showSplitToggle()}>
                    <IconButton
                      icon="columns"
                      size="xs"
                      active={false}
                      expanded={false}
                      testID="session-split-toggle"
                      accessibilityLabel={splitLabel()}
                      tooltip={splitLabel()}
                      onPress={toggleSplit}
                    />
                  </If>
                  <If when={showAuxToggle()}>
                    <SessionToolsToggleButton />
                  </If>
                </>
              }
              subline={
                <If when={Boolean(model.origin() || model.importedSource())}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                    <If when={Boolean(model.importedSource())}>
                      <Badge
                        label={externalSessionSourceLabel(model.importedSource())}
                        size="xs"
                        accessibilityLabel={tr("session.importedSource", { source: externalSessionSourceLabel(model.importedSource()) })}
                      />
                    </If>
                    <If when={model.origin()}>
                      {orig => (
                        <View
                          role="button"
                          accessibilityLabel="session-origin"
                          onPress={() => openOrigin(orig())}
                          style={{
                            alignSelf: "flex-start",
                            borderRadius: radii.xs,
                            cursor: "pointer",
                            userSelect: "none",
                            ...pressTransition(MOTION_DURATION.fast),
                          }}
                          hoverStyle={{ backgroundColor: palette().panelHover }}
                          activeStyle={tactileActiveStyle(0.98)}
                          focusVisibleStyle={focusRingStyle()}
                        >
                          <Text style={textStyle("caption")}>
                            {`${orig().title ? tr("session.origin", { title: orig().title }) : tr("session.originPlain")} ›`}
                          </Text>
                        </View>
                      )}
                    </If>
                  </View>
                </If>
              }
            />
          }
        >
          <View
            testID={model.ids.headerTestID}
            style={{
              display: shortTypingViewport() ? "none" : "flex",
              minHeight: layout.phoneTopBarHeight,
              paddingHorizontal: space.sm,
              flexDirection: "row",
              alignItems: "center",
              gap: space.xs,
              backgroundColor: palette().canvas,
            }}
          >
            <TouchTargetButton
              icon="chevron-left"
              tone="ghost"
              accessibilityLabel="session-back"
              onPress={() => navigateScene("all-sessions")}
            />
            <View style={{ flex: 1, minWidth: 0, gap: space.hair }}>
              <ConversationTitle testID={model.ids.titleTestID} lineHeight={textLineHeight(15, 20 / 15)}>
                {model.title()}
              </ConversationTitle>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                <If when={model.deviceLabel()}>
                  {device => (
                    <DeviceBadge name={device().name} kind={device().kind} exception={device().exception} />
                  )}
                </If>
                <If when={Boolean(model.importedSource())}>
                  <Badge
                    label={externalSessionSourceLabel(model.importedSource())}
                    size="xs"
                    accessibilityLabel={tr("session.importedSource", { source: externalSessionSourceLabel(model.importedSource()) })}
                  />
                </If>
              </View>
            </View>
            <BackgroundCommandsButton target={bgTarget} onFocusPane={model.onFocusPane} />
            <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0 }}>
              <TouchTargetButton
                icon="panel-right"
                tone={auxPaneOpen() ? "active" : "ghost"}
                testID="session-tools-toggle"
                accessibilityLabel={toolsLabel()}
                expanded={auxPaneOpen()}
                onPress={toggleAuxPane}
              />
              {menuTrigger()}
            </View>
          </View>
        </If>
      </If>

      <DropdownMenu
        open={runtime.threadMenuOpen() && threadMenuItems().length > 0}
        anchor={runtime.threadMenuAnchor()}
        align="end"
        items={threadMenuItems()}
        onClose={closeMenu}
      />

      <If when={runtime.renaming()}>
        <View
          style={{
            paddingHorizontal: sessionsPadX(),
            paddingVertical: space.sm,
            borderBottomWidth: 1,
            borderColor: palette().borderSubtle,
            backgroundColor: palette().canvasSubtle,
          }}
        >
          <View
            style={{
              width: "100%",
              maxWidth: contentWidth(),
              alignSelf: "center",
              flexDirection: "row",
              alignItems: "center",
              gap: space.sm,
            }}
          >
            <InputBox
              value={runtime.renameValue()}
              placeholder={model.sessionSummary()?.sessionName || tr("nav.threadName")}
              size="sm"
              autoFocus={true}
              accessibilityLabel={model.ids.renameInputLabel}
              style={{ flex: 1, minWidth: 0 }}
              onChange={value => runtime.renameValue.set(value)}
              onKeyPress={event => {
                if (event.key === "Escape") runtime.renaming.set(false);
              }}
              onSubmit={commitInlineRename}
            />
            <Button
              label={tr("common.save")}
              variant="primary"
              size="sm"
              style={compactLayout() ? { minHeight: layout.touchTarget } : undefined}
              onPress={commitInlineRename}
            />
            <Button
              label={tr("common.cancel")}
              variant="ghost"
              size="sm"
              style={compactLayout() ? { minHeight: layout.touchTarget } : undefined}
              onPress={() => runtime.renaming.set(false)}
            />
          </View>
        </View>
      </If>

      <If when={runtime.search.open()}>
        <TranscriptSearchBar search={runtime.search} ids={model.ids} />
      </If>
    </View>
  );
}

/** Single unified transcript viewport shared by Primary, Secondary Split, and BTW panes. */
function SessionPaneTranscript(props: {
  model: SessionPaneModel;
  runtime: SessionPaneRuntime;
  isPrimarySlot: boolean;
  compact: boolean;
}) {
  const { model, runtime, isPrimarySlot, compact } = props;
  const projection = runtime.projection;
  let lastSessionKey = model.ownSessionKey();
  let lastLiveTurnId = model.liveTurn()?.turnId ?? "";
  let firstViewableIndex = -1;
  let viewableCount = 0;

  const syncRailForLatest = () => {
    const rows = projection.railTurnRows();
    if (rows.length === 0) {
      if (runtime.activeRailKey() !== "") runtime.activeRailKey.set("");
      return;
    }
    if (runtime.scroll.following()) {
      const last = rows[rows.length - 1]!.key;
      if (runtime.activeRailKey() !== last) runtime.activeRailKey.set(last);
    }
  };

  const syncRailFromViewable = (viewableItems: ReadonlyArray<ViewToken<TranscriptBlockRow>>) => {
    firstViewableIndex = viewableItems[0]?.index ?? -1;
    viewableCount = viewableItems.length;
    const rows = projection.railTurnRows();
    if (rows.length === 0) {
      if (runtime.activeRailKey() !== "") runtime.activeRailKey.set("");
      return;
    }
    if (runtime.scroll.following()) {
      const last = rows[rows.length - 1]!.key;
      if (runtime.activeRailKey() !== last) runtime.activeRailKey.set(last);
      return;
    }
    const firstTurnKey = viewableItems[0]?.item?.turnKey;
    if (firstTurnKey && runtime.activeRailKey() !== firstTurnKey) {
      runtime.activeRailKey.set(firstTurnKey);
    }
  };

  const jumpToTurn = (rowKey: string) => {
    const index = rowKey ? projection.blocks().firstIndexByTurnKey.get(rowKey) : undefined;
    if (index === undefined) return;
    runtime.scroll.detachForNavigation(500);
    runtime.activeRailKey.set(rowKey);
    runtime.listRef()?.scrollToIndex({
      index,
      viewPosition: 0,
      animated: isShortHop(index, firstViewableIndex, viewableCount),
    });
  };
  runtime.jumpToTurn = jumpToTurn;

  const showEarlier = async (options?: { force?: boolean }): Promise<void> => {
    if (!model.canLoadEarlierNow(options)) return;
    runtime.scroll.detachForEarlierHistory();
    try {
      await model.loadEarlier(options);
    } catch (error) {
      if (options?.force) {
        model.setTurnError(error instanceof Error ? error.message : String(error));
      }
    }
  };

  const followTracker = createTranscriptFollowTracker(runtime.scroll);
  model.registerAutoBackfillGuard(() => runtime.scroll.following());
  cleanup(() => {
    model.registerAutoBackfillGuard(null);
    runtime.setListRef(undefined);
  });

  const loadingEmpty = () =>
    Boolean(model.ownSessionKey()) &&
    model.turnsLoading() &&
    model.turns().length === 0 &&
    !model.pendingTurnState() &&
    !model.runningTurnId() &&
    !model.liveTurn();

  const promptTriggerKey = () => {
    if (model.isBtw) return "";
    const live = model.liveTurn();
    const openKey = model.ownSessionKey();
    const liveMatches = Boolean(projection.matchingLiveTurnId());
    const pending = model.pendingTurnState();
    const pendingMatches = Boolean(pending && (!pending.sessionKey || !openKey || pending.sessionKey === openKey));
    const preview = steeringBubblesFor(openKey).at(-1);
    if (preview) return `${openKey}|turn:${preview.turnId}|steer:0`;
    return livePromptTriggerKey({
      sessionKey: openKey,
      liveTurnId: liveMatches ? live?.turnId : null,
      liveSettling: liveMatches ? Boolean(live?.settling) : false,
      pendingSubmissionId: pendingMatches ? pending?.submissionId : null,
      pendingTurnId: pendingMatches ? pending?.turnId : null,
      prompt: projection.liveUserPrompt(),
      steeredCount: projection.steeredCount(),
    });
  };
  let lastPromptKey = promptTriggerKey();

  const commitSessionSwitch = (nextStageKey: string) => {
    if (model.isBtw) {
      runtime.activeRailKey.set("");
      runtime.hoveredTurnKey.set("");
      runtime.scroll.reset();
      return;
    }
    const key = nextStageKey === "welcome" || nextStageKey === "empty" ? null : nextStageKey;
    if (key !== lastSessionKey) {
      lastSessionKey = key;
      followTracker.reset();
      runtime.hoveredTurnKey.set("");
      if (runtime.consumeTransferTarget(key)) {
        lastPromptKey = untracked(promptTriggerKey);
        lastLiveTurnId = untracked(model.liveTurn)?.turnId ?? "";
      } else {
        runtime.resetScroll();
        runtime.renaming.set(false);
        if (runtime.search.open()) {
          runtime.search.open.set(false);
          runtime.search.setQuery("");
        }
        turnChangesReview.set(null);
        // Drop per-row caches when switching sessions in single-pane mode so a
        // long day of sessions does not accumulate them (without clobbering a
        // sibling pane in split view).
        if (!anyRightSplitOpen()) {
          untracked(() => {
            resetExpandedCards();
            resetFullReplySignals();
            liveStreamedTurnIds.clear();
            resetThinkingOverrides();
            resetExpandedUserMessages();
          });
        }
      }
    }
    if (projection.isEmpty()) {
      runtime.scroll.scrolled.set(false);
    }
  };

  effect(() => {
    if (projection.isEmpty()) {
      runtime.scroll.scrolled.set(false);
    }
  });

  // Whenever a new prompt (text, image, reference, or mid-turn steer) starts,
  // re-lock follow mode and scroll to the latest tail — except during an in-place
  // split-pane transfer where the incoming pane keeps its restored scroll position.
  effect(() => {
    const key = promptTriggerKey();
    if (key && key !== lastPromptKey) {
      lastPromptKey = key;
      const pendingTransfer = runtime.pendingTransferTarget();
      if (pendingTransfer && untracked(model.ownSessionKey) === pendingTransfer) {
        return;
      }
      runtime.jumpToEnd(false);
    } else if (!key) {
      lastPromptKey = "";
    }
  });

  // Structural transcript changes: coalesce bottom-following into one frame when
  // following is locked, while preserving scroll position on earlier-turn prepends
  // or folded process group expansions.
  effect(() => {
    const blocks = projection.blocks();
    const currentLiveId = projection.matchingLiveTurnId();
    if (!model.isBtw) {
      if (currentLiveId) {
        liveStreamedTurnIds.add(currentLiveId);
        lastLiveTurnId = currentLiveId;
      } else if (lastLiveTurnId) {
        markRecentlySettledTurn(lastLiveTurnId);
        lastLiveTurnId = "";
      }
    }
    syncRailForLatest();
    followTracker.observe({
      sessionId: model.isBtw ? model.stageKey() : model.ownSessionId(),
      deviceId: model.deviceId(),
      blocks,
      liveTurnId: currentLiveId,
      liveRoundCount: projection.liveRoundCount(),
      liveStepCount: projection.liveStepCount(),
      steeredCount: projection.steeredCount(),
      awaitingResponse: projection.awaitingResponse(),
    });
  });

  const turnChangesTarget = () => {
    const sid = model.contextSessionId();
    if (!sid) return undefined;
    return {
      sessionId: sid,
      workspaceId: model.workspaceId() ?? undefined,
      workspacePath: model.workspaceRoot() || undefined,
    };
  };

  return (
    <SessionTranscriptList
      pane={model.paneIndex}
      composer={runtime.slash.pane}
      stageTestID={model.ids.stageTestID}
      hoveredTurnKey={runtime.hoveredTurnKey}
      searchRowKey={runtime.search.rowKey}
      turnChangesTarget={turnChangesTarget}
      isBtw={model.isBtw}
      ephemeral={model.ephemeral}
      livePane={model.livePane}
      hideRail={compact ? () => true : undefined}
      paddingHorizontal={() => projection.padX(compact)}
      sessionKey={model.stageKey}
      isLoadingEmpty={loadingEmpty}
      onCommitSession={commitSessionSwitch}
      blocks={projection.blocks}
      visibleTurnRows={projection.visibleTurnRows}
      railTurnRows={projection.railTurnRows}
      hasEarlier={model.hasEarlier}
      loadingEarlier={model.loadingEarlier}
      onLoadEarlier={opts => void showEarlier(opts)}
      scrollController={runtime.scroll}
      onListRef={el => runtime.setListRef(el)}
      onViewableItemsChange={syncRailFromViewable}
      activeRailKey={runtime.activeRailKey}
      onJumpTurn={jumpToTurn}
      railAccessibilityLabel={model.ids.railLabel}
      railTickPrefix={model.ids.railTickPrefix}
      onJumpLatest={() => runtime.jumpToEnd(!motionReduced())}
      latestAccessibilityLabel={model.ids.latestLabel}
      empty={projection.showWelcome}
      emptyView={loading => model.emptyView(loading, isPrimarySlot)}
      notice={model.transcriptNotice}
      noticeAccessibilityLabel={model.ids.noticeLabel}
      loadEarlierAccessibilityLabel={model.ids.loadEarlierLabel}
      turnError={model.getTurnError}
      onDismissTurnError={model.clearTurnError}
      sendNotice={model.sendNotice}
      sendNoticeAccessibilityLabel={model.ids.sendNoticeLabel}
      onDismissSendNotice={model.clearSendNotice}
    />
  );
}

/** Single unified composer dock shared identically by Primary, Secondary Split, and BTW panes. */
function SessionPaneComposer(props: {
  model: SessionPaneModel;
  runtime: SessionPaneRuntime;
  compact: boolean;
}) {
  const { model, runtime, compact } = props;
  runtime.slash.mount();
  model.mountEffects(runtime);

  const relevantMiniAppClaim = () => {
    if (!model.enableMiniAppClaim) return null;
    const claim = activeMiniAppChat();
    if (!claim) return null;
    const inSidebar = claim.hostMode() === "sidebar" && auxPaneOpen() && auxPaneTab() === "space";
    const inCompact = compactChatOpen() && compactChatMode() === "miniapp";
    return inSidebar || inCompact ? claim : null;
  };

  const followed = () => model.externalHistory?.history()?.kind === "source";
  const creating = () => Boolean(model.ownSessionKey() && model.externalHistory?.creating() === model.ownSessionKey());

  const togglePlus = () => {
    const next = !runtime.plusOpen();
    closePickers();
    closeMentionPopover();
    runtime.plusOpen.set(next);
  };

  const buildPlusItems = (isCollapsed: boolean, anchor: () => ViewRef | null, close: () => void): DropdownMenuItem[] => {
    const fromPlus = (action: () => void) => () => {
      close();
      action();
    };
    const items: DropdownMenuItem[] = [];
    if (model.supportsWhiteboard) {
      items.push({
        id: `${model.id}-whiteboard`,
        icon: "shapes",
        label: tr("tools.whiteboard"),
        accessibilityLabel: model.ids.plusWhiteboardLabel,
        onSelect: fromPlus(() => {
          model.onFocusPane();
          openSessionWhiteboard(boardOwnerForPane(model.paneIndex));
        }),
      });
    }
    items.push(
      {
        id: `${model.id}-pick-files`,
        icon: "paperclip",
        label: tr("chat.attach.pickFiles"),
        accessibilityLabel: model.ids.plusAttachFileLabel,
        onSelect: fromPlus(() => model.pickFiles(runtime)),
      },
      {
        id: `${model.id}-pick-images`,
        icon: "image",
        label: tr("chat.attach.pickImages"),
        accessibilityLabel: model.ids.plusAttachImageLabel,
        onSelect: fromPlus(() => model.pickImages()),
      },
      {
        id: `${model.id}-reference`,
        icon: "at",
        label: tr("sessions.referenceFile"),
        accessibilityLabel: model.ids.plusReferenceLabel,
        onSelect: fromPlus(() => openMention(model.mentionOwner)),
      },
      {
        id: `${model.id}-composer-acp`,
        icon: "agent",
        label: tr("sessions.delegateAcp"),
        accessibilityLabel: model.ids.plusAcpLabel,
        onSelect: fromPlus(() => openMention(model.mentionOwner, "acp")),
      },
    );
    if (model.supportsQuickActions && !followed()) {
      items.push({
        id: `${model.id}-actions`,
        icon: "bolt",
        label: tr("sessions.quickActions"),
        accessibilityLabel: model.ids.plusActionsLabel,
        onSelect: fromPlus(() => {
          quickActionTarget.set(runtime);
          quickActionsAnchor.set(anchor());
          closePickers("actions");
          quickActionMenuOpen.set(true);
        }),
      });
    }
    const newSessionItem = model.buildNewSessionPlusItem?.(fromPlus);
    if (newSessionItem) items.push(newSessionItem);

    const compactAgentAllowed =
      isCollapsed &&
      !followed() &&
      !model.agentHidden() &&
      (model.isBtw || !isAcpAgentType(agentTypeOf(model.contextSessionId(), model.deviceId())));
    if (compactAgentAllowed) {
      const currentAgent = agentTypeOf(model.contextSessionId(), model.deviceId());
      items.push({
        id: `${model.id}-agent`,
        icon: agentModeIcon(currentAgent),
        label: tr("sessions.agentLabel", { name: agentLabel(currentAgent) }),
        separator: true,
        accessibilityLabel: model.ids.composerAgentLabel,
        onSelect: fromPlus(() => {
          openAgentPickerFor(
            {
              pane: model.composerPane,
              paneId: model.id,
              sessionId: model.isBtw ? () => currentSideQuestionParent()?.sessionId ?? null : model.contextSessionId,
              deviceId: model.deviceId,
              workspaceId: model.workspaceId,
              workspacePath: () => model.workspaceRoot() || undefined,
              hidden: model.agentHidden,
              locked: model.agentLocked,
            },
            anchor(),
          );
        }),
      });
    }
    return items;
  };

  return (
    <SessionComposer
      pane={model.composerPane}
      paneId={model.id}
      slash={runtime.slash}
      modelAnchor={runtime.modelAnchor}
      handoff={model.handoff}
      padX={() => runtime.projection.padX(compact)}
      sessionId={model.contextSessionId}
      deviceId={model.deviceId}
      workspaceId={model.workspaceId}
      workspacePath={() => model.workspaceRoot() || undefined}
      draft={model.draft}
      placeholder={() => model.composerPlaceholder(runtime.projection)}
      disabled={model.composerDisabled}
      running={model.running}
      canSend={model.canSend}
      compact={() => compact || (model.id === "primary" && sessionsCompact())}
      images={model.images}
      files={model.files}
      references={model.references}
      onRemoveReference={model.removeReference}
      attachmentNotice={model.attachmentNotice}
      attachmentIdPrefix={model.ids.attachmentIdPrefix}
      onRemoveImage={model.removeImage}
      onRemoveFile={model.removeFile}
      onSubmit={() => {
        if (followed()) {
          void model.sendMessage(model.draft(), undefined, undefined, runtime);
        } else {
          void runtime.slash.submit();
        }
      }}
      onSteer={model.isBtw ? undefined : () => void runtime.slash.submit("immediate")}
      onStop={() => void model.stopTurn()}
      onFocusPane={model.onFocusPane}
      onPaste={(event, insertText) => void model.handlePaste(event, insertText, runtime)}
      dragActive={runtime.fileDragActive}
      onFileDrop={event => model.handleFileDrop(event, runtime)}
      cardRef={el => runtime.cardAnchor.set(el)}
      inputRef={el => runtime.setInputRef(el)}
      autoFocus={model.autoFocusComposer}
      inputAccessibilityLabel={model.ids.composerInputLabel}
      promptRefPrefix={model.ids.composerPromptRefPrefix}
      acceptSuggestionLabel={model.ids.acceptSuggestionLabel}
      acpSteerTestID={model.ids.acpSteerTestID}
      sendAccessibilityLabel={model.ids.composerSendLabel}
      stopAccessibilityLabel={model.ids.composerStopLabel}
      plusAccessibilityLabel={model.ids.composerPlusLabel}
      agentAccessibilityLabel={model.ids.composerAgentLabel}
      modelAccessibilityLabel={model.ids.composerModelLabel}
      reasoningAccessibilityLabel={model.ids.composerReasoningLabel}
      permissionAccessibilityLabel={model.ids.composerPermissionLabel}
      permissionWarningAccessibilityLabel={model.ids.composerPermissionWarningLabel}
      contextAccessibilityLabel={model.ids.composerContextLabel}
      plusOpen={runtime.plusOpen}
      plusAnchor={runtime.plusAnchor}
      onTogglePlus={togglePlus}
      plusItems={buildPlusItems}
      showAgentPicker={!followed() && !model.agentHidden()}
      agentHidden={model.agentHidden}
      agentLocked={model.agentLocked}
      showModelPicker={!followed()}
      showReasoning={!followed()}
      showPermissionShield={!followed()}
      onOpenPermissionPicker={model.onOpenPermissionPicker}
      showContextRing={!followed()}
      promptSuggestion={() => (followed() ? "" : model.promptSuggestion())}
      onAcceptPromptSuggestion={() => {
        model.acceptPromptSuggestion(runtime);
      }}
      onInputChange={(next, caret) => {
        model.draft.set(next);
        syncInlineMention(next, caret, false, model.mentionOwner);
      }}
      onFocusChange={focused => runtime.focused.set(focused)}
      onSelectionChange={end => syncInlineMention(model.draft(), end, true, model.mentionOwner)}
      onCaretMove={bounds => runtime.caretBounds.set(bounds)}
      onKeyPress={key => {
        if (mentionOpen() && mentionInline() && mentionPane() === model.id) {
          handleMentionKeyNavigation(key);
          return;
        }
        if (!followed()) runtime.slash.handleKey(key);
      }}
      header={
        model.supportsGoal || model.supportsQueue ? (
          <>
            <If when={model.supportsGoal}>
              <GoalStrip
                prefix={model.ids.goalPrefix}
                embedded
                target={() => {
                  const id = model.ownSessionId();
                  return id ? { sessionId: id, deviceId: model.deviceId(), workspaceId: model.workspaceId() } : null;
                }}
              />
            </If>
            <If when={model.supportsQueue}>
              <SessionQueuedPanel model={model} runtime={runtime} />
            </If>
          </>
        ) : undefined
      }
      aboveCard={
        <>
          <If when={relevantMiniAppClaim()}>
            {claim => (
              <View style={{ flexDirection: "row", alignItems: "center", paddingBottom: space.xs }}>
                <If
                  when={!miniAppChatDetached()}
                  else={
                    <View
                      role="button"
                      accessibilityLabel="miniapp-chat-reattach"
                      onPress={() => reattachMiniAppChat()}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: space.chip,
                        paddingHorizontal: space.sm,
                        paddingVertical: space.xs,
                        borderRadius: radii.pill,
                        backgroundColor: palette().surfaceTertiary,
                        cursor: "pointer",
                      }}
                    >
                      <Icon name="layout-grid" size={12} color={palette().textMuted} />
                      <Text style={textStyle("caption", { color: palette().textSecondary })}>
                        {tr("spaces.chat.reattach", { name: claim().title || claim().appName })}
                      </Text>
                    </View>
                  }
                >
                  <View
                    testID="miniapp-chat-link-chip"
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: space.chip,
                      paddingLeft: space.sm,
                      paddingRight: space.xs,
                      paddingVertical: space.hair,
                      borderRadius: radii.pill,
                      backgroundColor: palette().surfaceTertiary,
                    }}
                  >
                    <Icon name="layout-grid" size={12} color={palette().accent} />
                    <Text style={textStyle("caption", { color: palette().text })}>
                      {tr("spaces.chat.linked", { name: claim().title || claim().appName })}
                    </Text>
                    <IconButton
                      icon="close"
                      size="xs"
                      accessibilityLabel="miniapp-chat-detach"
                      tooltip={<TooltipBubble shape="pill" text={tr("spaces.chat.detach", { name: claim().title || claim().appName })} />}
                      onPress={() => detachMiniAppChat()}
                    />
                  </View>
                </If>
              </View>
            )}
          </If>
          <If when={model.externalHistory?.history()}>
            {history => (
              <ExternalHistoryBanner
                history={history()}
                sessionKey={model.ownSessionKey()}
                sessionId={model.ownSessionId()}
                deviceId={model.deviceId()}
                workspaceId={model.workspaceId()}
                creating={creating()}
                onOpen={(id, device, workspace) => model.selectSession(id, device, workspace)}
              />
            )}
          </If>
          <If when={model.supportsAcpResumeBanner ? acpResumeErrorForSession(model.ownSessionId(), model.deviceId()) : ""}>
            {reason => (
              <View
                testID="acp-resume-degraded-banner"
                style={{
                  flexDirection: "row",
                  alignItems: "flex-start",
                  paddingHorizontal: space.md,
                  paddingVertical: space.xs,
                  gap: space.sm,
                }}
              >
                <View style={{ height: textLineHeight(12, 1.45), justifyContent: "center", flexShrink: 0 }}>
                  <Icon name="warning" size={14} color={stateColor("needs_you")} />
                </View>
                <View style={{ flex: 1, minWidth: 0, gap: space.hair }}>
                  <Text style={{ ...textStyle("caption", { color: palette().text }), fontWeight: uiFontWeight("500") }}>
                    {tr("sessions.acpResumeDegradedTitle")}
                  </Text>
                  <Text style={textStyle("caption", { color: palette().textMuted })}>
                    {`${localizeHostError(reason())} ${tr("sessions.acpResumeDegradedHint")}`}
                  </Text>
                </View>
              </View>
            )}
          </If>
          <If when={model.supportsQueue}>
            <SessionQueueHostNotice model={model} />
          </If>
        </>
      }
      belowCard={
        <If when={!model.isBtw && model.composerDisabled() && !creating()}>
          <View style={{ paddingHorizontal: space.chip, flexDirection: "row", alignItems: "center" }}>
            <Text
              style={{
                ...textStyle("caption"),
                flex: 1,
                minWidth: 0,
                numberOfLines: 1,
                textOverflow: "ellipsis",
              }}
            >
              {offlineNoticeTextFor(model.deviceId()) || tr("sessions.noSessionSelected")}
            </Text>
          </View>
        </If>
      }
    />
  );
}

/**
 * The ONE unified full-featured Session Page component (browser-tab model).
 * Single-pane, split-pane left, split-pane right, and `/btw` side/sheet panes
 * are all instances of this exact component — zero UI forks, zero special-case
 * stripped-down secondary copies.
 */
function SessionPane(props: {
  model: SessionPaneModel;
  isPrimarySlot: boolean;
  paneToRight: () => boolean;
  auxPaneHosted?: boolean;
  compact?: boolean;
  style: () => ViewStyle;
  controlInsets?: () => ViewStyle;
  interactive?: () => boolean;
}) {
  const model = props.model;
  const compact = Boolean(props.compact);

  let inputRef: ComposerInputHandle | undefined;
  let listRef: ListRef | undefined;
  let pendingTransferKey: string | null = null;

  const cardAnchor = signal<ViewRef | null>(null);
  const modelAnchor = signal<ViewRef | null>(null);
  const plusAnchor = signal<ViewRef | null>(null);
  const plusOpen = signal(false);
  const caretBounds = signal<Bounds | null>(null);
  const focused = signal(false);
  const fileDragActive = signal(false);
  const queueCollapsed = signal(false);
  const threadMenuOpen = signal(false);
  const threadMenuAnchor = signal<ViewRef | null>(null);
  const renaming = signal(false);
  const renameValue = signal("");
  const copiedTranscript = signal(false);
  const hoveredTurnKey = signal("");
  const activeRailKey = signal("");

  const projection = model.createProjection();
  const scroll = createTranscriptScrollController({
    onAtBottom: () => {
      const rows = projection.railTurnRows();
      if (rows.length > 0) {
        const last = rows[rows.length - 1]!.key;
        if (activeRailKey() !== last) activeRailKey.set(last);
      } else if (activeRailKey() !== "") {
        activeRailKey.set("");
      }
      model.resumeAutoBackfill({ onlyIfPaused: true });
    },
    onScrollStart: () => {
      if (hoveredTurnKey()) hoveredTurnKey.set("");
    },
  });

  const search = createPaneTranscriptSearch({
    blocks: projection.blocks,
    scroll,
    getListRef: () => listRef,
    focusComposer: () => inputRef?.focus(),
    canOpen: model.canSearch,
  });

  const runtime: SessionPaneRuntime = {
    id: model.id,
    paneIndex: model.paneIndex,
    model,
    inputRef: () => inputRef,
    setInputRef: ref => { inputRef = ref; },
    focusInput: () => inputRef?.focus(),
    cardAnchor,
    modelAnchor,
    plusAnchor,
    plusOpen,
    caretBounds,
    focused,
    fileDragActive,
    queueCollapsed,
    threadMenuOpen,
    threadMenuAnchor,
    renaming,
    renameValue,
    copiedTranscript,
    hoveredTurnKey,
    activeRailKey,
    scroll,
    listRef: () => listRef,
    setListRef: ref => { listRef = ref; },
    search,
    slash: null as unknown as ComposerSlash,
    projection,
    jumpToEnd: (animated = false) => scroll.jumpToEnd({ animated }),
    jumpToTurn: () => {},
    revealTurnId: turnId => {
      const index = projection.blocks().firstIndexByTurnId.get(turnId);
      if (index === undefined) return false;
      scroll.detachForNavigation(200);
      listRef?.scrollToIndex({ index, viewPosition: 0, animated: false });
      return true;
    },
    transferSnapshot: () => ({
      scroll: scroll.snapshot(),
      activeRailKey: untracked(activeRailKey),
      queueCollapsed: untracked(queueCollapsed),
      search: search.snapshot(),
    }),
    restoreTransferSnapshot: snap => {
      scroll.restore(snap.scroll);
      activeRailKey.set(snap.activeRailKey);
      queueCollapsed.set(snap.queueCollapsed);
      search.restore(snap.search);
    },
    prepareTransferTarget: nextKey => {
      pendingTransferKey = nextKey;
    },
    consumeTransferTarget: nextKey => {
      if (nextKey && nextKey === pendingTransferKey) {
        pendingTransferKey = null;
        return true;
      }
      pendingTransferKey = null;
      return false;
    },
    pendingTransferTarget: () => pendingTransferKey,
    resetScroll: () => {
      scroll.reset();
      hoveredTurnKey.set("");
      activeRailKey.set("");
    },
  };

  runtime.slash = createComposerSlash({
    id: model.id,
    index: model.paneIndex,
    isBtw: model.isBtw,
    sessionId: model.contextSessionId,
    sessionKey: model.contextSessionKey,
    deviceId: model.deviceId,
    workspaceId: model.workspaceId,
    workspace: model.workspace,
    draft: model.draft,
    images: model.images,
    files: model.files,
    references: model.references,
    running: model.runningTurnId,
    pending: model.pendingTurnState,
    handoff: model.handoff ? () => model.handoff!() : undefined,
    anchor: cardAnchor,
    modelAnchor: () => modelAnchor() ?? plusAnchor(),
    getInputRef: () => inputRef,
    focus: () => inputRef?.focus(),
    focused,
    error: model.setTurnError,
    reloadTurns: model.reloadTurns,
    send: (text, policy, expansion) => model.sendMessage(text, policy, expansion, runtime),
  });

  paneRuntimes.set(model.id, runtime);
  watchPaneBackgroundCommands(() => {
    const id = model.ownSessionId();
    return id ? { sessionId: id, deviceId: model.deviceId() } : null;
  });

  cleanup(() => {
    if (paneRuntimes.get(model.id) === runtime) paneRuntimes.delete(model.id);
    if (quickActionTarget() === runtime) quickActionTarget.set(null);
    search.dispose();
    scroll.dispose();
    hoveredTurnKey.set("");
    listRef = undefined;
    inputRef = undefined;
  });

  const padX = () => projection.padX(compact);
  const column = createSessionColumn(padX);

  return (
    <SessionColumnWidth.Provider value={column.width}>
      <SessionPaneShell
        column={column}
        widthSession={() => compact ? null : model.contextSessionKey()}
        testID={compact ? undefined : model.ids.paneTestID}
        controlsTestID={model.ids.controlsTestID}
        accessibilityLabel={model.ids.accessibilityLabel}
        interactive={props.interactive}
        onInteract={model.onFocusPane}
        controlInsets={props.controlInsets}
        style={props.style}
        header={
          <SessionPaneHeader
            model={model}
            runtime={runtime}
            isPrimarySlot={props.isPrimarySlot}
            paneToRight={props.paneToRight}
            auxPaneHosted={props.auxPaneHosted}
            compact={compact}
          />
        }
        banners={model.buildBanners(runtime, compact)}
        transcript={
          <If when={!model.showEmptyPicker()} else={<SecondaryEmptyPicker />}>
            <SessionPaneTranscript
              model={model}
              runtime={runtime}
              isPrimarySlot={props.isPrimarySlot}
              compact={compact}
            />
          </If>
        }
        preComposer={
          <If when={Boolean(model.ownSessionId())}>
            <>
              <If when={!model.isBtw}>
                <SessionOfflineNotice deviceId={model.deviceId} accessibilityLabel={model.ids.offlineNoticeLabel} />
              </If>
              <PermissionPrompts sessionId={model.ownSessionId} deviceId={model.deviceId} padX={padX} />
              <QuestionPrompts
                items={() => questionsForSession(model.ownSessionId(), model.deviceId())}
                device={model.deviceLabel}
                padX={padX}
              />
              <If when={model.supportsReviews}>
                <>
                  <SessionReviewNotes
                    sessionKey={model.ownSessionKey}
                    padX={padX}
                    sendMessage={text => model.sendMessage(text, undefined, undefined, runtime)}
                  />
                  <ReviewQueue target={() => reviewParentTarget(model.paneIndex)} padding={padX} width={column.width} />
                  <ReviewProgressInPane pane={model.paneIndex} padX={padX} />
                  <SessionReviewRecords target={() => reviewParentTarget(model.paneIndex)} padding={padX} width={column.width} />
                </>
              </If>
            </>
          </If>
        }
        composer={
          <If when={model.hasSession()}>
            <SessionPaneComposer model={model} runtime={runtime} compact={compact} />
          </If>
        }
      />
      <ComposerSlashOverlay slash={runtime.slash} />
    </SessionColumnWidth.Provider>
  );
}

type SessionsSceneProps = { overlayInset?: () => { side: "left" | "right"; width: number } | null; auxPaneHosted?: boolean };

export function SessionsScene(props: SessionsSceneProps = {}) {
  return <UiTheme.Provider value={componentAppearance()}>
    <SessionWorkspace overlayInset={props.overlayInset} auxPaneHosted={props.auxPaneHosted} />
  </UiTheme.Provider>;
}

function SessionWorkspace(props: SessionsSceneProps) {
  const primaryPane = createRegularSessionPaneModel(PRIMARY_SLOT);
  const secondaryPane = createRegularSessionPaneModel(SECONDARY_SLOT);
  const btwDesktopPane = createBtwSessionPaneModel(false);
  const btwCompactPane = createBtwSessionPaneModel(true);

  followSearchRevealRequests();
  useSessionExtras(); // wave22-p5
  cleanup(onSplitPaneTransfer(event => {
    turnChangesReview.set(null);
    const p = paneRuntimes.get("primary");
    const s = paneRuntimes.get("secondary");
    p?.hoveredTurnKey.set("");
    s?.hoveredTurnKey.set("");
    untracked(() => remapPaneUiStateForTransfer(event.kind));
    if (p && s) {
      const pSnap = p.transferSnapshot();
      const sSnap = s.transferSnapshot();
      p.prepareTransferTarget(event.previousSecondaryKey);
      p.restoreTransferSnapshot(sSnap);
      if (event.kind === "swap") {
        s.prepareTransferTarget(event.previousPrimaryKey);
        s.restoreTransferSnapshot(pSnap);
      }
    } else if (p) {
      p.prepareTransferTarget(event.previousSecondaryKey);
      p.resetScroll();
    }
  }));
  effect(() => {
    const seq = composerFocusRequest();
    if (seq > 0) {
      queueMicrotask(() => focusedPaneRuntime()?.focusInput());
    }
  });
  bindShortcutById(
    "search.inView",
    () => {
      const rt = focusedPaneRuntime();
      if (!rt || !rt.model.canSearch()) return false;
      rt.search.openSearch();
      return true;
    },
    { active: () => Boolean(focusedPaneRuntime()?.model.canSearch()) },
  );
  let wasBtwSplitOpen = untracked(sideQuestionOpen);
  effect(() => {
    const btwOpen = sideQuestionOpen();
    if (btwOpen && !wasBtwSplitOpen) {
      setSessionSplitRatio(SESSION_SPLIT_DEFAULT_RATIO);
    }
    wasBtwSplitOpen = btwOpen;
    if (btwOpen && splitPaneOpen()) {
      closeSplitPane(1);
    }
  });
  const showSecondarySplit = () => splitPaneOpen() && !compactLayout();
  const showBtwSplit = () => !showSecondarySplit() && sideQuestionOpen() && !compactLayout();
  const showSplit = () => showSecondarySplit() || showBtwSplit();
  const hasConversation = () => Boolean(activeSessionId());
  const reserveSpaceForPanes = () => showSplit() || !hasConversation();
  const overlayInset = () => {
    const inset = props?.overlayInset?.();
    return { paddingLeft: inset?.side === "left" ? inset.width : undefined,
      paddingRight: inset?.side === "right" ? inset.width : undefined };
  };
  effect(() => sessionOverlayWidth.set(props?.overlayInset?.()?.width ?? 0));
  cleanup(() => sessionOverlayWidth.set(0));
  const dividerNear = signal(false);
  let dividerLeaveTimer: ReturnType<typeof setTimeout> | null = null;
  const enterDividerNear = () => {
    if (dividerLeaveTimer) {
      clearTimeout(dividerLeaveTimer);
      dividerLeaveTimer = null;
    }
    dividerNear.set(true);
  };
  const leaveDividerNear = () => {
    if (dividerLeaveTimer) clearTimeout(dividerLeaveTimer);
    dividerLeaveTimer = setTimeout(() => {
      dividerLeaveTimer = null;
      dividerNear.set(false);
    }, 200);
  };
  cleanup(() => {
    if (dividerLeaveTimer) {
      clearTimeout(dividerLeaveTimer);
      dividerLeaveTimer = null;
    }
  });
  effect(() => {
    if (splitDragging() || !showSecondarySplit()) {
      if (dividerLeaveTimer) {
        clearTimeout(dividerLeaveTimer);
        dividerLeaveTimer = null;
      }
      dividerNear.set(false);
    }
  });
  const canSwapSplit = () =>
    showSecondarySplit() && Boolean(activeSessionId()) && Boolean(secondarySessionId()) && !splitDragging();
  let splitDragStartRatio: number | null = null;
  let splitDragAccumPx = 0;

  return (
    <View
      onLayout={event => {
        const width = event.bounds.size.width;
        if (width > 0 && Math.abs(width - sessionsPaneWidth()) > 1) {
          sessionsPaneWidth.set(width);
        }
      }}
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        flexDirection: showSplit() ? "row" : "column",
        backgroundColor: palette().canvas,
        ...(reserveSpaceForPanes() ? overlayInset() : {}),
      }}
    >
      <SessionPane
        model={primaryPane}
        isPrimarySlot={true}
        paneToRight={showSplit}
        auxPaneHosted={props?.auxPaneHosted}
        interactive={() => anyRightSplitOpen()}
        controlInsets={() => (reserveSpaceForPanes() ? {} : overlayInset())}
        style={() => ({
          flexGrow: showSplit() ? sessionSplitRatio() : 1,
          flexShrink: 1,
          flexBasis: 0,
          minWidth: showSplit() ? SESSION_PANE_MIN_WIDTH : 0,
        })}
      />

      <If when={showSplit()}>
        <View
          onMouseEnter={enterDividerNear}
          onMouseLeave={leaveDividerNear}
          style={{
            position: "relative",
            width: 9,
            flexShrink: 0,
            alignItems: "center",
            justifyContent: "center",
            zIndex: 4,
          }}
        >
          <If when={canSwapSplit()}>
            <View
              testID="split-divider-proximity-left"
              onMouseEnter={enterDividerNear}
              onMouseLeave={leaveDividerNear}
              onPress={() => focusPane(0)}
              style={{
                position: "absolute",
                left: -18,
                width: 18,
                height: 120,
                backgroundColor: "transparent",
                zIndex: 1,
              }}
            />
            <View
              testID="split-divider-proximity-right"
              onMouseEnter={enterDividerNear}
              onMouseLeave={leaveDividerNear}
              onPress={() => focusPane(1)}
              style={{
                position: "absolute",
                right: -18,
                width: 18,
                height: 120,
                backgroundColor: "transparent",
                zIndex: 1,
              }}
            />
          </If>
          <SplitHandle
            surface="canvas"
            accessibilityLabel="session-split-handle"
            style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0, zIndex: 2 }}
            onDragStateChange={dragging => {
              if (dragging) {
                splitDragStartRatio = sessionSplitRatio();
                splitDragAccumPx = 0;
              } else {
                splitDragStartRatio = null;
                splitDragAccumPx = 0;
              }
            }}
            onDelta={delta => {
              splitDragAccumPx += delta;
              const total = Math.max(400, sessionsInteractiveWidth());
              const base = splitDragStartRatio ?? sessionSplitRatio();
              setSessionSplitRatio(base + splitDragAccumPx / total);
            }}
            onReset={() => setSessionSplitRatio(SESSION_SPLIT_DEFAULT_RATIO)}
          />
          <If when={canSwapSplit() && dividerNear()}>
            <NativeButton
              tooltip={resolveTooltip(tr("sessions.splitSwap"))}
              accessibilityLabel="split-divider-swap"
              onMouseEnter={enterDividerNear}
              onMouseLeave={leaveDividerNear}
              onPress={() => swapSplitPanes()}
              style={{
                position: "absolute",
                left: -8,
                width: 24,
                height: 24,
                zIndex: 3,
                borderRadius: radii.pill,
                borderCurve: "continuous",
                borderWidth: 1,
                borderColor: palette().borderSubtle,
                backgroundColor: palette().surfaceElevated,
                boxShadow: elevationShadow(1),
                alignItems: "center",
                justifyContent: "center",
                cursor: "pointer",
                userSelect: "none",
                ...pressTransition(MOTION_DURATION.fast),
              }}
              hoverStyle={{
                backgroundColor: palette().panelHover,
                borderColor: palette().borderStrong,
              }}
              activeStyle={tactileActiveStyle(0.94)}
              focusVisibleStyle={baseFocusRingStyle()}
            >
              <Icon name="arrow-left-right" size={12} color={palette().textSecondary} />
            </NativeButton>
          </If>
        </View>
        <If
          when={showSecondarySplit()}
          else={
            <SessionPane
              model={btwDesktopPane}
              isPrimarySlot={false}
              paneToRight={() => false}
              auxPaneHosted={props?.auxPaneHosted}
              style={() => ({
                flexGrow: 1 - sessionSplitRatio(),
                flexShrink: 1,
                flexBasis: 0,
                minWidth: SESSION_PANE_MIN_WIDTH,
              })}
            />
          }
        >
          <SessionPane
            model={secondaryPane}
            isPrimarySlot={false}
            paneToRight={() => false}
            auxPaneHosted={props?.auxPaneHosted}
            style={() => ({
              flexGrow: 1 - sessionSplitRatio(),
              flexShrink: 1,
              flexBasis: 0,
              minWidth: SESSION_PANE_MIN_WIDTH,
            })}
          />
        </If>
      </If>

      <ModalDialog
        open={sideQuestionOpen() && compactLayout()}
        title={tr("btw.title")}
        size="lg"
        accessibilityLabel="side-question-compact-sheet"
        onClose={() => requestSideQuestionClose()}
        keepsInputOnClose
      >
        <View style={{ minHeight: 340, maxHeight: 560 }}>
          <SessionPane
            model={btwCompactPane}
            isPrimarySlot={false}
            paneToRight={() => false}
            compact={true}
            interactive={() => false}
            style={() => ({ flex: 1 })}
          />
        </View>
      </ModalDialog>

      <ComposerOverlays />
      <ReviewLauncherDialog />
      <MessageHistoryDialog />
      <SessionExtrasDialogs />
      <SessionUsageDialog />
      <ExternalSlashDialogs />
      <TurnChangesDiffModal
        review={turnChangesReview}
        onSelectFile={filePath => {
          const current = turnChangesReview();
          if (current) turnChangesReview.set({ ...current, selectedPath: filePath });
        }}
        onOpenFile={filePath => openSessionPath(filePath, focusedPane())}
        onClose={() => turnChangesReview.set(null)}
      />
    </View>
  );
}

import { WorkspaceIndexStatus } from "../ui/WorkspaceIndexStatus";
import {
  batch,
  cleanup,
  Clipboard,
  computed,
  effect,
  fontScale,
  horizontalSizeClass,
  platform,
  safeArea,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  type InputRef,
  type JSX,
  type ScrollRef,
  type ViewRef,
} from "nsh";
import { Input, TextView } from "nsh/base";
// wave22-p3: Settings › Pet (desktop pet and desktop cards)
import { Picker } from "nsh";
import { Buffer } from "buffer";
import {
  companionAvailableHere,
  externalCompanionAvailableHere,
  companionBusy,
  companionEnabled,
  companionNotice,
  desktopCardsEnabled,
  importCompanionPetArchive,
  loadCompanionPets,
  loadCompanionSettings,
  setCompanionEnabled,
  setDesktopCardsEnabled,
} from "../companionStore";
import { PetCharacterGrid } from "../ui/companion";
import { STATIC_MARKDOWN_OPTIONS, createMarkdownCodeActions, createMarkdownStyles } from "../ui/markdown";
import { readChatCatalogForDevice } from "../modelStore";
import { modelPickerCatalog } from "../ui/modelPickerCatalog";
import { backendConnection, entryDeviceId, fleetActive, invokeCommand, windowShellId } from "../bridge";
import { fleetDeviceById, fleetDevices, refreshFleetNavigator } from "../fleetStore";
import { confirmBtwClose, setConfirmBtwClose } from "../btwStore";
import { isCommandUnavailable } from "../hostCommands";
import { externalBrowserAction, externalBrowserUnsupported } from "../browserControlStore";
import { isDeviceOnThisMachine, isRemotePeerContext } from "../shared/deviceScope";
import { isRemoteWorkspace } from "../shared/workspaceUtils";
import { errorMessageOf } from "../shared/errorUtils";
import { SnapshotColumns, SnapshotMetrics, SnapshotWorkspaceRow, UnidentifiedSnapshots } from "./SnapshotStorageView";
import { ImageGenerationSettings } from "./ImageGenerationSettings";
import type { UsageActivityCell, UsageActivityView } from "../usageActivity";
import { StateMark, deviceGlyphIcon, stateColor } from "../ui/fleet";
import { CaptionDragStrip } from "../ui/titleBar";
import { AccountDevicesPage } from "./AccountDevicesPage";
import { WebSearchProtocol } from "./WebSearchProtocol";
import { ExternalAppHooks, ExternalAppSkills, externalSkillRows, type ExternalAppHookBatchState } from "./ExternalAppAssets";
import { ExternalAppBatchActions } from "./ExternalAppBatch";
import { ExternalAppInstructions } from "./ExternalAppInstructions";
import { ExternalResourceOverview, externalResourceCategoryLabel, matchesExternalResource,
  type ExternalResourceDetail, type ExternalResourceStatus } from "./ExternalResourceOverview";
import { ExternalResourceDetails, ExternalResourceTable, ExternalResourceTableRow, ExternalResourceToolbar } from "./ExternalResourceTable";
import { skillsCatalogContextKey, skillsError, skillsLoadedKey, skillsLoading } from "../skillsCatalogStore";
import { ExternalAppPets, type ExternalPetCatalogSummary } from "./ExternalAppPets";
import { ExternalRuntimeReviewSections } from "./ExternalRuntimeReview";
import { ExternalRuntimeInventory } from "./ExternalRuntimeInventory";
import { McpServerList } from "./McpServerList";
import { JsonConfigDialog } from "./JsonConfigDialog";
import { McpJsonEditor } from "./McpJsonEditor";
import { McpServerEditor } from "./McpServerEditor";
import { McpImportDialog } from "./McpImportDialog";
import { ExternalMcpImportGroup } from "./ExternalMcpImports";
import { Bar, Grid, Plot, PlotAxis } from "nsh/base/plot";
import { UsageCalendar, usageCalendarColors } from "../ui/UsageCalendar";
import { CalendarHeatmapLegend } from "../../../../design-system/packages/nsh-ui/src/calendar";
import {
  EXTERNAL_SESSION_NAMES,
  canSetSessionDiscovery,
  externalImportApplications,
  externalBlock,
  externalDiscoveryError,
  externalDiscoverySaving,
  externalError,
  externalLoadState,
  externalSnapshot,
  externalSourceControl,
  externalSourceControlBusy,
  externalSourceControlError,
  loadExternalImport,
  loadExternalSessionDiscovery,
  loadRemovedSessions,
  mcpImportBusy,
  externalMcpNotice,
  mcpImportPlan,
  readExternalSourceControl,
  removedRestoreBusy,
  removedRestoreFailed,
  removedSessionKey,
  removedSessions,
  removedSessionsState,
  restoreRemovedSession,
  sessionDiscoveryBusy,
  sessionDiscoveryConfig,
  sessionDiscoveryError,
  sessionDiscoveryLoad,
  setAutomaticDiscovery,
  setSessionDiscovery,
  syncExternalImportScope,
  type ExternalCatalogKind,
  type ExternalCatalogItem,
} from "../externalImportStore";
import { ProductBrandIcon } from "../ui/ProductBrandIcon";
import {
  INSIGHTS_DAY_OPTIONS,
  accountStatus,
  activeInsightsReport,
  cancelInsights,
  closeInsightsModal,
  generateInsightsReport,
  insightsCancelling,
  insightsDays,
  insightsError,
  insightsGenerating,
  insightsLoading,
  insightsMetas,
  insightsModalOpen,
  insightsModel,
  insightsNotice,
  insightsProgress,
  isAccountSignedIn,
  loadAccountState,
  loadLatestInsights,
  openInsightsReport,
  revealInsightsHtml,
  selectedInsightsPath,
} from "../homeStore";
import { accountDisplay } from "../accountDisplay";
import {
  ACP_PERMISSION_MODES,
  acpBusy,
  acpClients,
  acpJsonDirty,
  acpJsonNotice,
  acpJsonOpen,
  acpJsonText,
  acpJsonReady,
  acpJsonSaving,
  canSaveAcpJson,
  acpListError,
  acpNotice,
  acpProbing,
  acpProbes,
  acpPresetStatus,
  acpRowStatus,
  availableAcpPresets,
  addAcpPreset,
  downloadAcpAdapter,
  acpSupported,
  closeAcpJson,
  editAcpJson,
  enterAcpSettings,
  installAcpClient,
  loadAcpClients,
  openAcpJson,
  probeAcpClients,
  saveAcpJson,
  setAcpPermissionMode,
  stopAcpClient,
} from "../acpStore";
import {
  CONTENT_WIDTH_STEP,
  DEFAULT_CONTENT_WIDTH,
  MIN_CONTENT_WIDTH,
  contentWidth,
  contentWidthNotice,
  resetContentWidth,
  setContentWidth,
} from "../contentWidthStore";
import {
  ensureRuntimeLogging,
  exportDiagnosticsBundle,
  loadRuntimeLogging,
  loggingBusy,
  loggingNotice,
  revealLogFolder,
  runtimeLogging,
} from "../diagnosticsStore";
import {
  FONT_LEVELS,
  MAX_FONT_PX,
  MIN_FONT_PX,
  chooseFontLevel,
  fontLevel,
  fontNotice,
  fontPx,
  resetFontPreference,
  setCustomFontPx,
  type FontLevel,
} from "../fontPreferenceStore";
import {
  formatBytes,
  formatBucket,
  formatCount,
  formatPercent,
  formatPlural,
  formatTokens,
} from "../format";
import {
  SUPPORTED_LOCALES,
  appLocaleSaving,
  currentLocale,
  localeMeta,
  localizeHostError,
  tr,
  type AppLocale,
  type MessageKey,
} from "../i18n";
import {
  closeMcpResources,
  loadMcpResources,
  mcpResourceContent,
  mcpResourceContentBusy,
  mcpResourceQuery,
  mcpResourceSelected,
  mcpResourceVisibleRows,
  mcpResourcesBusy,
  mcpResourcesLoaded,
  mcpResourcesNotice,
  mcpResourcesRows,
  mcpResourcesServer,
  openMcpResource,
  setMcpResourceQuery,
} from "../mcpResourcesStore";
import {
  cancelMcpRemoteOAuth,
  clearMcpRemoteAuth,
  closeMcpAuth,
  closeMcpDraft,
  closeMcpImport,
  canSaveMcpDraft,
  canSaveMcpJson,
  canImportMcpServers,
  closeMcpJson,
  copyMcpOAuthUrl,
  ensureMcp,
  importMcpServers,
  loadMcpDocument,
  mcpAuthValue,
  mcpAvailable,
  mcpBusy,
  mcpDocument,
  mcpDocumentLoaded,
  mcpDraft,
  mcpDraftDirty,
  mcpImportCandidates,
  mcpImportDirty,
  mcpImportOpen,
  mcpImportReading,
  mcpJsonDirty,
  mcpJsonOpen,
  mcpListError,
  mcpLoading,
  mcpNotice,
  mcpOAuthBrowserAvailable,
  mcpOAuthBusy,
  mcpOAuthNotice,
  mcpOAuthPending,
  mcpOAuthServer,
  mcpOAuthSession,
  mcpOAuthStatusLabel,
  mcpOAuthUrlUnopened,
  mcpServerRows,
  openMcpDraft,
  openMcpImport,
  openMcpJson,
  refreshMcpServers,
  reloadMcpForDevice,
  requestCloseMcpAuth,
  saveMcpDraft,
  saveMcpJson,
  saveMcpRemoteAuth,
  setMcpAuthValue,
  startMcpRemoteOAuth,
} from "../mcpStore";
import {
  addSelectedModels,
  chosenModelIds,
  detectModelsForConfig,
  discoverySearchQuery,
  draftTestOutcome,
  mergedDiscoveredOptions,
  previewRequestUrl,
  remoteDiscoveredModels,
  remoteDiscoveryError,
  remoteDiscoveryFetched,
  remoteDiscoveryLoading,
  resetRemoteDiscovery,
  selectedDiscoveredIds,
  testDraftConnection,
  testSavedModelConnection,
  toggleDiscoveredModel,
} from "../modelDiscoveryStore";
import {
  canExpandCatalog,
  catalogProviders,
  chooseCatalogProvider,
  chooseCustomCatalogProvider,
  closeModelForm,
  chooseDefaultModel,
  defaultModelReferences,
  defaultModelSaving,
  defaultModels,
  defaultModelsNotice,
  defaultModelsLoaded,
  defaultModelsReadError,
  modelSettingsReadError,
  deleteModel,
  deleteProviderModels,
  isSelectableForCapability,
  loadDefaultModels,
  modelOptionDetail,
  modelOptionLabel,
  modelOptionText,
  selectableChatModels,
  type DefaultModelSlot,
  loadModels,
  MODEL_CATEGORIES,
  MODEL_FORMATS,
  modelDeletePending,
  openModelEditor,
  requestModelDelete,
  modelCatalog,
  modelCatalogExpanded,
  modelCatalogLoaded,
  modelCatalogNotice,
  modelCatalogProvider,
  modelCatalogQuery,
  modelDraft,
  modelFormOpen,
  modelEditorSaving,
  modelEditorError,
  providerCustomBodySupported,
  revealModelProvider,
  storedProviderGroups,
  modelUnavailableReason,
  type StoredModel,
  loadModelCatalog,
  modelSettingsLoaded,
  modelSettingsNotice,
  modelTestOutcomes,
  normalizeModelFormat,
  openModelForm,
  saveModelDraft,
  setCatalogQuery,
  setModelEnabled,
  storedModels,
  syncCatalogProviderForBaseUrl,
  updateDraft,
} from "../modelSettingsStore";
import {
  PERMISSION_ACTIONS,
  PERMISSION_EFFECTS,
  PERMISSION_MODES,
  addPermissionRule,
  approvalModels,
  approvalNotice,
  approvalSettings,
  beginRulesDraft,
  cancelFullAccess,
  choosePermissionMode,
  clearDecisionCredential,
  decisionCredential,
  decisionModel,
  discardRuleDraft,
  ensurePermissions,
  loadPermissions,
  movePermissionRule,
  patchPermissionRule,
  pendingFullAccess,
  permissionMode,
  permissionModeControl,
  permissionRuleCount,
  permissionsNotice,
  permissionsSupported,
  removePermissionRule,
  ruleDraft,
  rulesNotice,
  saveApproval,
  saveDecisionCredential,
  saveDecisionModel,
  saveRuleDraft,
  setPermissionModeControl,
  type PermissionEffect,
  type PermissionMode,
} from "../permissionPolicyStore";
import {
  canSavePoolDraft,
  closePoolDraft,
  deletePool,
  ensurePools,
  loadPools,
  openPoolDraft,
  poolBusy,
  poolDraft,
  poolDraftDirty,
  pools,
  poolsLoading,
  poolsNotice,
  poolsSupported,
  savePoolDraft,
  type ModelPool,
} from "../poolStore";
import { ModelFilterField } from "./ModelFilterField";
import { ModelPoolEditor, poolStrategyLabel } from "./ModelPoolEditor";
import {
  closeQuickActionDraft,
  deleteQuickAction,
  ensureQuickActions,
  loadQuickActions,
  moveQuickAction,
  openQuickActionDraft,
  quickActionDraft,
  quickActions,
  quickActionsNotice,
  saveQuickActionDraft,
  toggleQuickAction,
  updateQuickActionDraft,
} from "../quickActionStore";
import {
  MID_TURN_POLICIES,
  chooseMidTurnSendPolicy,
  ensureSendPolicy,
  loadSendPolicy,
  midTurnSendPolicy,
  sendPolicyNotice,
  type MidTurnSendPolicy,
} from "../sendPolicyStore";
import {
  SETTINGS_SECTIONS,
  defaultForField,
  fieldDisplay,
  loadBrowserChoices,
  fieldEmptyLabel,
  fieldHint,
  fieldLabel,
  fieldMissing,
  fieldPlaceholder,
  fieldSaving,
  fieldJustSaved,
  fieldUnit,
  generalControlSaving,
  generalControlValue,
  generalControlValues,
  loadGeneralControl,
  memoryActionBusy,
  memoryConfigLoaded,
  memoryEnabledValue,
  memorySettingsBusy,
  openMemoryFolder,
  resetMemory,
  resetMemorySettings,
  setMemoryEnabled,
  setGeneralControl,
  type GeneralControlOption,
  loadSettingsValues,
  maxForField,
  minForField,
  modelTargetForField,
  optionLabel,
  sectionNotice,
  sectionOfField,
  sectionTitle,
  setSectionNotice,
  settingsLoaded,
  settingsNotice,
  settingsValues,
  settingsValuesCurrent,
  supportsExecutionCapability,
  taskModelOffersInherit,
  writeAppLanguage,
  writeField,
  type AgentModelTarget,
  type FieldSpec,
  type SettingsPageId,
} from "../settingsStore";
import { findConfiguredTerminalShell, loadTerminalPreferences, loadTerminalShells, terminalPreferences, terminalShells } from "../terminalStore";
import {
  cleanSnapshotStorage, inspectSnapshotStorage, setConfig, unarchiveSession,
  type SessionSummary, type SnapshotPeriod, type SnapshotStorageOverview,
} from "../api";
import {
  TASK_MODEL_ROWS,
  chooseTaskModel,
  ensureTaskModels,
  loadTaskModels,
  taskModels,
  taskModelsAbsent,
  taskModelsNotice,
  taskModelsSupported,
  type TaskModelChoice,
} from "../taskModelStore";
import {
  APPEARANCE_PRESETS,
  appearanceId,
  appearanceMode,
  compactLayout,
  componentChromeAppearance,
  componentAppearance,
  componentWorkbenchAppearance,
  concentricRadius,
  controlHeight,
  designControlColors,
  fontMono,
  layout,
  palette,
  radii,
  resolvedAppearanceId,
  resolvedScheme,
  space,
  lineBoxHeight,
  textLineHeight,
  textSize,
  textStyle,
  textTracking,
  touchSlop,
  inputFontSans,
  isAppearanceId,
  selectedRowFontWeight,
  uiFontWeight,
  type AppearanceId,
} from "../theme";
import { UiTheme } from "../../../../design-system/packages/nsh-ui/src/appearance";
import { Button as SharedButton, FIELD_SAVE_MIN_WIDTH } from "../../../../design-system/packages/nsh-ui/src/controls";
import { AppearancePreviewCard, PageHeader } from "../../../../design-system/packages/nsh-ui/src/content";
import { Empty } from "../../../../design-system/packages/nsh-ui/src/feedback";
import { FieldChoiceRow } from "../../../../design-system/packages/nsh-ui/src/formLayout";
import { NavigationHeading, NavigationItem } from "../../../../design-system/packages/nsh-ui/src/navigation";
import { applyAppearance, chooseAppearancePreset, currentAppearanceSelection, setFollowSystemAppearance } from "../themeStore";
import { SIDEBAR_NAV_ENTRIES, sidebarNavEntryById } from "../sidebarNavigation";
import {
  clearSidebarPinsWriteIssue,
  effectiveSidebarPins,
  isSidebarPinsDefault,
  moveSidebarItem,
  pinSidebarItem,
  resetSidebarPins,
  sidebarPinsIssue,
  sidebarPinsReadOnly,
  unpinSidebarItem,
} from "../sidebarNavigationStore";
import { rendererAssets } from "../documentRenderers";
import { designTokens } from "../generated/designTokens";
// wave24-replica: MCP servers from the account that still need a secret here.
import { loadAccountRecords } from "../accountRecordsStore";
import {
  accountSync,
  accountSyncBusy,
  accountSyncCaptionShown,
  accountSyncLoad,
  accountSyncNote,
  accountSyncWriteError,
  clearAccountSyncWriteError,
  loadAccountSync,
  setAccountSyncEnabled,
} from "../accountSyncStore";
import { openAccountAuthModal } from "../ui/AccountAuthModal";
import { Icon, type IconName } from "../ui/icons";
import {
  MOTION_DURATION,
  SmoothDisclosure,
  SmoothSwap,
  isHeadlessMotionSync,
  motionReduced,
  paintTransition,
  pressTransition,
  rotatingChevronStyle,
  Spinner,
  subtleCrossfadeMotion,
  tactileActiveStyle,
  desktopWheelLineHeight,
} from "../ui/motion";
import {
  FloatingNotice,
  DropdownMenu,
  ModalDialog,
  SelectDropdown,
  listRowHoverBg,
  pushToast,
  type SelectDropdownOption,
  type SelectDropdownProps,
} from "../ui/overlays";
// wave22-p2: the external Chrome or Edge connect status.
import { ExternalBrowserSection } from "../ui/externalBrowser";
// wave22-p5 settings parity: shortcut remapping, desktop control permissions, settings export/import.
import { keymap } from "nsh";
import { keyHintTokenGap, splitKeyHintTokens } from "../../../../design-system/packages/nsh-ui/src/selection";
import { bindPickerNavigation } from "../ui/pickerNavigation";
import { FieldInput, resolveTooltip, EmptyStateCard, TextField } from "../ui/primitives";
import {
  effectiveKeystroke,
  keystrokeReservedReason,
  keybindingOverrides,
  keystrokeFromKeyEvent,
  loadKeybindings,
  resetAllShortcuts,
  resetShortcut,
  setShortcut,
  SHORTCUT_DEFINITIONS,
  shortcutNotice,
  shortcutRecording,
  shortcutUsing,
  type ShortcutDefinition,
} from "../shortcutsStore";
import {
  computerUseBusy,
  computerUseNotice,
  computerUseState,
  computerUseStatus,
  loadComputerUseStatus,
  resetComputerUse,
  openComputerUseSettings,
  requestComputerPermission,
  type ComputerPermissionRow,
} from "../computerUseStore";
import {
  closeConfigImport,
  configImportError,
  configImportName,
  configImportOpen,
  configImportText,
  configTransferBusy,
  copyConfigExport,
  importConfigText,
  openConfigImport,
  pickConfigFile,
} from "../configTransferStore";
import { deleteSessionTarget } from "../ui/sessionActions";
import {
  ActionButton,
  Badge,
  Button,
  IconButton,
  InlineBanner,
  InlineConfirmBar,
  InlineDeleteConfirm,
  ConfigFormCompactContext,
  SettingsTextSelectionContext,
  ConfigRow,
  ConfigSection,
  ConfigSectionHeader,
  configInlineRowStyle,
  configRowInset,
  InlineFieldSaveGroup,
  InputBox,
  SearchField,
  SegmentedTabs,
  StatusDot,
  ToggleSwitch,
  TooltipBubble,
  focusRingStyle,
} from "../ui/primitives";
import {
  activeWorkspace,
  archiveSessionRow,
  auxPaneDisplayMode,
  canGoBack,
  deviceContext,
  goBackScene,
  isSessionArchived,
  landingScene,
  loadSessions,
  navigateScene,
  openLibrary,
  selectDeviceContext,
  registerSettingsExitGuard,
  sessionTotal,
  sessions,
  type AuxPaneDisplayMode,
} from "../state";
import {
  USAGE_CALENDAR_RANGE,
  USAGE_DISTRIBUTIONS,
  USAGE_RANGES,
  chooseUsageDistribution,
  loadUsage,
  setUsageEntryFilter,
  toggleUsageExpanded,
  usageBuckets,
  usageCacheHitRate,
  usageCalendar,
  usageCalendarUnavailable,
  usageDistribution,
  usageEndpoints,
  usageEntryFilter,
  usageExpanded,
  usageGranularity,
  usageGroups,
  usageLoading,
  usageModels,
  usageNotice,
  usageRange,
  usageTotals,
  usageUnsupported,
  usageVisibleRows,
} from "../usageStore";
import {
  WEB_SEARCH_AUTH_MODES,
  WEB_SEARCH_PROVIDERS,
  chooseSearchProvider,
  clearSearchCredential,
  credentialIdFor,
  ensureWebSearch,
  httpProvider,
  loadWebSearch,
  providerOf,
  saveSearchCredential,
  selectedProvider,
  setHttpAuth,
  setHttpEndpoint,
  setProviderCredentialId,
  webSearchCredential,
  webSearchNotice,
  type WebSearchProviderId,
} from "../webSearchStore";
import { superAgentUi } from "../productGates"; // wave23-E

/** One settings page, as the desktop's settings registry lists it. */
export interface SettingsPageEntry {
  id: SettingsPageId;
  labelKey: MessageKey;
  descriptionKey: MessageKey;
  icon: IconName;
  /** Extra words the search matches; field labels on the page are matched too. */
  keywords: readonly string[];
  /** The sections the page draws, in order, for the navigation's anchors. */
  anchors: ReadonlyArray<{ id: string; labelKey: MessageKey }>;
  /** Drawn only in the native desktop window (the desktop pet). */
  nativeOnly?: boolean;
}

/**
 * The three scopes of Settings (visual spec §4.9): Preferences sync with the
 * account, Account is the signed-in identity, Device is the device the scope
 * chip names.
 */
export type SettingsScope = "preferences" | "account" | "device";

export interface SettingsPageGroup {
  id: SettingsScope;
  labelKey: MessageKey;
  pages: readonly SettingsPageEntry[];
}

/** The scopes and their pages, in the spec's order. */
export const SETTINGS_PAGE_GROUPS: readonly SettingsPageGroup[] = [
  {
    id: "preferences",
    labelKey: "settings.scope.preferences",
    pages: [
      {
        id: "general",
        labelKey: "settings.page.general",
        descriptionKey: "settings.page.generalDesc",
        icon: "settings-2",
        keywords: ["startup", "launch", "update", "sleep", "window", "notification", "language", "locale", "启动", "更新", "休眠", "窗口", "通知", "语言", "中文", "英文", "常规"],
        anchors: [
          { id: "general-language", labelKey: "settings.section.language" },
          { id: "general", labelKey: "settings.section.startup" },
          { id: "general-window", labelKey: "settings.section.windowNotifications" },
          { id: "turn-footer", labelKey: "settings.section.turnFooter" },
        ],
      },
      {
        id: "appearance",
        labelKey: "settings.page.appearance",
        descriptionKey: "settings.page.appearanceDesc",
        icon: "palette",
        keywords: [
          "theme", "font", "size", "dark", "light", "content", "width",
          "sidebar", "navigation", "pin", "pinned", "overview", "task board", "routines", "scheduled tasks",
          "外观", "主题", "配色", "字体", "字号", "深色", "暗黑", "浅色", "亮色", "内容宽度", "宽度",
          "侧边栏", "导航", "导航栏", "固定", "排序", "首页", "任务看板", "定时任务", "排程任務",
        ],
        anchors: [
          { id: "sidebar-navigation", labelKey: "settings.appearance.sidebarTitle" },
        ],
      },
      {
        id: "input",
        labelKey: "settings.page.input",
        descriptionKey: "settings.page.inputDesc",
        icon: "keyboard",
        keywords: ["selection", "send", "queue", "btw", "输入", "选区", "发送", "队列", "顺便问"],
        anchors: [
          { id: "input", labelKey: "settings.section.input" },
          { id: "send-policy", labelKey: "settings.sendPolicy.title" },
          { id: "btw-close-confirmation", labelKey: "btw.closeSettingsTitle" },
        ],
      },
      {
        id: "shortcuts",
        labelKey: "settings.page.shortcuts",
        descriptionKey: "settings.page.shortcutsDesc",
        icon: "command",
        keywords: ["keyboard", "shortcut", "keybinding", "hotkey", "快捷键", "热键", "键盘", "按键"],
        anchors: [{ id: "shortcuts", labelKey: "settings.shortcuts.title" }],
      },
      {
        id: "pet",
        labelKey: "settings.page.pet",
        descriptionKey: "settings.page.petDesc",
        icon: "agent",
        keywords: ["pet", "companion", "desktop", "cards", "桌宠", "宠物", "桌面", "卡片"],
        // Listed everywhere; phones and browsers say "Desktop only" (wave22-p3).
        anchors: [],
      },
    ],
  },
  {
    id: "account",
    labelKey: "settings.scope.account",
    pages: [
      {
        id: "profile",
        labelKey: "settings.page.profile",
        descriptionKey: "settings.page.profileDesc",
        icon: "user",
        keywords: ["account", "sign in", "email", "profile", "账号", "账户", "登录", "邮箱", "个人资料"],
        anchors: [],
      },
      {
        id: "devices",
        labelKey: "settings.page.devices",
        descriptionKey: "settings.page.devicesDesc",
        icon: "smartphone",
        keywords: ["devices", "phone", "browser", "telegram", "feishu", "wechat", "bot", "chat", "设备", "手机", "浏览器", "远程", "飞书", "微信", "机器人"],
        anchors: [],
      },
      {
        id: "openbitfun",
        labelKey: "settings.page.openbitfun",
        descriptionKey: "settings.page.openbitfunDesc",
        icon: "sparkles",
        keywords: ["openbitfun", "super agent", "cloud", "agent", "conversation", "超级代理", "云端"],
        anchors: [],
      },
    ],
  },
  {
    id: "device",
    labelKey: "settings.scope.device",
    pages: [
      {
        id: "models",
        labelKey: "settings.page.models",
        descriptionKey: "settings.page.modelsDesc",
        icon: "cpu",
        keywords: ["model", "provider", "api key", "base url", "proxy", "pool", "default", "primary", "fast", "模型", "供应商", "提供商", "密钥", "代理", "网络", "默认模型", "模型池"],
        anchors: [
          { id: "default-models", labelKey: "settings.defaultModels.title" },
          { id: "models", labelKey: "settings.models.title" },
          { id: "pools", labelKey: "settings.pools.title" },
          { id: "network", labelKey: "settings.section.network" },
        ],
      },
      {
        id: "permissions",
        labelKey: "settings.page.permissions",
        descriptionKey: "settings.page.permissionsDesc",
        icon: "shield",
        keywords: ["permission", "approval", "rules", "allow", "deny", "full access", "openbitfun", "权限", "审批", "规则", "允许", "拒绝", "完全访问"],
        anchors: [],
      },
      {
        id: "execution",
        labelKey: "settings.page.execution",
        descriptionKey: "settings.page.executionDesc",
        icon: "play",
        keywords: ["tool", "presentation", "ptc", "timeout", "parallel", "subagent", "swarm", "quick actions", "hooks", "automation", "执行", "工具", "超时", "并发", "子代理", "快捷操作", "钩子", "自动化"],
        anchors: [
          { id: "quick-actions", labelKey: "settings.quickActions.title" },
          { id: "agent-hooks", labelKey: "settings.section.agentHooks" },
        ],
      },
      {
        id: "session-memory",
        labelKey: "settings.page.sessionMemory",
        descriptionKey: "settings.page.sessionMemoryDesc",
        icon: "sparkles",
        keywords: ["session", "memory", "title", "remember", "recall", "task model", "commit message", "会话", "记忆", "标题", "任务模型", "提交信息"],
        anchors: [
          { id: "session", labelKey: "settings.section.session" },
          { id: "task-models", labelKey: "settings.taskModels.title" },
          { id: "memory", labelKey: "settings.section.memory" },
          { id: "memory-models", labelKey: "settings.section.memoryModels" },
          { id: "memory-processing", labelKey: "settings.section.memoryProcessing" },
          { id: "memory-enabled", labelKey: "settings.memory.enabled" },
        ],
      },
      {
        id: "editor",
        labelKey: "settings.page.editor",
        descriptionKey: "settings.page.editorDesc",
        icon: "code",
        keywords: ["editor", "font", "indent", "minimap", "word wrap", "编辑器", "字体", "字号", "缩进", "小地图", "自动换行"],
        anchors: [
          { id: "editor", labelKey: "settings.editor.appearance" },
          { id: "editor-behavior", labelKey: "settings.editor.behavior" },
          { id: "editor-display", labelKey: "settings.editor.display" },
        ],
      },
      {
        id: "terminal",
        labelKey: "settings.page.terminal",
        descriptionKey: "settings.page.terminalDesc",
        icon: "terminal-square",
        keywords: ["terminal", "shell", "pwsh", "powershell", "zsh", "bash", "cursor", "终端", "命令行", "光标"],
        anchors: [],
      },
      {
        id: "workspace",
        labelKey: "settings.page.workspace",
        descriptionKey: "settings.page.workspaceDesc",
        icon: "git-branch",
        keywords: ["workspace", "git", "worktree", "isolation", "branch", "search", "commit", "工作区", "分支", "隔离", "搜索", "提交"],
        anchors: [
          { id: "workspace", labelKey: "settings.section.workspace" },
          { id: "workspace-search", labelKey: "settings.section.workspaceSearch" },
          { id: "git", labelKey: "settings.section.git" },
        ],
      },
      {
        id: "mcp",
        labelKey: "settings.page.mcp",
        descriptionKey: "settings.page.mcpDesc",
        icon: "plug",
        keywords: ["mcp", "server", "tools", "oauth", "服务器", "工具"],
        anchors: [{ id: "mcp", labelKey: "settings.page.mcp" }],
      },
      {
        id: "external-agents",
        labelKey: "settings.page.externalAgents",
        descriptionKey: "settings.page.externalAgentsDesc",
        icon: "agent",
        keywords: ["acp", "external agent", "claude code", "codex", "opencode", "外部代理", "外部智能体"],
        anchors: [{ id: "acp", labelKey: "settings.page.externalAgents" }],
      },
      {
        id: "external-import",
        labelKey: "settings.page.externalImport",
        descriptionKey: "settings.page.externalImportDesc",
        icon: "download",
        keywords: ["external import", "opencode", "claude code", "codex", "外部导入", "导入", "迁移"],
        anchors: [],
      },
      {
        id: "web-search",
        labelKey: "settings.page.webSearch",
        descriptionKey: "settings.page.webSearchDesc",
        icon: "globe",
        keywords: ["web search", "exa", "parallel", "octen", "tavily", "deepseek", "keenable", "provider", "api key", "网页搜索", "联网", "搜索引擎"],
        anchors: [],
      },
      {
        id: "desktop-control",
        labelKey: "settings.page.desktopControl",
        descriptionKey: "settings.page.desktopControlDesc",
        icon: "monitor",
        keywords: ["computer use", "browser", "desktop", "chrome", "HTTP", "token", "桌面控制", "浏览器", "接管"],
        anchors: [{ id: "external-control", labelKey: "externalControl.title" }],
      },
      {
        id: "usage",
        labelKey: "settings.page.usage",
        descriptionKey: "settings.page.usageDesc",
        icon: "bar-chart",
        keywords: ["usage", "tokens", "cost", "statistics", "heatmap", "用量", "统计", "费用", "消耗", "活跃", "热力图"],
        anchors: [
          { id: "activity", labelKey: "settings.usage.calendar" },
          { id: "insights", labelKey: "settings.usage.insights" },
        ],
      },
      {
        id: "storage",
        labelKey: "settings.page.storage",
        descriptionKey: "settings.page.storageDesc",
        icon: "hard-drive",
        keywords: ["storage", "disk", "snapshot", "cleanup", "space", "存储", "磁盘", "快照", "清理", "空间"],
        anchors: [
          { id: "snapshot-cleanup", labelKey: "storage.cleanup" },
        ],
      },
      {
        id: "archived",
        labelKey: "settings.page.archived",
        descriptionKey: "settings.page.archivedDesc",
        icon: "folder",
        keywords: ["archived", "archive", "restore", "session", "归档", "恢复", "历史会话"],
        anchors: [],
      },
      {
        id: "diagnostics",
        labelKey: "settings.page.diagnostics",
        descriptionKey: "settings.page.diagnosticsDesc",
        icon: "activity",
        keywords: ["log", "diagnostics", "debug", "export", "日志", "诊断", "调试", "导出"],
        anchors: [],
      },
    ],
  },
];

/**
 * Page ids older callers (the agent's "open this screen", the search) still
 * name: automation lives on Execution.
 */
const SETTINGS_PAGE_ALIASES: Partial<Record<SettingsPageId, { pageId: SettingsPageId; anchor: string }>> = {
  automation: { pageId: "execution", anchor: "quick-actions" },
  activity: { pageId: "usage", anchor: "activity" },
};

/** The page an id draws on (an alias resolves to the page that hosts it). */
export function resolveSettingsPage(id: SettingsPageId, anchor?: string): SettingsPageId {
  // Preserve deep links from builds that embedded ACP in the MCP page.
  if (id === "mcp" && anchor === "acp") return "external-agents";
  // wave23-E: Account › Super Agent is gated off (`productGates.ts`); a request for it opens Profile.
  if (id === "openbitfun" && !superAgentUi()) return "profile";
  return SETTINGS_PAGE_ALIASES[id]?.pageId ?? id;
}

const ALL_SETTINGS_PAGES: readonly SettingsPageEntry[] = SETTINGS_PAGE_GROUPS.flatMap(group => group.pages);

/** The scope a page belongs to. */
export function settingsScopeOf(id: SettingsPageId): SettingsScope {
  const resolved = resolveSettingsPage(id);
  return SETTINGS_PAGE_GROUPS.find(group => group.pages.some(page => page.id === resolved))?.id ?? "preferences";
}

function settingsPageVisible(page: SettingsPageEntry): boolean {
  if (page.id === "openbitfun" && !superAgentUi()) return false; // wave23-E: Super Agent gated off
  if (page.nativeOnly && windowShellId() !== "nsh-desktop") return false;
  if (page.id === "pet" && compactLayout() && !companionAvailableHere()) return false;
  return true;
}

/** The pages a scope lists on this window (hiding desktop-only pet on compact phones). */
export function visibleSettingsPages(group: SettingsPageGroup): readonly SettingsPageEntry[] {
  return group.pages.filter(settingsPageVisible);
}

export function settingsPageEntry(id: SettingsPageId): SettingsPageEntry {
  const resolved = resolveSettingsPage(id);
  return ALL_SETTINGS_PAGES.find(page => page.id === resolved) ?? ALL_SETTINGS_PAGES[0];
}

/** Whether a search destination is visible and its section can be revealed on this surface. */
export function canOpenSettingsSearchTarget(id: SettingsPageId, anchor?: string): boolean {
  const pageId = resolveSettingsPage(id, anchor);
  const page = ALL_SETTINGS_PAGES.find(entry => entry.id === pageId);
  if (!page || !settingsPageVisible(page)) return false;
  if (pageId === "storage" && !snapshotStorageAvailable()) return false;
  const section = anchor ?? SETTINGS_PAGE_ALIASES[id]?.anchor;
  return !section || page.anchors.some(entry => entry.id === section) ||
    SETTINGS_SECTIONS.some(entry => resolveSettingsPage(entry.page) === pageId && entry.id === section);
}

/** The page Settings shows; General when it opens, as on the desktop. */
export const selectedSettingsPage = signal<SettingsPageId>("general");
/** What the settings navigation's search field holds. */
export const settingsSearchQuery = signal("");

export interface SettingsSearchHit {
  key: string;
  pageId: SettingsPageId;
  icon: IconName;
  label: string;
  context: string;
  detail: string;
  anchor?: string;
}

interface SettingsSearchRecord extends SettingsSearchHit {
  terms: readonly string[];
}

// Both search surfaces use the same localized index and visibility gates.
const settingsSearchIndex = computed<SettingsSearchRecord[]>(() => {
  const records: SettingsSearchRecord[] = [];
  const sectionsByPage = new Map<SettingsPageId, (typeof SETTINGS_SECTIONS)[number][]>();
  for (const section of SETTINGS_SECTIONS) {
    const page = SETTINGS_PAGE_ALIASES[section.page]?.pageId ?? section.page;
    const entries = sectionsByPage.get(page) ?? [];
    entries.push(section);
    sectionsByPage.set(page, entries);
  }
  for (const group of SETTINGS_PAGE_GROUPS) {
    for (const page of visibleSettingsPages(group)) {
      const pageLabel = tr(page.labelKey);
      const detail = tr(page.descriptionKey);
      const context = [tr(group.labelKey), pageLabel].join(" › ");
      const common = { pageId: page.id, icon: page.icon };
      records.push({ ...common, key: "page:" + page.id, label: pageLabel, context, detail,
        terms: [pageLabel, detail, page.id, ...page.keywords] });
      for (const anchor of page.anchors) {
        const label = tr(anchor.labelKey);
        records.push({ ...common, key: "anchor:" + page.id + ":" + anchor.id, label, context, detail,
          anchor: anchor.id, terms: [label, anchor.id] });
      }
      for (const section of sectionsByPage.get(page.id) ?? []) {
        for (const field of section.fields) {
          const label = fieldLabel(field);
          const hint = fieldHint(field) ?? detail;
          const sectionLabel = sectionTitle(section);
          records.push({ ...common, key: "field:" + field.id, label, detail: hint,
            context: sectionLabel === pageLabel ? context : context + " › " + sectionLabel,
            anchor: section.id === "memory" && field.kind === "model" ? "memory-models" : section.id,
            terms: [label, hint, field.id, ...(field.keywords ?? [])] });
        }
      }
    }
  }
  return records;
});

export function findSettingsHits(query: string, limit = 30): SettingsSearchHit[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const matches = settingsSearchIndex().filter(record =>
    record.terms.some(text => text.toLowerCase().includes(needle)));
  const matchedDetails = new Set(matches.filter(record => record.anchor).map(record => record.pageId));
  return matches.filter(record => record.anchor || !matchedDetails.has(record.pageId) ||
    record.label.toLowerCase() === needle).slice(0, limit);
}

const settingsSearchResults = computed(() => findSettingsHits(settingsSearchQuery()));
const activeSettingsAnchor = signal<string | null>(null);

/** Views of the sections on the open page, so the navigation can reveal one. */
const sectionAnchorRefs: Record<string, ViewRef | null> = {};
/** The section to reveal once the page that holds it has rendered. */
let pendingAnchor: { pageId: SettingsPageId; id: string } | null = null;
const memoryProcessingOpen = signal(false);

function registerSectionAnchor(id: string, ref: ViewRef | null): void {
  sectionAnchorRefs[id] = ref;
  if (ref && pendingAnchor?.id === id && pendingAnchor.pageId === selectedSettingsPage()) {
    pendingAnchor = null;
    ref.reveal({ vertical: "start" });
  }
}

/** A disclosure at the bottom of a scroll view must bring its new controls into view. */
function revealAdvancedSettings(section: ViewRef | null): void {
  section?.reveal({ vertical: "start", animated: !motionReduced() && !isHeadlessMotionSync() });
}

/** Sub-tab active inside `Settings › Models` so providers, pools and network stay compact. */
type ModelsPageTab = "models" | "pools" | "network";
const modelsPageTab = signal<ModelsPageTab>("models");

function syncModelsTabForAnchor(id: string): void {
  if (id === "models" || id === "default-models") modelsPageTab.set("models");
  else if (id === "pools") modelsPageTab.set("pools");
  else if (id === "network") modelsPageTab.set("network");
}

/** Scrolls the open page to one of its sections. */
export function revealSettingsSection(id: string): void {
  activeSettingsAnchor.set(id);
  syncModelsTabForAnchor(id);
  if (id === "memory-processing") memoryProcessingOpen.set(true);
  const ref = sectionAnchorRefs[id];
  if (ref) {
    ref.reveal({ vertical: "start" });
  } else {
    pendingAnchor = { pageId: selectedSettingsPage(), id };
  }
}

/** A settings transition held by the unsaved-changes dialog. */
type PendingSettingsNavigation =
  | { kind: "page"; pageId: SettingsPageId; anchor?: string; clearSearch?: boolean }
  | { kind: "models-tab"; tab: ModelsPageTab }
  | { kind: "device"; deviceId: string }
  | { kind: "device-page"; deviceId: string; pageId: SettingsPageId; anchor?: string }
  | { kind: "acp-close" }
  | { kind: "mcp-list" }
  | { kind: "mcp-reload" }
  | { kind: "mcp-form-close" }
  | { kind: "mcp-form-reload"; id?: string }
  | { kind: "mcp-import-close" }
  | { kind: "compact-list" }
  | { kind: "scene"; proceed: () => void };

const pendingNavigation = signal<PendingSettingsNavigation | null>(null);

/** Tracks which device each device-scoped section last loaded for, and whether scope switched. */
const loadedDeviceForSection = new Map<string, string>();
let deviceScopeSwitchedInSettings = false;

function useDeviceScopedLoad(sectionKey: string, ensureInitial: () => void, reloadForDevice: () => void): void {
  effect(() => {
    const ctx = deviceContext();
    untracked(() => {
      const prev = loadedDeviceForSection.get(sectionKey);
      if (prev === undefined) {
        loadedDeviceForSection.set(sectionKey, ctx);
        if (deviceScopeSwitchedInSettings) {
          reloadForDevice();
        } else {
          ensureInitial();
        }
      } else if (prev !== ctx) {
        loadedDeviceForSection.set(sectionKey, ctx);
        reloadForDevice();
      }
    });
  });
}

/**
 * Opens a settings page. Text typed into a field and not saved yet would be lost
 * by the page change, so the change waits for Save / Discard / Keep editing.
 */
export function requestSettingsPage(requested: SettingsPageId, requestedAnchor?: string, clearSearch = false): void {
  const alias = SETTINGS_PAGE_ALIASES[requested];
  const pageId = resolveSettingsPage(requested, requestedAnchor);
  const anchor = requestedAnchor ?? alias?.anchor;
  if (pageId === selectedSettingsPage()) {
    if (anchor && poolDraftDirty()) {
      requestSettingsTransition({ kind: "page", pageId, anchor, clearSearch });
      return;
    }
    if (clearSearch) settingsSearchQuery.set("");
    compactPageOpen.set(true);
    if (anchor) revealSettingsSection(anchor);
    else { pendingAnchor = null; activeSettingsAnchor.set(null); }
    return;
  }
  requestSettingsTransition({ kind: "page", pageId, anchor, clearSearch });
}

function goToSettingsPage(pageId: SettingsPageId, anchor?: string, clearSearch?: boolean): void {
  pendingNavigation.set(null);
  pendingAnchor = null;
  activeSettingsAnchor.set(anchor ?? null);
  if (clearSearch) settingsSearchQuery.set("");
  compactPageOpen.set(true);
  selectedSettingsPage.set(pageId);
  if (anchor) revealSettingsSection(anchor);
}

/** Switches the active device scope, guarding any unsaved text drafts first. */
function requestDeviceScope(deviceId: string): void {
  if (!deviceId || deviceId === deviceContext()) return;
  requestSettingsTransition({ kind: "device", deviceId });
}

/** Opens a Device page with its owning scope, through the unsaved-changes guard. */
export function openDeviceSettings(pageId: SettingsPageId, deviceId?: string, anchor?: string): void {
  const target = fleetActive() ? deviceId || deviceContext() : "";
  if (target && target !== deviceContext()) {
    const owner = fleetDeviceById(target);
    if (!owner || owner.state === "offline" || owner.state === "unreachable") {
      pushToast(tr("settings.offline"), "warning");
      return;
    }
  }
  requestSettingsTransition({ kind: "device-page", deviceId: target, pageId, anchor });
}

function applyDeviceScope(deviceId: string): void {
  pendingNavigation.set(null);
  drafts.set({});
  approvalDrafts.set({});
  deviceScopeSwitchedInSettings = true;
  void selectDeviceContext(deviceId);
}

function transitionFields(pending: PendingSettingsNavigation): FieldSpec[] {
  return (pending.kind.startsWith("mcp-") || pending.kind === "acp-close") ? [] : dirtyFields();
}

function requestSettingsTransition(next: PendingSettingsNavigation): boolean {
  if (acpJsonSaving() || poolBusy() || mcpBusy() === "mcp-json" || mcpBusy() === "mcp-save" || mcpBusy() === "mcp-import" || mcpImportReading()) return false;
  const otherDrafts = next.kind !== "acp-close" && (poolDraftDirty() || mcpJsonDirty() || mcpDraftDirty() || mcpImportDirty());
  if (acpJsonDirty() || otherDrafts || transitionFields(next).length > 0) {
    pendingNavigation.set(next);
    return false;
  }
  applyPendingNavigation(next);
  return true;
}

function applyPendingNavigation(pending: PendingSettingsNavigation): void {
  pendingNavigation.set(null);
  if (acpJsonOpen()) closeAcpJson();
  if (pending.kind === "acp-close") return;
  if (mcpJsonOpen()) closeMcpJson();
  if (mcpDraft()) closeMcpDraft();
  if (mcpImportOpen()) closeMcpImport();
  if (poolDraft()) closePoolDraft();
  switch (pending.kind) {
    case "mcp-list":
    case "mcp-form-close":
    case "mcp-import-close":
      break;
    case "mcp-form-reload":
      openMcpDraft(pending.id);
      break;
    case "device":
      applyDeviceScope(pending.deviceId);
      break;
    case "device-page":
      batch(() => {
        if (pending.deviceId && pending.deviceId !== deviceContext()) applyDeviceScope(pending.deviceId);
        goToSettingsPage(resolveSettingsPage(pending.pageId, pending.anchor), pending.anchor ?? SETTINGS_PAGE_ALIASES[pending.pageId]?.anchor, true);
        navigateScene("settings");
      });
      break;
    case "page":
      goToSettingsPage(pending.pageId, pending.anchor, pending.clearSearch);
      break;
    case "models-tab":
      modelsPageTab.set(pending.tab);
      break;
    case "mcp-reload":
      openMcpJson();
      void loadMcpDocument();
      break;
    case "compact-list":
      compactPageOpen.set(false);
      break;
    case "scene":
      pending.proceed();
      break;
  }
}

/** Opens what a search row names and clears the query. */
export function openSettingsSearchHit(hit: SettingsSearchHit): void {
  requestSettingsPage(hit.pageId, hit.anchor, true);
}

const APPEARANCE_PRESET_KEYS: Record<AppearanceId, MessageKey> = {
  "openbitfun-dark": "settings.appearance.presetDark",
  "openbitfun-light": "settings.appearance.presetLight",
  "openbitfun-monochrome": "settings.appearance.presetMonochrome",
  "openbitfun-slate": "settings.appearance.presetSlate",
  "openbitfun-midnight": "settings.appearance.presetMidnight",
  "openbitfun-china-style": "settings.appearance.presetChinaStyle",
  "openbitfun-china-night": "settings.appearance.presetChinaNight",
  "openbitfun-cyber": "settings.appearance.presetCyber",
  "openbitfun-tokyo-night": "settings.appearance.presetTokyoNight",
};

const FONT_LEVEL_KEYS: Record<FontLevel, MessageKey> = {
  compact: "settings.appearance.fontCompact",
  small: "settings.appearance.fontSmall",
  default: "settings.appearance.fontDefault",
  medium: "settings.appearance.fontMedium",
  large: "settings.appearance.fontLarge",
  custom: "settings.appearance.fontCustom",
};

const PERMISSION_MODE_META: Record<
  PermissionMode,
  { labelKey: MessageKey; hintKey: MessageKey; icon: IconName }
> = {
  ask: {
    labelKey: "perm.ask",
    hintKey: "perm.askBody",
    icon: "shield",
  },
  auto: {
    labelKey: "settings.permissions.modeAuto",
    hintKey: "settings.permissions.modeAutoHint",
    icon: "shield-check",
  },
  full_access: {
    labelKey: "perm.full",
    hintKey: "perm.fullBody",
    icon: "shield-alert",
  },
};

const PERMISSION_EFFECT_KEYS: Record<PermissionEffect, MessageKey> = {
  allow: "settings.permissions.effectAllow",
  ask: "settings.permissions.effectAsk",
  deny: "settings.permissions.effectDeny",
};

const MID_TURN_KEYS: Record<MidTurnSendPolicy, { labelKey: MessageKey; hintKey: MessageKey }> = {
  immediate: { labelKey: "settings.sendPolicy.steerNow", hintKey: "settings.sendPolicy.steerNowHint" },
  queue: { labelKey: "settings.sendPolicy.queue", hintKey: "settings.sendPolicy.queueHint" },
};

const WEB_SEARCH_PROVIDER_KEYS: Record<
  WebSearchProviderId,
  { labelKey: MessageKey; hintKey: MessageKey }
> = {
  exa_mcp_free: {
    labelKey: "settings.webSearch.providerExaFree",
    hintKey: "settings.webSearch.providerExaFreeHint",
  },
  exa_search_api: {
    labelKey: "settings.webSearch.providerExaApi",
    hintKey: "settings.webSearch.providerExaApiHint",
  },
  tavily: {
    labelKey: "settings.webSearch.providerTavily",
    hintKey: "settings.webSearch.providerTavilyHint",
  },
  parallel: {
    labelKey: "settings.webSearch.providerParallel",
    hintKey: "settings.webSearch.providerParallelHint",
  },
  octen: {
    labelKey: "settings.webSearch.providerOcten",
    hintKey: "settings.webSearch.providerOctenHint",
  },
  deepseek: {
    labelKey: "settings.webSearch.providerDeepseek",
    hintKey: "settings.webSearch.providerDeepseekHint",
  },
  keenable: {
    labelKey: "settings.webSearch.providerKeenable",
    hintKey: "settings.webSearch.providerKeenableHint",
  },
  openbitfun_search_http: {
    labelKey: "settings.webSearch.providerHttp",
    hintKey: "settings.webSearch.providerHttpHint",
  },
};

const WEB_SEARCH_AUTH_KEYS: Record<string, MessageKey> = {
  none: "settings.webSearch.authNone",
  bearer: "settings.webSearch.authBearer",
  header: "settings.webSearch.authHeader",
};

const TASK_MODEL_KEYS: Record<string, MessageKey> = {
  session_title: "settings.taskModels.sessionTitle",
  git_commit: "settings.taskModels.commitMessage",
};

const MODEL_CATEGORY_KEYS: Record<string, MessageKey> = {
  general_chat: "settings.models.categoryChat",
  multimodal: "settings.models.categoryMultimodal",
  speech_recognition: "settings.models.categorySpeech",
};

const TASK_MODEL_HINT_KEYS: Record<string, MessageKey> = {
  session_title: "settings.taskModels.sessionTitleHint",
  git_commit: "settings.taskModels.commitMessageHint",
};

const USAGE_RANGE_KEYS: Record<string, MessageKey> = {
  last24Hours: "settings.usage.range24h",
  today: "settings.usage.rangeToday",
  thisWeek: "settings.usage.rangeWeek",
  thisMonth: "settings.usage.rangeMonth",
  [USAGE_CALENDAR_RANGE]: "settings.usage.lastSixMonths",
  all: "settings.usage.rangeAll",
};

const USAGE_DISTRIBUTION_KEYS: Record<string, MessageKey> = {
  model: "settings.usage.byModel",
  group: "settings.usage.byGroup",
};


/** Text being typed into the automatic-approval fields, before it is saved. */
const approvalDrafts = signal<Record<string, string>>({});

const PROVIDER_FORMATS = MODEL_FORMATS;
const rowMenuId = signal<string | null>(null);
/** Whether the diagnostics bundle export is waiting for the privacy confirmation. */
const diagnosticsExportPending = signal(false);
/** The MCP server a delete is waiting to be confirmed for. */
const rowMenuAnchors = signal<Record<string, ViewRef | null>>({});

function setRowAnchor(key: string, el: ViewRef | null): void {
  rowMenuAnchors.update(current => (current[key] === el ? current : { ...current, [key]: el }));
}

function usePresenceFlag(predicate: () => boolean): () => boolean {
  const flag = signal(predicate());
  effect(() => {
    const next = predicate();
    if (flag() !== next) flag.set(next);
  });
  return flag;
}

/** Text typed into a field and not saved yet, by field id. */
const drafts = signal<Record<string, string>>({});

/** What a field's input shows when nothing is being typed: the stored value. */
function storedInputText(spec: FieldSpec): string {
  const value = fieldDisplay(spec);
  if (value === undefined || value === null) return "";
  return String(value);
}

function draftOf(spec: FieldSpec): string {
  const typed = drafts()[spec.id];
  return typed === undefined ? storedInputText(spec) : typed;
}

/** A field whose typed text differs from what is stored. */
function fieldDirty(spec: FieldSpec): boolean {
  const typed = drafts()[spec.id];
  return typed !== undefined && typed.trim() !== storedInputText(spec).trim();
}

function setDraft(spec: FieldSpec, value: string): void {
  drafts.update(current => ({ ...current, [spec.id]: value }));
}

function clearDraft(spec: FieldSpec): void {
  drafts.update(current => {
    if (!(spec.id in current)) return current;
    const next = { ...current };
    delete next[spec.id];
    return next;
  });
}

const ALL_FIELDS: readonly FieldSpec[] = SETTINGS_SECTIONS.flatMap(section => section.fields);

/**
 * Fields with typed, unsaved text: what the unsaved-changes prompt is about. A
 * number saves itself when its field loses focus, so only text fields can hold
 * typed text a page change would drop.
 */
function dirtyFields(): FieldSpec[] {
  return ALL_FIELDS.filter(spec => spec.kind !== "number" && fieldDirty(spec));
}

function clampNumber(spec: FieldSpec, value: number): number {
  const min = minForField(spec) ?? Number.NEGATIVE_INFINITY;
  const max = maxForField(spec) ?? Number.POSITIVE_INFINITY;
  const rounded = spec.precision ? Number(value.toFixed(spec.precision)) : Math.trunc(value);
  return Math.min(max, Math.max(min, rounded));
}

/** A step that moves a wide range in useful increments. */
function stepFor(spec: FieldSpec): number {
  if (spec.precision) return 10 ** -spec.precision;
  const span = (maxForField(spec) ?? 0) - (minForField(spec) ?? 0);
  if (span >= 10000) return 100;
  if (span >= 1000) return 10;
  return 1;
}

/**
 * Saves what is typed in a field. A number is clamped to what the host accepts;
 * an empty or zero value of a field the host keeps as `Option` stores `null`.
 */
async function commitDraft(spec: FieldSpec): Promise<boolean> {
  if (fieldSaving(spec)) return true;
  if (!fieldDirty(spec)) {
    clearDraft(spec);
    return true;
  }
  const raw = draftOf(spec).trim();
  if (spec.kind === "number") {
    if (!raw || (spec.clearable && Number(raw) === 0)) {
      if (!spec.clearable) {
        clearDraft(spec);
        return true;
      }
      const ok = await writeField(spec, null);
      if (ok) clearDraft(spec);
      return ok;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      const section = sectionOfField(spec);
      const message = tr("settings.notice.needsNumber", { label: fieldLabel(spec) });
      if (section) setSectionNotice(section.id, message);
      return false;
    }
    const ok = await writeField(spec, clampNumber(spec, parsed));
    if (ok) clearDraft(spec);
    return ok;
  }
  const ok = await writeField(spec, raw);
  if (ok) clearDraft(spec);
  return ok;
}

/**
 * Steps a number field and saves at once, as the desktop's steppers do. A typed
 * number is the base the step starts from, so `+` after typing never throws the
 * typed value away.
 */
function stepNumber(spec: FieldSpec, direction: 1 | -1): void {
  const typed = drafts()[spec.id]?.trim() ?? "";
  const typedNumber = typed ? Number(typed) : Number.NaN;
  const current = Number(fieldDisplay(spec));
  const base = Number.isFinite(typedNumber)
    ? typedNumber
    : Number.isFinite(current) && fieldDisplay(spec) !== null
      ? current
      : Number(defaultForField(spec) ?? minForField(spec) ?? 0);
  clearDraft(spec);
  void writeField(spec, clampNumber(spec, base + direction * stepFor(spec)));
}

/** The account's name from the backend's identity projection (`accountDisplay`). */
function signedInAccountDisplay(): string {
  return accountDisplay().identity?.displayName || tr("home.signedIn");
}

// --- Settings layout ---

const SETTINGS_CONTENT_MAX = layout.settingsWidth;
const SETTINGS_ROW_MIN = layout.settingsRowMinHeight;
const SETTINGS_ROW_INSET = space.lg;
const SETTINGS_LIST_WIDTH = layout.navMediumWidth;
// ConfigPageLayout uses the content panel, not the application window, as its container.
const SETTINGS_FORM_STACK_WIDTH = 560;
const SETTINGS_FIELD_WIDTH = designTokens.metrics.menu.width;
const settingsNavigationMetrics = designTokens.metrics.navigationPanel;

/** The scene's own laid-out width (used to tune list width and gutters at narrow desktop sizes). */
const settingsSceneWidth = signal(0);
/** Compact layout: the page list is shown until a page is pushed over it. */
const compactPageOpen = signal(false);

function trackSettingsWidth(event: { bounds: { size: { width: number } } }): void {
  const width = Math.round(event.bounds.size.width);
  if (width > 0 && width !== untracked(() => settingsSceneWidth())) settingsSceneWidth.set(width);
}

/** True when the window uses the compact phone list->push layout (<720px). */
export function settingsCompact(): boolean {
  return compactLayout() || horizontalSizeClass() === "compact";
}

/** Active page title while compact mobile Settings has drilled down into a subpage. */
export function compactSubpageTitle(): string | null {
  if (!settingsCompact() || !compactPageOpen()) return null;
  return tr(settingsPageEntry(selectedSettingsPage()).labelKey);
}

/** Pops from a mobile Settings subpage back to the Settings index list. */
export function popSettingsCompactPage(): boolean {
  if (!settingsCompact() || !compactPageOpen()) return false;
  requestSettingsTransition({ kind: "compact-list" });
  return true;
}

function settingsListWidth(): number {
  const width = settingsSceneWidth();
  if (width > 0 && width < 860) return 212;
  return SETTINGS_LIST_WIDTH;
}

function settingsGutter(): number {
  const width = settingsSceneWidth();
  const gutter = width > 0 ? Math.min(space.xl, Math.max(space.md, Math.round(width * 0.03))) : space.xl;
  // The reference settings page reserves equal rails for the scrollbar.
  // NSH overlays its scrollbar without reserving any layout space.
  return gutter + (windowShellId() === "nsh-desktop" && !settingsCompact() ? space.sm + space.hair : 0);
}

/** A hairline separator inset 16 from the left, drawn over the top or bottom edge of a row. */
function RowSeparator(props: { edge: "top" | "bottom"; inset?: number }) {
  return (
    <View
      style={{
        position: "absolute",
        top: props.edge === "top" ? 0 : undefined,
        bottom: props.edge === "bottom" ? 0 : undefined,
        left: props.inset ?? SETTINGS_ROW_INSET,
        right: 0,
        height: 1,
        backgroundColor: palette().borderSubtle,
        pointerEvents: "none",
      }}
    />
  );
}

function SettingsRow(props: {
  testID?: string;
  wrap?: boolean;
  label: string;
  description?: string;
  first?: boolean;
  stacked?: boolean;
  controlWidth?: number;
  padding?: number;
  /** Action aligned to the right of the label/description header when `stacked` is true. */
  headerExtra?: JSX.Element;
  children?: JSX.Element;
}) {
  return <ConfigRow {...props} divider={false} topDivider={!props.first} />;
}

function noticeTone(notice: string): "danger" | "warning" | "success" | "info" {
  return settingsNoticeTone(notice);
}

/** True when a section title only repeats the open page's large title. */
function repeatsPageTitle(title: string): boolean {
  return title === tr(settingsPageEntry(selectedSettingsPage()).labelKey);
}

function SectionHeader(props: { title: string; description?: string; extra?: JSX.Element }) {
  return (
    <View style={{ marginBottom: space.md }}>
      <ConfigSectionHeader title={props.title} description={props.description} extra={props.extra} />
    </View>
  );
}

/** An empty list inside a section: a quiet glyph tile over one line, with room around it. */
function SettingsEmptyState(props: { icon: IconName; message: string }) {
  return (
    <View
      style={{
        alignItems: "center",
        justifyContent: "center",
        gap: space.sm,
        paddingHorizontal: SETTINGS_ROW_INSET,
        paddingVertical: space.xl,
      }}
    >
      <View
        style={{
          width: 36,
          height: 36,
          borderRadius: radii.md,
          borderCurve: "continuous",
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: palette().buttonSecondaryBg,
        }}
      >
        <Icon name={props.icon} size={16} color={palette().textMuted} />
      </View>
      <Text style={{ ...textStyle("label", { color: palette().textSecondary }), textAlign: "center", maxWidth: 420 }}>
        {props.message}
      </Text>
    </View>
  );
}

/** A 12 muted line inside a page (an empty search, a filter with no rows). */
function SectionFootnote(props: { text: string }) {
  return (
    <Text
      style={{
        ...textStyle("caption"),
        marginTop: space.sm,
        paddingHorizontal: space.xs,
        maxWidth: 600,
      }}
    >
      {props.text}
    </Text>
  );
}

function SectionNoticeBanner(props: { notice: string; onDismiss?: () => void }) {
  // Leaving a section consumes its displayed notification as dismissal does.
  // Removing only the toast leaves the store text to replay on the next visit.
  cleanup(() => untracked(() => {
    if (props.notice) props.onDismiss?.();
  }));
  return <FloatingNotice tone={noticeTone(props.notice)} message={props.notice ? localizeHostError(props.notice) : ""} onDismiss={props.onDismiss} />;
}

/** A row's trailing value: 13 secondary, tabular. */
function RowValue(props: { text: string }) {
  return (
    <Text
      style={{
        ...textStyle("label", { color: palette().textSecondary, tabular: true }),
        fontWeight: "400",
        numberOfLines: 1,
        textOverflow: "ellipsis",
      }}
    >
      {props.text}
    </Text>
  );
}

/** Phone settings use the same quiet groups as the resource pages. */
function insetGroupStyle(padding = 0) {
  return {
    borderRadius: radii.lg,
    borderCurve: "continuous" as const,
    backgroundColor: palette().surfaceSubtle,
    padding,
    overflow: "hidden" as const,
    minWidth: 0,
  };
}

/**
 * A titled settings list. Its own notice is drawn under the title, so the
 * outcome of a write shows beside the section that made it; a success clears
 * itself after a few seconds, a failure stays until it is dismissed.
 */
function SettingsGroup(props: {
  id: string;
  title: string;
  hideTitle?: boolean;
  inline?: boolean;
  description?: string;
  notice?: string;
  onDismissNotice?: () => void;
  extra?: JSX.Element;
  expanded?: boolean;
  children?: JSX.Element;
}) {
  return (
    <ConfigSection title={props.hideTitle ? "" : props.title}
      subtitle={props.description} extra={props.extra} flush inline={props.inline}
      fieldSurface={props.inline ? "default" : "ambient"}
      anchorRef={node => registerSectionAnchor(props.id, node)}
      notice={<SectionNoticeBanner notice={props.notice ?? ""} onDismiss={props.onDismissNotice} />}>
      {props.children}
    </ConfigSection>
  );
}

function SettingsSection(props: {
  title: string;
  subtitle?: string;
  extra?: JSX.Element;
  notice?: string;
  onDismissNotice?: () => void;
  bodyPadding?: number;
  flush?: boolean;
  children?: JSX.Element;
}) {
  return (
    <ConfigSection title={repeatsPageTitle(props.title) ? "" : props.title}
      subtitle={props.subtitle} extra={props.extra} bodyPadding={props.bodyPadding ?? space.lg} fieldSurface="ambient"
      flush={props.flush}
      notice={<SectionNoticeBanner notice={props.notice ?? ""} onDismiss={props.onDismissNotice} />}>
      {props.children}
    </ConfigSection>
  );
}

/**
 * The Save button beside a text field. It is always drawn (quiet and disabled
 * until the typed text differs from what is stored), so the row never shifts
 * when typing starts or a save lands. It answers to `Save <label>` and to
 * `<field id>-save`.
 */
function RowSaveButton(props: { spec: FieldSpec; dirty: boolean; onPress: () => void }) {
  const spec = props.spec;
  return (
    <UiTheme.Provider value={componentWorkbenchAppearance()}>
      <SharedButton
        variant="field-save"
        size="sm"
        touch={compactLayout()}
        label={tr("settings.field.saveShort")}
        testID={`${spec.id}-save`}
        accessibilityLabel={tr("settings.field.saveField", { label: fieldLabel(spec) })}
        disabled={!props.dirty}
        loading={fieldSaving(spec)}
        hitSlop={touchSlop(controlHeight.sm)}
        onPress={props.onPress}
      />
    </UiTheme.Provider>
  );
}

function fieldOptions(spec: FieldSpec) {
  return spec.dynamicOptions ? spec.dynamicOptions() : (spec.options ?? []);
}

/** Rough character columns for segmented-control fitting (CJK glyphs take ~2 Latin columns). */
function segmentedLabelColumns(text: string): number {
  let cols = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    cols += code >= 0x2e80 ? 2 : 1;
  }
  return cols;
}

/** Explicit presentation wins; otherwise use label fitting to choose a segmented control. */
function segmentedFits(spec: FieldSpec): boolean {
  if (spec.selectPresentation) return spec.selectPresentation === "segmented";
  if (spec.dynamicOptions) return false;
  const options = fieldOptions(spec);
  if (options.length > 3 || options.some(option => option.disabledReason)) return false;
  let totalCols = 0;
  for (const option of options) {
    const cols = segmentedLabelColumns(optionLabel(option));
    if (cols > 12) return false;
    totalCols += cols;
  }
  return totalCols <= 28;
}

function ChoiceControl(props: { spec: FieldSpec; disabled?: boolean }) {
  const spec = props.spec;
  const current = () => String(fieldDisplay(spec) ?? "") || (spec.emptyMeans ?? "");
  const options = () =>
    fieldOptions(spec).map(option => ({
      value: option.value,
      label: optionLabel(option),
      accessibilityLabel: `${spec.id}-${option.value}`,
      disabled: props.disabled || Boolean(option.disabledReason),
      description: option.disabledReason ? tr(option.disabledReason) : undefined,
    }));
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm,
      width: segmentedFits(spec) ? undefined : "100%", minWidth: 0, maxWidth: "100%" }}>
      <FieldStatus saving={fieldSaving(spec)} saved={fieldJustSaved(spec.id)} />
      <If when={segmentedFits(spec)}>
        <SegmentedTabs size="sm" value={current()} options={options()} onChange={value => void writeField(spec, value)} />
      </If>
      <If when={!segmentedFits(spec)}>
        <SelectDropdown
          size="sm"
          value={current()}
          options={options()}
          testID={spec.id}
          accessibilityLabel={fieldLabel(spec)}
          accessibilityDescription={fieldDescription(spec)}
          disabled={props.disabled || fieldSaving(spec)}
          fullWidth
          align="end"
          onChange={value => void writeField(spec, value)}
        />
      </If>
    </View>
  );
}

/** One trigger, keyboard/search behavior and placement for settings model pickers. */
function SettingsModelSelect(props: SelectDropdownProps) {
  return <SelectDropdown {...props} size="sm" fullWidth align="end"
    searchable={props.options.length > 8} placeholder={tr("settings.defaultModels.choose")} />;
}

function ModelChoiceControl(props: { spec: FieldSpec; disabled?: boolean }) {
  const spec = props.spec;
  const current = (): string => {
    const value = fieldDisplay(spec);
    return value === undefined || value === null ? "" : String(value);
  };
  const options = () => {
    const rows: Array<{ value: string; label: string; description?: string; accessibilityLabel: string }> = [
      {
        value: "",
        label: fieldEmptyLabel(spec) ?? tr("settings.field.followSessionModel"),
        accessibilityLabel: `${spec.id}-inherit`,
      },
      { value: "primary", label: tr("settings.field.primaryRole"), accessibilityLabel: `${spec.id}-primary` },
      { value: "fast", label: tr("settings.field.fastRole"), accessibilityLabel: `${spec.id}-fast` },
      ...selectableChatModels().map(model => ({
        value: model.id,
        label: modelOptionText(model),
        accessibilityLabel: `${spec.id}-${model.id}`,
      })),
    ];
    const selected = current();
    if (selected && !rows.some(row => row.value === selected)) {
      rows.push({
        value: selected,
        label: tr("settings.field.notConfiguredSuffix", { name: selected }),
        accessibilityLabel: `${spec.id}-${selected}`,
      });
    }
    return rows;
  };
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, width: "100%", minWidth: 0 }}>
      <FieldStatus saving={fieldSaving(spec)} saved={fieldJustSaved(spec.id)} />
      <SettingsModelSelect
        value={current()}
        options={options()}
        testID={spec.id}
        accessibilityLabel={fieldLabel(spec)}
        accessibilityDescription={fieldHint(spec)}
        disabled={props.disabled || fieldSaving(spec)}
        onChange={value => void writeField(spec, value || null)}
      />
    </View>
  );
}

function executionModelPoolsSupported(): boolean {
  return supportsExecutionCapability("model_routing_v1") && supportsExecutionCapability("model_pool_selection_v1");
}

function ModelTargetChoiceControl(props: { spec: FieldSpec; disabled?: boolean }) {
  const spec = props.spec;
  const selected = () => modelTargetForField(spec);
  const value = () => selected() ? JSON.stringify(selected()) : "";
  const choices = () => {
    const rows: Array<{ selection: AgentModelTarget; label: string; description?: string; accessibilityLabel: string }> = [
      { selection: { kind: "inherit" }, label: tr("settings.execution.inheritModel"), accessibilityLabel: `${spec.id}-inherit` },
      { selection: { kind: "model", model_ref: "fast" }, label: tr("settings.field.fastRole"), accessibilityLabel: `${spec.id}-fast` },
      { selection: { kind: "model", model_ref: "primary" }, label: tr("settings.field.primaryRole"), accessibilityLabel: `${spec.id}-primary` },
      ...selectableChatModels().filter(model => model.id !== "fast" && model.id !== "primary").map(model => ({
        selection: { kind: "model" as const, model_ref: model.id },
        label: modelOptionText(model), accessibilityLabel: `${spec.id}-model-${model.id}`,
      })),
    ];
    if (executionModelPoolsSupported() && poolsSupported()) {
      for (const pool of pools()) rows.push({
        selection: { kind: "pool", pool_id: pool.id }, label: pool.name, description: tr("settings.pools.title"),
        accessibilityLabel: `${spec.id}-pool-${pool.id}`,
      });
    }
    return rows;
  };
  const options = () => {
    const options = choices().map(({ selection, ...row }) => ({ ...row, value: JSON.stringify(selection), disabled: false }));
    const stored = selected();
    if (stored && stored.kind !== "inherit" && !options.some(option => option.value === value())) {
      const name = stored.kind === "pool" ? stored.pool_id : stored.model_ref;
      options.push({ value: value(), label: tr("settings.field.notConfiguredSuffix", { name }),
        accessibilityLabel: `${spec.id}-unavailable`, disabled: true });
    }
    return options;
  };
  const select = (key: string) => {
    if (props.disabled || fieldSaving(spec) || !selected()) return;
    const choice = choices().find(row => JSON.stringify(row.selection) === key);
    if (choice && key !== value()) void writeField(spec, choice.selection);
  };
  return <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, width: "100%", minWidth: 0 }}>
    <FieldStatus saving={fieldSaving(spec)} saved={fieldJustSaved(spec.id)} />
    <SettingsModelSelect value={value()} options={options()}
      testID={spec.id} accessibilityLabel={fieldLabel(spec)} disabled={props.disabled || fieldSaving(spec) || !selected()}
      onChange={select} />
  </View>;
}

/**
 * Every number row's stepper has this width, so the boxes of all number rows
 * share one right-aligned column and their values line up.
 */
/** Same width as a settings select, so steppers and selects share one right rail. */
const NUMBER_STEPPER_WIDTH = SETTINGS_FIELD_WIDTH;

/**
 * A rough advance width of `text` at `fontSize`: tabular digits ~0.62em, other
 * Latin ~0.56em, CJK 1em. It sizes the typed value so the value and its unit
 * stay centered as one group inside the stepper.
 */
function approxTextWidth(text: string, fontSize: number): number {
  let em = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    em += code >= 0x2e80 ? 1 : ch >= "0" && ch <= "9" ? 0.62 : 0.56;
  }
  return Math.ceil(em * fontSize);
}

/**
 * The one number control of the settings pages: `−` [value unit] `+` in a box
 * of fixed width flush with the row's right edge, the value and its unit
 * centered as one group. Editable when `onChangeText` is given: Return or
 * leaving the field saves what was typed (`onSubmit`), so no Save button ever
 * appears and moves the row. The empty value shows `placeholder`: the backend's
 * default, or what an empty value means ("No limit"). `leading` (a status slot,
 * Reset, No limit) sits left of the box, so it never moves the column.
 */
function SettingsNumberStepper(props: {
  /** Stable selectors for the input and its step buttons. */
  id: string;
  label?: string;
  description?: string;
  text: string;
  placeholder?: string;
  unit?: string;
  dirty?: boolean;
  readonly?: boolean;
  decreaseDisabled?: boolean;
  increaseDisabled?: boolean;
  onDecrease: () => void;
  onIncrease: () => void;
  onChangeText?: (value: string) => void;
  onSubmit?: () => void;
  onCancelEdit?: () => void;
  decimal?: boolean;
  leading?: JSX.Element;
  fill?: boolean;
}) {
  const editable = (): boolean => Boolean(props.onChangeText) && !props.readonly;
  const stepButton = () => ({
    width: compactLayout() ? 36 : controlHeight.xs,
    minHeight: compactLayout() ? 36 : controlHeight.xs,
    paddingHorizontal: 0,
    flexShrink: 0,
  });
  const fontSize = (): number => (compactLayout() ? Math.max(16, textSize(14)) : textSize(13));
  const valueStyle = () => ({
    ...textStyle("label", { color: palette().text, tabular: true }),
    lineHeight: Math.round(fontSize() * 1.4),
    fontWeight: uiFontWeight("600"),
  });
  const unit = (): string => props.unit ?? "";
  /** The typed value's own width (at least three digits, so it stays easy to click). */
  const inputWidth = (): number => {
    const shown = props.text || props.placeholder || "";
    const size = fontSize() * fontScale();
    return Math.max(approxTextWidth(shown, size), approxTextWidth("000", size)) + space.xs;
  };
  return (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: space.sm,
      width: props.fill ? "100%" : undefined, minWidth: 0, maxWidth: "100%" }}>
      {props.leading}
      <View
        style={{
          boxSizing: "border-box",
          width: props.fill ? undefined : NUMBER_STEPPER_WIDTH,
          flex: props.fill ? 1 : undefined,
          minWidth: 0,
          maxWidth: "100%",
          height: Math.max(compactLayout() ? layout.touchTarget : controlHeight.sm,
            lineBoxHeight(valueStyle().lineHeight) + 2 * (space.hair + 1)),
          flexDirection: "row",
          alignItems: "center",
          padding: space.hair,
          gap: space.hair,
          borderRadius: radii.md,
          borderCurve: "continuous",
          borderWidth: 1,
          borderColor: props.dirty ? palette().accent : palette().borderSubtle,
          backgroundColor: palette().inputBg,
          flexShrink: props.fill ? 1 : 0,
          ...paintTransition(MOTION_DURATION.fast),
        }}
        focusWithinStyle={{ borderColor: palette().fieldFocusBorder }}
      >
        <View focusable={false} style={{ flexShrink: 0 }}>
          <ActionButton
            label="−"
            variant="ghost"
            size="xs"
            accessibilityLabel={`${props.id}-decrease`}
            disabled={props.decreaseDisabled}
            style={stepButton()}
            onPress={props.onDecrease}
          />
        </View>
        <View
          style={{
            flex: 1,
            minWidth: 0,
            height: "100%",
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: space.xs,
          }}
        >
          <If when={editable()}>
            <FieldInput
              value={props.text}
              testID={props.id}
              accessibilityLabel={props.label ?? props.id}
              accessibilityDescription={props.description}
              placeholder={props.placeholder ?? ""}
              keyboardType={props.decimal ? "decimal-pad" : "number-pad"}
              onChange={event => props.onChangeText?.(event.value)}
              onSubmit={() => props.onSubmit?.()}
              onKeyPress={event => {
                if (event.key === "Escape") props.onCancelEdit?.();
              }}
              onBlur={() => {
                if (props.dirty) props.onSubmit?.();
              }}
              style={{
                ...valueStyle(),
                // With a unit the field is as wide as its value, so value and unit center together;
                // without one it takes the whole middle and centers its text.
                flex: unit() ? undefined : 1,
                width: unit() ? inputWidth() : undefined,
                flexShrink: 1,
                minWidth: 0,
                height: "100%",
                paddingHorizontal: 0,
                textAlign: "center",
                placeholderColor: palette().textMuted,
                caretColor: palette().accent,
                fontFamily: inputFontSans(),
                fontSize: fontSize(),
                backgroundColor: "transparent",
                borderWidth: 0,
              }}
            />
          </If>
          <If when={!editable()}>
            <Text
              testID={props.id}
              accessibilityLabel={props.label ?? props.id}
              accessibilityDescription={props.description}
              style={{
                ...valueStyle(),
                color: props.text ? palette().text : palette().textMuted,
                flexShrink: 1,
                minWidth: 0,
                textAlign: "center",
                numberOfLines: 1,
              }}
            >
              {props.text || props.placeholder || ""}
            </Text>
          </If>
          <If when={unit()}>
            {value => (
              <Text style={{ ...textStyle("caption", { tabular: true }), flexShrink: 0, numberOfLines: 1 }}>
                {value()}
              </Text>
            )}
          </If>
        </View>
        <View focusable={false} style={{ flexShrink: 0 }}>
          <ActionButton
            label="+"
            variant="ghost"
            size="xs"
            accessibilityLabel={`${props.id}-increase`}
            disabled={props.increaseDisabled}
            style={stepButton()}
            onPress={props.onIncrease}
          />
        </View>
      </View>
    </View>
  );
}

/** A quiet icon button left of a number box (reset to the default); the tooltip names it. */
function StepperAccessory(props: { icon: IconName; tooltip: string; accessibilityLabel: string; onPress: () => void }) {
  return (
    <IconButton
      icon={props.icon}
      size="sm"
      tooltip={props.tooltip}
      accessibilityLabel={props.accessibilityLabel}
      onPress={props.onPress}
    />
  );
}

/**
 * A slot of fixed size left of a number box, so what appears in it (a saving
 * spinner, Reset) never moves the box or the row's text.
 */
function StepperSlot(props: { width: number; children?: JSX.Element }) {
  return (
    <View
      style={{
        width: props.width,
        height: controlHeight.sm,
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {props.children}
    </View>
  );
}

/**
 * The reserved status slot left of a settings control: a spinner while its
 * write is in flight, a quiet check for a moment after it landed, empty
 * otherwise. Its width never changes, so the control and the row never move.
 */
function FieldStatus(props: { saving: boolean; saved: boolean }) {
  return (
    <StepperSlot width={space.lg}>
      <If when={props.saving}>
        <Spinner size={12} color={palette().accent} />
      </If>
      <If when={!props.saving && props.saved}>
        <View accessibilityLabel="settings-field-saved">
          <Icon name="check" size={13} color={palette().textMuted} />
        </View>
      </If>
    </StepperSlot>
  );
}

/**
 * A number field: `−` / `+` step and save at once (clamped, from the typed
 * value when there is one), and the value can also be typed — Return or
 * leaving the field saves it. Empty shows the backend's default
 * (`get_settings_schema`), or "No limit" for a value the host keeps as
 * `Option` and holds unset; such a value has a "No limit" action, any other a
 * Reset to the backend's default.
 */
function NumberControl(props: { spec: FieldSpec; disabled?: boolean }) {
  const spec = props.spec;
  const unavailable = () => props.disabled || (fieldMissing(spec) && defaultForField(spec) === undefined && !spec.clearable);
  const value = (): number | null => {
    const raw = fieldDisplay(spec);
    if (raw === undefined || raw === null || raw === "") return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  };
  const backendDefault = (): number | null => {
    const fallback = defaultForField(spec);
    return typeof fallback === "number" && Number.isFinite(fallback) ? fallback : null;
  };
  /** An `Option` value held unset: the host applies no limit. */
  const noLimit = (): boolean => spec.clearable === true && value() === null;
  const placeholder = (): string => {
    if (noLimit()) return tr("settings.placeholder.noLimit");
    const fallback = backendDefault();
    return fallback !== null ? String(fallback) : fieldPlaceholder(spec);
  };
  const showsUnit = (): boolean => !(noLimit() && draftOf(spec).trim() === "");
  const min = () => minForField(spec);
  const max = () => maxForField(spec);
  /** The value the steppers start from: what is typed, else what is stored. */
  const stepBase = (): number | null => {
    const typed = drafts()[spec.id]?.trim() ?? "";
    const typedNumber = typed ? Number(typed) : Number.NaN;
    return Number.isFinite(typedNumber) ? typedNumber : value();
  };
  const resettable = (): boolean => {
    const fallback = backendDefault();
    return !spec.clearable && fallback !== null && value() !== null && value() !== fallback;
  };
  return (
    <SettingsNumberStepper
      id={spec.id}
      label={fieldLabel(spec)}
      description={fieldHint(spec)}
      fill
      text={draftOf(spec)}
      placeholder={placeholder()}
      unit={showsUnit() ? fieldUnit(spec) : undefined}
      decimal={Boolean(spec.precision)}
      dirty={fieldDirty(spec)}
      readonly={unavailable()}
      decreaseDisabled={unavailable() || fieldSaving(spec) || (stepBase() !== null && stepBase()! <= (min() ?? Number.NEGATIVE_INFINITY))}
      increaseDisabled={unavailable() || fieldSaving(spec) || (stepBase() !== null && max() !== undefined && stepBase()! >= max()!)}
      onDecrease={() => stepNumber(spec, -1)}
      onIncrease={() => stepNumber(spec, 1)}
      onChangeText={text => setDraft(spec, text)}
      onSubmit={() => { if (!unavailable()) void commitDraft(spec); }}
      leading={
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <FieldStatus saving={fieldSaving(spec)} saved={fieldJustSaved(spec.id)} />
          <If when={!unavailable() && spec.clearable === true && !noLimit()}>
            <Button
              label={tr("settings.placeholder.noLimit")}
              tooltip={tr("settings.field.clearLimit")}
              variant="ghost"
              size="sm"
              disabled={fieldSaving(spec)}
              accessibilityLabel={`${spec.id}-clear`}
              onPress={() => {
                clearDraft(spec);
                void writeField(spec, null);
              }}
            />
          </If>
          <If when={!spec.clearable && backendDefault() !== null}>
            <StepperSlot width={controlHeight.sm}>
              <If when={!unavailable() && resettable() && !fieldDirty(spec)}>
                <StepperAccessory
                  icon="undo"
                  tooltip={tr("settings.field.resetToDefault", { value: String(backendDefault() ?? "") })}
                  accessibilityLabel={`${spec.id}-reset`}
                  onPress={() => void writeField(spec, backendDefault())}
                />
              </If>
            </StepperSlot>
          </If>
        </View>
      }
    />
  );
}

/**
 * A text field prefilled with what is stored. Return or Save writes it; Save is
 * always there (quiet until the text differs), so the row never shifts.
 */
function TextControl(props: { spec: FieldSpec }) {
  const spec = props.spec;
  const unavailable = () => fieldMissing(spec) && defaultForField(spec) === undefined;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        width: "100%",
        minWidth: 0,
        flexShrink: 1,
        maxWidth: "100%",
      }}
    >
      <InputBox
        size="sm"
        value={draftOf(spec)}
        placeholder={unavailable() ? tr("common.unavailable").toLowerCase() : fieldPlaceholder(spec)}
        masked={spec.masked === true}
        readonly={unavailable()}
        disabled={unavailable()}
        testID={spec.id}
        accessibilityLabel={fieldLabel(spec)}
        accessibilityDescription={fieldHint(spec)}
        style={{ flex: 1, minWidth: 0 }}
        onChange={value => setDraft(spec, value)}
        onSubmit={() => void commitDraft(spec)}
      />
      <If when={!unavailable()}>
        <RowSaveButton spec={spec} dirty={fieldDirty(spec)} onPress={() => void commitDraft(spec)} />
      </If>
    </View>
  );
}

function fieldDescription(spec: FieldSpec): string {
  const hint = fieldHint(spec) ?? "";
  const value = fieldDisplay(spec);
  const reason = spec.options?.find(option => option.value === value)?.disabledReason;
  return reason ? [hint, tr(reason)].filter(Boolean).join(" ") : hint;
}

/** Fields the desktop sets through product control, which also applies them on the host. */
const GENERAL_CONTROL_FOR: Record<string, GeneralControlOption> = {
  "auto-update": "auto-update",
  "prevent-sleep": "prevent-sleep",
};

function FieldRow(props: { spec: FieldSpec; first?: boolean; disabled?: boolean; unsupported?: boolean }) {
  const spec = props.spec;
  const control = GENERAL_CONTROL_FOR[spec.id];
  const controlled = (): boolean => Boolean(control) && generalControlValue(control) !== undefined;
  const checked = (): boolean => (controlled() ? generalControlValue(control) === true : fieldDisplay(spec) === true);
  const saving = (): boolean => fieldSaving(spec) || (Boolean(control) && generalControlSaving() === control);
  const description = (): string => props.unsupported ? unsupportedOnDevice()
    : controlled() ? (fieldHint(spec) ?? "") : fieldDescription(spec);
  const disabled = () => props.disabled || props.unsupported;
  const controlWidth = () => {
    if (spec.kind === "boolean" || (spec.kind === "select" && segmentedFits(spec))) return undefined;
    if (spec.kind === "text") return SETTINGS_FIELD_WIDTH + FIELD_SAVE_MIN_WIDTH + space.sm;
    return SETTINGS_FIELD_WIDTH;
  };
  return (
    <SettingsRow testID={`settings-row-${spec.id}`} label={fieldLabel(spec)} description={description()}
      first={props.first} wrap={spec.kind === "boolean" ? false : undefined} controlWidth={controlWidth()}>
      <If when={spec.kind === "boolean"}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <FieldStatus saving={saving()} saved={fieldJustSaved(spec.id)} />
          <ToggleSwitch
            value={checked()}
            testID={spec.id}
            accessibilityLabel={fieldLabel(spec)}
            accessibilityDescription={description() || undefined}
            disabled={disabled() || saving()}
            onChange={next => void (controlled() ? setGeneralControl(control, next) : writeField(spec, next))}
          />
        </View>
      </If>
      <If when={spec.kind === "select"}>
        <ChoiceControl spec={spec} disabled={disabled()} />
      </If>
      <If when={spec.kind === "model"}>
        <ModelChoiceControl spec={spec} disabled={disabled()} />
      </If>
      <If when={spec.kind === "model-target"}>
        <ModelTargetChoiceControl spec={spec} disabled={disabled()} />
      </If>
      <If when={spec.kind === "number"}>
        <NumberControl spec={spec} disabled={disabled()} />
      </If>
      <If when={spec.kind === "text"}>
        <TextControl spec={spec} />
      </If>
    </SettingsRow>
  );
}

/** A field section from the table, drawn as one card with its own notice. */
function FieldSection(props: {
  sectionId: string;
  children?: JSX.Element;
  leading?: JSX.Element;
  expanded?: boolean;
  onToggle?: () => void;
  extra?: JSX.Element;
  unavailable?: (spec: FieldSpec) => boolean;
}) {
  const section = SETTINGS_SECTIONS.find(entry => entry.id === props.sectionId);
  if (!section) return null;
  const hasLeading = Boolean(props.leading);
  return (
    <SettingsGroup
      id={section.id}
      title={sectionTitle(section)}
      hideTitle={sectionTitle(section) === tr(settingsPageEntry(section.page).labelKey)}
      notice={sectionNotice(section.id)}
      onDismissNotice={() => setSectionNotice(section.id, "")}
      expanded={props.expanded}
      extra={props.onToggle ? (
        <View
          role="button"
          accessibilityLabel={`${section.id}-toggle`}
          accessibilityState={{ expanded: props.expanded }}
          tooltip={resolveTooltip(sectionTitle(section))}
          onPress={props.onToggle}
          style={{
            width: layout.touchTarget,
            height: layout.touchTarget,
            alignItems: "center",
            justifyContent: "center",
            borderRadius: radii.md,
            cursor: "pointer",
          }}
          hoverStyle={{ backgroundColor: palette().surfaceSubtle }}
          activeStyle={tactileActiveStyle(0.99)}
          focusVisibleStyle={focusRingStyle()}
        >
          <View style={rotatingChevronStyle(props.expanded === true)}>
            <Icon name="chevron-right" size={14} color={palette().textMuted} />
          </View>
        </View>
      ) : props.extra}
    >
      {props.leading}
      <Each of={section.fields} key={field => field.id}>
        {(field, index) => <FieldRow spec={field()} first={!hasLeading && index() === 0}
          unsupported={props.unavailable?.(field())} />}
      </Each>
      {props.children}
    </SettingsGroup>
  );
}

function matchesNoticeTemplate(text: string, templateKey: MessageKey, placeholder: string): boolean {
  const sentinel = "\u0000";
  const rendered = tr(templateKey, { [placeholder]: sentinel });
  const idx = rendered.indexOf(sentinel);
  if (idx < 0) return text === rendered;
  const prefix = rendered.slice(0, idx);
  const suffix = rendered.slice(idx + sentinel.length);
  return text.length >= prefix.length + suffix.length && text.startsWith(prefix) && text.endsWith(suffix);
}

function settingsNoticeTone(notice: string): "danger" | "warning" | "success" | "info" {
  if (
    notice === tr("settings.memory.resetDone") ||
    notice === tr("settings.memory.settingsResetDone") ||
    matchesNoticeTemplate(notice, "settings.notice.savedField", "label") ||
    matchesNoticeTemplate(notice, "settings.notice.languageSaved", "label")
  ) {
    return "success";
  }
  if (
    notice === tr("settings.notice.changeNotApplied") ||
    notice === tr("settings.notice.memoryWindowRefusal") ||
    notice === tr("settings.appearance.fontSaveFailed") ||
    notice === tr("settings.notice.hostUpdateRequired") ||
    notice === tr("settings.permissions.timeoutValidation") ||
    matchesNoticeTemplate(notice, "settings.notice.needsNumber", "label")
  ) {
    return "danger";
  }
  if (notice === tr("settings.notice.languageNotPersisted")) {
    return "warning";
  }
  const lower = notice.toLowerCase();
  if (
    lower.includes("needs a number") ||
    lower.includes("cannot") ||
    lower.includes("failed") ||
    lower.includes("error") ||
    lower.includes("invalid") ||
    lower.includes("refused") ||
    lower.includes("at most") ||
    lower.includes("must be")
  ) {
    return "danger";
  }
  if (lower.includes("warning") || lower.includes("unavailable")) {
    return "warning";
  }
  if (lower.includes("stores no value yet") || lower.includes("these are its defaults")) {
    return "info";
  }
  return "success";
}

/** Calm bordered toggle button used for inline option selectors in Settings editors. */
function SelectableChip(props: {
  label: string;
  active: boolean;
  tone?: "accent" | "warning" | "danger";
  accessibilityLabel?: string;
  onPress: () => void;
}) {
  const activeBg = (): string => {
    if (!props.active) return "transparent";
    if (props.tone === "danger") return palette().dangerSoft;
    if (props.tone === "warning") return palette().warningSoft;
    return palette().accentSoft;
  };
  const activeBorder = (): string => {
    if (!props.active) return palette().borderSubtle;
    if (props.tone === "danger") return palette().dangerBorder;
    if (props.tone === "warning") return palette().warningBorder;
    return palette().accentBorder;
  };
  const activeColor = (): string => {
    if (!props.active) return palette().textSecondary;
    if (props.tone === "danger") return stateColor("failed");
    if (props.tone === "warning") return stateColor("needs_you");
    return palette().text;
  };
  return (
    <View
      role="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityState={{ selected: props.active }}
      hitSlop={touchSlop(controlHeight.sm)}
      onPress={props.onPress}
      style={{
        minHeight: compactLayout() ? layout.touchTarget : controlHeight.sm,
        paddingHorizontal: space.md,
        paddingVertical: space.xs,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        borderRadius: radii.md,
        borderCurve: "continuous",
        borderWidth: 1,
        borderColor: activeBorder(),
        backgroundColor: activeBg(),
        cursor: "pointer",
        userSelect: "none",
        ...pressTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={{ backgroundColor: props.active ? activeBg() : palette().surfaceSubtle }}
      activeStyle={tactileActiveStyle(0.98)}
      focusVisibleStyle={focusRingStyle()}
    >
      <Text
        style={{
          ...textStyle("caption"),
          color: activeColor(),
          fontWeight: uiFontWeight(props.active ? "600" : "500"),
        }}
      >
        {props.label}
      </Text>
    </View>
  );
}

/** Line height of a settings row's label (`body`); glyphs and the check centre on it. */
function settingsRowLabelLineHeight(): number {
  return textStyle("body").lineHeight as number;
}

function PermissionsSection() {
  cleanup(cancelFullAccess);
  useDeviceScopedLoad("permissions", ensurePermissions, () => {
    void loadPermissions();
  });
  const rulesModalOpen = usePresenceFlag(() => ruleDraft() !== null);
  const modeLabel = (mode: PermissionMode): string => tr(PERMISSION_MODE_META[mode].labelKey);
  const modeHint = (mode: PermissionMode): string => tr(PERMISSION_MODE_META[mode].hintKey);

  return (
    <If when={permissionsSupported() !== false}>
      <View style={{ gap: layout.sectionGap }}>
        <SettingsSection
          title={tr("settings.permissions.title")}
          flush={true}
          subtitle={
            permissionMode() === null ? tr("settings.permissions.reading") : tr("settings.permissions.modeIntro")
          }
          notice={permissionsNotice()}
          onDismissNotice={() => permissionsNotice.set("")}
        >
          <UiTheme.Provider value={componentAppearance()}>
            <Each of={PERMISSION_MODES} key={entry => entry.value}>
              {(entry, index) => <FieldChoiceRow
                label={modeLabel(entry().value)} description={modeHint(entry().value)}
                icon={PERMISSION_MODE_META[entry().value].icon}
                selected={permissionMode() === entry().value} divider={index() > 0}
                disabled={permissionMode() === null || pendingFullAccess()}
                accessibilityLabel={`permission-mode-${entry().value}`}
                onPress={() => { if (permissionMode() !== entry().value) void choosePermissionMode(entry().value); }}
              />}
            </Each>
            <If when={pendingFullAccess()}>
              <View style={{ position: "relative" }}>
                <RowSeparator edge="top" />
                <InlineConfirmBar variant="plain" message={tr("settings.permissions.fullAccessWarning")}
                  leading={<Icon name="info" size={14} color={palette().textSecondary} />}
                  cancelTestID="cancel-full-access" confirmTestID="confirm-full-access"
                  confirmLabel={tr("settings.permissions.allowEverything")}
                  onCancel={cancelFullAccess} onConfirm={() => void choosePermissionMode("full_access")} />
              </View>
            </If>
          </UiTheme.Provider>
        </SettingsSection>

        <SettingsSection title={tr("settings.polish.globalRules")} flush={true}>
          <ConfigRow
            label={tr("settings.permissions.globalRulesTitle")}
            description={formatPlural(
              permissionRuleCount(),
              "settings.permissions.rulesInForceOne",
              "settings.permissions.rulesInForceOther",
            )}
            divider={permissionModeControl() !== null}
            descriptionTabular={true}
          >
            <Button
              label={tr("settings.permissions.editRules")}
              variant="secondary"
              size="sm"
              accessibilityLabel="edit-permission-rules"
              onPress={() => beginRulesDraft()}
            />
          </ConfigRow>
          <If when={permissionModeControl() !== null}>
            <ConfigRow
              label={permissionModeControl() === true
                ? tr("settings.permissions.composerSwitchOn")
                : tr("settings.permissions.composerSwitchOff")}
              description={tr("settings.permissions.composerSwitchHint")} divider={false}>
              <ToggleSwitch value={permissionModeControl() === true} accessibilityLabel="permission-mode-control"
                onChange={next => void setPermissionModeControl(next)} />
            </ConfigRow>
          </If>
        </SettingsSection>

        <ModalDialog
          open={rulesModalOpen()}
          title={tr("settings.permissions.globalRulesTitle")}
          subtitle={tr("settings.permissions.globalRulesHint")}
          size="lg"
          accessibilityLabel="permission-rules-modal"
          onClose={() => discardRuleDraft()}
          footer={
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, flex: 1 }}>
              <Button
                label={tr("settings.permissions.addRule")}
                variant="secondary"
                size="sm"
                leadingIcon="plus"
                accessibilityLabel="add-permission-rule"
                onPress={() => addPermissionRule()}
              />
              <View style={{ flex: 1 }} />
              <FloatingNotice message={rulesNotice() ? localizeHostError(rulesNotice()) : ""} />
              <Button
                label={tr("common.discardChanges")}
                variant="ghost"
                size="sm"
                accessibilityLabel="discard-permission-rules"
                onPress={() => discardRuleDraft()}
              />
              <Button
                label={tr("settings.permissions.saveRules")}
                variant="primary"
                size="sm"
                accessibilityLabel="save-permission-rules"
                onPress={() => void saveRuleDraft()}
              />
            </View>
          }
        >
          <If when={ruleDraft() !== null}>
            <View style={{ gap: space.md }}>
              <View
                style={{
                  paddingHorizontal: space.md,
                  paddingVertical: space.sm,
                  borderRadius: radii.md,
                  borderCurve: "continuous",
                  borderWidth: 1,
                  borderColor: palette().borderSubtle,
                  backgroundColor: palette().surfaceTertiary,
                }}
              >
                <Text style={textStyle("mono", { color: palette().textMuted })}>
                  {tr("settings.permissions.validActions", {
                    actions: PERMISSION_ACTIONS.join(" · "),
                  })}
                </Text>
              </View>
              <If when={(ruleDraft() ?? []).length === 0}>
                <Text style={textStyle("caption")}>
                  {tr("settings.permissions.noCustomRules")}
                </Text>
              </If>
              <Each of={ruleDraft() ?? []} key={rule => rule.localId}>
                {(rule, index) => (
                  <View
                    style={{
                      gap: space.md,
                      paddingTop: index() === 0 ? space.xs : space.md,
                      paddingBottom: space.hair,
                      borderTopWidth: index() === 0 ? 0 : 1,
                      borderColor: palette().borderSubtle,
                    }}
                  >
                    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
                      <Badge label={`#${index() + 1}`} tone="neutral" />
                      <SegmentedTabs
                        size={compactLayout() ? "md" : "sm"}
                        value={rule().effect}
                        options={PERMISSION_EFFECTS.map(effect => ({
                          value: effect.value,
                          label: tr(PERMISSION_EFFECT_KEYS[effect.value]),
                          tone: effect.value === "deny" ? "danger" : effect.value === "allow" ? "accent" : "warning",
                          accessibilityLabel: `permission-rule-${rule().localId}-effect-${effect.value}`,
                        }))}
                        onChange={value => patchPermissionRule(rule().localId, { effect: value })}
                      />
                      <View style={{ flex: 1 }} />
                      <IconButton
                        icon="arrow-up"
                        size="xs"
                        tooltip={tr("common.up")}
                        disabled={index() === 0}
                        accessibilityLabel={`permission-rule-${rule().localId}-up`}
                        onPress={() => movePermissionRule(rule().localId, -1)}
                      />
                      <IconButton
                        icon="chevron-down"
                        size="xs"
                        tooltip={tr("common.down")}
                        disabled={index() >= (ruleDraft()?.length ?? 1) - 1}
                        accessibilityLabel={`permission-rule-${rule().localId}-down`}
                        onPress={() => movePermissionRule(rule().localId, 1)}
                      />
                      <IconButton
                        icon="trash"
                        size="xs"
                        tone="danger"
                        tooltip={tr("common.remove")}
                        accessibilityLabel={`permission-rule-${rule().localId}-remove`}
                        onPress={() => removePermissionRule(rule().localId)}
                      />
                    </View>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
                      <View style={{ flex: 1, minWidth: 140, gap: 5 }}>
                        <Text style={textStyle("label", { color: palette().textSecondary })}>
                          {tr("settings.permissions.action")}
                        </Text>
                        <SelectDropdown
                          size="md"
                          fullWidth={true}
                          searchable={true}
                          value={rule().action}
                          placeholder={tr("settings.permissions.actionPlaceholder")}
                          options={[
                            ...PERMISSION_ACTIONS.map(action => ({
                              value: action,
                              label: action === "*" ? tr("settings.permissions.anyAction") : action,
                              accessibilityLabel: `permission-rule-${rule().localId}-action-${action}`,
                            })),
                            // An action a tool reported that the list does not name stays selectable.
                            ...(rule().action && !PERMISSION_ACTIONS.includes(rule().action)
                              ? [
                                  {
                                    value: rule().action,
                                    label: rule().action,
                                    accessibilityLabel: `permission-rule-${rule().localId}-action-${rule().action}`,
                                  },
                                ]
                              : []),
                          ]}
                          accessibilityLabel={`permission-rule-${rule().localId}-action`}
                          onChange={val => patchPermissionRule(rule().localId, { action: val })}
                        />
                      </View>
                      <InputBox
                        label={tr("settings.permissions.resourcePattern")}
                        size="md"
                        monospace
                        value={rule().resource}
                        placeholder={tr("settings.permissions.resourcePlaceholder")}
                        accessibilityLabel={`permission-rule-${rule().localId}-resource`}
                        style={{ flex: 2, minWidth: 200 }}
                        onChange={val => patchPermissionRule(rule().localId, { resource: val })}
                      />
                    </View>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </ModalDialog>

        <ApprovalSection />
      </View>
    </If>
  );
}

function ApprovalSection() {
  const kind = (): "chat" | "decision" => approvalSettings()?.modelKind ?? "chat";
  const pick = (field: string, fallback = ""): string => approvalDrafts()[field] ?? fallback;
  const approvalTimeoutDirty = (): boolean => {
    const typed = approvalDrafts().timeout;
    return typed !== undefined && typed.trim() !== String(approvalSettings()?.timeoutSeconds ?? "");
  };
  const clearTimeoutDraft = (): void =>
    approvalDrafts.update(current => {
      if (!("timeout" in current)) return current;
      const next = { ...current };
      delete next.timeout;
      return next;
    });
  // The host bounds the timeout and answers with what it stored.
  const saveApprovalTimeout = (): void => {
    const typed = pick("timeout").trim();
    if (!typed) {
      clearTimeoutDraft();
      return;
    }
    const seconds = Number.parseInt(typed, 10);
    if (!Number.isFinite(seconds)) {
      approvalNotice.set(tr("settings.permissions.timeoutValidation"));
      return;
    }
    clearTimeoutDraft();
    void saveApproval({ timeoutSeconds: seconds });
  };
  const stepApprovalTimeout = (direction: 1 | -1): void => {
    // A typed number is the base, so a step after typing keeps what was typed.
    const typed = Number.parseInt(pick("timeout").trim(), 10);
    const current = Number.isFinite(typed) ? typed : approvalSettings()?.timeoutSeconds;
    if (current === undefined) return;
    clearTimeoutDraft();
    void saveApproval({ timeoutSeconds: Math.max(1, current + direction) });
  };
  return (
    // Until Auto is chosen there is nothing to set here: the title and the line
    // that says so, without an empty card under them.
    <If
      when={permissionMode() === "auto"}
      else={
        <View style={{ minWidth: 0 }}>
          <SectionHeader title={tr("settings.permissions.autoTitle")} description={tr("settings.permissions.autoHint")} />
          <SectionNoticeBanner notice={approvalNotice()} onDismiss={() => approvalNotice.set("")} />
        </View>
      }
    >
      <SettingsSection
        title={tr("settings.permissions.autoTitle")}
        flush={true}
        notice={approvalNotice()}
        onDismissNotice={() => approvalNotice.set("")}
      >
        <ConfigRow label={tr("settings.permissions.approvalModelType")}>
          <SegmentedTabs
            size="sm"
            value={kind()}
            options={[
              {
                value: "chat",
                label: tr("settings.permissions.chatModel"),
                accessibilityLabel: "approval-kind-chat",
              },
              {
                value: "decision",
                label: tr("settings.permissions.decisionModel"),
                accessibilityLabel: "approval-kind-decision",
              },
            ]}
            onChange={value => void saveApproval({ modelKind: value as "chat" | "decision" })}
          />
        </ConfigRow>
        <If when={kind() === "chat"}>
          <ConfigRow
            label={tr("settings.permissions.chatModelForApproval")}
            description={approvalModels().length === 0 ? tr("settings.permissions.noApprovalModels") : undefined}
          >
            <SelectDropdown
              size="sm"
              value={approvalSettings()?.chatModelId}
              options={approvalModels().map(option => ({
                value: option.value,
                label: option.label,
                description: option.hint,
                disabled: option.disabled,
                accessibilityLabel: `approval-model-${option.value}`,
              }))}
              placeholder={tr("settings.defaultModels.choose")}
              searchable={approvalModels().length > 8}
              accessibilityLabel="approval-chat-model"
              disabled={!approvalSettings() || approvalModels().length === 0}
              minWidth={140}
              maxWidth={settingsCompact() ? undefined : 300}
              align="end"
              onChange={value => void saveApproval({ chatModelId: value })}
            />
          </ConfigRow>
        </If>
        <If when={kind() === "decision"}>
          <ConfigRow
            label={tr("settings.permissions.decisionModelForApproval")}
          >
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
              <InputBox
                size="sm"
                value={pick("decision-name")}
                placeholder={decisionModel()?.modelName || tr("settings.permissions.decisionModelNamePlaceholder")}
                accessibilityLabel="approval-decision-name"
                style={{ flex: 1, minWidth: 120 }}
                onChange={val => approvalDrafts.update(current => ({ ...current, "decision-name": val }))}
              />
              <InputBox
                size="sm"
                monospace
                value={pick("decision-endpoint")}
                placeholder={decisionModel()?.endpoint || tr("settings.permissions.decisionEndpointPlaceholder")}
                accessibilityLabel="approval-decision-endpoint"
                style={{ flex: 2, minWidth: 160 }}
                onChange={val => approvalDrafts.update(current => ({ ...current, "decision-endpoint": val }))}
              />
              <Button
                label={tr("settings.field.saveShort")}
                variant="secondary"
                size="sm"
                disabled={pick("decision-name").trim().length === 0 && pick("decision-endpoint").trim().length === 0}
                accessibilityLabel="save-approval-decision"
                onPress={() =>
                  void saveDecisionModel(
                    pick("decision-name") || (decisionModel()?.modelName ?? ""),
                    pick("decision-endpoint") || (decisionModel()?.endpoint ?? ""),
                  )
                }
              />
            </View>
          </ConfigRow>
          <If when={decisionCredential() !== null}>
            <ConfigRow label={tr("settings.polish.decisionKey")}>
              <InputBox
                size="sm"
                leadingIcon="key"
                masked
                value={pick("decision-secret")}
                placeholder={
                  decisionCredential()
                    ? tr("settings.permissions.keyConfiguredReplace")
                    : tr("settings.permissions.decisionKeyPlaceholder")
                }
                accessibilityLabel="approval-decision-secret"
                style={{ flex: 1, minWidth: 140, maxWidth: settingsCompact() ? "100%" : 220 }}
                onChange={val => approvalDrafts.update(current => ({ ...current, "decision-secret": val }))}
              />
              <Button
                label={tr("settings.field.saveShort")}
                variant="secondary"
                size="sm"
                disabled={pick("decision-secret").trim().length === 0}
                accessibilityLabel="save-approval-decision-key"
                onPress={() => void saveDecisionCredential(pick("decision-secret"))}
              />
              <If when={decisionCredential() === true}>
                <IconButton
                  icon="trash"
                  size="sm"
                  tone="danger"
                  tooltip={tr("settings.permissions.removeKey")}
                  accessibilityLabel="clear-approval-decision-key"
                  onPress={() => void clearDecisionCredential()}
                />
              </If>
            </ConfigRow>
          </If>
        </If>
        <ConfigRow label={tr("settings.permissions.timeout")}>
          <SettingsNumberStepper
            id="approval-timeout"
            text={pick("timeout", approvalSettings() ? String(approvalSettings()!.timeoutSeconds) : "")}
            unit={tr("settings.unit.seconds")}
            dirty={approvalTimeoutDirty()}
            readonly={!approvalSettings()}
            decreaseDisabled={!approvalSettings() || (approvalSettings()?.timeoutSeconds ?? 0) <= 1}
            increaseDisabled={!approvalSettings()}
            onDecrease={() => stepApprovalTimeout(-1)}
            onIncrease={() => stepApprovalTimeout(1)}
            onChangeText={val => approvalDrafts.update(current => ({ ...current, timeout: val }))}
            onSubmit={() => saveApprovalTimeout()}
          />
        </ConfigRow>
        <ConfigRow label={tr("settings.permissions.whenUnsure")}>
          <SegmentedTabs
            size="sm"
            value={approvalSettings()?.onAsk ?? "user"}
            options={[
              { value: "user", label: tr("settings.permissions.askMe"), accessibilityLabel: "approval-on-ask-user" },
              { value: "reject", label: tr("sessions.reject"), accessibilityLabel: "approval-on-ask-reject" },
            ]}
            onChange={val => void saveApproval({ onAsk: val === "reject" ? "reject" : "user" })}
          />
        </ConfigRow>
        <ConfigRow label={tr("settings.permissions.whenFails")} divider={false}>
          <SegmentedTabs
            size="sm"
            value={approvalSettings()?.onError ?? "ask"}
            options={[
              { value: "ask", label: tr("settings.permissions.askMe"), accessibilityLabel: "approval-on-error-ask" },
              { value: "reject", label: tr("sessions.reject"), accessibilityLabel: "approval-on-error-reject" },
            ]}
            onChange={val => void saveApproval({ onError: val === "reject" ? "reject" : "ask" })}
          />
        </ConfigRow>
      </SettingsSection>
    </If>
  );
}

function SendPolicySection() {
  useDeviceScopedLoad("send-policy", ensureSendPolicy, () => void loadSendPolicy());
  const currentHint = (): string => {
    return tr(MID_TURN_KEYS[midTurnSendPolicy() ?? "queue"].hintKey);
  };
  return (
    <SettingsSection
      flush={true}
      title={tr("settings.sendPolicy.title")}
      subtitle={tr("settings.sendPolicy.subtitle")}
      notice={sendPolicyNotice()}
      onDismissNotice={() => sendPolicyNotice.set("")}
    >
      <ConfigRow
        label={tr("settings.sendPolicy.duringTurn")}
        description={currentHint()}
        divider={false}
      >
        <SegmentedTabs
          size="sm"
          value={midTurnSendPolicy() ?? "queue"}
          options={MID_TURN_POLICIES.map(entry => ({
            value: entry.value,
            label: tr(MID_TURN_KEYS[entry.value].labelKey),
            accessibilityLabel: `mid-turn-policy-${entry.value}`,
          }))}
          onChange={value => void chooseMidTurnSendPolicy(value)}
        />
      </ConfigRow>
    </SettingsSection>
  );
}

function BtwCloseSettingsSection() {
  return (
    <SettingsSection title={tr("btw.closeSettingsTitle")} flush>
      <SettingsRow label={tr("btw.confirmCloseSetting")} description={tr("btw.confirmCloseDescription")} first>
        <ToggleSwitch
          value={confirmBtwClose()}
          testID="btw-confirm-close-setting"
          accessibilityLabel={tr("btw.confirmCloseSetting")}
          onChange={setConfirmBtwClose}
        />
      </SettingsRow>
    </SettingsSection>
  );
}

function DraftRow(props: {
  id: string;
  label: string;
  hint: string;
  action: string;
  placeholder?: string;
  monospace?: boolean;
  onSave: (value: string) => void;
}) {
  const value = (): string => drafts()[props.id] ?? "";
  return (
    <ConfigRow
      label={props.label}
      description={props.hint}
      topDivider={true}
      divider={false}
      controlWidth={settingsCompact() ? undefined : 300}
      controlAlign="stretch"
    >
      <InlineFieldSaveGroup
        value={value()}
        onChange={val => drafts.update(current => ({ ...current, [props.id]: val }))}
        onSave={() => props.onSave(value())}
        placeholder={props.placeholder ?? tr("settings.field.newValuePlaceholder")}
        saveLabel={tr("settings.field.saveShort")}
        size="sm"
        monospace={props.monospace}
        dirty={value().trim().length > 0}
        inputAccessibilityLabel={props.id}
        saveAccessibilityLabel={`${props.id}-save`}
      />
    </ConfigRow>
  );
}

function WebSearchSection() {
  useDeviceScopedLoad("web-search", ensureWebSearch, () => void loadWebSearch());
  const providerId = (): string => selectedProvider();
  const secretDraft = signal("");
  const credentialScope = computed(() => JSON.stringify([deviceContext(), providerId(), credentialIdFor(providerId())]));
  effect(() => {
    credentialScope();
    secretDraft.set("");
  });
  const providerEntry = () => providerOf(providerId());
  const providerMeta = (id: string) =>
    WEB_SEARCH_PROVIDER_KEYS[id as WebSearchProviderId] ?? null;
  const keyedProvider = (): boolean =>
    Boolean(providerEntry()?.needsCredential || providerEntry()?.credentialOptional);
  const isHttp = (): boolean => providerId() === "openbitfun_search_http";
  const http = () => httpProvider();
  const credentialLine = (): string => {
    const status = webSearchCredential();
    if (!status || status.provider !== providerId()) return "";
    return status.configured
      ? tr("settings.webSearch.keyStored")
      : tr("settings.webSearch.noKeyStored");
  };
  return (
    <View style={{ gap: layout.sectionGap }}>
      <SettingsSection
        flush={true}
        title={tr("settings.webSearch.title")}
        subtitle={tr("settings.webSearch.subtitle")}
        notice={webSearchNotice()}
        onDismissNotice={() => webSearchNotice.set("")}
      >
        <View>
          <ConfigRow
            label={tr("settings.webSearch.provider")}
            description={
              providerMeta(providerId())
                ? tr(providerMeta(providerId())!.hintKey)
                : tr("settings.webSearch.defaultDesc")
            }
            divider={false}
            controlWidth={300}
            controlAlign="stretch"
          >
            <SelectDropdown
              options={WEB_SEARCH_PROVIDERS.map(entry => ({
                value: entry.value,
                label: tr(WEB_SEARCH_PROVIDER_KEYS[entry.value].labelKey),
                description: tr(WEB_SEARCH_PROVIDER_KEYS[entry.value].hintKey),
                icon: "globe" as const,
                accessibilityLabel: `search-provider-${entry.value}`,
              }))}
              value={providerId()}
              placeholder={tr("settings.webSearch.selectProvider")}
              fullWidth={true}
              accessibilityLabel="search-provider-select"
              onChange={value =>
                void chooseSearchProvider(value as (typeof WEB_SEARCH_PROVIDERS)[number]["value"])
              }
            />
          </ConfigRow>
          <If when={keyedProvider()}>
            <DraftRow
              id="search-credential-id"
              label={tr("settings.webSearch.credentialId")}
              hint={tr("settings.webSearch.credentialIdHint", { id: credentialIdFor(providerId()) })}
              action={tr("settings.webSearch.saveCredentialId")}
              placeholder={credentialIdFor(providerId()) || providerId()}
              monospace
              onSave={value => void setProviderCredentialId(providerId(), value.trim())}
            />
          </If>
          <If when={isHttp()}>
            <View>
              <DraftRow
                id="search-http-endpoint"
                label={tr("settings.webSearch.endpoint")}
                hint={tr("settings.webSearch.endpointHint")}
                action={tr("settings.webSearch.saveEndpoint")}
                placeholder={http().endpoint || "https://search.example/v1/query"}
                monospace
                onSave={value => void setHttpEndpoint(value.trim())}
              />
              <ConfigRow
                label={tr("settings.webSearch.auth")}
                topDivider={true}
                divider={false}
              >
                <SegmentedTabs
                  size="sm"
                  value={http().auth.mode}
                  options={WEB_SEARCH_AUTH_MODES.map(mode => ({
                    value: mode.value,
                    label: WEB_SEARCH_AUTH_KEYS[mode.value]
                      ? tr(WEB_SEARCH_AUTH_KEYS[mode.value])
                      : mode.label,
                    accessibilityLabel: `search-auth-${mode.value}`,
                  }))}
                  onChange={mode =>
                    void setHttpAuth({
                      mode: mode as (typeof WEB_SEARCH_AUTH_MODES)[number]["value"],
                    })
                  }
                />
              </ConfigRow>
              <If when={http().auth.mode === "header"}>
                <DraftRow
                  id="search-http-header"
                  label={tr("settings.webSearch.headerName")}
                  hint={tr("settings.webSearch.headerNameHint")}
                  action={tr("settings.webSearch.saveHeader")}
                  placeholder={http().auth.headerName || "X-API-Key"}
                  monospace
                  onSave={value => void setHttpAuth({ headerName: value.trim() })}
                />
              </If>
              <If when={http().auth.mode !== "none"}>
                <DraftRow
                  id="search-http-credential-id"
                  label={tr("settings.webSearch.credentialId")}
                  hint={tr("settings.webSearch.credentialIdHint", { id: credentialIdFor(providerId()) })}
                  action={tr("settings.webSearch.saveCredentialId")}
                  placeholder={credentialIdFor(providerId()) || "openbitfun_search_http"}
                  monospace
                  onSave={value => void setHttpAuth({ credentialId: value.trim() })}
                />
              </If>
            </View>
          </If>
          <If when={keyedProvider()}>
            <View
              style={{
                position: "relative",
                minHeight: SETTINGS_ROW_MIN,
                ...configInlineRowStyle,
                flexWrap: "wrap",
                columnGap: space.lg,
                rowGap: space.sm,
                paddingHorizontal: SETTINGS_ROW_INSET,
                paddingVertical: space.md,
              }}
            >
              <RowSeparator edge="top" />
              <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 180, minWidth: 0, gap: space.hair }}>
                <Text style={{ ...textStyle("body"), fontWeight: uiFontWeight("500") }}>
                  {tr("settings.models.apiKey")}
                </Text>
                <If when={credentialLine()}>
                  {line => (
                    <Text style={textStyle("caption", { color: palette().textSecondary })}>
                      {line()}
                    </Text>
                  )}
                </If>
                <Text style={textStyle("caption")}>
                  {tr("settings.webSearch.vaultHint")}
                </Text>
              </View>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.sm,
                  flexShrink: 1,
                  marginLeft: "auto",
                  width: settingsCompact() ? "100%" : 300,
                  maxWidth: "100%",
                }}
              >
                <InputBox
                  size="sm"
                  leadingIcon="key"
                  masked
                  value={secretDraft()}
                  placeholder={tr("settings.webSearch.pasteKey")}
                  accessibilityLabel="search-secret"
                  style={{ flex: 1, minWidth: 0 }}
                  onChange={val => secretDraft.set(val)}
                  onSubmit={() => void saveSearchCredential(secretDraft())}
                />
                <Button
                  label={tr("settings.field.saveShort")}
                  variant={secretDraft().trim().length > 0 ? "primary" : "secondary"}
                  size="sm"
                  accessibilityLabel="search-save-key"
                  onPress={() => void saveSearchCredential(secretDraft())}
                />
                <IconButton
                  icon="trash"
                  size="sm"
                  tone="danger"
                  tooltip={tr("common.remove")}
                  accessibilityLabel="search-clear-key"
                  onPress={() => void clearSearchCredential()}
                />
              </View>
            </View>
          </If>
        </View>
      </SettingsSection>
      <If when={isHttp()}>
        <WebSearchProtocol />
      </If>
    </View>
  );
}

function QuickActionsSection() {
  const compact = ConfigFormCompactContext();
  useDeviceScopedLoad("quick-actions", ensureQuickActions, () => void loadQuickActions());
  const draft = () => quickActionDraft();
  const quickActionModalOpen = usePresenceFlag(() => Boolean(quickActionDraft()));
  return (
    <SettingsSection
      flush={true}
      title={tr("settings.quickActions.title")}
      subtitle={tr("settings.quickActions.subtitle")}
      notice={quickActionsNotice()}
      onDismissNotice={() => quickActionsNotice.set("")}
      extra={
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Button
            label={tr("common.add")}
            variant="primary"
            size="sm"
            leadingIcon="plus"
            accessibilityLabel="quick-action-add"
            onPress={() => openQuickActionDraft()}
          />
        </View>
      }
    >
      <View>
        <Each of={quickActions()} key={action => action.id}>
          {(action, index) => (
            <View
              style={{
                ...configInlineRowStyle,
                gap: space.md,
                paddingLeft: SETTINGS_ROW_INSET,
                paddingRight: configRowInset(compact()),
                minHeight: SETTINGS_ROW_MIN,
                paddingVertical: action().prompt ? space.md : space.xs,
                position: "relative",
                opacity: action().enabled ? 1 : 0.65,
                ...paintTransition(MOTION_DURATION.fast),
              }}
              hoverStyle={{ backgroundColor: palette().surfaceSubtle }}
            >
              <If when={index() !== 0}>
                <RowSeparator edge="top" />
              </If>
              <View selectable={Boolean(action().prompt)} style={{ flex: 1, minWidth: 0, gap: space.hair }}>
                <Text
                  style={{
                    ...textStyle("body"),
                    fontWeight: uiFontWeight("500"),
                    numberOfLines: 1,
                    textOverflow: "ellipsis",
                  }}
                >
                  {action().label}
                </Text>
                <If when={action().prompt}>
                  {prompt => <Text style={{ ...textStyle("caption"), numberOfLines: 2, textOverflow: "ellipsis" }}>
                    {prompt()}
                  </Text>}
                </If>
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, gap: space.sm }}>
                <View ref={el => setRowAnchor(`qa:${action().id}`, el)} style={{ flexShrink: 0 }}>
                  <IconButton
                    icon="more"
                    size="sm"
                    tooltip={tr("settings.quickActions.options")}
                    active={rowMenuId() === `qa:${action().id}`}
                    accessibilityLabel={`quick-action-actions-${action().id}`}
                    onPress={() =>
                      rowMenuId.set(
                        rowMenuId() === `qa:${action().id}` ? null : `qa:${action().id}`,
                      )
                    }
                  />
                </View>
                <ToggleSwitch
                  value={action().enabled}
                  accessibilityLabel={`quick-action-toggle-${action().id}`}
                  onChange={() => void toggleQuickAction(action().id)}
                />
              </View>
              <DropdownMenu
                open={rowMenuId() === `qa:${action().id}`}
                anchor={rowMenuAnchors()[`qa:${action().id}`] ?? null}
                align="end"
                items={[
                  {
                    id: "up",
                    label: tr("common.up"),
                    icon: "arrow-up",
                    accessibilityLabel: `quick-action-up-${action().id}`,
                    onSelect: () => void moveQuickAction(action().id, -1),
                  },
                  {
                    id: "down",
                    label: tr("common.down"),
                    icon: "arrow-down",
                    accessibilityLabel: `quick-action-down-${action().id}`,
                    onSelect: () => void moveQuickAction(action().id, 1),
                  },
                  {
                    id: "edit",
                    label: tr("common.edit"),
                    icon: "edit",
                    accessibilityLabel: `quick-action-edit-${action().id}`,
                    onSelect: () => openQuickActionDraft(action()),
                  },
                  {
                    id: "delete",
                    label: tr("common.delete"),
                    icon: "trash",
                    danger: true,
                    accessibilityLabel: `quick-action-delete-${action().id}`,
                    onSelect: () => void deleteQuickAction(action().id),
                  },
                ]}
                onClose={() => rowMenuId.set(null)}
              />
            </View>
          )}
        </Each>
        <ModalDialog
          open={quickActionModalOpen()}
          title={
            draft()?.id
              ? tr("settings.quickActions.editTitle", { name: draft()?.label || draft()?.id || "" })
              : tr("settings.quickActions.newTitle")
          }
          subtitle={tr("settings.quickActions.modalSubtitle")}
          size="md"
          accessibilityLabel="quick-action-modal"
          onClose={() => closeQuickActionDraft()}
          footer={
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
              <Button
                label={tr("common.cancel")}
                variant="secondary"
                size="sm"
                accessibilityLabel="quick-action-cancel"
                onPress={() => closeQuickActionDraft()}
              />
              <Button
                label={tr("common.save")}
                variant="primary"
                size="sm"
                accessibilityLabel="quick-action-save"
                onPress={() => void saveQuickActionDraft()}
              />
            </View>
          }
        >
          <If when={Boolean(draft())}>
            <View style={{ gap: space.md }}>
              <InputBox
                label={tr("common.label")}
                value={draft()?.label ?? ""}
                placeholder={tr("common.label")}
                accessibilityLabel="quick-action-label"
                onChange={val => updateQuickActionDraft({ label: val })}
              />
              <InputBox
                label={tr("devices.prompt")}
                multiline
                minHeight={88}
                value={draft()?.prompt ?? ""}
                placeholder={tr("settings.quickActions.promptPlaceholder")}
                accessibilityLabel="quick-action-prompt"
                onChange={val => updateQuickActionDraft({ prompt: val })}
                onSubmit={() => void saveQuickActionDraft()}
              />
            </View>
          </If>
        </ModalDialog>
      </View>
    </SettingsSection>
  );
}

async function commitMcpJson(): Promise<boolean> {
  const saved = await saveMcpJson();
  if (saved && !mcpNotice()) pushToast(tr("common.saved"), "success");
  return saved;
}

async function commitMcpDraft(): Promise<boolean> {
  const saved = await saveMcpDraft();
  if (saved && !mcpNotice()) pushToast(tr("common.saved"), "success");
  return saved;
}

async function commitMcpImport(): Promise<boolean> {
  const count = mcpImportCandidates()?.filter(row => row.selected).length ?? 0;
  const imported = await importMcpServers();
  if (imported && !mcpNotice()) pushToast(tr("settings.mcp.importSaved", { count: formatCount(count) }), "success");
  return imported;
}

function McpPageActions() {
  const menuOpen = signal(false);
  const anchor = signal<ViewRef | null>(null);
  return <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
    <If when={mcpAvailable() === true}>
      <Button label={tr("settings.mcp.json")} variant="ghost" size="sm" leadingIcon="file-code"
        accessibilityLabel="mcp-json-toggle" disabled={Boolean(mcpBusy())} onPress={openMcpJson} />
    </If>
    <If when={mcpDocument()}>
      <Button label={tr("settings.mcp.addServer")} variant="primary" size="sm" leadingIcon="plus"
        accessibilityLabel="mcp-add" disabled={Boolean(mcpBusy())} onPress={() => openMcpDraft()} />
    </If>
    <IconButton icon="more" size="md" tooltip={tr("settings.mcp.pageActions")} buttonRef={anchor.set}
      testID="mcp-page-actions" accessibilityLabel={tr("settings.mcp.pageActions")} active={menuOpen()} expanded={menuOpen()}
      onPress={() => menuOpen.set(!menuOpen())} />
    <DropdownMenu open={menuOpen()} anchor={anchor()} align="end" onClose={() => menuOpen.set(false)} items={[
      ...(mcpDocument() ? [{ id: "import", label: tr("settings.mcp.importTitle"), icon: "file-code" as const,
        testID: "mcp-import", disabled: Boolean(mcpBusy()), onSelect: openMcpImport }] : []),
      { id: "refresh", label: tr("settings.mcp.reload"), icon: "refresh", testID: "mcp-reload",
        disabled: mcpLoading() || Boolean(mcpBusy()), onSelect: () => {
          void refreshMcpServers();
          void loadMcpDocument();
        } },
    ]} />
  </View>;
}

function McpSection() {
  useDeviceScopedLoad("mcp", ensureMcp, () => {
    closeMcpResources();
    reloadMcpForDevice();
  });
  void loadAccountRecords();
  const mcpDocumentUsable = (): boolean => mcpDocument() !== null;
  const mcpIsInitialLoading = (): boolean =>
    mcpAvailable() === null || (mcpLoading() && mcpServerRows().length === 0 && !mcpDocumentLoaded());
  return (
    <View>
      <ConfigSection flush title={mcpServerRows().length > 0
        ? tr("settings.mcp.serverCount", { count: formatCount(mcpServerRows().length) })
        : tr("settings.mcp.configured")} subtitle={tr("settings.mcp.subtitle")} extra={<McpPageActions />}>
        <If when={mcpNotice()}>
          {notice => (
            <FloatingNotice tone="info" message={localizeHostError(notice())} />
          )}
        </If>

        <If when={mcpIsInitialLoading()}>
          <View
            style={{
              ...configInlineRowStyle,
              gap: space.sm,
              paddingHorizontal: SETTINGS_ROW_INSET,
              paddingVertical: space.lg,
              minHeight: SETTINGS_ROW_MIN,
            }}
          >
            <Spinner size={14} color={palette().textMuted} />
            <Text style={textStyle("caption")}>{tr("common.loading")}</Text>
          </View>
        </If>

        <If when={mcpAvailable() === false}>
          <View style={{ paddingHorizontal: SETTINGS_ROW_INSET, paddingVertical: space.lg }}>
            <Text style={textStyle("caption")}>{tr("settings.mcp.unavailable")}</Text>
          </View>
        </If>

        <If when={mcpAvailable() === true && mcpDocumentLoaded() && !mcpDocumentUsable()}>
          <View style={{ paddingHorizontal: SETTINGS_ROW_INSET, paddingVertical: space.lg }}>
            <Text style={textStyle("caption")}>{tr("settings.mcp.configReadError")}</Text>
          </View>
        </If>

        <McpServerList />
        <If when={mcpServerRows().length === 0 && mcpAvailable() === true && mcpDocumentUsable() && !mcpLoading() && !mcpListError()}>
          <SettingsEmptyState icon="plug" message={tr("settings.mcp.noServers")} />
        </If>
        <If when={mcpBusy()}>
          {busy => (
            <View style={{ paddingHorizontal: SETTINGS_ROW_INSET, paddingBottom: space.md }}>
              <Text style={textStyle("caption")}>
                {tr("settings.mcp.working", { task: busy() })}
              </Text>
            </View>
          )}
        </If>
      </ConfigSection>
      <McpJsonEditor onClose={() => requestSettingsTransition({ kind: "mcp-list" })}
        onReload={() => requestSettingsTransition({ kind: "mcp-reload" })} onSave={() => void commitMcpJson()} />

      {/* MCP OAuth Modal */}
      <ModalDialog
        open={Boolean(mcpOAuthServer())}
        title={tr("settings.mcp.authorizeTitle", { server: mcpOAuthServer() ?? "" })}
        subtitle={mcpOAuthBrowserAvailable() ? tr("settings.mcp.oauthStatus", { status: mcpOAuthStatusLabel(mcpOAuthSession()) }) : undefined}
        size="md"
        accessibilityLabel="mcp-auth-modal"
        // Authorization finishes in the browser: the click that returns to this window must not end it.
        keepOpenOnBackdrop={mcpOAuthPending() || mcpOAuthBusy()}
        onClose={requestCloseMcpAuth}
        footer={
          <Button
            label={tr("common.close")}
            variant="secondary"
            size="sm"
            accessibilityLabel="mcp-auth-close"
            disabled={mcpOAuthBusy()}
            onPress={requestCloseMcpAuth}
          />
        }
      >
        <View style={{ gap: space.md }}>
          <If when={mcpOAuthBrowserAvailable()}>
            <View style={{ gap: space.sm }}>
              <Text style={textStyle("label", { color: palette().textSecondary })}>
                {tr("settings.mcp.browserOAuth")}
              </Text>
              <If when={mcpOAuthSession()?.redirectUri ?? ""}>
                {uri => (
                  <Text style={textStyle("mono", { color: palette().textMuted })}>
                    {tr("settings.mcp.oauthRedirect", { uri: uri() })}
                  </Text>
                )}
              </If>
              <If when={mcpOAuthSession()?.message ?? ""}>
                {message => <Text style={textStyle("caption")}>{message()}</Text>}
              </If>
              <If when={mcpOAuthPending() && mcpOAuthUrlUnopened() ? (mcpOAuthSession()?.authorizationUrl ?? "") : ""}>
                {url => (
                  <View style={{ gap: space.sm }}>
                    <Text style={textStyle("caption", { color: stateColor("needs_you") })}>
                      {tr("settings.mcp.oauthOpenFailed")}
                    </Text>
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: space.md,
                        paddingHorizontal: space.md,
                        paddingVertical: space.sm,
                        borderRadius: radii.md,
                        borderCurve: "continuous",
                        borderWidth: 1,
                        borderColor: palette().borderSubtle,
                        backgroundColor: palette().surfaceTertiary,
                      }}
                    >
                      <Text
                        style={{
                          ...textStyle("mono", { color: palette().text }),
                          flex: 1,
                          minWidth: 0,
                          numberOfLines: 2,
                          textOverflow: "ellipsis-middle",
                        }}
                      >
                        {url()}
                      </Text>
                      <Button
                        label={tr("settings.mcp.copyAddress")}
                        variant="secondary"
                        size="sm"
                        leadingIcon="copy"
                        accessibilityLabel="mcp-auth-copy-url"
                        onPress={() => copyMcpOAuthUrl()}
                      />
                    </View>
                  </View>
                )}
              </If>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
                <Button
                  label={
                    mcpOAuthSession()?.status === "authorized"
                      ? tr("settings.mcp.authorizeAgain")
                      : tr("settings.mcp.authorizeInBrowser")
                  }
                  variant="primary"
                  size="sm"
                  loading={mcpOAuthBusy()}
                  disabled={mcpOAuthPending()}
                  accessibilityLabel="mcp-auth-start"
                  onPress={() => void startMcpRemoteOAuth()}
                />
                <Button
                  label={tr("settings.mcp.cancelAuth")}
                  variant="ghost"
                  size="sm"
                  accessibilityLabel="mcp-auth-cancel"
                  disabled={mcpOAuthBusy() || !mcpOAuthPending()}
                  onPress={() => void cancelMcpRemoteOAuth()}
                />
              </View>
            </View>
          </If>
          <View
            style={{
              gap: space.md,
              paddingTop: mcpOAuthBrowserAvailable() ? space.md : 0,
              borderTopWidth: mcpOAuthBrowserAvailable() ? 1 : 0,
              borderColor: palette().borderSubtle,
            }}
          >
            <Text style={textStyle("label", { color: palette().textSecondary })}>
              {tr("settings.mcp.manualAuth")}
            </Text>
            <Text style={textStyle("caption")}>{tr("settings.mcp.manualAuthHint")}</Text>
            <InputBox
              size="md"
              leadingIcon="key"
              masked
              value={mcpAuthValue()}
              placeholder={tr("settings.mcp.tokenPlaceholder")}
              accessibilityLabel="mcp-auth-value"
              onChange={val => setMcpAuthValue(val)}
            />
            <View style={{ gap: space.sm, width: "100%", minWidth: 0 }}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
                <Button
                  label={tr("settings.mcp.saveValue")}
                  variant="secondary"
                  size="sm"
                  accessibilityLabel="mcp-auth-save-value"
                  disabled={mcpOAuthBusy()}
                  onPress={() => void saveMcpRemoteAuth()}
                />
                <Button
                  label={tr("settings.mcp.clearAuth")}
                  variant="danger"
                  size="sm"
                  accessibilityLabel="mcp-auth-clear"
                  disabled={mcpOAuthBusy()}
                  onPress={() => void clearMcpRemoteAuth()}
                />
              </View>
              <If when={mcpOAuthNotice()}>
                {notice => <FloatingNotice tone="info" message={localizeHostError(notice(), "mcp")} />}
              </If>
            </View>
          </View>
        </View>
      </ModalDialog>

      <McpImportDialog onClose={() => requestSettingsTransition({ kind: "mcp-import-close" })} onSave={() => void commitMcpImport()} />

      {/* MCP Resources Modal */}
      <ModalDialog
        open={Boolean(mcpResourcesServer())}
        title={tr("settings.mcp.resourcesOf", { server: mcpResourcesServer() ?? "" })}
        size="lg"
        accessibilityLabel="mcp-resources-modal"
        onClose={() => closeMcpResources()}
        footer={
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
            <Button
              label={tr("common.refresh")}
              variant="secondary"
              size="sm"
              accessibilityLabel="mcp-resources-refresh"
              onPress={() => void loadMcpResources()}
            />
            <Button
              label={tr("common.close")}
              variant="secondary"
              size="sm"
              accessibilityLabel="mcp-resources-close"
              onPress={() => closeMcpResources()}
            />
          </View>
        }
      >
        <View style={{ gap: space.md }}>
          <SearchField
            value={mcpResourceQuery()}
            onChange={value => setMcpResourceQuery(value)}
            placeholder={tr("settings.mcp.filterResources")}
            accessibilityLabel="mcp-resources-filter"
          />
          <If when={mcpResourcesBusy()}>
            <Text style={textStyle("caption")}>{tr("settings.mcp.readingResources")}</Text>
          </If>
          <If when={mcpResourcesNotice()}>
            {notice => <FloatingNotice tone="danger" message={localizeHostError(notice(), "mcp")} />}
          </If>
          <If
            when={
              mcpResourcesLoaded() &&
              !mcpResourcesBusy() &&
              mcpResourcesRows().length === 0 &&
              !mcpResourcesNotice()
            }
          >
            <Text style={textStyle("caption")}>{tr("settings.mcp.noResources")}</Text>
          </If>
          <If when={mcpResourcesLoaded() && mcpResourcesRows().length > 0 && mcpResourceVisibleRows().length === 0}>
            <Text style={textStyle("caption", { tabular: true })}>
              {tr("settings.mcp.noMatchingResources", { count: mcpResourcesRows().length })}
            </Text>
          </If>
          <Each of={mcpResourceVisibleRows()} key={row => row.uri}>
            {row => (
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                <SelectableChip
                  label={row().title ?? row().name}
                  active={mcpResourceSelected()?.uri === row().uri}
                  accessibilityLabel={`mcp-resource-${row().slot}`}
                  onPress={() => void openMcpResource(row())}
                />
                <Text
                  style={{
                    ...textStyle("mono", { color: palette().textMuted }),
                    flex: 1,
                    minWidth: 0,
                    numberOfLines: 1,
                    textOverflow: "ellipsis-middle",
                  }}
                >
                  {`${row().uri}${row().mimeType ? ` · ${row().mimeType}` : ""}`}
                </Text>
              </View>
            )}
          </Each>
          <If when={mcpResourceSelected()}>
            {selected => (
              <View
                style={{
                  gap: space.sm,
                  padding: space.md,
                  borderRadius: radii.md,
                  borderCurve: "continuous",
                  borderWidth: 1,
                  borderColor: palette().borderSubtle,
                  backgroundColor: palette().surfaceTertiary,
                }}
              >
                <Text
                  style={{
                    ...textStyle("caption", { color: palette().text }),
                    fontWeight: uiFontWeight("600"),
                  }}
                >
                  {`${selected().name}${selected().mimeType ? ` · ${selected().mimeType}` : ""}`}
                </Text>
                <If when={mcpResourceContentBusy()}>
                  <Text style={textStyle("caption")}>{tr("common.reading")}</Text>
                </If>
                <If when={!mcpResourceContentBusy() && mcpResourceContent() ? mcpResourceContent() : ""}>
                  {content => (
                    <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel style={{ maxHeight: 240, minHeight: 0, flexShrink: 1 }}>
                      <Text style={textStyle("mono", { color: palette().textSecondary })}>
                        {content()}
                      </Text>
                    </Scroll>
                  )}
                </If>
              </View>
            )}
          </If>
        </View>
      </ModalDialog>

      <McpServerEditor onClose={() => requestSettingsTransition({ kind: "mcp-form-close" })}
        onReload={() => requestSettingsTransition({ kind: "mcp-form-reload", id: mcpDraft()?.originalId })}
        onSave={() => void commitMcpDraft()} />
    </View>
  );
}

function AcpSection() {
  enterAcpSettings();
  cleanup(closeAcpJson);
  return (
    <If when={acpSupported() !== false}>
      <View style={{ gap: layout.sectionGap }}>
        <SettingsSection
          flush={true}
          title={tr("settings.acp.title")}
          subtitle={tr("settings.acp.subtitle")}
          extra={
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <If when={acpProbing()}>
                <Spinner size={13} color={palette().accent} />
              </If>
              <Button
                label={tr("settings.mcp.json")}
                variant="ghost"
                size="sm"
                leadingIcon="file-code"
                disabled={Boolean(acpBusy()) || acpSupported() !== true}
                accessibilityLabel="acp-json-toggle"
                onPress={() => void openAcpJson()}
              />
              <IconButton
                icon="refresh"
                size="sm"
                tooltip={acpProbing() ? tr("settings.acp.probing") : tr("settings.acp.reload")}
                disabled={Boolean(acpBusy()) || acpProbing()}
                accessibilityLabel="acp-reload"
                onPress={() => {
                  void loadAcpClients();
                  void probeAcpClients(true);
                }}
              />
            </View>
          }
        >
          <View>
            <If when={acpNotice()}>
              {notice => (
                <FloatingNotice tone="info" message={localizeHostError(notice())} />
              )}
            </If>

            <If when={acpListError()}>
              {message => <FloatingNotice tone="danger" message={localizeHostError(message())} />}
            </If>
            <If when={acpSupported() === null && !acpListError()}><SettingsLoadingLine /></If>
            <If when={acpSupported() === true && !acpListError() && acpClients().length === 0}>
              <SettingsEmptyState icon="agent" message={tr(availableAcpPresets().length > 0
                ? "settings.acp.empty" : "settings.acp.emptyCustom")} />
            </If>
            <Each of={acpClients()} key={client => client.id}>
              {(client, index) => (
                <ConfigRow
                  label={client().name || client().id}
                  description={acpRowStatus(client())}
                  labelTrailing={
                    <>
                      <StateMark state={client().status === "running" || client().status === "starting" ? "working"
                        : acpProbes()[client().id]?.runnable === false ? "needs_you" : "idle"} size={12} />
                      <If when={!client().enabled && acpProbes()[client().id]?.runnable === false}>
                        <Text style={textStyle("caption")}>{tr("common.disabled")}</Text>
                      </If>
                    </>
                  }
                  topDivider={index() !== 0}
                  divider={false}
                  padding={space.md}
                  controlStyle={{
                    justifyContent: settingsCompact() ? "flex-start" : "flex-end",
                    gap: space.sm,
                  }}
                >
                  <If when={client().status === "running" || client().status === "starting"}>
                    <Button label={tr("common.stop")} variant="outline" size="sm" pill={false}
                      testID={`acp-stop-${client().id}`} disabled={Boolean(acpBusy())}
                      onPress={() => void stopAcpClient(client().id)} />
                  </If>
                  <If when={acpProbes()[client().id]?.cliInstallable && !acpProbes()[client().id]?.tool?.installed}>
                    <Button label={acpBusy() === client().id ? tr("common.installing") : tr("settings.acp.installCli")}
                      variant="outline" size="sm" pill={false}
                      testID={`acp-install-${client().id}`} disabled={Boolean(acpBusy())}
                      onPress={() => void installAcpClient(client().id)} />
                  </If>
                  <If when={acpProbes()[client().id]?.adapter?.installed === false}>
                    <Button label={tr("settings.acp.downloadAdapter")} variant="outline" size="sm" pill={false}
                      testID={`acp-download-${client().id}`} disabled={Boolean(acpBusy())}
                      onPress={() => void downloadAcpAdapter(client().id)} />
                  </If>
                  <View
                    tooltip={resolveTooltip(tr("settings.acp.permissions"))}
                    style={{
                      width: settingsCompact() ? undefined : textSize(176),
                      flexGrow: settingsCompact() ? 1 : 0,
                      flexShrink: 0,
                      minWidth: settingsCompact() ? textSize(160) : 0,
                    }}
                  >
                    <SelectDropdown size="sm" fullWidth
                      value={client().permissionMode || "ask"}
                      options={ACP_PERMISSION_MODES.map(mode => ({
                        value: mode,
                        label: mode === "allow_once" ? tr("settings.acp.permissionAllowOnce")
                          : mode === "reject_once" ? tr("settings.acp.permissionRejectOnce") : tr("settings.acp.permissionAsk"),
                        accessibilityLabel: `acp-permission-${client().id}-${mode}`,
                      }))}
                      testID={`acp-permission-${client().id}`}
                      accessibilityLabel={`${client().name || client().id} · ${tr("settings.acp.permissions")}`}
                      disabled={Boolean(acpBusy())}
                      align="end"
                      onChange={mode => void setAcpPermissionMode(client().id, mode)}
                    />
                  </View>
                </ConfigRow>
              )}
            </Each>
          </View>
        </SettingsSection>

        <If when={acpSupported() === true && !acpListError() && availableAcpPresets().length > 0}>
          <SettingsSection flush={true} title={tr("settings.acp.availablePresets")}>
            <View>
              <Each of={availableAcpPresets()} key={preset => preset.id}>
                {(preset, index) => (
                  <ConfigRow
                    label={preset().presetName}
                    description={acpPresetStatus(preset()) || undefined}
                    topDivider={index() !== 0}
                    divider={false}
                    padding={space.md}
                    wrap={false}
                  >
                    <Button
                      size="sm"
                      variant="outline"
                      pill={false}
                      leadingIcon="plus"
                      label={tr("common.add")}
                      testID={`acp-add-preset-${preset().id}`}
                      accessibilityLabel={`${tr("common.add")} ${preset().presetName}`}
                      disabled={Boolean(acpBusy()) || acpProbing()}
                      loading={acpBusy() === preset().id}
                      onPress={() => void addAcpPreset(preset().id)}
                    />
                  </ConfigRow>
                )}
              </Each>
            </View>
          </SettingsSection>
        </If>
      </View>

      <JsonConfigDialog open={acpJsonOpen()} ready={acpJsonReady()} dirty={acpJsonDirty()} saving={acpJsonSaving()}
        title={tr("settings.acp.jsonTitle")} subtitle={tr("settings.acp.jsonSubtitle")}
        dialogLabel="acp-json-modal" inputLabel="acp-json"
        status={acpJsonDirty() ? tr("settings.acp.unsavedChanges")
          : acpJsonReady() ? tr("settings.acp.loaded") : acpJsonNotice() ? "" : tr("common.loading")}
        value={acpJsonText()} readOnly={acpJsonSaving()} canSave={canSaveAcpJson()}
        cancelLabel={tr("common.discard")} cancelAccessibilityLabel="acp-json-discard" saveAccessibilityLabel="acp-json-save"
        onChange={editAcpJson} onClose={() => requestSettingsTransition({ kind: "acp-close" })}
        onCancel={closeAcpJson} onSave={() => void saveAcpJson()}>
        <If when={acpJsonNotice()}>
          {notice => <FloatingNotice tone="danger" message={localizeHostError(notice())} />}
        </If>
      </JsonConfigDialog>
    </If>
  );
}

interface UsageTrendPlotRow {
  bucket: string;
  shortLabel: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
}

const trendBars = computed<UsageTrendPlotRow[]>(() => {
  const hourly = usageGranularity() === "hour";
  return usageBuckets().map(bucket => {
    const formatted = formatBucket(bucket.bucket, hourly);
    const shortLabel = hourly
      ? formatted.split(" ").pop() || formatted
      : formatted.replace(/^\d{4}-/, "");
    return {
      bucket: bucket.bucket,
      shortLabel,
      inputTokens: bucket.inputTokens,
      outputTokens: bucket.outputTokens,
      cachedTokens: bucket.cachedTokens,
      totalTokens: bucket.inputTokens + bucket.outputTokens,
    };
  });
});

function UsagePeriodControls() {
  return <View style={{ ...configInlineRowStyle, gap: space.sm, marginLeft: "auto" }}>
    <SelectDropdown
      size="sm"
      align="end"
      testID="usage-range-select"
      accessibilityLabel={tr("settings.usage.rangeLabel")}
      value={usageRange()}
      disabled={usageUnsupported()}
      options={USAGE_RANGES.map(range => ({
        value: range.value,
        label: USAGE_RANGE_KEYS[range.value] ? tr(USAGE_RANGE_KEYS[range.value]) : range.label,
        accessibilityLabel: `usage-range-${range.value}`,
      }))}
      onChange={value => {
        if (value !== usageRange()) void loadUsage(value);
        if (activeSettingsAnchor() === "activity") activeSettingsAnchor.set(null);
      }}
    />
    <IconButton icon="refresh" size="sm" tooltip={tr("settings.usage.reload")}
      accessibilityLabel="usage-reload" disabled={usageLoading()} onPress={() => void loadUsage()} />
  </View>;
}

function UsageTrend() {
  const hoveredUsageTrendIdx = signal<number | null>(null);
  effect(() => {
    usageBuckets();
    hoveredUsageTrendIdx.set(null);
  });
  const hourly = (): boolean => usageGranularity() === "hour";
  const hoveredTrendRow = (): UsageTrendPlotRow | null => {
    const idx = hoveredUsageTrendIdx();
    if (idx === null) return null;
    return trendBars()[idx] ?? null;
  };
  return <View style={{ minWidth: 0, gap: space.sm }} accessibilityLabel="usage-trend">
    <View style={{ ...configInlineRowStyle, justifyContent: "space-between", gap: space.sm, flexWrap: "wrap" }}>
      <Text style={textStyle("caption")}>{tr(hourly() ? "settings.usage.trendHourly" : "settings.usage.trendDaily")}</Text>
      <If
        when={hoveredTrendRow()}
        else={
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
              <View
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: radii.xs,
                  backgroundColor: palette().accent,
                }}
              />
              <Text style={textStyle("micro")}>{tr("settings.usage.output")}</Text>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
              <View
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: radii.xs,
                  backgroundColor: palette().accentBorder,
                }}
              />
              <Text style={textStyle("micro")}>{tr("settings.usage.input")}</Text>
            </View>
          </View>
        }
      >
        {row => (
          <Text
            style={{
              ...textStyle("caption", { color: palette().text, tabular: true }),
              fontWeight: uiFontWeight("600"),
            }}
          >
            {tr("settings.usage.trendHover", {
              bucket: formatBucket(row().bucket, hourly()),
              input: formatTokens(row().inputTokens) || "0",
              output: formatTokens(row().outputTokens) || "0",
              total: formatTokens(row().totalTokens) || "0",
            })}
          </Text>
        )}
      </If>
    </View>
    <View style={{ paddingLeft: 48, paddingRight: space.sm, paddingTop: space.sm, paddingBottom: space.xl }}>
      <Plot<UsageTrendPlotRow>
        data={trendBars()}
        xScale={{
          type: "band",
          paddingInner: 0.38,
          paddingOuter: 0.14,
          maxBandWidth: 40,
        }}
        yScale={{
          type: "linear",
          domain: trendBars().some(b => b.totalTokens > 0) ? undefined : [0, 1],
        }}
        crossLineStyle={{
          backgroundColor: palette().surfaceSubtle,
          borderRadius: radii.xs,
        }}
        accessibilityLabel="usage-trend-chart"
        onHoverChange={event => hoveredUsageTrendIdx.set(event.index)}
        style={{ width: "100%", height: 140 }}
      >
        <Grid
          ticks={4}
          style={{
            stroke: palette().borderSubtle,
            strokeWidth: 1,
            strokeDasharray: "3 3",
          }}
        />
        <PlotAxis
          placement="left"
          ticks={4}
          format={value => (value <= 0 ? "0" : formatTokens(value))}
          labelStyle={{
            ...textStyle("micro", { tabular: true }),
            paddingRight: space.sm,
          }}
        />
        <PlotAxis
          placement="bottom"
          ticks={Math.min(settingsCompact() ? 3 : 6, Math.max(1, trendBars().length))}
          format={value => {
            const row = trendBars()[Math.round(value)];
            return row ? row.shortLabel : "";
          }}
          labelStyle={{
            ...textStyle("micro", { tabular: true }),
            paddingTop: space.sm,
          }}
        />
        <Bar
          stack="tokens"
          value="inputTokens"
          cornerRadii={{ bottomLeft: radii.xs, bottomRight: radii.xs }}
          inactiveOpacity={0.42}
          style={{ fill: palette().accentBorder }}
        />
        <Bar
          stack="tokens"
          value="outputTokens"
          cornerRadii={{ topLeft: radii.xs, topRight: radii.xs }}
          inactiveOpacity={0.42}
          style={{ fill: palette().accent }}
        />
      </Plot>
    </View>
  </View>;
}

function UsageSummaryMetric(props: { testID: string; label: string; value: string }) {
  return <View testID={props.testID} style={{ minWidth: 0, flexGrow: 1, flexBasis: settingsCompact() ? "45%" : "21%", gap: space.xs }}>
    <Text style={textStyle("caption", { color: palette().textSecondary })}>{props.label}</Text>
    <Text style={textStyle("sectionTitle", { tabular: true })}>{props.value}</Text>
  </View>;
}

function UsageSummary() {
  const totals = usageTotals;
  const calendar = usageCalendar;
  return <View style={{ gap: space.lg, padding: SETTINGS_ROW_INSET }}>
    <View accessibilityLabel="settings-activity-summary" style={{
      flexDirection: "row", flexWrap: "wrap", gap: space.md,
    }}>
      <UsageSummaryMetric testID="usage-total-tokens" label={tr("settings.usage.total")}
        value={formatTokens(totals()?.tokens ?? calendar()?.totalTokens ?? 0)} />
      <If when={totals()}>
        {stats => <>
          <UsageSummaryMetric testID="usage-input-tokens" label={tr("settings.usage.inputTokens")} value={formatTokens(stats().inputTokens)} />
          <UsageSummaryMetric testID="usage-output-tokens" label={tr("settings.usage.outputTokens")} value={formatTokens(stats().outputTokens)} />
          <UsageSummaryMetric testID="usage-requests" label={tr("settings.usage.requests")} value={formatCount(stats().requests)} />
        </>}
      </If>
      <If when={totals() ? null : calendar()}>
        {grid => <UsageSummaryMetric testID="usage-active-days" label={tr("settings.activity.activeDays")} value={formatCount(grid().activeDays)} />}
      </If>
    </View>
    <If when={totals() && (totals()!.failedRequests > 0 || totals()!.unknownRequests > 0)}>
      <Text style={textStyle("caption")}>{tr("settings.usage.failedUnknown", {
        failed: formatCount(totals()!.failedRequests), unknown: formatCount(totals()!.unknownRequests),
      })}</Text>
    </If>
    <If when={calendar()} else={<If when={trendBars().length > 0}><UsageTrend /></If>}>
      {grid => <ActivityCalendar activity={grid()} />}
    </If>
  </View>;
}

function ActivityCalendar(props: { activity: UsageActivityView }) {
  const day = signal<UsageActivityCell | null>(null);
  effect(() => {
    props.activity;
    day.set(null);
  });
  const span = () => props.activity.startDate && props.activity.endDate
    ? `${props.activity.startDate} – ${props.activity.endDate}` : tr("settings.usage.lastSixMonths");
  return (
    <View style={{ gap: space.sm }}>
      <View style={{ ...configInlineRowStyle, flexWrap: "wrap", justifyContent: "space-between", gap: space.sm }}>
        <Text style={textStyle("caption")}>{tr("settings.usage.calendar")}</Text>
        <If when={usageTotals()}>
          <Text style={textStyle("caption", { tabular: true })}>{tr("settings.usage.activeDayCount", { count: formatCount(props.activity.activeDays) })}</Text>
        </If>
      </View>
      <UsageCalendar compact activity={props.activity} label="usage-activity-heatmap" onHoverDay={day.set} />
      <View style={{ ...configInlineRowStyle, flexWrap: "wrap", justifyContent: "space-between", gap: space.sm }}>
        <Text tooltip={resolveTooltip(props.activity.timeZone ? tr("settings.usage.activityPeriod", { zone: props.activity.timeZone }) : undefined)}
          style={textStyle("caption", { color: day() ? palette().text : palette().textSecondary, tabular: true })}>
          {day() ? tr("settings.usage.dayTokens", { date: day()!.key, tokens: formatCount(day()!.tokens) }) : span()}
        </Text>
        <UiTheme.Provider value={componentAppearance()}>
          <CalendarHeatmapLegend compact colors={usageCalendarColors(true)} start={tr("common.less")} end={tr("common.more")} />
        </UiTheme.Provider>
      </View>
      <If when={!usageTotals()}>
        <Text style={textStyle("caption")}>{tr("settings.usage.calendarOnly")}</Text>
      </If>
    </View>
  );
}

function UsageMetricRow(props: { testID: string; label: string; value: string; description?: string; first?: boolean }) {
  return (
    <SettingsRow testID={props.testID} label={props.label} description={props.description} first={props.first}>
      <Text style={{ ...textStyle("body", { tabular: true }), fontWeight: uiFontWeight("600") }}>{props.value}</Text>
    </SettingsRow>
  );
}

function SettingsLoadingLine() {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, padding: SETTINGS_ROW_INSET }}>
      <Spinner size={12} color={palette().textMuted} />
      <Text style={textStyle("caption")}>{tr("common.loading")}</Text>
    </View>
  );
}

function UsageSection() {
  effect(() => {
    deviceContext();
    backendConnection();
    const calendarLink = activeSettingsAnchor() === "activity";
    untracked(() => void loadUsage(calendarLink ? USAGE_CALENDAR_RANGE : usageRange()));
  });
  const hasUsage = () => (usageTotals()?.requests ?? 0) > 0;
  const hourly = () => usageGranularity() === "hour";
  const details = signal(false);
  const showFilter = () => usageVisibleRows().hidden || Boolean(usageEntryFilter());
  const distributionPeak = (): number =>
    usageVisibleRows().rows.reduce((max, row) => Math.max(max, row.tokens), 0);
  return (
    <View style={{ gap: layout.sectionGap }}>
      <If when={usageNotice()}>
        {message => <InlineBanner tone="danger" message={localizeHostError(message())}
          actionLabel={tr("common.retry")} onAction={() => void loadUsage()} />}
      </If>
      <If when={usageUnsupported()}>
        <UnsupportedNote title={tr("settings.page.usage")} message={tr("settings.usage.unsupported")} />
      </If>
      <If when={usageCalendarUnavailable()}>
        <UnsupportedNote title={tr("settings.usage.calendar")} message={tr("settings.activity.updateNeeded")} />
      </If>
      <If when={usageLoading() && !usageTotals() && !usageCalendar()}><SettingsLoadingLine /></If>
      <If when={usageTotals() || usageCalendar()}>
        <SettingsSection title="" flush>
          <If when={hasUsage() || (!usageTotals() && usageCalendar())} else={
            <EmptyStateCard
              icon="bar-chart"
              title={tr(usageRange() === "all" ? "settings.usage.emptyTitle" : "settings.usage.periodEmptyTitle")}
              subtitle={tr(usageRange() === "all" ? "settings.usage.emptyHint" : "settings.usage.periodEmptyHint")}
            />
          }>
            <UsageSummary />
          </If>
        </SettingsSection>
      </If>

      <If when={hasUsage() && (usageModels().length > 0 || usageGroups().length > 0)}>
        <SettingsSection title={tr("settings.usage.distribution")} flush extra={
            <SegmentedTabs
              size="sm"
              value={usageDistribution()}
              style={{ backgroundColor: palette().surfaceSubtle }}
              options={USAGE_DISTRIBUTIONS.map(kind => ({
                value: kind.value,
                label: USAGE_DISTRIBUTION_KEYS[kind.value]
                  ? tr(USAGE_DISTRIBUTION_KEYS[kind.value])
                  : kind.label,
                accessibilityLabel: `usage-distribution-${kind.value}`,
              }))}
              onChange={value => chooseUsageDistribution(value)}
            />
        }>
          <If when={showFilter()}>
            <SettingsRow label={tr("common.filter")} first>
              <SearchField
                size="sm"
                value={usageEntryFilter()}
                onChange={setUsageEntryFilter}
                placeholder={tr("settings.usage.filterRows")}
                accessibilityLabel="usage-entry-filter"
              />
            </SettingsRow>
          </If>
          <If when={usageVisibleRows().total === 0}>
            <SectionFootnote text={tr("settings.usage.noMatchingRows")} />
          </If>
          <If when={usageVisibleRows().rows.length > 0}>
            <View>
              <Each of={usageVisibleRows().rows} key="index">
                {(entry, index) => (
                  <View
                    style={{
                      gap: 6,
                      paddingHorizontal: SETTINGS_ROW_INSET,
                      paddingVertical: 10,
                      minHeight: SETTINGS_ROW_MIN,
                      justifyContent: "center",
                      position: "relative",
                      ...paintTransition(MOTION_DURATION.fast),
                    }}
                    hoverStyle={{ backgroundColor: palette().surfaceSubtle }}
                  >
                    <If when={index() > 0 || showFilter()}><RowSeparator edge="top" /></If>
                    <View style={{ flexDirection: settingsCompact() ? "column" : "row", alignItems: settingsCompact() ? "stretch" : "center",
                      gap: settingsCompact() ? space.xs : space.sm }}>
                      <Text style={{ ...textStyle("body"), flexShrink: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis" }}>
                        {`${entry().name}${entry().providerName ? ` · ${entry().providerName}` : ""}`}
                      </Text>
                      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm,
                        marginLeft: settingsCompact() ? 0 : "auto" }}>
                        <Text style={textStyle("caption", { tabular: true, color: palette().textSecondary })}>
                          {tr("settings.usage.rowMetrics", {
                            requests: formatCount(entry().requests),
                            tokens: formatTokens(entry().tokens),
                          })}
                        </Text>
                        <If when={entry().cacheHitRate !== null}>
                          <Text style={textStyle("caption", { tabular: true, color: palette().textMuted })}>
                            {tr("settings.usage.cacheBadge", { rate: formatPercent(entry().cacheHitRate, 0) })}
                          </Text>
                        </If>
                      </View>
                    </View>
                    <View
                      style={{
                        height: 3,
                        borderRadius: radii.pill,
                        backgroundColor: palette().segmentedTrackBg,
                        overflow: "hidden",
                      }}
                    >
                      <View
                        style={{
                          height: "100%",
                          width: `${distributionPeak() > 0 ? Math.max(2, Math.round((entry().tokens / distributionPeak()) * 100)) : 0}%`,
                          borderRadius: radii.pill,
                          backgroundColor: palette().accent,
                          opacity: 0.82,
                        }}
                      />
                    </View>
                  </View>
                )}
              </Each>
            </View>
          </If>
          <If when={usageVisibleRows().hidden}>
            <SettingsRow label={tr("common.more")}>
              <Button
                label={
                  usageExpanded()
                    ? tr("common.showLess")
                    : tr("settings.usage.showAllCount", { count: usageVisibleRows().total })
                }
                variant="secondary"
                size="sm"
                accessibilityLabel="usage-distribution-expand"
                onPress={toggleUsageExpanded}
              />
            </SettingsRow>
          </If>
        </SettingsSection>
      </If>

      <If when={hasUsage()}>
        <SettingsSection title="" flush>
          <ConfigRow label={tr("settings.usage.details")} testID="usage-details-toggle"
            divider={false} expanded={details()} onPress={() => details.update(open => !open)}>
            <If when={usageTotals() && usageCacheHitRate(usageTotals()!) !== null}>
              <RowValue text={tr("settings.usage.cacheHitRate", { rate: formatPercent(usageCacheHitRate(usageTotals()!), 1) })} />
            </If>
            <View style={rotatingChevronStyle(details())}><Icon name="chevron-right" size={14} color={palette().textMuted} /></View>
          </ConfigRow>
        </SettingsSection>
      </If>
      <If when={hasUsage() && details()}>
        <View style={{ minWidth: 0, gap: layout.sectionGap }}>
          <If when={usageTotals()}>
            {totals => (
              <SettingsSection title={tr("settings.usage.cache")} flush>
                <UsageMetricRow first testID="usage-cache-rate" label={tr("settings.usage.cacheHitRateLabel")}
                  description={tr("settings.usage.cacheHint")}
                  value={formatPercent(usageCacheHitRate(totals()), 1) || tr("settings.usage.cacheUnavailable")} />
                <UsageMetricRow testID="usage-cache-tokens" label={tr("settings.usage.cachedTokens")} value={formatTokens(totals().cachedTokens)} />
                <UsageMetricRow testID="usage-cache-writes" label={tr("settings.usage.cacheWrites")} value={formatTokens(totals().cacheWriteTokens)} />
              </SettingsSection>
            )}
          </If>

          <If when={usageEndpoints().length > 0}>
            <SettingsSection title={tr("settings.usage.byEndpoint")} flush>
              <Each of={usageEndpoints()} key="index">
                {(endpoint, index) => (
                  <SettingsRow first={index() === 0}
                    label={`${endpoint().name}${endpoint().providerName ? ` · ${endpoint().providerName}` : ""}`}>
                    <RowValue text={tr("settings.usage.rowMetrics", {
                      requests: formatCount(endpoint().requests),
                      tokens: formatTokens(endpoint().tokens),
                    })} />
                  </SettingsRow>
                )}
              </Each>
            </SettingsSection>
          </If>

          <If when={usageBuckets().length > 0}>
            <SettingsSection title={hourly() ? tr("settings.usage.byHour") : tr("settings.usage.byDay")} flush>
              <Each of={usageBuckets().slice(-12)} key={bucket => bucket.bucket}>
                {(bucket, index) => (
                  <ConfigRow label={formatBucket(bucket().bucket, hourly())} descriptionTabular
                    topDivider={index() > 0} divider={false}
                    description={tr("settings.usage.bucketBreakdown", {
                      input: formatTokens(bucket().inputTokens),
                      output: formatTokens(bucket().outputTokens),
                      cached: formatTokens(bucket().cachedTokens),
                    })}
                  />
                )}
              </Each>
            </SettingsSection>
          </If>
        </View>
      </If>
    </View>
  );
}

function TaskModelsSection() {
  useDeviceScopedLoad("task-models", ensureTaskModels, () => void loadTaskModels());
  const valueOf = (task: string): string => {
    const choice: TaskModelChoice = taskModels()[task] ?? { kind: "inherit", modelId: "" };
    return choice.kind === "inherit" ? "inherit" : choice.modelId;
  };
  const optionsFor = (task: string) => {
    const current = valueOf(task);
    const canInherit = taskModelOffersInherit(task);
    const rows: Array<{ value: string; label: string; disabled?: boolean; accessibilityLabel: string }> = [
      ...(canInherit || current === "inherit" ? [{
        value: "inherit",
        label: tr("settings.taskModels.inheritsSession"),
        disabled: !canInherit,
        accessibilityLabel: `task-model-inherit-${task}`,
      }] : []),
      { value: "primary", label: tr("settings.field.primaryRole"), accessibilityLabel: `task-model-choice-${task}-primary` },
      { value: "fast", label: tr("settings.field.fastRole"), accessibilityLabel: `task-model-choice-${task}-fast` },
      ...selectableChatModels().map(model => ({
        value: model.id,
        label: modelOptionText(model),
        accessibilityLabel: `task-model-choice-${task}-${model.id}`,
      })),
    ];
    if (current && !rows.some(row => row.value === current)) {
      rows.push({
        value: current,
        label: tr("settings.field.notConfiguredSuffix", { name: current }),
        disabled: true,
        accessibilityLabel: `task-model-choice-${task}-${current}`,
      });
    }
    return rows;
  };
  // The section's notice already says the host stores none yet; rows keep their own line.
  const descriptionOf = (task: string, fallback: string): string =>
    TASK_MODEL_HINT_KEYS[task] ? tr(TASK_MODEL_HINT_KEYS[task]) : fallback;
  return (
    <If when={taskModelsSupported() !== false}>
      <SettingsGroup
        id="task-models"
        title={tr("settings.taskModels.title")}
        description={tr("settings.taskModels.subtitle")}
        notice={taskModelsNotice()}
        onDismissNotice={() => taskModelsNotice.set("")}
      >
        <If when={taskModelsSupported() === null}>
          <View style={{ padding: space.lg }}>
            <Text style={textStyle("caption")}>{tr("settings.taskModels.reading")}</Text>
          </View>
        </If>
        <If when={taskModelsSupported() === true}>
          <Each of={TASK_MODEL_ROWS} key={row => row.id}>
            {(row, index) => (
              <SettingsRow
                label={TASK_MODEL_KEYS[row().id] ? tr(TASK_MODEL_KEYS[row().id]) : row().label}
                description={descriptionOf(row().id, row().hint)}
                first={index() === 0}
              >
                <SettingsModelSelect
                  value={valueOf(row().id)}
                  options={optionsFor(row().id)}
                  accessibilityLabel={`task-model-${row().id}`}
                  onChange={value =>
                    void chooseTaskModel(
                      row().id,
                      value === "inherit" ? { kind: "inherit", modelId: "" } : { kind: "fixed", modelId: value },
                    )
                  }
                />
              </SettingsRow>
            )}
          </Each>
        </If>
      </SettingsGroup>
    </If>
  );
}

/** Model rows start under their provider's name, past the group's chevron. */
const MODEL_ROW_INDENT = SETTINGS_ROW_INSET + 13 + space.sm;

function ModelRow(props: { providerLabel?: string; lastInProvider?: boolean; model: () => ReturnType<typeof storedModels>[number]; index: () => number }) {
  const compact = ConfigFormCompactContext();
  // What the model is: its window, its output cap and its kind, in one quiet line.
  const meta = (): string => {
    const m = props.model();
    const parts: string[] = m.model_name === modelOptionLabel(m) ? [] : [m.model_name];
    if (m.context_window) parts.push(tr("settings.models.ctxCompact", { value: formatTokens(m.context_window) }));
    if (m.max_tokens) parts.push(tr("settings.models.outCompact", { value: formatTokens(m.max_tokens) }));
    const category = MODEL_CATEGORY_KEYS[m.category];
    if (category) parts.push(tr(category));
    return parts.join(" · ");
  };
  // The default roles this model fills, as the stored slots say.
  const roles = (): string[] => {
    const id = props.model().id;
    return (Object.keys(DEFAULT_MODEL_SLOT_KEYS) as DefaultModelSlot[])
      .filter(slot => defaultModels()[slot] === id)
      .map(slot => tr(DEFAULT_MODEL_SLOT_KEYS[slot].labelKey));
  };
  const outcome = () => modelTestOutcomes().get(props.model().id) ?? { status: "idle" as const };
  const unavailable = () => modelUnavailableReason(props.model());
  const disabled = () => Boolean(unavailable()) || props.model().enabled === false;
  const menuKey = () => `model-${props.model().id}`;
  // What the delete also changes, so the confirm is not a surprise.
  const removeHint = (): string | undefined => {
    const id = props.model().id;
    const parts: string[] = [];
    const defaults = defaultModelReferences(id);
    if (defaults > 0) parts.push(tr("settings.models.usedByDefaults", { count: defaults }));
    const poolNames = pools().filter(pool => pool.memberModelIds.includes(id)).map(pool => pool.name);
    if (poolNames.length > 0) parts.push(tr("settings.models.inPools", { pools: poolNames.join(", ") }));
    if (props.lastInProvider) parts.push(tr("settings.models.lastModelHint"));
    return parts.length > 0 ? parts.join(" ") : undefined;
  };
  return (
    <View
      style={{
        gap: space.hair,
        paddingLeft: MODEL_ROW_INDENT,
        paddingRight: configRowInset(compact()),
        paddingVertical: space.sm,
        minHeight: SETTINGS_ROW_MIN,
        justifyContent: "center",
        position: "relative",
        opacity: disabled() ? 0.62 : 1,
        ...paintTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={{ backgroundColor: palette().surfaceSubtle }}
    >
      <If when={props.index() !== 0}>
        <RowSeparator edge="top" inset={MODEL_ROW_INDENT} />
      </If>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
        <View selectable style={{ flex: 1, minWidth: 0, gap: space.hair }}>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm, minWidth: 0 }}>
            <Text style={{ ...textStyle("body"), flexShrink: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis" }}>
              {modelOptionLabel(props.model())}
            </Text>
            {/* The host's detail tells twins apart ("OpenAI #2"); under its own provider heading it adds nothing. */}
            <If when={modelOptionDetail(props.model()) !== props.providerLabel ? modelOptionDetail(props.model()) : ""}>
              {detail => <Text style={textStyle("caption", { color: palette().textMuted })}>{detail()}</Text>}
            </If>
            <Each of={roles()} key={role => role}>
              {role => <Badge label={role()} tone="neutral" pill size="xs" />}
            </Each>
            <If when={outcome().status === "testing"}>
              <Text style={textStyle("caption", { color: palette().textMuted })}>{tr("common.testing")}</Text>
            </If>
            <If when={outcome().status === "success"}>
              <Text style={textStyle("caption", { color: palette().textSecondary })}>
                {outcome().message || tr("common.connected")}
              </Text>
            </If>
            <If when={outcome().status === "error"}>
              <Text style={textStyle("caption", { color: stateColor("failed") })}>{tr("common.failed")}</Text>
            </If>
          </View>
          <If when={meta()}>
            {line => (
              <Text style={{ ...textStyle("caption", { color: palette().textMuted, tabular: true }), numberOfLines: 1, textOverflow: "ellipsis" }}>
                {line()}
              </Text>
            )}
          </If>
          <If when={unavailable()}>{reason => <Text style={textStyle("caption")}>{reason()}</Text>}</If>
          <If when={outcome().status === "error" && outcome().errorDetails ? outcome().errorDetails! : ""}>
            {detail => <Text style={textStyle("caption", { color: stateColor("failed") })}>{detail()}</Text>}
          </If>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, gap: space.sm }}>
          <View ref={el => setRowAnchor(menuKey(), el)} style={{ flexShrink: 0 }}>
            <IconButton
              icon="more"
              size="sm"
              tooltip={tr("settings.models.options")}
              accessibilityLabel={`model-actions-${props.model().id}`}
              onPress={() => rowMenuId.set(rowMenuId() === menuKey() ? null : menuKey())}
            />
          </View>
          <ToggleSwitch
            checked={!disabled()}
            disabled={Boolean(unavailable())}
            accessibilityLabel={`model-enabled-${props.model().id}`}
            onChange={next => void setModelEnabled(props.model().id, next)}
          />
        </View>
        <DropdownMenu
          open={rowMenuId() === menuKey()}
          anchor={rowMenuAnchors()[menuKey()] ?? null}
          onClose={() => rowMenuId.set(null)}
          items={[
            {
              id: "test",
              label: tr("settings.models.testConnection"),
              icon: "activity",
              disabled: disabled() || outcome().status === "testing",
              accessibilityLabel: `model-test-${props.model().id}`,
              onSelect: () => {
                rowMenuId.set(null);
                void testSavedModelConnection(props.model());
              },
            },
            {
              id: "edit",
              label: tr("common.edit"),
              icon: "edit",
              disabled: Boolean(unavailable()),
              accessibilityLabel: `model-edit-${props.model().id}`,
              onSelect: () => {
                rowMenuId.set(null);
                resetRemoteDiscovery();
                openModelEditor(props.model().id, "editModel", props.providerLabel);
              },
            },
            {
              id: "remove",
              label: tr("settings.models.removeModel"),
              hint: removeHint(),
              icon: "trash",
              danger: true,
              confirmDelete: true,
              confirmAccessibilityLabel: `model-delete-confirm-${props.model().id}`,
              accessibilityLabel: `remove-model-${props.model().id}`,
              onSelect: () => {
                rowMenuId.set(null);
                requestModelDelete(null);
                void deleteModel(props.model().id);
              },
            },
          ]}
        />
      </View>
    </View>
  );
}

/** The model form's folded "Advanced" part; opened when an entry already uses it. */
const modelAdvancedOpen = signal(false);

/** A preset or the edited entry already chose the protocol, so the form folds it. */
function modelProtocolDecided(): boolean {
  return Boolean(modelDraft().editingId) || modelCatalogProvider() !== null;
}

const PROTOCOL_TAB_LABELS: Record<(typeof PROVIDER_FORMATS)[number], string> = {
  openai: "OpenAI",
  responses: "Responses",
  anthropic: "Anthropic",
  gemini: "Gemini",
};

/** The wire protocol of the model form, with the hint that `#` sends the base URL verbatim. */
/** A label over a non-text control, drawn as the text fields draw theirs. */
function ModelFieldLabel(props: { text: string }) {
  return <Text style={textStyle("label", { color: palette().text })}>{props.text}</Text>;
}

function ModelProtocolField() {
  return (
    <View style={{ gap: space.sm }}>
      <ModelFieldLabel text={tr("settings.models.providerFormat")} />
      <SegmentedTabs
        size="sm"
        value={modelDraft().provider}
        options={PROVIDER_FORMATS.map(format => ({
          value: format,
          label: PROTOCOL_TAB_LABELS[format] ?? format,
          accessibilityLabel: `model-format-${format}`,
        }))}
        onChange={format => {
          resetRemoteDiscovery();
          updateDraft({ provider: format as (typeof PROVIDER_FORMATS)[number] });
        }}
      />
    </View>
  );
}

function ModelFormField(props: {
  label: string;
  value: string;
  placeholder: string;
  secret?: boolean;
  monospace?: boolean;
  accessibilityLabel: string;
  onChange: (value: string) => void;
}) {
  return (
    <InputBox
      label={props.label}
      size="md"
      value={props.value}
      placeholder={props.placeholder}
      masked={props.secret === true}
      monospace={props.monospace}
      accessibilityLabel={props.accessibilityLabel}
      onChange={props.onChange}
    />
  );
}

function LogFilesSection() {
  useDeviceScopedLoad("logging", ensureRuntimeLogging, () => void loadRuntimeLogging());
  return (
    <SettingsSection
      title={tr("settings.logs.title")}
      flush={true}
      subtitle={tr("settings.logs.subtitle")}
      notice={loggingNotice()}
      onDismissNotice={() => loggingNotice.set("")}
      extra={
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <IconButton
            icon="refresh"
            size="sm"
            tooltip={tr("settings.logs.reload")}
            accessibilityLabel="logging-reload"
            onPress={() => void loadRuntimeLogging()}
          />
          <If when={Boolean(runtimeLogging())}>
            <Button
              label={
                loggingBusy() === "export"
                  ? tr("settings.logs.exporting")
                  : tr("settings.logs.exportBundle")
              }
              variant="secondary"
              size="sm"
              leadingIcon="download"
              disabled={loggingBusy() === "export"}
              accessibilityLabel="logging-export"
              onPress={() => diagnosticsExportPending.set(true)}
            />
          </If>
        </View>
      }
    >
      <View>
        <If when={runtimeLogging()}>
          {info => (
            <View>
              {/* The folder of this run: one selectable path and the action that opens it. */}
              <View
                style={{
                  ...configInlineRowStyle,
                  gap: space.md,
                  minHeight: SETTINGS_ROW_MIN,
                  paddingHorizontal: SETTINGS_ROW_INSET,
                  paddingVertical: space.sm,
                }}
              >
                <Icon name="folder" size={16} color={palette().textMuted} />
                <Text
                  style={{
                    ...textStyle("mono", {
                      color: info().sessionLogDir ? palette().textSecondary : palette().textMuted,
                    }),
                    flex: 1,
                    minWidth: 0,
                    numberOfLines: 1,
                    textOverflow: "ellipsis-middle",
                    userSelect: "text",
                  }}
                >
                  {info().sessionLogDir || tr("settings.logs.noFolder")}
                </Text>
                <If when={Boolean(info().sessionLogDir)}>
                  <IconButton
                    icon="copy"
                    size="sm"
                    tooltip={tr("files.copyPath")}
                    accessibilityLabel="logging-copy-folder"
                    onPress={() => {
                      const folder = info().sessionLogDir;
                      if (!folder) return;
                      void Clipboard.writeText(folder).then(
                        () => pushToast(tr("shell.ws.pathCopied"), "success"),
                        () => pushToast(tr("error.unsupported"), "error"),
                      );
                    }}
                  />
                </If>
                <Button
                  label={
                    loggingBusy() === "reveal"
                      ? tr("settings.logs.opening")
                      : !isDeviceOnThisMachine()
                        ? tr("common.browse")
                        : tr("common.open")
                  }
                  tooltip={tr("settings.logs.openFolder")}
                  variant="secondary"
                  size="sm"
                  leadingIcon="folder-open"
                  disabled={!info().sessionLogDir || loggingBusy() === "reveal"}
                  accessibilityLabel="logging-open-folder"
                  onPress={() => void revealLogFolder()}
                />
              </View>
              <If when={info().previousCrash}>
                {crash => (
                  <View style={{ paddingHorizontal: SETTINGS_ROW_INSET, paddingBottom: space.md }}>
                    <InlineBanner
                      tone="warning"
                      message={tr("settings.logs.previousCrash", {
                        category: crash().category || tr("common.unknown").toLowerCase(),
                        dir: crash().sessionLogDir || tr("settings.logs.thatFolder"),
                      })}
                    />
                  </View>
                )}
              </If>
            </View>
          )}
        </If>
        <If when={diagnosticsExportPending()}>
          <View
            testID="logging-export-confirm"
            style={{ position: "relative", paddingHorizontal: SETTINGS_ROW_INSET, paddingVertical: space.md, gap: space.sm }}
          >
            <RowSeparator edge="top" />
            <Text style={textStyle("label")}>{tr("settings.logs.exportConfirmTitle")}</Text>
            <InlineConfirmBar
              message={
                settingsValues()["app.logging.include_sensitive_diagnostics"] === true
                  ? tr("settings.logs.exportConfirmSensitive")
                  : tr("settings.logs.exportConfirmStandard")
              }
              confirmLabel={tr("settings.logs.exportConfirmAction")}
              danger={settingsValues()["app.logging.include_sensitive_diagnostics"] === true}
              onConfirm={() => {
                diagnosticsExportPending.set(false);
                void exportDiagnosticsBundle();
              }}
              onCancel={() => diagnosticsExportPending.set(false)}
            />
          </View>
        </If>
        <If when={!runtimeLogging()}>
          <View style={{ paddingHorizontal: SETTINGS_ROW_INSET, paddingVertical: space.md, minHeight: SETTINGS_ROW_MIN, justifyContent: "center" }}>
            <Text style={textStyle("caption")}>{tr("settings.logs.noLocation")}</Text>
          </View>
        </If>
      </View>
    </SettingsSection>
  );
}

interface ModelProviderGroup {
  key: string;
  label: string;
  host: string;
  format: string;
  baseUrl: string;
  sourceId?: string;
  total?: number;
  models: ReturnType<typeof storedModels>;
  enabledCount: number;
  hasPrimary: boolean;
}

const KNOWN_PROVIDER_HOST_LABELS: Record<string, string> = {
  "api.openai.com": "OpenAI",
  "api.anthropic.com": "Anthropic",
  "generativelanguage.googleapis.com": "Google Gemini",
  "api.deepseek.com": "DeepSeek",
  "openrouter.ai": "OpenRouter",
  "api.groq.com": "Groq",
  "api.mistral.ai": "Mistral",
  "api.x.ai": "xAI",
  "dashscope.aliyuncs.com": "Alibaba Qwen",
  "ark.cn-beijing.volces.com": "Volcengine Ark",
  "open.bigmodel.cn": "Zhipu GLM",
  "api.moonshot.cn": "Moonshot Kimi",
  "api.minimax.chat": "MiniMax",
  "api.siliconflow.cn": "SiliconFlow",
};

const FORMAT_DISPLAY_LABELS: Record<string, string> = {
  openai: "OpenAI",
  responses: "OpenAI Responses",
  anthropic: "Anthropic",
  gemini: "Google Gemini",
};

function endpointHostOf(rawUrl: string | undefined): string {
  const trimmed = (rawUrl ?? "").trim().replace(/#$/, "");
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
    return parsed.host.toLowerCase();
  } catch {
    return trimmed.replace(/^https?:\/\//i, "").split("/")[0]?.toLowerCase() ?? "";
  }
}

function providerLabelFor(format: string, host: string): string {
  if (host) {
    const known = KNOWN_PROVIDER_HOST_LABELS[host];
    if (known) return known;
    if (host.startsWith("localhost") || host.startsWith("127.0.0.1")) return `Local (${host})`;
    const catalogMatch = modelCatalog().find(provider =>
      provider.endpoints.some(ep => endpointHostOf(ep.baseUrl) === host),
    );
    if (catalogMatch?.name) return catalogMatch.name;
    return host;
  }
  return FORMAT_DISPLAY_LABELS[format] ?? (format || tr("settings.models.customProvider"));
}

function groupModelsByProvider(
  models: ReturnType<typeof storedModels>,
  primaryId: string | null | undefined,
): ModelProviderGroup[] {
  const byKey = new Map<string, ModelProviderGroup>();
  const order: string[] = [];
  for (const model of models) {
    const format = normalizeModelFormat(model.provider);
    const host = endpointHostOf(model.base_url);
    const key = `${format}-${host || "default"}`.replace(/[^a-z0-9.-]+/g, "-");
    let group = byKey.get(key);
    if (!group) {
      group = {
        key,
        label: providerLabelFor(format, host),
        host,
        format,
        baseUrl: (model.base_url ?? "").trim(),
        models: [],
        enabledCount: 0,
        hasPrimary: false,
      };
      byKey.set(key, group);
      order.push(key);
    }
    group.models.push(model);
    if (model.enabled !== false) group.enabledCount += 1;
    if (primaryId && model.id === primaryId) group.hasPrimary = true;
  }
  return order.map(key => byKey.get(key)!).sort(compareProviderGroups);
}

function compareProviderGroups(a: ModelProviderGroup, b: ModelProviderGroup): number {
  if (a.hasPrimary !== b.hasPrimary) return a.hasPrimary ? -1 : 1;
  return Number(b.enabledCount > 0) - Number(a.enabledCount > 0);
}

/** "3 models", and how many of them are off when some are. */
function groupCountText(group: ModelProviderGroup): string {
  const total = group.total ?? group.models.length;
  const off = total - group.enabledCount;
  const count = tr(total === 1 ? "settings.models.modelCountOne" : "settings.models.modelCountOther", { count: total });
  return off > 0 ? `${count} · ${tr("settings.models.disabledCount", { count: off })}` : count;
}

function ModelSection() {
  const modelSearchQuery = signal("");
  void loadModels();
  const providerGroupExpanded = signal<Record<string, boolean>>({});
  const editorFilterActive = signal(false);
  let advancedSection: ViewRef | null = null;
  const toggleAdvanced = () => {
    const open = !modelAdvancedOpen();
    modelAdvancedOpen.set(open);
    // The last row can sit directly above the footer. Reveal only on an
    // explicit open, so editing an existing model keeps its original focus.
    if (open) revealAdvancedSettings(advancedSection);
  };
  const firstModelStep = signal(false);
  const providerDeleteArmed = signal(false);
  const providerDeleting = signal(false);
  effect(() => {
    if (!modelFormOpen()) {
      firstModelStep.set(false);
      providerDeleteArmed.set(false);
      resetRemoteDiscovery();
    }
  });
  effect(() => {
    const id = revealModelProvider();
    if (id) {
      providerGroupExpanded.update(previous => ({ ...previous, [id]: true }));
      revealModelProvider.set(null);
    }
  });
  // Each time the form opens, the folded part starts open only when the entry uses it.
  effect(() => {
    if (!modelFormOpen()) return;
    untracked(() => {
      const draft = modelDraft();
      // Editing a model is mostly about its limits and category, so those start open.
      modelAdvancedOpen.set(draft.action === "editModel" ||
        (!draft.action && (draft.customHeaders.trim() !== "" || draft.skipSslVerify)));
    });
  });
  const configuredModelNames = computed(() => {
    const draft = modelDraft();
    const group = draft.action === "addModels" && storedProviderGroups()?.find(item => item.sourceId === draft.sourceId);
    const members = new Set(group ? group.modelIds : []);
    return new Set(storedModels().filter(model => members.has(model.id)).map(model => model.model_name));
  });
  const visibleProviders = computed(() => catalogProviders());
  const matchesCustom = computed(() => {
    const query = modelCatalogQuery().trim().toLowerCase();
    return !query || "custom".includes(query) || tr("common.custom").toLowerCase().includes(query);
  });
  const applyPreset = (id: string) => {
    resetRemoteDiscovery();
    chooseCatalogProvider(id);
  };
  const discoveredOptions = computed(() => mergedDiscoveredOptions(modelDraft()));
  const discoveredMatches = computed(() => {
    const query = discoverySearchQuery().trim().toLowerCase();
    const all = discoveredOptions();
    if (!query) return all;
    return all.filter(
      opt =>
        opt.id.toLowerCase().includes(query) ||
        opt.label.toLowerCase().includes(query) ||
        (opt.description ?? "").toLowerCase().includes(query),
    );
  });
  const selectedKeys = computed(() => new Set(selectedDiscoveredIds().map(id => id.trim().toLowerCase())));
  const isDiscoveredSelected = (id: string) => selectedKeys().has(id.trim().toLowerCase());
  const urlPreview = signal("");
  effect(() => {
    if (!modelFormOpen()) {
      urlPreview.set("");
      return;
    }
    const { baseUrl, provider, modelName, action } = modelDraft();
    if (action === "addModels" || action === "editModel") return;
    const next = previewRequestUrl(baseUrl, provider, modelName);
    // Keep the line visible until the host settles the current input.
    if (next !== undefined) urlPreview.set(next);
  });
  const previewLines = 1;
  const previewTypography = designTokens.typography.caption;
  const testStatus = () => draftTestOutcome();

  const providerUI = () => storedProviderGroups() !== null;
  const action = () => modelDraft().action;
  const newConnection = () => action() === "create" && !firstModelStep();
  const connectionFields = () => !action() || newConnection() || action() === "update";
  const modelFields = () => action() !== "update" && !newConnection();
  const adding = () => action() === "create" || action() === "addModels";
  // Adding picks any number of models in place: discovered, from the catalog, or typed.
  const choosingModels = () => modelFields() && (adding() || (!action() && !modelDraft().editingId));
  const chosenCount = computed(() => chosenModelIds(modelDraft()).length);
  const busy = () => modelEditorSaving() || providerDeleting();
  const canSubmit = () => !busy() && (choosingModels() ? chosenCount() > 0 : (!action() || (
    (!modelFields() || Boolean(modelDraft().modelName.trim())) &&
    (!connectionFields() || Boolean(modelDraft().name.trim() && modelDraft().baseUrl.trim()))
  )));
  const submit = () => {
    if (!canSubmit()) return;
    if (newConnection()) {
      firstModelStep.set(true);
      modelAdvancedOpen.set(false);
      modelEditorError.set("");
    } else if (choosingModels()) {
      void addSelectedModels(modelDraft()).then(saved => { if (saved) closeModelForm(); });
    } else void saveModelDraft();
  };
  const submitLabel = () => {
    if (newConnection()) return tr("settings.models.nextModel");
    if (choosingModels() && chosenCount() > 1) return tr("settings.models.addCountModels", { count: chosenCount() });
    if (action() === "update" || modelDraft().editingId) return tr("common.save");
    return tr("settings.models.addModel");
  };
  // The list fills itself once the connection is known: no extra button between the form and the models.
  effect(() => {
    if (!modelFormOpen() || !choosingModels() || !action()) return;
    untracked(() => {
      void loadModelCatalog();
      if (!remoteDiscoveryFetched() && !remoteDiscoveryLoading()) void detectModelsForConfig(modelDraft());
    });
  });
  const providerModelIds = (): string[] =>
    storedProviderGroups()?.find(group => group.sourceId === modelDraft().sourceId)?.modelIds ?? [];
  const deleteProvider = async () => {
    if (!providerDeleteArmed()) {
      providerDeleteArmed.set(true);
      return;
    }
    providerDeleting.set(true);
    try {
      const removed = await deleteProviderModels(providerModelIds(), modelDraft().name);
      if (removed) closeModelForm();
      else modelEditorError.set(modelSettingsNotice());
    } finally {
      providerDeleting.set(false);
      providerDeleteArmed.set(false);
    }
  };
  const closeEditor = () => { if (!busy()) { resetRemoteDiscovery(); closeModelForm(); } };
  const editorTitle = () => {
    const draft = modelDraft();
    if (newConnection()) return tr("settings.models.addProvider");
    if (draft.action === "update") return tr("settings.models.providerSettings");
    if (adding()) return tr("settings.models.addInProvider", { provider: draft.name });
    if (draft.action === "editModel") return tr("settings.models.editModalTitle", { name: storedModels().find(m => m.id === draft.editingId)?.model_name ?? "" });
    return draft.editingId ? tr("settings.models.editModalTitle", { name: draft.name || draft.modelName }) : tr("settings.models.addModalTitle");
  };
  const editorSubtitle = () => {
    const draft = modelDraft();
    // Only a form scoped to a saved connection names it; the others need no preamble.
    if (draft.action !== "addModels" && draft.action !== "editModel") return undefined;
    const pieces = [endpointHostOf(draft.baseUrl), FORMAT_DISPLAY_LABELS[draft.provider] ?? draft.provider];
    if (draft.action === "editModel") pieces.unshift(draft.name);
    return pieces.filter(Boolean).join(" · ");
  };
  const filteredModels = () => {
    const query = modelSearchQuery().trim().toLowerCase();
    return storedModels().filter(model => {
      if (!query) return true;
      const host = endpointHostOf(model.base_url);
      const format = normalizeModelFormat(model.provider);
      const label = modelOptionLabel(model).toLowerCase();
      return (
        label.includes(query) ||
        model.id.toLowerCase().includes(query) ||
        (model.name ?? "").toLowerCase().includes(query) ||
        (model.model_name ?? "").toLowerCase().includes(query) ||
        format.includes(query) ||
        host.includes(query) ||
        providerLabelFor(format, host).toLowerCase().includes(query)
      );
    });
  };

  const groups = computed((): ModelProviderGroup[] => {
    const providers = storedProviderGroups();
    if (!providers) return groupModelsByProvider(filteredModels(), defaultModels().primary);
    const byId = new Map(storedModels().map(model => [model.id, model]));
    const query = modelSearchQuery().trim().toLowerCase();
    const visible: ModelProviderGroup[] = [];
    for (const provider of providers) {
      const source = byId.get(provider.sourceId);
      if (!source) continue;
      const host = endpointHostOf(source.base_url);
      const format = normalizeModelFormat(source.provider);
      const label = provider.name || providerLabelFor(format, host);
      const showGroup = [label, host, format].some(value => value.toLowerCase().includes(query));
      const models = provider.modelIds.map(id => byId.get(id)).filter((model): model is StoredModel =>
        Boolean(model &&
          (showGroup || [model.id, model.model_name, modelOptionLabel(model)].some(value => value.toLowerCase().includes(query)))),
      );
      if (models.length) visible.push({
        key: provider.sourceId, sourceId: provider.sourceId, label, host, format, baseUrl: source.base_url,
        models, enabledCount: provider.enabledCount, total: provider.modelIds.length,
        hasPrimary: provider.modelIds.includes(defaultModels().primary ?? ""),
      });
    }
    return visible.sort(compareProviderGroups);
  });
  const hasActiveSearch = () => modelSearchQuery().trim().length > 0;
  const filterControlSize = () => compactLayout() ? "md" : "sm";

  // New queries reveal all matches. Folding a result must not replace the unfiltered state.
  const filteredExpansion = signal<Record<string, boolean>>({});
  const changeModelQuery = (value: string) => {
    if (modelSearchQuery().trim().toLowerCase() !== value.trim().toLowerCase()) filteredExpansion.set({});
    modelSearchQuery.set(value);
  };
  const isGroupExpanded = (key: string): boolean =>
    hasActiveSearch() ? (filteredExpansion()[key] ?? true) : (providerGroupExpanded()[key] ?? false);

  const allGroupsExpanded = () => {
    const list = groups();
    return list.length > 0 && list.every(group => isGroupExpanded(group.key));
  };

  const toggleAllGroups = () => {
    const next = !allGroupsExpanded();
    const patch: Record<string, boolean> = { ...providerGroupExpanded() };
    for (const group of groups()) patch[group.key] = next;
    providerGroupExpanded.set(patch);
  };

  // A short list needs no search or fold-all row above it.
  const showListTools = () => storedModels().length >= 8 || groups().length > 3 || hasActiveSearch();

  return (
    <SettingsSection
      flush={true}
      title={tr(providerUI() ? "settings.models.providersTitle" : "settings.models.title")}
      notice={modelSettingsNotice()}
      onDismissNotice={() => modelSettingsNotice.set("")}
      extra={
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Button
            label={tr(providerUI() ? "settings.models.addProvider" : "settings.models.addModel")}
            leadingIcon="plus"
            variant="primary"
            size="sm"
            disabled={!modelSettingsLoaded()}
            accessibilityLabel="add-model"
            onPress={() => {
              resetRemoteDiscovery();
              openModelForm();
            }}
          />
        </View>
      }
    >
      <View>
        <If when={modelSettingsReadError()}>
          <SettingsRow first label={tr("settings.models.readFailed")} description={localizeHostError(modelSettingsReadError())}>
            <Button label={tr("common.retry")} variant="ghost" size="sm" onPress={() => void loadModels()} />
          </SettingsRow>
        </If>
        <If when={!modelSettingsLoaded() && !modelSettingsReadError()}>
          <View style={{ padding: space.lg }}>
            <Text style={textStyle("caption")}>{tr("settings.models.reading")}</Text>
          </View>
        </If>
        <If when={modelSettingsLoaded() && storedModels().length === 0}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.md,
              paddingHorizontal: SETTINGS_ROW_INSET,
              paddingVertical: space.lg,
            }}
          >
            <Icon name="cpu" size={16} color={palette().textMuted} />
            <Text style={textStyle("caption")}>{tr(providerUI() ? "settings.models.providersEmpty" : "settings.models.empty")}</Text>
          </View>
        </If>

        <If when={modelSettingsLoaded() && storedModels().length > 0 && showListTools()}>
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              gap: space.sm,
              paddingHorizontal: SETTINGS_ROW_INSET,
              paddingVertical: space.sm,
              position: "relative",
            }}
          >
            <ModelFilterField
              value={modelSearchQuery()}
              placeholder={tr("settings.models.searchPlaceholder")}
              accessibilityLabel="models-filter-search"
              size={filterControlSize()}
              pill={false}
              style={{ flex: 1, minWidth: 160 }}
              onChange={changeModelQuery}
            />
            <If when={groups().length > 1 && !hasActiveSearch()}>
              <Button
                label={allGroupsExpanded() ? tr("settings.models.collapseAll") : tr("settings.models.expandAll")}
                variant="ghost"
                size="xs"
                accessibilityLabel="models-toggle-all-groups"
                onPress={toggleAllGroups}
              />
            </If>
            <RowSeparator edge="bottom" />
          </View>
        </If>

        <If when={modelSettingsLoaded() && storedModels().length > 0 && groups().length === 0}>
          <View style={{ paddingHorizontal: SETTINGS_ROW_INSET, paddingVertical: space.lg }}>
            <Text style={textStyle("caption")}>{tr("settings.models.noFilterMatches")}</Text>
          </View>
        </If>

        <Each of={modelSettingsLoaded() ? groups() : []} key={group => group.key}>
          {(group, groupIndex) => {
            const expanded = () => isGroupExpanded(group().key);
            const unavailable = () => Boolean(modelUnavailableReason(group().models[0]));
            const openGroupEditor = (action: "update" | "addModels") => {
              const { sourceId, label, format, baseUrl } = group();
              resetRemoteDiscovery();
              if (sourceId) openModelEditor(sourceId, action, label);
              else openModelForm({ provider: format, baseUrl });
            };
            return (
              <View style={{ position: "relative" }}>
                <If when={groupIndex() !== 0}>
                  <RowSeparator edge="top" />
                </If>
                <SmoothDisclosure
                  open={expanded}
                  content={() => (
                    <View style={{ position: "relative" }}>
                      <RowSeparator edge="top" />
                      <Each of={group().models} key={model => model.id}>
                        {(model, index) => <ModelRow model={model} index={index} lastInProvider={group().total === 1} providerLabel={group().sourceId ? group().label : undefined} />}
                      </Each>
                    </View>
                  )}
                >
                  <View
                    style={{
                      ...configInlineRowStyle,
                      gap: space.sm,
                      paddingHorizontal: SETTINGS_ROW_INSET,
                      paddingVertical: space.sm,
                      minHeight: SETTINGS_ROW_MIN,
                    }}
                  >
                    <View
                      role="button"
                      accessibilityLabel={`provider-group-toggle-${group().key}`}
                      accessibilityState={{ expanded: expanded() }}
                      onPress={() => {
                        const current = expanded();
                        const expansion = hasActiveSearch() ? filteredExpansion : providerGroupExpanded;
                        expansion.update(prev => ({ ...prev, [group().key]: !current }));
                      }}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: space.sm,
                        paddingVertical: 2,
                        cursor: "pointer",
                        userSelect: "none",
                        ...pressTransition(MOTION_DURATION.fast),
                      }}
                      activeStyle={tactileActiveStyle(0.99)}
                      focusVisibleStyle={focusRingStyle()}
                    >
                      <View style={{ flexShrink: 0, ...rotatingChevronStyle(expanded()) }}>
                        <Icon name="chevron-right" size={13} color={palette().textMuted} />
                      </View>
                      <Text
                        style={{
                          ...textStyle("label"),
                          fontWeight: uiFontWeight("600"),
                          flexShrink: 1,
                          minWidth: 0,
                          numberOfLines: 1,
                          textOverflow: "ellipsis",
                        }}
                      >
                        {group().label}
                      </Text>
                      <View
                        accessibilityLabel={`provider-model-count-${group().key}`}
                        tooltip={<TooltipBubble text={groupCountText(group())} />}
                        style={{
                          flexShrink: 0,
                          minWidth: 18,
                          minHeight: 18,
                          paddingHorizontal: 5,
                          borderRadius: radii.pill,
                          alignItems: "center",
                          justifyContent: "center",
                          backgroundColor: palette().surfaceSubtle,
                          borderWidth: 1,
                          borderColor: palette().borderSubtle,
                        }}
                      >
                        <Text
                          style={{
                            color: palette().textMuted,
                            fontSize: textSize(11),
                            lineHeight: textLineHeight(11, 1),
                            fontWeight: uiFontWeight("500"),
                            fontVariant: ["tabular-nums"],
                            numberOfLines: 1,
                          }}
                        >
                          {formatCount(group().total ?? group().models.length)}
                        </Text>
                      </View>
                      <If when={Boolean(group().host) && (Boolean(group().sourceId) || group().host !== group().label)}>
                        <Text
                          style={{
                            ...textStyle("caption", { color: palette().textMuted }),
                            flexShrink: 2,
                            minWidth: 0,
                            numberOfLines: 1,
                            textOverflow: "ellipsis",
                          }}
                        >
                          {group().sourceId ? [group().host !== group().label ? group().host : "", FORMAT_DISPLAY_LABELS[group().format] ?? group().format].filter(Boolean).join(" · ") : group().host}
                        </Text>
                      </If>
                    </View>
                    <If when={group().sourceId}>
                      <IconButton icon="settings" size="sm" tooltip={tr("settings.models.providerSettings")}
                        disabled={unavailable()}
                        accessibilityLabel={`provider-settings-${group().key}`}
                        onPress={() => openGroupEditor("update")} />
                    </If>
                    <IconButton
                      icon="plus"
                      size="sm"
                      tooltip={tr("settings.models.addInProvider", { provider: group().label })}
                      disabled={unavailable()}
                      accessibilityLabel={`provider-add-model-${group().key}`}
                      onPress={() => openGroupEditor("addModels")}
                    />
                  </View>
                </SmoothDisclosure>
              </View>
            );
          }}
        </Each>

        {/* Add Model Modal */}
        <ModalDialog
          open={modelFormOpen()}
          title={editorTitle()}
          subtitle={editorSubtitle()}
          size={connectionFields() || choosingModels() ? "lg" : "md"}
          height={!action() || newConnection() || choosingModels() ? designTokens.metrics.dialog.panelBlockSize : undefined}
          accessibilityLabel="model-editor-modal"
          closeOnEscape={!editorFilterActive()}
          onClose={closeEditor}
          footer={
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: space.sm,
                flex: 1,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flex: 1, minWidth: 140 }}>
                <If when={action() === "create" && firstModelStep()}>
                  <Button label={tr("common.back")} variant="ghost" size="sm" disabled={modelEditorSaving()}
                    accessibilityLabel="model-provider-back" onPress={() => { firstModelStep.set(false); modelEditorError.set(""); }} />
                </If>
                <If when={action() === "update" && providerModelIds().length > 0}>
                  <Button
                    label={providerDeleteArmed()
                      ? tr("settings.models.deleteProviderConfirm", { count: providerModelIds().length })
                      : tr("settings.models.deleteProvider")}
                    leadingIcon="trash"
                    variant={providerDeleteArmed() ? "danger" : "ghost"}
                    size="sm"
                    loading={providerDeleting()}
                    disabled={busy()}
                    accessibilityLabel="model-provider-delete"
                    onPress={() => void deleteProvider()}
                  />
                </If>
                <If when={modelFields()}>
                  <Button
                    label={testStatus().status === "testing" ? tr("common.testing") : tr("common.test")}
                    variant="secondary"
                    size="sm"
                    disabled={choosingModels() ? chosenCount() === 0 : Boolean(action()) && !modelDraft().modelName.trim()}
                    loading={testStatus().status === "testing"}
                    accessibilityLabel="model-draft-test"
                    onPress={() => void testDraftConnection(choosingModels()
                      ? { ...modelDraft(), modelName: chosenModelIds(modelDraft())[0] ?? "" }
                      : modelDraft())}
                  />
                </If>
                <If when={testStatus().status === "success"}>
                  <Text style={textStyle("caption", { color: palette().textSecondary })}>
                    {testStatus().message || tr("common.connected")}
                  </Text>
                </If>
                <If when={testStatus().status === "error"}>
                  <Text style={textStyle("caption", { color: stateColor("failed") })}>
                    {tr("common.failed")}
                  </Text>
                </If>
              </View>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", flexShrink: 0, gap: space.sm }}>
                <Button
                  label={tr("common.cancel")}
                  variant="ghost"
                  size="sm"
                  accessibilityLabel="model-editor-cancel"
                  disabled={busy()}
                  onPress={closeEditor}
                />
                <Button
                  label={submitLabel()}
                  variant="primary"
                  size="sm"
                  accessibilityLabel="save-model"
                  disabled={!canSubmit()}
                  loading={modelEditorSaving()}
                  onPress={submit}
                />
              </View>
            </View>
          }
        >
          <View style={{ gap: space.lg }}>
            <If when={testStatus().status === "error" && testStatus().errorDetails ? testStatus().errorDetails! : ""}>
              {err => <FloatingNotice tone="danger" message={err()} />}
            </If>
            <If when={modelEditorError()}>{message => <FloatingNotice tone="danger" message={localizeHostError(message())} />}</If>
            {/* Presets: a provider fills the endpoint and protocol; models are typed or discovered remotely. */}
            <If when={(!action() || newConnection()) && !modelDraft().editingId && modelCatalogLoaded() && modelCatalog().length > 0}>
              <View style={{ gap: space.sm }}>
                <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
                  <View style={{ flex: 1, minWidth: 200 }}><ModelFieldLabel text={tr("settings.models.discoverHint")} /></View>
                  <ModelFilterField
                    onEscapeActive={editorFilterActive.set}
                    size="sm"
                    value={modelCatalogQuery()}
                    placeholder={tr("common.filter")}
                    accessibilityLabel="model-filter"
                    style={{ width: settingsCompact() ? "100%" : 180 }}
                    onChange={setCatalogQuery}
                    onSubmit={() => {
                      const matches = visibleProviders();
                      if (!matchesCustom() && matches.length === 1) applyPreset(matches[0].id);
                    }}
                  />
                </View>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                  <If when={matchesCustom()}>
                    <SelectableChip
                      label={tr("common.custom")}
                      active={modelCatalogProvider() === null}
                      accessibilityLabel="model-catalog-provider-custom"
                      onPress={() => {
                        resetRemoteDiscovery();
                        chooseCustomCatalogProvider();
                      }}
                    />
                  </If>
                  <Each of={visibleProviders()} key={provider => provider.id}>
                    {provider => (
                      <SelectableChip
                        label={provider().name}
                        active={modelCatalogProvider() === provider().id}
                        accessibilityLabel={`model-catalog-provider-${provider().id}`}
                        onPress={() => applyPreset(provider().id)}
                      />
                    )}
                  </Each>
                  <If when={canExpandCatalog()}>
                    <Button
                      variant="ghost"
                      size="sm"
                      label={tr(modelCatalogExpanded() ? "settings.models.fewerProviders" : "settings.models.moreProviders")}
                      trailingIcon={modelCatalogExpanded() ? "chevron-up" : "chevron-down"}
                      testID="model-catalog-toggle"
                      expanded={modelCatalogExpanded()}
                      onPress={() => modelCatalogExpanded.update(expanded => !expanded)}
                    />
                  </If>
                </View>
                <If when={!matchesCustom() && visibleProviders().length === 0}>
                  <Text style={textStyle("caption")}>{tr("common.noMatchingOptions")}</Text>
                </If>
                <If when={modelCatalogNotice() !== ""}>
                  <FloatingNotice tone="info" message={localizeHostError(modelCatalogNotice())} />
                </If>
              </View>
            </If>
            <If when={action() && connectionFields()}>
              <ModelFormField label={tr("settings.models.providerName")} value={modelDraft().name}
                accessibilityLabel="model-name" placeholder={tr("settings.models.providerNamePlaceholder")}
                onChange={name => updateDraft({ name })} />
            </If>
            <If when={connectionFields()}>
              {/* Protocol stays in view only while nothing chose it yet (no preset, not an edit). */}
              <If when={Boolean(action()) || !modelProtocolDecided()}>
                <ModelProtocolField />
              </If>
              <View style={{ gap: space.xs }}>
                <ModelFormField
                  label={tr("settings.models.baseUrl")}
                  value={modelDraft().baseUrl}
                  placeholder="https://api.openai.com/v1"
                  monospace
                  accessibilityLabel="model-base-url"
                  onChange={value => {
                    resetRemoteDiscovery();
                    syncCatalogProviderForBaseUrl(value);
                    updateDraft({ baseUrl: value });
                  }}
                />
                {/* Keep the fields below the preview in place while the host resolves it. */}
                <View style={{ minHeight: lineBoxHeight(previewLines * textLineHeight(previewTypography.size, previewTypography.lineHeight)) }}>
                  <If when={urlPreview()}>
                    {preview => (
                      <Text
                        accessibilityLabel="model-request-url-preview"
                        style={{
                          ...textStyle("caption", { color: palette().textMuted }),
                          fontFamily: fontMono(),
                          minWidth: 0,
                          numberOfLines: previewLines,
                          textOverflow: "ellipsis-middle",
                          userSelect: "text",
                        }}
                      >
                        {tr("settings.models.requestUrl", { url: preview() })}
                      </Text>
                    )}
                  </If>
                </View>
              </View>
              <If when={!modelDraft().sourceId || ((storedModels().find(m => m.id === modelDraft().sourceId)?.auth as { type?: string } | undefined)?.type ?? "api_key") === "api_key"}>
                <ModelFormField
                  label={tr("settings.models.apiKey")}
                  value={modelDraft().apiKey}
                  placeholder={tr("settings.models.apiKeyPlaceholder")}
                  secret
                  accessibilityLabel="model-api-key"
                  onChange={value => {
                    resetRemoteDiscovery();
                    updateDraft({ apiKey: value });
                  }}
                />
              </If>
            </If>
            <If when={modelFields() && !choosingModels()}>
              <ModelFormField
                label={tr("settings.models.modelName")}
                value={modelDraft().modelName}
                placeholder="gpt-4.1-mini"
                monospace
                accessibilityLabel="model-model-name"
                onChange={value => updateDraft({ modelName: value })}
              />
            </If>
            {/* Pick models in place: what the endpoint lists, the provider's catalog, or IDs typed by hand. */}
            <If when={choosingModels()}>
              <View style={{ gap: space.sm }}>
                <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
                  <View style={{ flex: 1, minWidth: 120 }}>
                    <ModelFieldLabel text={tr("settings.models.chooseFromEndpoint")} />
                  </View>
                  <ModelFilterField
                    onEscapeActive={editorFilterActive.set}
                    size="sm"
                    value={discoverySearchQuery()}
                    placeholder={tr("settings.models.discoverSearch")}
                    accessibilityLabel="model-discovery-search"
                    style={{ width: settingsCompact() ? "100%" : 200 }}
                    onChange={value => discoverySearchQuery.set(value)}
                    onSubmit={() => {
                      const matches = discoveredMatches();
                      if (discoverySearchQuery().trim() && matches.length === 1 && !configuredModelNames().has(matches[0].id)) {
                        toggleDiscoveredModel(matches[0].id);
                      }
                    }}
                  />
                  <IconButton
                    icon="refresh"
                    size="sm"
                    tooltip={tr("common.refresh")}
                    accessibilityLabel="model-discovery-refresh"
                    disabled={remoteDiscoveryLoading()}
                    onPress={() => void detectModelsForConfig(modelDraft(), true)}
                  />
                </View>
                <If when={remoteDiscoveryError()}>
                  {err => <FloatingNotice tone="danger" message={err()} />}
                </If>
                <View
                  style={{
                    borderWidth: 1,
                    borderColor: palette().borderSubtle,
                    borderRadius: radii.md,
                    borderCurve: "continuous",
                    overflow: "hidden",
                  }}
                >
                  <If when={discoveredMatches().length === 0}>
                    <Text style={{ ...textStyle("caption"), padding: space.md }}>
                      {tr(remoteDiscoveryLoading() ? "settings.models.queryingRemote" : "settings.models.noMatches")}
                    </Text>
                  </If>
                  <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel style={{ maxHeight: 240, minHeight: 0, flexShrink: 1 }}>
                    <Each of={discoveredMatches()} key={item => item.id}>
                      {(item, index) => {
                        const configured = () => configuredModelNames().has(item().id);
                        const selected = () => isDiscoveredSelected(item().id);
                        return (
                          <View
                            role="button"
                            accessibilityLabel={`model-discovery-option-${item().id}`}
                            disabled={configured()}
                            accessibilityState={{ selected: selected(), disabled: configured() }}
                            onPress={() => toggleDiscoveredModel(item().id)}
                            style={{
                              position: "relative",
                              flexDirection: "row",
                              alignItems: "center",
                              gap: space.md,
                              paddingHorizontal: space.md,
                              paddingVertical: space.xs,
                              minHeight: compactLayout() ? layout.touchTarget : controlHeight.md,
                              backgroundColor: selected() ? palette().surfaceSubtle : "transparent",
                              opacity: configured() ? 0.62 : 1,
                              cursor: configured() ? "default" : "pointer",
                              userSelect: "none",
                              ...pressTransition(MOTION_DURATION.fast),
                            }}
                            hoverStyle={{ backgroundColor: listRowHoverBg() }}
                            activeStyle={tactileActiveStyle(0.99)}
                            focusVisibleStyle={focusRingStyle()}
                          >
                            <If when={index() !== 0}>
                              <RowSeparator edge="top" inset={0} />
                            </If>
                            <Icon name={configured() || selected() ? "check" : "plus"} size={13}
                              color={selected() ? palette().text : palette().textMuted} />
                            <Text style={{ ...textStyle("body", { color: palette().text }), fontWeight: selected() ? selectedRowFontWeight() : "400",
                              flexShrink: 1, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis" }}>
                              {item().label}
                            </Text>
                            <If when={item().description && item().description!.toLowerCase() !== item().label.toLowerCase() ? item().description! : ""}>
                              {detail => (
                                <Text style={{ ...textStyle("caption", { color: palette().textMuted, tabular: true }),
                                  flexShrink: 2, minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis" }}>
                                  {detail()}
                                </Text>
                              )}
                            </If>
                            <View style={{ flex: 1 }} />
                            {/* Only an entry already added, or one known from the catalog alone, says where it stands. */}
                            <If when={configured() || item().source === "catalog"}>
                              <Text style={textStyle("caption", { color: palette().textMuted })}>
                                {configured() ? tr("settings.models.alreadyAdded") : tr("settings.models.catalog")}
                              </Text>
                            </If>
                          </View>
                        );
                      }}
                    </Each>
                  </Scroll>
                </View>
                <ModelFormField
                  label={tr("settings.models.manualModelIds")}
                  value={modelDraft().modelName}
                  placeholder={tr("settings.models.manualModelIdsPlaceholder")}
                  monospace
                  accessibilityLabel="model-model-name"
                  onChange={value => updateDraft({ modelName: value })}
                />
              </View>
            </If>
            {/* Everything set once or rarely: folded, open when the entry already uses it. */}
            <View ref={node => { advancedSection = node; }} style={{ position: "relative" }}>
              <RowSeparator edge="top" />
              <SmoothDisclosure open={modelAdvancedOpen} contentGap={space.md} content={() => (
                <View style={{ gap: space.md }}>
                  <If when={!action()}>
                    <ModelFormField
                      label={tr("common.name")}
                      value={modelDraft().name}
                      placeholder={modelDraft().modelName.trim() || tr("settings.models.namePlaceholder")}
                      accessibilityLabel="model-name"
                      onChange={value => updateDraft({ name: value })}
                    />
                    <If when={modelProtocolDecided()}>
                      <ModelProtocolField />
                    </If>
                  </If>
                  <If when={modelFields()}>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.md }}>
                      <View style={{ flex: 1, minWidth: 160 }}>
                        <ModelFormField
                          label={tr("settings.models.contextWindow")}
                          value={modelDraft().contextWindow}
                          placeholder={tr("common.optional")}
                          accessibilityLabel="model-context-window"
                          onChange={value => updateDraft({ contextWindow: value })}
                        />
                      </View>
                      <View style={{ flex: 1, minWidth: 160 }}>
                        <ModelFormField
                          label={tr("settings.models.maxOutput")}
                          value={modelDraft().maxTokens}
                          placeholder={tr("common.optional")}
                          accessibilityLabel="model-max-output"
                          onChange={value => updateDraft({ maxTokens: value })}
                        />
                      </View>
                    </View>
                    <View style={{ gap: space.sm }}>
                      <ModelFieldLabel text={tr("settings.models.category")} />
                      <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel horizontal style={{ maxWidth: "100%" }}>
                        <SegmentedTabs
                          size="sm"
                          value={modelDraft().category}
                          options={MODEL_CATEGORIES.map(category => ({
                            value: category,
                            label: tr(MODEL_CATEGORY_KEYS[category]),
                            accessibilityLabel: `model-category-${category}`,
                          }))}
                          onChange={category => updateDraft({ category })}
                        />
                      </Scroll>
                    </View>
                  </If>
                  <If when={connectionFields()}>
                    <Text style={textStyle("caption", { color: palette().textMuted })}>{tr("settings.models.baseUrlHint")}</Text>
                    <InputBox
                      label={tr("settings.models.customHeaders")}
                      hint={tr("settings.models.customHeadersHint")}
                      size="md"
                      multiline={true}
                      minHeight={64}
                      monospace={true}
                      value={modelDraft().customHeaders}
                      placeholder="X-Team: research"
                      accessibilityLabel="model-custom-headers"
                      onChange={value => updateDraft({ customHeaders: value })}
                    />
                    <If when={modelDraft().customHeaders.trim() !== ""}>
                      <SegmentedTabs
                        size="sm"
                        value={modelDraft().customHeadersMode}
                        options={[
                          { value: "merge", label: tr("settings.models.headersMerge"), accessibilityLabel: "model-headers-merge" },
                          { value: "replace", label: tr("settings.models.headersReplace"), accessibilityLabel: "model-headers-replace" },
                        ]}
                        onChange={mode => updateDraft({ customHeadersMode: mode as "merge" | "replace" })}
                      />
                    </If>
                    <If when={Boolean(action()) && providerCustomBodySupported()}>
                      <InputBox
                        label={tr("settings.models.customRequestBody")}
                        hint={tr("settings.models.customRequestBodyHint")}
                        size="md"
                        multiline={true}
                        minHeight={space.x6l}
                        monospace={true}
                        value={modelDraft().customRequestBody}
                        placeholder={'{"temperature": 0.2}'}
                        accessibilityLabel="model-custom-request-body"
                        onChange={customRequestBody => updateDraft({ customRequestBody })}
                      />
                      <If when={modelDraft().customRequestBody.trim() !== ""}>
                        <SegmentedTabs
                          size="sm"
                          value={modelDraft().customRequestBodyMode}
                          options={[
                            { value: "merge", label: tr("settings.models.bodyMerge"), accessibilityLabel: "model-body-merge" },
                            { value: "trim", label: tr("settings.models.bodyTrim"), accessibilityLabel: "model-body-trim" },
                          ]}
                          onChange={mode => updateDraft({ customRequestBodyMode: mode === "trim" ? "trim" : "merge" })}
                        />
                        <If when={modelDraft().customRequestBodyMode === "trim"}>
                          <Text style={textStyle("caption", { color: palette().textMuted })}>{tr("settings.models.bodyTrimHint")}</Text>
                        </If>
                      </If>
                    </If>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
                      <View style={{ flex: 1, minWidth: 0, gap: space.hair }}>
                        <Text style={textStyle("label")}>{tr("settings.models.skipSsl")}</Text>
                        <Text style={textStyle("caption")}>{tr("settings.models.skipSslHint")}</Text>
                      </View>
                      <ToggleSwitch
                        value={modelDraft().skipSslVerify}
                        accessibilityLabel="model-skip-ssl"
                        onChange={next => updateDraft({ skipSslVerify: next })}
                      />
                    </View>
                  </If>
                </View>
              )}>
                <View
                  role="button"
                  accessibilityLabel="model-more-options"
                  accessibilityState={{ expanded: modelAdvancedOpen() }}
                  hitSlop={touchSlop(controlHeight.sm)}
                  onPress={toggleAdvanced}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.sm,
                    minHeight: compactLayout() ? layout.touchTarget : controlHeight.sm,
                    marginTop: space.sm,
                    cursor: "pointer",
                    userSelect: "none",
                    ...pressTransition(MOTION_DURATION.fast),
                  }}
                  activeStyle={tactileActiveStyle(0.99)}
                  focusVisibleStyle={focusRingStyle()}
                >
                  <View style={{ flexShrink: 0, ...rotatingChevronStyle(modelAdvancedOpen()) }}>
                    <Icon name="chevron-right" size={13} color={palette().textMuted} />
                  </View>
                  <Text style={{ ...textStyle("label", { color: palette().textSecondary }), fontWeight: uiFontWeight("600") }}>
                    {tr("settings.models.advanced")}
                  </Text>
                </View>
              </SmoothDisclosure>
            </View>
          </View>
        </ModalDialog>

      </View>
    </SettingsSection>
  );
}

function AppearanceSwatchGallery() {
  const outerR = radii.md;
  const pad = space.sm;
  const previewR = concentricRadius(outerR, pad);
  const canvasR = concentricRadius(previewR, space.hair);
  return (
    <View
      style={{
        padding: space.lg,
      }}
    >
      <View
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
          gap: settingsCompact() ? space.sm : space.md,
        }}
      >
        <Each of={APPEARANCE_PRESETS} key={preset => preset.id}>
          {preset => {
            const active = () => resolvedAppearanceId() === preset().id;
            const sw = () => preset().palette;
            return (
              <View
                role="button"
                accessibilityLabel={`appearance-swatch-${preset().id}`}
                accessibilityState={{ selected: active() }}
                onPress={() => chooseAppearancePreset(preset().id)}
                style={{
                  gap: space.sm,
                  padding: pad,
                  borderRadius: outerR,
                  borderCurve: "continuous",
                  borderWidth: 2,
                  borderColor: active() ? palette().accent : palette().borderSubtle,
                  backgroundColor: active() ? palette().accentSoft : "transparent",
                  cursor: "pointer",
                  userSelect: "none",
                  ...pressTransition(MOTION_DURATION.fast),
                }}
                hoverStyle={{
                  borderColor: active() ? palette().accent : palette().borderStrong,
                  backgroundColor: active() ? palette().accentSoft : palette().panelHover,
                }}
                activeStyle={tactileActiveStyle(0.98)}
                focusVisibleStyle={focusRingStyle()}
              >
                {/* Sleek Micro-Window Preview */}
                <View
                  style={{
                    position: "relative",
                    height: 54,
                    borderRadius: previewR,
                    borderCurve: "continuous",
                    borderWidth: 1,
                    borderColor: sw().borderStrong,
                    backgroundColor: sw().chromeBg,
                    flexDirection: "row",
                    overflow: "hidden",
                    padding: space.hair,
                    gap: space.hair,
                  }}
                >
                  {/* Sidebar Rail */}
                  <View
                    style={{
                      width: "27%",
                      paddingHorizontal: space.xs,
                      paddingVertical: space.xs,
                      justifyContent: "space-between",
                    }}
                  >
                    <View style={{ gap: space.xs }}>
                      <View
                        style={{
                          height: 3,
                          width: "82%",
                          borderRadius: radii.pill,
                          backgroundColor: sw().chromeAccent,
                        }}
                      />
                      <View
                        style={{
                          height: 2,
                          width: "66%",
                          borderRadius: radii.pill,
                          backgroundColor: sw().chromeTextMuted,
                          opacity: 0.55,
                        }}
                      />
                      <View
                        style={{
                          height: 2,
                          width: "54%",
                          borderRadius: radii.pill,
                          backgroundColor: sw().chromeTextMuted,
                          opacity: 0.36,
                        }}
                      />
                    </View>
                    <View
                      style={{
                        height: 3,
                        width: "46%",
                        borderRadius: radii.pill,
                        backgroundColor: sw().chromeTextMuted,
                        opacity: 0.42,
                      }}
                    />
                  </View>

                  {/* Inset Scene Canvas */}
                  <View
                    style={{
                      flex: 1,
                      borderRadius: canvasR,
                      borderCurve: "continuous",
                      backgroundColor: sw().canvas,
                      padding: space.sm,
                      justifyContent: "space-between",
                    }}
                  >
                    <View style={{ gap: space.xs }}>
                      <View
                        style={{
                          height: 4,
                          width: "58%",
                          borderRadius: radii.pill,
                          backgroundColor: sw().text,
                          opacity: 0.85,
                        }}
                      />
                      <View
                        style={{
                          height: 3,
                          width: "84%",
                          borderRadius: radii.pill,
                          backgroundColor: sw().textMuted,
                          opacity: 0.44,
                        }}
                      />
                    </View>
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: space.xs,
                      }}
                    >
                      <View
                        style={{
                          height: 11,
                          flex: 1,
                          borderRadius: radii.xs,
                          backgroundColor: sw().panelRaised,
                          borderWidth: 1,
                          borderColor: sw().border,
                        }}
                      />
                      <View
                        style={{
                          height: 11,
                          width: 22,
                          borderRadius: radii.pill,
                          backgroundColor: sw().actionPrimaryBg,
                        }}
                      />
                    </View>
                  </View>

                  {/* Check mark on the active preset */}
                  <If when={active()}>
                    <View
                      style={{
                        position: "absolute",
                        top: space.xs,
                        right: space.xs,
                        width: 18,
                        height: 18,
                        borderRadius: radii.pill,
                        backgroundColor: palette().actionSolid,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <Icon name="check" size={10} color={palette().actionSolidFg} />
                    </View>
                  </If>
                </View>

                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: settingsCompact() ? "center" : "flex-start", gap: space.xs, paddingHorizontal: space.xs }}>
                  <Text
                    style={{
                      ...textStyle("caption", { color: palette().text }),
                      flex: settingsCompact() ? undefined : 1,
                      minWidth: 0,
                      fontWeight: uiFontWeight(active() ? "600" : "500"),
                      textAlign: settingsCompact() ? "center" : "left",
                      numberOfLines: 1,
                      textOverflow: "ellipsis",
                    }}
                  >
                    {tr(APPEARANCE_PRESET_KEYS[preset().id])}
                  </Text>
                  <If when={!settingsCompact()}>
                    <Text style={{ ...textStyle("caption", { color: palette().textSecondary }), flexShrink: 0 }}>
                      {preset().isLight
                        ? tr("settings.appearance.schemeLight")
                        : tr("settings.appearance.schemeDark")}
                    </Text>
                  </If>
                </View>
              </View>
            );
          }}
        </Each>
      </View>
    </View>
  );
}

function AppearanceSection() {
  const followSystem = () => appearanceMode() === "system" && appearanceId() === null;
  return (
    <View style={{ gap: space.x3l + space.xs }}>
      <If when={windowShellId() === "nsh-desktop" && !settingsCompact()} else={
        <SettingsSection flush title={tr("settings.appearance.themeSection")}>
        <ConfigRow
          label={tr("settings.appearance.followSystem")}
          description={
            resolvedScheme() === "light"
              ? tr("settings.appearance.showingLight")
              : tr("settings.appearance.showingDark")
          }
          wrap={false}
          divider={false}
        >
          <ToggleSwitch
            value={followSystem()}
            accessibilityLabel="appearance-follow-system"
            onChange={next => setFollowSystemAppearance(next)}
          />
        </ConfigRow>
        <If when={!followSystem()}>
          <View style={{ position: "relative" }}>
            <RowSeparator edge="top" />
            <AppearanceSwatchGallery />
          </View>
        </If>
        </SettingsSection>
      }>
        <SettingsGroup id="appearance-theme" title={tr("settings.page.appearance")}>
          <UiTheme.Provider value={componentAppearance()}>
            <AppearancePreviewCard image={rendererAssets()?.defaultAppearancePreview} title={tr("settings.appearance.defaultPackage")}
              description={tr("settings.appearance.chooseBuiltinTheme")} compact={ConfigFormCompactContext()()}
              action={
                <View style={{ width: SETTINGS_FIELD_WIDTH, maxWidth: "100%", flexShrink: 0 }}>
                  <SelectDropdown size="sm" align="end" fullWidth
                    value={currentAppearanceSelection()} testID="appearance-builtin-theme-select"
                    accessibilityLabel={tr("settings.appearance.builtinTheme")}
                    options={[
                      { value: "system", label: tr("settings.appearance.systemTheme"), accessibilityLabel: "appearance-theme-system" },
                      ...APPEARANCE_PRESETS.map(preset => ({
                        value: preset.id,
                        label: tr(APPEARANCE_PRESET_KEYS[preset.id]),
                        accessibilityLabel: `appearance-theme-${preset.id}`,
                      })),
                    ]}
                    onChange={value => {
                      if (value === "system") applyAppearance(value);
                      else if (isAppearanceId(value)) chooseAppearancePreset(value);
                    }} />
                </View>
              } />
          </UiTheme.Provider>
        </SettingsGroup>
      </If>
      <FontPreferencesSection />
      <If when={!settingsCompact()}>
        <SidebarNavigationSection />
        <ContentWidthSection />
        <SessionPanelLayoutSection />
      </If>
    </View>
  );
}

function SidebarNavigationSection() {
  const pinnedIds = () => effectiveSidebarPins();
  const readOnly = () => sidebarPinsReadOnly();
  const available = () => SIDEBAR_NAV_ENTRIES.filter(entry => !pinnedIds().includes(entry.id));

  return (
    <SettingsGroup
      id="sidebar-navigation"
      title={tr("settings.appearance.sidebarTitle")}
      description={tr("settings.appearance.sidebarDesc")}
      notice={sidebarPinsIssue() === "write" ? tr("settings.appearance.sidebarSaveFailed") : ""}
      onDismissNotice={clearSidebarPinsWriteIssue}
      extra={
        <Button
          label={tr("settings.appearance.sidebarReset")}
          variant="ghost"
          size="sm"
          accessibilityLabel="sidebar-nav-reset"
          disabled={isSidebarPinsDefault()}
          onPress={() => resetSidebarPins()}
        />
      }
    >
      <If when={readOnly()}>
        <View style={{ paddingHorizontal: SETTINGS_ROW_INSET, paddingTop: space.md }}>
          <InlineBanner tone="warning" message={tr("settings.appearance.sidebarReadFailed")} />
        </View>
      </If>
      <View testID="sidebar-nav-pinned-list" accessibilityLabel={tr("settings.appearance.sidebarPinned")}>
        <If
          when={pinnedIds().length > 0}
          else={
            <View style={{ paddingHorizontal: SETTINGS_ROW_INSET, paddingVertical: space.md }}>
              <Text style={textStyle("caption", { color: palette().textMuted })}>
                {tr("settings.appearance.sidebarEmpty")}
              </Text>
            </View>
          }
        >
          <Each of={pinnedIds()} key={id => id}>
            {(id, index) => {
              const entry = () => sidebarNavEntryById(id());
              const name = () => {
                const resolved = entry();
                return resolved ? tr(resolved.labelKey) : tr("settings.appearance.sidebarUnknown", { id: id() });
              };
              const isUnknown = () => !entry();
              return (
                <View
                  testID={`sidebar-nav-pinned-${id()}`}
                  style={{
                    position: "relative",
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.sm,
                    minHeight: controlHeight.md + space.sm,
                    paddingHorizontal: SETTINGS_ROW_INSET,
                    paddingVertical: space.sm,
                  }}
                >
                  <If when={index() > 0}>
                    <RowSeparator edge="top" />
                  </If>
                  <Icon
                    name={entry()?.icon ?? "pin"}
                    size={space.lg}
                    color={isUnknown() ? palette().textMuted : palette().textSecondary}
                  />
                  <Text
                    style={{
                      ...textStyle("label", { color: isUnknown() ? palette().textMuted : palette().text }),
                      flex: 1,
                      minWidth: 0,
                      numberOfLines: 1,
                      textOverflow: "ellipsis",
                    }}
                  >
                    {name()}
                  </Text>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: space.hair, flexShrink: 0 }}>
                    <IconButton
                      icon="arrow-up"
                      size="xs"
                      tooltip={tr("settings.appearance.sidebarMoveUp", { name: name() })}
                      accessibilityLabel={`sidebar-nav-up-${id()}`}
                      disabled={readOnly() || index() === 0}
                      onPress={() => moveSidebarItem(id(), -1)}
                    />
                    <IconButton
                      icon="arrow-down"
                      size="xs"
                      tooltip={tr("settings.appearance.sidebarMoveDown", { name: name() })}
                      accessibilityLabel={`sidebar-nav-down-${id()}`}
                      disabled={readOnly() || index() >= pinnedIds().length - 1}
                      onPress={() => moveSidebarItem(id(), 1)}
                    />
                    <IconButton
                      icon="close"
                      size="xs"
                      tooltip={tr("settings.appearance.sidebarUnpin", { name: name() })}
                      accessibilityLabel={`sidebar-nav-unpin-${id()}`}
                      disabled={readOnly()}
                      onPress={() => unpinSidebarItem(id())}
                    />
                  </View>
                </View>
              );
            }}
          </Each>
        </If>
      </View>
      <View style={{ position: "relative", paddingHorizontal: SETTINGS_ROW_INSET, paddingVertical: space.md, gap: space.sm }}>
        <RowSeparator edge="top" inset={0} />
        <Text style={textStyle("caption", { color: palette().textSecondary })}>
          {tr("settings.appearance.sidebarAvailable")}
        </Text>
        <If
          when={available().length > 0}
          else={
            <Text style={textStyle("caption", { color: palette().textMuted })}>
              {tr("settings.appearance.sidebarAllPinned")}
            </Text>
          }
        >
          <View
            testID="sidebar-nav-available-list"
            accessibilityLabel={tr("settings.appearance.sidebarAvailable")}
            style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, minWidth: 0 }}
          >
            <Each of={available()} key={entry => entry.id}>
              {entry => (
                <Button
                  label={tr(entry().labelKey)}
                  leadingIcon="plus"
                  variant="outline"
                  size="sm"
                  testID={`sidebar-nav-add-${entry().id}`}
                  accessibilityLabel={`sidebar-nav-add-${entry().id}`}
                  tooltip={tr("settings.appearance.sidebarPin", { name: tr(entry().labelKey) })}
                  disabled={readOnly()}
                  onPress={() => pinSidebarItem(entry().id)}
                />
              )}
            </Each>
          </View>
        </If>
      </View>
    </SettingsGroup>
  );
}

function SessionPanelLayoutSection() {
  return (
    <SettingsSection title={tr("settings.appearance.sessionPanel")} flush>
      <SettingsRow label={tr("settings.appearance.sessionPanelLayout")} first>
        <SelectDropdown<AuxPaneDisplayMode>
          size="sm"
          align="end"
          fullWidth
          testID="session-panel-layout"
          accessibilityLabel={tr("settings.appearance.sessionPanelLayout")}
          value={auxPaneDisplayMode()}
          options={[
            { value: "split", label: tr("settings.appearance.sessionPanelSplit"), accessibilityLabel: "session-panel-split" },
            { value: "overlay", label: tr("settings.appearance.sessionPanelOverlay"), accessibilityLabel: "session-panel-overlay" },
          ]}
          onChange={auxPaneDisplayMode.set}
        />
      </SettingsRow>
    </SettingsSection>
  );
}

/** Pixel preferences have a draft while typing and update the surface on commit. */
function AppearancePixelStepper(props: {
  id: string;
  label: string;
  value: number;
  min: number;
  max?: number;
  step: number;
  onCommit: (value: number) => void;
}) {
  const draft = signal<string | null>(null);
  const text = () => draft() ?? String(props.value);
  const clamp = (value: number) => Math.max(props.min, Math.min(props.max ?? Infinity, Math.round(value)));
  const parsed = () => text().trim() ? Number(text()) : NaN;
  const base = () => Number.isFinite(parsed()) ? clamp(parsed()) : props.value;
  const commit = (delta = 0) => {
    const next = clamp(base() + delta);
    draft.set(null);
    props.onCommit(next);
  };
  return (
    <SettingsNumberStepper
      id={props.id}
      label={props.label}
      text={text()}
      unit={tr("settings.unit.px")}
      dirty={draft() !== null && draft() !== String(props.value)}
      decreaseDisabled={base() <= props.min}
      increaseDisabled={props.max !== undefined && base() >= props.max}
      onDecrease={() => commit(-props.step)}
      onIncrease={() => commit(props.step)}
      onChangeText={draft.set}
      onSubmit={() => commit()}
      onCancelEdit={() => draft.set(null)}
    />
  );
}

function ContentWidthSection() {
  return (
    <SettingsSection title={tr("settings.appearance.conversationWidth")} flush
      notice={contentWidthNotice()} onDismissNotice={() => contentWidthNotice.set("")}
      extra={
        <Button label={tr("common.reset")} variant="ghost" size="sm"
          accessibilityLabel="content-width-reset" disabled={contentWidth() === DEFAULT_CONTENT_WIDTH}
          onPress={() => resetContentWidth()} />
      }>
      <SettingsRow label={tr("settings.appearance.contentWidth")}
        description={tr("settings.appearance.contentWidthMinimum", { min: MIN_CONTENT_WIDTH })} first>
        <AppearancePixelStepper
          id="content-width"
          label={tr("settings.appearance.contentWidth")}
          value={contentWidth()}
          min={MIN_CONTENT_WIDTH}
          step={CONTENT_WIDTH_STEP}
          onCommit={setContentWidth}
        />
      </SettingsRow>
    </SettingsSection>
  );
}

function FontPreferencesSection() {
  const preview = signal("");
  return (
    <SettingsSection title={tr("settings.appearance.textSize")} flush
      notice={fontNotice()} onDismissNotice={() => fontNotice.set("")}
      extra={
        <Button label={tr("common.reset")} variant="ghost" size="sm"
          accessibilityLabel="font-size-reset" disabled={fontLevel() === "default" && !fontNotice()}
          onPress={() => void resetFontPreference()} />
      }>
      <SettingsRow label={tr("settings.appearance.interfaceSize")}
        description={tr("settings.appearance.fontBaseline", { px: fontPx() })} first>
        <SelectDropdown<FontLevel>
          size="sm"
          align="end"
          fullWidth
          value={fontLevel()}
          testID="font-level-select"
          accessibilityLabel={tr("settings.appearance.interfaceSize")}
          options={[
            ...FONT_LEVELS.map(entry => ({
              value: entry.level,
              label: tr(FONT_LEVEL_KEYS[entry.level]),
              accessibilityLabel: `font-level-${entry.level}`,
            })),
            { value: "custom", label: tr(FONT_LEVEL_KEYS.custom), accessibilityLabel: "font-level-custom" },
          ]}
          onChange={level => void chooseFontLevel(level)}
        />
      </SettingsRow>
      <If when={fontLevel() === "custom"}>
        <SettingsRow label={tr("settings.appearance.customFontSize")}>
          <AppearancePixelStepper
            id="font-size"
            label={tr("settings.appearance.customFontSize")}
            value={fontPx()}
            min={MIN_FONT_PX}
            max={MAX_FONT_PX}
            step={1}
            onCommit={px => void setCustomFontPx(px)}
          />
        </SettingsRow>
      </If>
      <SettingsRow label={tr("settings.appearance.fontPreview")} stacked>
        <TextField
          size="sm"
          testID="font-size-preview"
          accessibilityLabel={tr("settings.appearance.fontPreview")}
          placeholder={tr("settings.appearance.textSizePreview")}
          fontSize={fontPx()}
          value={preview()}
          onChange={preview.set}
        />
      </SettingsRow>
    </SettingsSection>
  );
}

function PoolsSection() {
  const poolModalOpen = usePresenceFlag(() => poolDraft() !== null);
  const busy = () => poolBusy() || poolsLoading();
  const close = () => { if (!poolBusy()) closePoolDraft(); };
  return (
    <If when={poolsSupported() !== false}>
      <SettingsSection flush title={tr("settings.pools.title")} subtitle={tr("settings.pools.subtitle")}
        notice={poolDraft() ? "" : poolsNotice()} onDismissNotice={() => poolsNotice.set("")}
        extra={
          <If when={poolsSupported() === true && pools().length > 0}>
            <Button label={tr("settings.pools.addPool")} leadingIcon="plus" variant="secondary" size="sm"
              accessibilityLabel="add-pool" disabled={busy()} onPress={() => openPoolDraft()} />
          </If>
        }>
        <View>
          <If when={poolsLoading()}>
            <View style={{ padding: space.lg }}>
              <Text style={textStyle("caption")}>{tr("settings.pools.reading")}</Text>
            </View>
          </If>
          <If when={poolsSupported() === null && !poolsLoading()}>
            <ConfigRow label={tr("settings.pools.loadingFailed")} divider={false}>
              <Button label={tr("common.retry")} variant="secondary" size="sm" onPress={() => void loadPools()} />
            </ConfigRow>
          </If>
          <If when={poolsSupported() === true && pools().length === 0 && !poolDraft()}>
            <ConfigRow label={tr("settings.pools.emptyLegacy")} description={tr("settings.pools.emptyHint")} divider={false}>
              <Button label={tr("settings.pools.createPool")} leadingIcon="plus" variant="secondary" size="sm"
                accessibilityLabel="add-pool" disabled={busy()} onPress={() => openPoolDraft()} />
            </ConfigRow>
          </If>
          <Each of={pools()} key={pool => pool.id}>
            {(pool, index) => <PoolRow pool={pool} first={index() === 0} />}
          </Each>
          <ModalDialog open={poolModalOpen()}
            title={tr(poolDraft()?.id ? "settings.pools.editModalTitle" : "settings.pools.createModalTitle")}
            size="md" accessibilityLabel="pool-editor-modal" closeOnBackdropPress={false} onClose={close}
            footer={
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                <Button label={tr("common.cancel")} variant="secondary" size="sm" accessibilityLabel="pool-cancel"
                  disabled={poolBusy()} onPress={close} />
                <Button label={tr(poolDraft()?.id ? "settings.pools.savePool" : "settings.pools.createPool")} variant="primary" size="sm"
                  accessibilityLabel="save-pool" loading={poolBusy()} disabled={!canSavePoolDraft()}
                  onPress={() => void savePoolDraft()} />
              </View>
            }>
            <If when={poolDraft() !== null}><ModelPoolEditor /></If>
          </ModalDialog>
        </View>
      </SettingsSection>
    </If>
  );
}

function PoolRow(props: { pool: () => ModelPool; first: boolean }) {
  const confirmOpen = signal(false);
  const pool = props.pool;
  const busy = () => poolBusy() || poolsLoading();
  const close = () => { if (!poolBusy()) confirmOpen.set(false); };
  const remove = async () => {
    if (await deletePool(pool().id)) confirmOpen.set(false);
  };
  return <>
    <ConfigRow label={pool().name} topDivider={!props.first} divider={false}
      style={{ paddingHorizontal: space.lg }} controlStyle={{ gap: space.xs }}>
      <Badge label={tr("settings.pools.membersSummary", { strategy: poolStrategyLabel(pool().strategy),
        count: formatCount(pool().memberModelIds.length) })} pill size="xs" />
      <IconButton icon="edit" size="sm" tooltip={tr("settings.pools.editPool")} disabled={busy()}
        accessibilityLabel={"edit-pool-" + pool().id} onPress={() => openPoolDraft(pool())} />
      <IconButton icon="trash" size="sm" tone="danger" tooltip={tr("settings.pools.deletePool")} disabled={busy()}
        accessibilityLabel={"delete-pool-" + pool().id} onPress={() => {
          poolsNotice.set("");
          confirmOpen.set(true);
        }} />
    </ConfigRow>
    <ModalDialog open={confirmOpen()} title={tr("settings.pools.deleteTitle", { name: pool().name })}
      size="sm" accessibilityLabel="pool-delete-dialog" onClose={close} closeOnBackdropPress={false}
      footer={<View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Button label={tr("common.cancel")} variant="secondary" size="sm" accessibilityLabel="pool-delete-cancel"
          disabled={poolBusy()} onPress={close} />
        <Button label={tr("common.delete")} variant="danger" size="sm" accessibilityLabel="pool-delete-confirm"
          loading={poolBusy()} disabled={busy()} onPress={() => void remove()} />
      </View>}>
      <View style={{ gap: space.sm }}>
        <Text style={textStyle("body")}>{tr("settings.pools.deleteHint")}</Text>
        <If when={poolsNotice()}>{notice => <FloatingNotice tone="danger" message={localizeHostError(notice())} />}</If>
      </View>
    </ModalDialog>
  </>;
}

function LanguageRow() {
  return (
    <SettingsRow label={tr("settings.language.title")} first={true}>
      <SelectDropdown
        size="sm"
        testID="app-language-select"
        accessibilityLabel={tr("settings.language.title")}
        accessibilityDescription={tr("settings.language.hint")}
        value={currentLocale()}
        disabled={appLocaleSaving()}
        fullWidth
        align="end"
        options={SUPPORTED_LOCALES.map(entry => ({
          value: entry.id,
          label: entry.nativeName,
          accessibilityLabel: `app-language-${entry.id}`,
        }))}
        onChange={locale => void writeAppLanguage(locale)}
      />
    </SettingsRow>
  );
}

function AccountRow() {
  return (
    <SettingsRow
      label={tr("settings.account.title")}
      description={
        isAccountSignedIn()
          ? tr("devices.accountSignedInAs", { account: signedInAccountDisplay() })
          : tr("settings.account.subtitle")
      }
      first={true}
    >
      <If when={isAccountSignedIn()}>
        <Button
          label={tr("settings.account.manage")}
          variant="secondary"
          size="sm"
          accessibilityLabel="settings-account-manage"
          onPress={() => openAccountAuthModal()}
        />
      </If>
      <If when={!isAccountSignedIn()}>
        <Button
          label={tr("devices.signInCta")}
          variant="primary"
          size="sm"
          leadingIcon="log-in"
          accessibilityLabel="settings-account-sign-in"
          onPress={() => openAccountAuthModal({ autoStart: true })}
        />
      </If>
    </SettingsRow>
  );
}

/**
 * `terminal.default_shell` over the shells this host detects: empty means the
 * host picks (auto-detect), as the desktop's terminal page offers it.
 */
function DefaultShellRow() {
  useDeviceScopedLoad("terminal-shells", () => void loadTerminalShells(), () => void loadTerminalShells(true));
  useDeviceScopedLoad("terminal-preferences", () => void loadTerminalPreferences(), () => void loadTerminalPreferences(true));
  const selected = (): string => {
    const value = terminalPreferences()?.defaultShell ?? "";
    return findConfiguredTerminalShell(value)?.path || value;
  };
  const options = () => {
    const rows = [
      { value: "", label: tr("settings.terminal.autoDetect"), accessibilityLabel: "terminal-default-shell-auto" },
      ...terminalShells().map(shell => ({
        value: shell.path,
        label: shell.name,
        description: shell.path,
        accessibilityLabel: `terminal-default-shell-${shell.id || shell.path}`,
      })),
    ];
    const current = selected();
    if (current && !rows.some(row => row.value === current)) {
      rows.push({
        value: current,
        label: tr("settings.field.notConfiguredSuffix", { name: current }),
        description: current,
        accessibilityLabel: "terminal-default-shell-stored",
      });
    }
    return rows;
  };
  const saving = signal(false);
  const choose = async (value: string): Promise<void> => {
    const device = deviceContext();
    saving.set(true);
    try {
      await setConfig("terminal.default_shell", value, device ? { target: device } : undefined);
      if (device !== deviceContext()) return;
      await loadTerminalPreferences(true);
      if (device !== deviceContext()) return;
      setSectionNotice("terminal", tr("settings.notice.savedField", { label: tr("settings.terminal.defaultShell") }));
    } catch (error) {
      if (device === deviceContext()) setSectionNotice("terminal", error instanceof Error ? error.message : String(error));
    } finally {
      saving.set(false);
    }
  };
  return (
    <SettingsRow
      label={tr("settings.terminal.defaultShell")}
      description={
        terminalShells().length === 0 ? tr("settings.terminal.noShells") : tr("settings.terminal.defaultShellDesc")
      }
      first={true}
    >
      <If when={saving()}>
        <Spinner size={12} color={palette().accent} />
      </If>
      <SelectDropdown
        size="sm"
        value={selected()}
        options={options()}
        accessibilityLabel="terminal-default-shell"
        disabled={saving() || terminalShells().length === 0}
        minWidth={settingsCompact() ? NUMBER_STEPPER_WIDTH : 220}
        maxWidth={settingsCompact() ? undefined : 300}
        align="end"
        onChange={value => void choose(value)}
      />
    </SettingsRow>
  );
}

const DEFAULT_MODEL_SLOT_KEYS: Record<DefaultModelSlot, { labelKey: MessageKey; emptyKey: MessageKey; capability: string }> = {
  primary: {
    labelKey: "settings.defaultModels.primary",
    emptyKey: "settings.defaultModels.notSet",
    capability: "text_chat",
  },
  fast: {
    labelKey: "settings.defaultModels.fast",
    emptyKey: "settings.defaultModels.followPrimary",
    capability: "text_chat",
  },
  economy: {
    labelKey: "settings.defaultModels.economy",
    emptyKey: "settings.defaultModels.notSet",
    capability: "text_chat",
  },
  image_understanding: {
    labelKey: "settings.defaultModels.imageUnderstanding",
    emptyKey: "settings.defaultModels.notSet",
    capability: "image_understanding",
  },
  speech_recognition: {
    labelKey: "settings.defaultModels.speechRecognition",
    emptyKey: "settings.defaultModels.notSet",
    capability: "speech_recognition",
  },
};

const PRIMARY_DEFAULT_SLOTS: ReadonlyArray<DefaultModelSlot> = ["primary", "fast"];
const SECONDARY_DEFAULT_SLOTS: ReadonlyArray<DefaultModelSlot> = [
  "economy",
  "image_understanding",
  "speech_recognition",
];
function DefaultModelsSection() {
  const moreSlotsOpen = signal(false);
  void loadDefaultModels();
  const optionsFor = (slot: DefaultModelSlot) => {
    const meta = DEFAULT_MODEL_SLOT_KEYS[slot];
    const models = storedModels().filter(model => isSelectableForCapability(model, meta.capability));
    const rows: SelectDropdownOption<string>[] = [];
    if (slot !== "primary") {
      rows.push({ value: "", label: tr(meta.emptyKey), accessibilityLabel: `default-model-${slot}-none` });
    }
    for (const model of models) {
      rows.push({
        value: model.id,
        label: modelOptionText(model),
        accessibilityLabel: `default-model-${slot}-${model.id}`,
      });
    }
    const current = defaultModels()[slot];
    if (current && !rows.some(row => row.value === current)) {
      rows.push({
        value: current,
        label: tr("settings.field.notConfiguredSuffix", { name: current }),
        disabled: true,
        accessibilityLabel: `default-model-${slot}-stored`,
      });
    }
    return rows;
  };
  const slotRow = (slot: DefaultModelSlot, first = false) => {
    const options = computed(() => optionsFor(slot));
    const hasChoices = () => options().some(option => option.value && !option.disabled);
    const clearable = () => slot !== "primary" && Boolean(defaultModels()[slot]);
    const hint = () => {
      if (!hasChoices()) return tr("settings.defaultModels.noMatch");
      if (slot === "primary") return tr("settings.defaultModels.primaryHint");
      if (slot === "fast") return tr("settings.defaultModels.fastHint");
      return undefined;
    };
    return <SettingsRow label={tr(DEFAULT_MODEL_SLOT_KEYS[slot].labelKey)} description={hint()}
      first={first} controlWidth={layout.settingsWidth / 2 - SETTINGS_ROW_INSET}>
      <SettingsModelSelect value={defaultModels()[slot] || (slot === "primary" ? null : "")} options={options()}
        accessibilityLabel={`default-model-${slot}`} accessibilityDescription={hint()}
        disabled={defaultModelSaving() !== null || (!hasChoices() && !clearable())}
        onChange={value => void chooseDefaultModel(slot, value || null)} />
    </SettingsRow>;
  };

  return (
    <SettingsGroup id="default-models" title={tr("settings.defaultModels.title")}
      notice={defaultModelsNotice()} onDismissNotice={() => defaultModelsNotice.set("")}
      extra={<View style={configInlineRowStyle}>
        <If when={defaultModelSaving()}><Spinner size={14} color={palette().accent} /></If>
        <If when={modelSettingsLoaded() && defaultModelsLoaded()}>
          <Button size="sm" variant="ghost" accessibilityLabel="default-models-more-slots"
            label={moreSlotsOpen() ? tr("common.showLess") : tr("settings.defaultModels.moreSlots", { count: formatCount(SECONDARY_DEFAULT_SLOTS.length) })}
            leadingIcon={moreSlotsOpen() ? "chevron-up" : "chevron-down"}
            onPress={() => moreSlotsOpen.update(open => !open)} />
        </If>
      </View>}>
      <If when={defaultModelsReadError()}>
        <SettingsRow first label={tr("settings.defaultModels.readFailed")} description={localizeHostError(defaultModelsReadError())}>
          <Button size="sm" variant="ghost" label={tr("common.retry")} onPress={() => void loadDefaultModels()} />
        </SettingsRow>
      </If>
      <If when={!defaultModelsReadError() && !modelSettingsReadError() && (!modelSettingsLoaded() || !defaultModelsLoaded())}>
        <SettingsLoadingLine />
      </If>
      <If when={modelSettingsReadError() && !defaultModelsReadError()}>
        <SettingsRow first label={tr("settings.models.readFailed")} />
      </If>
      <If when={modelSettingsLoaded() && defaultModelsLoaded()}>
        <Each of={[...PRIMARY_DEFAULT_SLOTS]} key={slot => slot}>
          {slot => slotRow(slot(), slot() === "primary")}
        </Each>
        <If when={moreSlotsOpen()}>
          <Each of={[...SECONDARY_DEFAULT_SLOTS]} key={slot => slot}>{slot => slotRow(slot())}</Each>
        </If>
      </If>
    </SettingsGroup>
  );
}

/**
 * Launch at login is a login item on the host, set through product control as
 * the desktop's General page does. A host that does not answer says so.
 */
function LaunchAtLoginRow() {
  useDeviceScopedLoad("general-control", () => void loadGeneralControl(), () => void loadGeneralControl(true));
  const value = () => generalControlValue("launch-at-login");
  return (
    <SettingsRow
      label={tr("settings.field.launchAtLogin")}
      description={
        generalControlValues() === null
          ? tr("settings.field.launchAtLoginReading")
          : value() === undefined
            ? tr("settings.field.launchAtLoginUnavailable")
            : tr("settings.field.launchAtLoginDesc")
      }
      wrap={false}
      first={true}
    >
      <FieldStatus saving={generalControlSaving() === "launch-at-login"} saved={fieldJustSaved("launch-at-login")} />
      <If when={value() !== undefined}>
        <ToggleSwitch
          value={value() === true}
          accessibilityLabel="launch-at-login"
          disabled={generalControlSaving() !== null}
          onChange={next => void setGeneralControl("launch-at-login", next)}
        />
      </If>
    </SettingsRow>
  );
}

/** Picks a `.zip` pet pack and imports it on this device. */
async function pickCompanionPack(): Promise<void> {
  const files = await Picker.pickFiles({
    multiple: false,
    filters: [{ name: "Petdex", extensions: ["zip"] }],
    maxSize: 64 * 1024 * 1024,
  });
  const picked = files[0];
  if (!picked?.file || picked.status !== "read") return;
  const bytes = new Uint8Array(await picked.file.arrayBuffer());
  await importCompanionPetArchive(picked.name, Buffer.from(bytes).toString("base64"));
}

/** Imports a pet pack; drawn in the Pet page's header, where other pages keep their actions. */
function PetImportButton() {
  return (
    <Button
      label={tr("pet.import")}
      variant="secondary"
      size="sm"
      leadingIcon="upload"
      loading={companionBusy() === "import"}
      accessibilityLabel="pet-import"
      onPress={() => void pickCompanionPack()}
    />
  );
}

/**
 * Settings › Pet (wave22-p3): the desktop pet (on/off, character, import) and
 * desktop cards (on/off). Both are floating windows of the desktop app, so a
 * phone or a browser shows one "Desktop only" row instead of switches that
 * would do nothing there.
 */
function DesktopCompanionRow() {
  effect(() => {
    if (!companionAvailableHere()) return;
    untracked(() => {
      void loadCompanionSettings();
      void loadCompanionPets();
    });
  });
  return (
    <If
      when={companionAvailableHere()}
      else={
        <SettingsRow label={tr("settings.field.desktopCompanion")} description={tr("pet.desktopOnlyBody")} first={true}>
          <Text accessibilityLabel="desktop-companion-desktop-only" style={textStyle("caption")}>
            {tr("pet.desktopOnly")}
          </Text>
        </SettingsRow>
      }
    >
      <View>
        <If when={companionNotice()}>
          {notice => <FloatingNotice tone="danger" message={notice()} onDismiss={() => companionNotice.set("")} />}
        </If>
        <SettingsRow label={tr("pet.enabled")} description={tr("pet.enabledBody")} first={true}>
          <If when={companionEnabled() !== null}>
            <ToggleSwitch
              value={companionEnabled() === true}
              accessibilityLabel="pet-enabled"
              disabled={companionBusy() !== null}
              onChange={next => void setCompanionEnabled(next)}
            />
          </If>
        </SettingsRow>
        <SettingsRow
          label={tr("pet.character")}
          description={tr("pet.characterBody")}
          stacked={true}
          headerExtra={<PetImportButton />}
        >
          <PetCharacterGrid />
        </SettingsRow>
        <SettingsRow label={tr("cards.settingsEnabled")} description={tr("cards.settingsEnabledBody")}>
          <If when={desktopCardsEnabled() !== null}>
            <ToggleSwitch
              value={desktopCardsEnabled() === true}
              accessibilityLabel="desktop-cards-enabled"
              disabled={companionBusy() !== null}
              onChange={next => void setDesktopCardsEnabled(next)}
            />
          </If>
        </SettingsRow>
      </View>
    </If>
  );
}

const memoryFields = SETTINGS_SECTIONS.find(section => section.id === "memory")!.fields;
const memoryBasicFields = memoryFields.filter(field => field.kind === "boolean" || field.kind === "select");
const memoryModelFields = memoryFields.filter(field => field.kind === "model");
const memoryAdvancedFields = SETTINGS_SECTIONS.find(section => section.id === "memory-processing")!.fields;

function MemorySettingsSection() {
  const advanced = memoryProcessingOpen;
  const menuOpen = signal(false);
  const confirm = signal<"settings" | "memories" | null>(null);
  const menuAnchor = signal<ViewRef | null>(null);
  effect(() => {
    deviceContext();
    untracked(() => { menuOpen.set(false); confirm.set(null); setSectionNotice("memory", ""); });
  });
  const disabled = () => memoryEnabledValue() !== true || memoryActionBusy() !== null;
  const actionsDisabled = () => !memoryConfigLoaded() || memorySettingsBusy();
  const isResetSettings = () => confirm() === "settings";
  const resetLabel = () => tr(isResetSettings() ? "settings.memory.resetSettings" : "settings.memory.reset");
  const advancedLabel = () => tr(advanced() ? "settings.memory.collapseAdvanced" : "settings.memory.expandAdvanced");
  const toggleAdvanced = () => {
    if (advanced() && activeSettingsAnchor() === "memory-processing") activeSettingsAnchor.set(null);
    advanced.set(!advanced());
    if (advanced()) revealAdvancedSettings(sectionAnchorRefs["memory-processing"]);
  };
  async function confirmReset() {
    if (actionsDisabled() || !confirm()) return;
    const settings = isResetSettings();
    confirm.set(null);
    if (!settings) {
      await resetMemory();
      return;
    }
    if (await resetMemorySettings()) [...memoryFields, ...memoryAdvancedFields].forEach(clearDraft);
  }
  return <View style={{ gap: layout.sectionGap }}>
    <SettingsGroup id="memory" title={tr("settings.section.memory")} notice={sectionNotice("memory")}
      onDismissNotice={() => setSectionNotice("memory", "")}>
      <Anchor id="memory-enabled">
        <SettingsRow first label={tr("settings.memory.enabled")} description={tr("settings.memory.enabledDesc")}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
            <FieldStatus saving={memoryActionBusy() === "enabled"} saved={fieldJustSaved("memory-enabled")} />
            <ToggleSwitch value={memoryEnabledValue() === true} testID="memory-enabled"
              accessibilityLabel={tr("settings.memory.enabled")}
              disabled={memoryEnabledValue() === undefined || memorySettingsBusy()}
              onChange={value => void setMemoryEnabled(value)} />
          </View>
        </SettingsRow>
      </Anchor>
      <If when={!memoryConfigLoaded()}>
        <SettingsRow label={tr("settings.loading")}><Spinner size={13} color={palette().accent} /></SettingsRow>
      </If>
      <If when={memoryConfigLoaded() && memoryEnabledValue() === undefined}>
        <SettingsRow label={tr("settings.memory.configUnavailable")}>
          <Button size="sm" variant="outline" label={tr("common.retry")} onPress={() => void loadSettingsValues()} />
        </SettingsRow>
      </If>
      <Each of={memoryBasicFields} key={field => field.id}>
        {field => <FieldRow spec={field()} disabled={disabled()} />}
      </Each>
      <SettingsRow label={tr("settings.memory.actions")} description={tr("settings.memory.actionsDesc")}>
        <View ref={menuAnchor.set}>
          <Button label={tr("common.manage")} variant="outline" size="sm" trailingIcon="chevron-down"
            accessibilityLabel="memory-manage" loading={memoryActionBusy() !== null && memoryActionBusy() !== "enabled"}
            disabled={actionsDisabled()} onPress={() => menuOpen.set(!menuOpen())} />
        </View>
        <DropdownMenu open={menuOpen()} anchor={menuAnchor()} align="end" onClose={() => menuOpen.set(false)} items={[
          { id: "memory-open-folder",
            label: !isDeviceOnThisMachine() ? tr("settings.memory.browseFolder") : tr("settings.memory.openFolder"),
            icon: "folder-open",
            accessibilityLabel: "memory-open-folder", onSelect: () => void openMemoryFolder() },
          { id: "memory-reset-settings", label: tr("settings.memory.resetSettings"), icon: "undo",
            accessibilityLabel: "memory-reset-settings", onSelect: () => confirm.set("settings") },
          { id: "memory-reset", label: tr("settings.memory.reset"), icon: "trash", danger: true,
            separator: true, accessibilityLabel: "memory-reset", onSelect: () => confirm.set("memories") },
        ]} />
      </SettingsRow>
    </SettingsGroup>
    <SettingsGroup id="memory-models" title={tr("settings.memory.models")}>
      <Each of={memoryModelFields} key={field => field.id}>
        {(field, index) => <FieldRow spec={field()} first={index() === 0} disabled={disabled()} />}
      </Each>
    </SettingsGroup>
    <Anchor id="memory-processing">
      <SmoothDisclosure open={advanced} style={{ minWidth: 0 }} contentGap={space.md} content={() => (
        <SettingsSection title="" flush notice={sectionNotice("memory-processing")}
          onDismissNotice={() => setSectionNotice("memory-processing", "")}>
          <Each of={memoryAdvancedFields} key={field => field.id}>
            {(field, index) => <FieldRow spec={field()} first={index() === 0} disabled={disabled()} />}
          </Each>
        </SettingsSection>
      )}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Text role="header" style={{ ...textStyle("sectionTitle"), flex: 1, minWidth: 0 }}>
            {tr("settings.memory.advanced")}
          </Text>
          <IconButton size="sm" icon={advanced() ? "chevron-down" : "chevron-right"}
            tooltip={advancedLabel()} accessibilityLabel={advancedLabel()}
            testID="memory-advanced-toggle" expanded={advanced()} onPress={toggleAdvanced} />
        </View>
      </SmoothDisclosure>
    </Anchor>
    <ModalDialog open={confirm() !== null} size="sm" title={resetLabel()}
      subtitle={tr(isResetSettings() ? "settings.memory.resetSettingsConfirm" : "settings.memory.resetConfirm")}
      onClose={() => confirm.set(null)} footer={<>
        <Button label={tr("common.cancel")} variant="ghost" onPress={() => confirm.set(null)} />
        <Button label={resetLabel()} variant={isResetSettings() ? "primary" : "danger"}
          accessibilityLabel={isResetSettings() ? "memory-reset-settings-confirm" : "memory-reset-confirm"}
          disabled={actionsDisabled()} onPress={() => void confirmReset()} />
      </>} />
  </View>;
}

function ExecutionSettingsPage() {
  effect(() => { if (executionModelPoolsSupported()) untracked(ensurePools); });
  const unavailable = (spec: FieldSpec) => spec.kind === "model-target" ? !modelTargetForField(spec)
    : Boolean(spec.capability && !supportsExecutionCapability(spec.capability)) || typeof fieldDisplay(spec) !== "boolean";
  const subagentFieldUnavailable = (spec: FieldSpec) =>
    spec.kind === "model-target" || spec.capability ? unavailable(spec) : false;
  return <If when={settingsValuesCurrent()} else={<Text style={textStyle("caption")}>{tr("settings.loading")}</Text>}>
    <View style={{ gap: layout.sectionGap }}>
      <FieldSection sectionId="ai-execution" />
      <FieldSection sectionId="tool-presentation" />
      <FieldSection sectionId="tool-execution" />
      <FieldSection sectionId="subagent-execution" unavailable={subagentFieldUnavailable}
        extra={<Button size="sm" variant="outline" leadingIcon="settings" label={tr("settings.execution.manageSubagents")}
          accessibilityLabel="execution-manage-subagents" onPress={() => openLibrary("agents")} />} />
      <FieldSection sectionId="tool-json-repair" unavailable={unavailable} />
      <Anchor id="quick-actions"><QuickActionsSection /></Anchor>
      <FieldSection sectionId="agent-hooks" />
    </View>
  </If>;
}

/** States why a section is missing, instead of leaving a page silently empty. */
/** How much an unsupported row fades (visual spec §3 Settings row). */
const UNSUPPORTED_OPACITY = 0.4;

/** The device Settings' Device scope reads (the scope chip's device). */
function scopeDeviceName(): string {
  const id = deviceContext();
  return id ? (fleetDeviceById(id)?.name ?? "") : "";
}

/** "Not available on {device}" for the device the scope chip names. */
function unsupportedOnDevice(): string {
  const name = scopeDeviceName();
  return name ? tr("settings.unsupported", { device: name }) : tr("settings.unsupportedHere");
}

/**
 * A row the device cannot offer: the title at 40 % with the reason under it;
 * an action that still applies (open another page) stays at full strength.
 */
function UnsupportedNote(props: { title: string; message: string; children?: JSX.Element }) {
  return (
    <SettingsGroup id={`unsupported-${props.title}`} title={props.title} hideTitle={true}>
      <View style={{ opacity: UNSUPPORTED_OPACITY }} accessibilityLabel="settings-unsupported-row">
        <SettingsRow label={props.title} description={props.message} first={true} />
      </View>
      <If when={Boolean(props.children)}>
        <View
          style={{
            flexDirection: "row",
            justifyContent: "flex-end",
            paddingHorizontal: SETTINGS_ROW_INSET,
            paddingBottom: space.md,
          }}
        >
          {props.children}
        </View>
      </If>
    </SettingsGroup>
  );
}

// ── Account › OpenBitFun (the cloud agent's switch, model, usage and data) ──

interface SuperagentStatusView {
  enabled: boolean;
  model?: string;
  usage?: string;
}

const obfStatus = signal<SuperagentStatusView | null>(null);
const obfState = signal<"loading" | "ready" | "unsupported" | "failed">("loading");
const obfNote = signal("");
const obfWriteError = signal("");
const obfBusy = signal(false);
const obfDeleteOpen = signal(false);

/** The cloud agent's device on a fleet connection (the navigator lists it). */
function cloudTarget(): string {
  return fleetDevices().find(device => device.hostKind === "cloud")?.deviceId ?? "cloud";
}

function readSuperagentStatus(raw: unknown): SuperagentStatusView {
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const text = (value: unknown): string | undefined =>
    typeof value === "string" && value.trim() ? value : undefined;
  return {
    enabled: record.enabled === true,
    model: text(record.model) ?? text(record.modelName),
    usage: text(record.usageThisMonth) ?? text(record.usageLabel),
  };
}

async function superagentCall(command: string, request: Record<string, unknown>): Promise<unknown> {
  return invokeCommand<unknown>(command, request, { target: cloudTarget() });
}

function failSuperagent(error: unknown, command: string, writeOnly = false): void {
  if (isCommandUnavailable(error, command)) {
    obfState.set("unsupported");
    obfNote.set("");
    obfWriteError.set("");
    return;
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (writeOnly && obfState() === "ready" && obfStatus() !== null) {
    obfWriteError.set(message);
    return;
  }
  obfState.set("failed");
  obfNote.set(message);
}

async function loadSuperagentStatus(): Promise<void> {
  if (obfStatus() === null) obfState.set("loading");
  try {
    obfStatus.set(readSuperagentStatus(await superagentCall("superagent_status", {})));
    obfState.set("ready");
    obfNote.set("");
    obfWriteError.set("");
  } catch (error) {
    failSuperagent(error, "superagent_status");
  }
}

async function setSuperagentEnabled(next: boolean): Promise<void> {
  const command = next ? "superagent_enable" : "superagent_disable";
  obfBusy.set(true);
  obfWriteError.set("");
  try {
    const answer = (await superagentCall(command, {})) as Record<string, unknown> | null;
    const current = obfStatus();
    // The node answers the state it stored; the switch shows that, not the press.
    const enabled = typeof answer?.enabled === "boolean" ? answer.enabled : next;
    if (current) obfStatus.set({ ...current, enabled });
    await loadSuperagentStatus();
  } catch (error) {
    failSuperagent(error, command, true);
  } finally {
    obfBusy.set(false);
  }
}

async function deleteSuperagentData(): Promise<void> {
  obfBusy.set(true);
  obfWriteError.set("");
  try {
    await superagentCall("superagent_delete_data", { cancelJobs: true });
    obfDeleteOpen.set(false);
    await loadSuperagentStatus();
  } catch (error) {
    obfDeleteOpen.set(false);
    failSuperagent(error, "superagent_delete_data", true);
  } finally {
    obfBusy.set(false);
  }
}

// ── Account › Profile: account settings sync (the backend reports the state) ──

/**
 * The one sync state worth a line: one the user can act on or that means sync
 * is not working. Healthy states (synced, syncing, waiting for another device,
 * off by the switch) say nothing; the switch already shows on or off.
 */
function accountSyncProblemText(): string {
  const status = accountSync();
  if (status?.enabled === false) return "";
  switch (status?.phase) {
    case "synced":
    case "syncing":
    case "offline":
    case "off":
      return "";
    case "signed_out":
      return tr("settings.sync.state.signedOut");
    default:
      return tr("settings.sync.state.unavailable");
  }
}

function AccountSyncSection() {
  void loadAccountSync();
  const writeErrorText = (): string => {
    const raw = accountSyncWriteError();
    if (!raw) return "";
    return raw === "save_failed" ? tr("settings.sync.saveFailed") : localizeHostError(raw);
  };
  return (
    <View style={{ gap: space.sm }} accessibilityLabel="settings-account-sync">
      <If when={accountSyncLoad() === "idle" || accountSyncLoad() === "loading"}>
        <View
          accessibilityLabel="account-sync-loading"
          style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.xs }}
        >
          <Spinner size={12} color={palette().textMuted} />
          <Text style={textStyle("caption")}>{tr("settings.sync.loading")}</Text>
        </View>
      </If>
      <If when={accountSyncLoad() === "unsupported"}>
        <UnsupportedNote title={tr("settings.sync.title")} message={tr("settings.sync.hostUnsupported")} />
      </If>
      <If when={accountSyncLoad() === "failed"}>
        <FloatingNotice
          tone="danger"
          accessibilityLabel="account-sync-load-failed"
          message={localizeHostError(accountSyncNote(), "account")}
          actionLabel={tr("common.retry")}
          onAction={() => void loadAccountSync()}
        />
      </If>
      <If when={accountSyncLoad() === "ready" && accountSync() !== null}>
        <If when={writeErrorText()}>
          {message => (
            <FloatingNotice
              tone="danger"
              accessibilityLabel="account-sync-write-failed"
              message={message()}
              onDismiss={() => clearAccountSyncWriteError()}
            />
          )}
        </If>
        <SettingsGroup id="account-sync" title={tr("settings.sync.title")} hideTitle={true}>
          <SettingsRow label={tr("settings.sync.title")} description={tr("settings.sync.body")} first={true}>
            <ToggleSwitch
              value={accountSync()?.enabled !== false}
              disabled={accountSyncBusy()}
              accessibilityLabel="account-sync-toggle"
              onChange={next => void setAccountSyncEnabled(next)}
            />
          </SettingsRow>
        </SettingsGroup>
        <If when={accountSyncProblemText()}>
          {message => (
            <Text
              accessibilityLabel="account-sync-state"
              style={{ ...textStyle("caption"), paddingHorizontal: space.xs, maxWidth: 600 }}
            >
              {message()}
            </Text>
          )}
        </If>
      </If>
    </View>
  );
}

function OpenBitFunSection() {
  void loadSuperagentStatus();
  return (
    <View style={{ gap: layout.sectionGap }} accessibilityLabel="settings-openbitfun">
      <If when={obfState() === "loading"}>
        <Text style={textStyle("caption", { color: palette().textMuted })}>{tr("settings.loading")}</Text>
      </If>
      <If when={obfState() === "unsupported"}>
        <UnsupportedNote title={tr("obf.toggle")} message={tr("obf.unsupported")} />
      </If>
      <If when={obfState() === "failed"}>
        <FloatingNotice
          tone="danger"
          accessibilityLabel="obf-load-failed"
          message={localizeHostError(obfNote())}
          actionLabel={tr("common.retry")}
          onAction={() => void loadSuperagentStatus()}
        />
      </If>
      <If when={obfState() === "ready" && obfStatus() !== null}>
        <View style={{ gap: layout.sectionGap }}>
          <If when={obfWriteError()}>
            {err => (
              <FloatingNotice
                tone="danger"
                accessibilityLabel="obf-write-failed"
                message={localizeHostError(err())}
                onDismiss={() => obfWriteError.set("")}
              />
            )}
          </If>
          <SettingsGroup id="openbitfun" title={tr("obf.toggle")} hideTitle={true}>
            <SettingsRow label={tr("obf.toggle")} description={tr("obf.toggleBody")} first={true}>
              <ToggleSwitch
                value={obfStatus()?.enabled === true}
                disabled={obfBusy()}
                accessibilityLabel="obf-toggle"
                onChange={next => void setSuperagentEnabled(next)}
              />
            </SettingsRow>
            <If when={obfStatus()?.model ?? ""}>
              {model => (
                <SettingsRow label={tr("obf.model")}>
                  <RowValue text={model()} />
                </SettingsRow>
              )}
            </If>
            <If when={obfStatus()?.usage ?? ""}>
              {usage => (
                <SettingsRow label={tr("obf.usage")}>
                  <RowValue text={usage()} />
                </SettingsRow>
              )}
            </If>
          </SettingsGroup>
          <SettingsGroup id="openbitfun-data" title={tr("obf.deleteData")} hideTitle={true}>
            <SettingsRow label={tr("obf.deleteData")} description={tr("obf.deleteBody")} first={true}>
              <InlineDeleteConfirm
                confirming={obfDeleteOpen()}
                onConfirmingChange={next => obfDeleteOpen.set(next)}
                label={tr("common.delete")}
                variant="secondary"
                size="sm"
                loading={obfBusy()}
                disabled={obfBusy()}
                accessibilityLabel="obf-delete-data"
                confirmAccessibilityLabel="obf-delete-confirm"
                cancelAccessibilityLabel="obf-delete-cancel"
                onConfirm={() => void deleteSuperagentData()}
              />
            </SettingsRow>
          </SettingsGroup>
        </View>
      </If>
    </View>
  );
}

// ── Device › Activity & usage › Session insights ──

/** The report's HTML file lives on the device that wrote it; only that device's file manager can show it. */
function insightsOnThisDevice(): boolean {
  if (!fleetActive()) return true;
  const id = entryDeviceId();
  return !id || fleetDeviceById(id)?.isClientDevice === true;
}

function InsightsStatusLine() {
  return (
    <>
      <If when={insightsGenerating()}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Spinner size={12} color={palette().accent} />
          <Text style={{ ...textStyle("caption", { color: palette().textSecondary }), flex: 1, minWidth: 0 }}>
            {insightsProgress() || tr("settings.insights.generating")}
          </Text>
        </View>
      </If>
      <If when={!insightsGenerating() && insightsNotice() ? insightsNotice() : ""}>
        {notice => <FloatingNotice tone="info" message={notice()} />}
      </If>
      <If when={insightsError()}>
        {error => (
          <Text accessibilityLabel="activity-insights-error" style={textStyle("caption", { color: stateColor("failed") })}>
            {localizeHostError(error())}
          </Text>
        )}
      </If>
      <If when={!insightsGenerating() && !insightsError() && !insightsNotice() && insightsMetas().length === 0}>
        <Text style={textStyle("caption", { color: palette().textMuted })}>
          {insightsLoading() ? tr("settings.insights.loading") : tr("settings.insights.empty")}
        </Text>
      </If>
    </>
  );
}

function InsightsReportRow(props: { index: number; path: string; title: string; detail: string }) {
  return (
    <View
      role="button"
      accessibilityLabel={`activity-insight-report-${props.index}`}
      disabled={insightsGenerating()}
      accessibilityState={{ disabled: insightsGenerating() }}
      onPress={() => void openInsightsReport(props.path, true)}
      style={{
        position: "relative",
        minHeight: SETTINGS_ROW_MIN,
        paddingHorizontal: SETTINGS_ROW_INSET,
        paddingVertical: space.sm,
        ...configInlineRowStyle,
        gap: space.md,
        cursor: "pointer",
        userSelect: "none",
        backgroundColor: selectedInsightsPath() === props.path ? palette().panelHover : undefined,
        ...paintTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={{ backgroundColor: palette().panelHover }}
      activeStyle={tactileActiveStyle(0.985)}
      focusVisibleStyle={focusRingStyle()}
    >
      <RowSeparator edge="top" />
      <View style={{ flex: 1, minWidth: 0, gap: space.hair }}>
        <Text style={{ ...textStyle("body"), numberOfLines: 1, textOverflow: "ellipsis" }}>{props.title}</Text>
        <If when={props.detail}>
          {detail => (
            <Text style={{ ...textStyle("caption", { color: palette().textMuted }), numberOfLines: 1, textOverflow: "ellipsis" }}>
              {detail()}
            </Text>
          )}
        </If>
      </View>
      <Text style={textStyle("label", { color: palette().textSecondary })}>{tr("settings.insights.read")}</Text>
      <Icon name="chevron-right" size={12} color={palette().textMuted} />
    </View>
  );
}

function InsightsSection() {
  void loadLatestInsights();
  const compact = ConfigFormCompactContext();
  const options = signal<SelectDropdownOption[]>([]);
  const loadingModels = signal(true);
  const modelError = signal("");
  const hostName = () => fleetDeviceById(entryDeviceId() ?? "")?.name;
  let read = 0;
  cleanup(() => { read++; });
  // Insights are generated on the entry device. A model of another workspace
  // must never be presented as a model that can read these conversations.
  const readModels = async () => {
    const ticket = ++read;
    const host = entryDeviceId() ?? "";
    loadingModels.set(true);
    modelError.set("");
    try {
      const { options: models, primary } = await readChatCatalogForDevice(host);
      if (ticket !== read) return;
      const choices = modelPickerCatalog(models, null).flatMap(group => group.rows.map(row => ({
        value: row.ref, label: row.detail ? `${row.label} · ${row.detail}` : row.label,
        accessibilityLabel: `activity-insights-model-${row.ref}`,
      })));
      options.set(choices);
      if (!choices.some(row => row.value === insightsModel())) insightsModel.set(primary ?? "");
    } catch (error) {
      if (ticket !== read) return;
      options.set([]);
      modelError.set(errorMessageOf(error));
    } finally {
      if (ticket === read) loadingModels.set(false);
    }
  };
  effect(() => {
    entryDeviceId();
    backendConnection();
    untracked(() => void readModels());
  });
  return (
    <SettingsSection
      title={tr("settings.insights.title")}
      subtitle={hostName() ? tr("settings.insights.bodyOnDevice", { device: hostName()! }) : tr("settings.insights.body")}
      flush
      extra={
        <IconButton icon="refresh" size="sm" disabled={insightsLoading() || insightsGenerating()}
          tooltip={tr("settings.insights.reload")} accessibilityLabel="activity-reload-insights"
          onPress={() => void loadLatestInsights()} />
      }
    >
      <View accessibilityLabel="activity-insights" style={{ minWidth: 0 }}>
        <View style={{ gap: space.md, paddingHorizontal: SETTINGS_ROW_INSET, paddingVertical: space.md }}>
          <View style={{ display: "grid", gap: space.md,
            gridTemplateColumns: compact() ? "minmax(0, 1fr)" : "repeat(2, minmax(0, 1fr))" }}>
            <View style={{ gap: space.xs, minWidth: 0 }}>
              <Text style={textStyle("label")}>{tr("settings.insights.period")}</Text>
              <SelectDropdown size="sm" fullWidth
                options={INSIGHTS_DAY_OPTIONS.map(days => ({
                  value: String(days), label: tr("settings.insights.days", { count: formatCount(days) }),
                  accessibilityLabel: `activity-insights-days-${days}`,
                }))}
                value={String(insightsDays())} disabled={insightsGenerating()}
                accessibilityLabel="activity-insights-days" onChange={value => insightsDays.set(Number(value))} />
            </View>
            <View style={{ gap: space.xs, minWidth: 0 }}>
              <Text style={textStyle("label")}>{tr("settings.insights.model")}</Text>
              <If when={loadingModels() || options().length > 0} else={
                <If when={modelError()} else={
                  <Button size="sm" variant="outline" leadingIcon="plus" label={tr("settings.models.addModel")}
                    onPress={() => openDeviceSettings("models", entryDeviceId() ?? undefined)} />
                }>
                  <Button size="sm" variant="outline" label={tr("common.retry")} onPress={() => void readModels()} />
                </If>
              }>
                <SettingsModelSelect options={options()} value={insightsModel() || null}
                  disabled={insightsGenerating() || loadingModels()} accessibilityLabel="activity-insights-model"
                  onChange={value => insightsModel.set(value)} />
              </If>
            </View>
          </View>
          <If when={modelError()}>{message => <Text style={textStyle("caption")}>{localizeHostError(message())}</Text>}</If>
          <View style={{ ...configInlineRowStyle, gap: space.sm, flexWrap: "wrap" }}>
            <View style={{ flex: 1, minWidth: 0, gap: space.xs }}><InsightsStatusLine /></View>
            <If when={insightsGenerating()} else={
              <Button label={tr("settings.insights.generate")} variant="primary" size="sm"
                accessibilityLabel="activity-generate-insights"
                disabled={insightsLoading() || loadingModels() || !insightsModel() || !options().length} onPress={() => void generateInsightsReport()} />
            }>
              <Button label={tr("common.cancel")} variant="secondary" size="sm" loading={insightsCancelling()}
                accessibilityLabel="activity-cancel-insights" onPress={() => void cancelInsights()} />
            </If>
          </View>
        </View>
        <Each of={insightsMetas().slice(0, 4)} key={item => item.path}>
          {(item, index) => (
            <InsightsReportRow
              index={index()}
              path={item().path}
              title={item().title}
              detail={[
                item().dateRangeLabel,
                item().totalSessions > 0
                  ? formatPlural(item().totalSessions, "format.sessionOne", "format.sessionOther")
                  : "",
                item().generatedAtText,
              ]
                .filter(Boolean)
                .join(" · ")}
            />
          )}
        </Each>
      </View>
    </SettingsSection>
  );
}

/** The report reader: the report's Markdown, generate again, and its HTML file on the device that wrote it. */
function InsightsReader() {
  return (
    <If when={insightsModalOpen() ? activeInsightsReport() : null}>
      {report => (
        <ModalDialog
          open={true}
          size="lg"
          title={report().title}
          subtitle={report().subtitle || undefined}
          accessibilityLabel="insights-reader-modal"
          onClose={closeInsightsModal}
          footer={
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", gap: space.sm, flex: 1 }}>
              <Button
                label={tr("settings.insights.regenerate")}
                variant="secondary"
                size="sm"
                disabled={insightsGenerating()}
                accessibilityLabel="insights-regenerate"
                onPress={() => void generateInsightsReport()}
              />
              <If when={report().htmlPath}>
                <Button
                  label={tr("settings.insights.showHtml")}
                  variant="secondary"
                  size="sm"
                  disabled={!insightsOnThisDevice()}
                  tooltip={insightsOnThisDevice() ? undefined : tr("settings.insights.htmlElsewhere")}
                  accessibilityLabel="insights-show-html"
                  onPress={() => void revealInsightsHtml(report().htmlPath)}
                />
              </If>
              <Button label={tr("common.close")} variant="primary" size="sm" onPress={closeInsightsModal} />
            </View>
          }
        >
          <View style={{ width: "100%", maxWidth: layout.conversationWidth, alignSelf: "center" }}>
            <TextView
              markdown={report().markdown}
              selectable={true}
              links="open"
              options={STATIC_MARKDOWN_OPTIONS}
              codeBlockActions={createMarkdownCodeActions()}
              styles={createMarkdownStyles({ baseFontSize: 14 })}
            />
          </View>
        </ModalDialog>
      )}
    </If>
  );
}

/** Reports are controller-local. Never show the entry device's conversations under a peer's name. */
function DeviceInsights() {
  const entry = () => fleetDeviceById(entryDeviceId() ?? "");
  const onEntry = () => !fleetActive() || !deviceContext() || deviceContext() === entryDeviceId();
  return <If when={onEntry()} else={
    <SettingsGroup id="insights-availability" title={tr("settings.insights.title")}>
      <SettingsRow first label={unsupportedOnDevice()} description={tr("settings.insights.entryOnly")}>
        <If when={entry()}>
          {device => <Button size="sm" variant="outline" accessibilityLabel="insights-switch-device"
            label={tr("settings.insights.switchDevice", { device: device().name })}
            onPress={() => openDeviceSettings("usage", device().deviceId, "insights")} />}
        </If>
      </SettingsRow>
    </SettingsGroup>
  }>
    <InsightsSection />
    <InsightsReader />
  </If>;
}

function UsagePage() {
  const tab = () => activeSettingsAnchor() === "insights" ? "insights" : "usage";
  // Search and the legacy Activity link should land at the tabs, with the selected view visible.
  return <View style={{ minWidth: 0, gap: layout.sectionGap }}>
    <View style={{ ...configInlineRowStyle, flexWrap: "wrap", gap: space.sm }} ref={node => {
      registerSectionAnchor("activity", node);
      registerSectionAnchor("insights", node);
    }}>
      <SegmentedTabs size={settingsCompact() ? "sm" : "md"} style={{ backgroundColor: palette().surfaceSubtle }}
        accessibilityLabel={tr("settings.page.usage")} value={tab()}
        onChange={value => activeSettingsAnchor.set(value === "usage" ? null : value)}
        options={[
          { value: "usage", label: tr("settings.usage.statistics"), testID: "usage-tab-statistics" },
          { value: "insights", label: tr("settings.usage.insights"), testID: "usage-tab-insights" },
        ]} />
      <If when={tab() === "usage"}><UsagePeriodControls /></If>
    </View>
    <If when={tab() === "usage"}><UsageSection /></If>
    <If when={tab() === "insights"}><DeviceInsights /></If>
  </View>;
}

// ── Device › Archived sessions ──

const archivedRestoring = signal<string | null>(null);
const archivedDeleteAllOpen = signal(false);
const archivedDeletingAll = signal(false);
const archivedSessionsFromHost = signal<SessionSummary[]>([]);
const archivedSessionsLoading = signal(false);
const archivedSessionsError = signal("");
let archivedLoadTicket = 0;

function normalizeArchivedSession(raw: unknown): SessionSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const sessionId = String(record.sessionId ?? record.session_id ?? "").trim();
  if (!sessionId) return null;
  const sessionName = String(record.sessionName ?? record.session_name ?? record.title ?? "");
  const workspaceId =
    typeof record.workspaceId === "string"
      ? record.workspaceId
      : typeof record.workspace_id === "string"
        ? record.workspace_id
        : undefined;
  return {
    sessionId,
    sessionName,
    workspaceId,
    status: "archived",
    persistedStatus: "archived",
    lastUpdated:
      typeof record.lastActiveAt === "number"
        ? record.lastActiveAt
        : typeof record.lastUpdated === "number"
          ? record.lastUpdated
          : undefined,
    messageCount:
      typeof record.turnCount === "number"
        ? record.turnCount
        : typeof record.messageCount === "number"
          ? record.messageCount
          : undefined,
  };
}

function archivedTargetOptions(): { target: string } | undefined {
  const ctx = deviceContext();
  return fleetActive() && ctx ? { target: ctx } : undefined;
}

async function loadArchivedSessions(): Promise<void> {
  const ticket = ++archivedLoadTicket;
  const workspace = activeWorkspace();
  if (!workspace) {
    archivedSessionsFromHost.set([]);
    archivedSessionsError.set("");
    archivedSessionsLoading.set(false);
    return;
  }
  archivedSessionsLoading.set(true);
  archivedSessionsError.set("");
  try {
    const remote = isRemoteWorkspace(workspace);
    const raw = await invokeCommand<unknown[]>(
      "list_archived_sessions",
      {
        workspace_id: workspace.id,
        workspace_path: workspace.rootPath,
        ...(remote && workspace.connectionId ? { remote_connection_id: workspace.connectionId } : {}),
        ...(remote && workspace.sshHost ? { remote_ssh_host: workspace.sshHost } : {}),
      },
      archivedTargetOptions(),
    );
    if (ticket !== archivedLoadTicket) return;
    const list = (Array.isArray(raw) ? raw : [])
      .map(normalizeArchivedSession)
      .filter((item): item is SessionSummary => item !== null);
    archivedSessionsFromHost.set(list);
  } catch (error) {
    if (ticket !== archivedLoadTicket) return;
    archivedSessionsFromHost.set([]);
    archivedSessionsError.set(localizeHostError(errorMessageOf(error)));
  } finally {
    if (ticket === archivedLoadTicket) {
      archivedSessionsLoading.set(false);
    }
  }
}

async function restoreArchivedSession(row: SessionSummary): Promise<void> {
  const workspace = activeWorkspace();
  if (!workspace || archivedRestoring() === row.sessionId) return;
  const route = archivedTargetOptions();
  archivedRestoring.set(row.sessionId);
  try {
    await unarchiveSession(row.sessionId, row.workspaceId || workspace.id, route);
    if (activeWorkspace()?.id === workspace.id && archivedTargetOptions()?.target === route?.target) {
      archivedSessionsFromHost.update(list => list.filter(item => item.sessionId !== row.sessionId));
    }
    if (fleetActive()) {
      void refreshFleetNavigator();
    } else {
      await loadSessions();
    }
  } catch (error) {
    pushToast(localizeHostError(errorMessageOf(error)), "error");
  } finally {
    if (archivedRestoring() === row.sessionId) {
      archivedRestoring.set(null);
    }
  }
}

/** `delete_all_archived_sessions` for the open workspace; the catalogue is read again after. */
async function deleteAllArchived(): Promise<void> {
  const workspace = activeWorkspace();
  if (!workspace || archivedDeletingAll()) return;
  archivedDeletingAll.set(true);
  try {
    const remote = isRemoteWorkspace(workspace);
    const deleted = await invokeCommand<number>(
      "delete_all_archived_sessions",
      {
        workspace_id: workspace.id,
        workspace_path: workspace.rootPath,
        ...(remote && workspace.connectionId ? { remote_connection_id: workspace.connectionId } : {}),
        ...(remote && workspace.sshHost ? { remote_ssh_host: workspace.sshHost } : {}),
      },
      archivedTargetOptions(),
    );
    archivedDeleteAllOpen.set(false);
    pushToast(tr("settings.archived.deletedAll", { count: typeof deleted === "number" ? deleted : 0 }), "success");
    archivedSessionsFromHost.set([]);
    await loadArchivedSessions();
    await loadSessions();
  } catch (error) {
    pushToast(localizeHostError(errorMessageOf(error)), "error");
  } finally {
    archivedDeletingAll.set(false);
  }
}

/**
 * Snapshot storage commands run locally on this desktop or over fleet on any
 * Desktop host that advertises `snapshot_storage_v1` (never leaking controller
 * storage onto an older peer or CLI host).
 */
function snapshotStorageAvailable(): boolean {
  if (windowShellId() === "nsh-desktop" && !isRemotePeerContext()
    && (!fleetActive() || !deviceContext() || deviceContext() === entryDeviceId())) {
    return true;
  }
  if (!fleetActive()) return false;
  const target = deviceContext() || entryDeviceId() || "";
  if (!target) return false;
  return fleetDeviceById(target)?.hostCapabilities?.includes("snapshot_storage_v1") === true;
}

function SnapshotStorageSection() {
  const period = signal<SnapshotPeriod>("thirtyDays");
  const workspace = signal("");
  const data = signal<SnapshotStorageOverview | null>(null);
  const scanning = signal(false);
  const cleaning = signal(false);
  const confirming = signal(false);
  const error = signal("");
  const outcome = signal<{ message: string; warning: boolean } | null>(null);
  const compact = ConfigFormCompactContext();
  let mounted = true;
  let scanTicket = 0;
  cleanup(() => { mounted = false; scanTicket += 1; });

  const storageRoute = () => {
    const target = deviceContext();
    return fleetActive() && target ? { target } : undefined;
  };
  const busy = () => scanning() || cleaning() || confirming();
  const included = (id: string) => !workspace() || id === workspace();
  const rows = computed(() => (data()?.workspaces ?? []).filter(row => included(row.workspaceId)));
  const estimate = computed(() => rows().reduce((sum, row) => sum + row.estimatedBytes, 0));
  const count = computed(() => rows().reduce((sum, row) => sum + row.candidates.length, 0));
  const excluded = computed(() => rows().reduce((sum, row) => sum + row.skippedSessions, 0));
  const preview = () => tr("storage.preview", {
    sessions: formatCount(count()),
    size: formatBytes(estimate()),
  });
  const describeError = (cause: unknown, command: string) => isCommandUnavailable(cause, command)
    ? tr("storage.hostUnsupported") : localizeHostError(errorMessageOf(cause));

  async function scan() {
    if (!mounted || !snapshotStorageAvailable()) return;
    const ticket = ++scanTicket;
    const route = storageRoute();
    scanning.set(true);
    error.set("");
    try {
      const result = await inspectSnapshotStorage(period(), route);
      if (!mounted || ticket !== scanTicket) return;
      data.set(result);
      if (!result.workspaces.some(row => row.workspaceId === workspace())) workspace.set("");
    } catch (cause) {
      if (mounted && ticket === scanTicket) {
        data.set(null);
        error.set(describeError(cause, "inspect_snapshot_storage"));
      }
    } finally {
      if (mounted && ticket === scanTicket) scanning.set(false);
    }
  }
  effect(() => {
    const _device = deviceContext();
    void _device;
    untracked(() => {
      workspace.set("");
      data.set(null);
      error.set("");
      outcome.set(null);
      cleaning.set(false);
      confirming.set(false);
      void scan();
    });
  });

  async function clean() {
    if (!confirming() || cleaning() || scanning() || !snapshotStorageAvailable()) return;
    const selected = rows().filter(row => row.candidates.length);
    const reviewedPeriod = period();
    const route = storageRoute();
    const ticket = scanTicket;
    cleaning.set(true);
    confirming.set(false);
    outcome.set(null);
    let removed = 0;
    let skipped = 0;
    let freed = 0;
    const errors: string[] = [];
    for (const row of selected) {
      try {
        const result = await cleanSnapshotStorage(row.workspaceId, reviewedPeriod, row.candidates, route);
        removed += result.removedSessions;
        skipped += result.skippedSessions;
        freed += result.freedBytes;
        errors.push(...result.errors);
      } catch (cause) {
        skipped += row.candidates.length;
        errors.push(row.name + " · " + describeError(cause, "clean_snapshot_storage"));
      }
    }
    if (!mounted || ticket !== scanTicket) return;
    const summary = tr("storage.result", { sessions: formatCount(removed), skipped: formatCount(skipped), size: formatBytes(freed) });
    outcome.set({ message: [summary, ...errors].join("\n"), warning: skipped > 0 || errors.length > 0 });
    // scan takes a new ticket and owns the busy state during the refresh.
    cleaning.set(false);
    await scan();
  }

  return (
    <View style={{ gap: space.xxl }}>
      <View style={{ gap: space.md }}>
        <View style={{ gap: space.xs }}>
          <ConfigSectionHeader title={tr("storage.snapshots")} extra={
            <IconButton icon="refresh" size="sm" tooltip={tr("storage.refresh")} disabled={busy()} loading={scanning()}
              accessibilityLabel="snapshot-storage-refresh" onPress={() => void scan()} />
          } />
          <Text style={textStyle("label", { color: palette().textSecondary })}>{tr("storage.device")}</Text>
        </View>
        <If when={scanning() && !data()}><Text style={textStyle("caption")}>{tr("storage.scanning")}</Text></If>
        <If when={error()}>{msg => <InlineBanner tone="danger" message={msg()} />}</If>
        <If when={data()}>{overview =>
          <SettingsGroup id="snapshot-cleanup" title={tr("storage.cleanup")} hideTitle>
            <View style={{ padding: compact() ? space.lg : space.xl, gap: space.lg }}>
              <View style={{ flexDirection: compact() ? "column" : "row", gap: space.lg,
                alignItems: compact() ? "stretch" : "center" }}>
                <View style={{ flex: compact() ? undefined : 1, minWidth: 0 }}>
                  <SnapshotMetrics total={overview().totalBytes} estimate={estimate()} scanning={scanning()} />
                </View>
                <View style={{ flexDirection: compact() ? "row" : "column", gap: space.xs, alignItems: "center",
                  justifyContent: "space-between", flexWrap: "wrap" }}>
                  <Button label={tr("storage.cleanup")} variant="primary" size="md" loading={cleaning()}
                    disabled={busy() || !count()} accessibilityLabel="snapshot-storage-clean" onPress={() => confirming.set(true)} />
                  <If when={!scanning() && count() > 0}>
                    <Text style={textStyle("caption")}>{tr("storage.sessionCount", { sessions: formatCount(count()) })}</Text>
                  </If>
                </View>
              </View>
              <View style={{ height: 1, backgroundColor: palette().borderSubtle }} />
              <View style={{ flexDirection: compact() ? "column" : "row", gap: space.lg }}>
                <View style={{ flex: compact() ? undefined : 1, minWidth: 0, gap: space.sm }}>
                  <Text style={textStyle("caption")}>{tr("storage.scope")}</Text>
                  <SelectDropdown value={workspace()} size="sm" fullWidth disabled={busy()} accessibilityLabel="snapshot-storage-workspace"
                    searchable={overview().workspaces.length > 8}
                    options={[{ value: "", label: tr("storage.allWorkspaces") }, ...overview().workspaces.map(row => ({
                      value: row.workspaceId, label: row.name, description: row.location, accessibilityLabel: "snapshot-scope-" + row.workspaceId,
                    }))]} onChange={value => { workspace.set(value); outcome.set(null); }} />
                </View>
                <View style={{ flex: compact() ? undefined : 1, minWidth: 0, gap: space.sm }}>
                  <Text style={textStyle("caption")}>{tr("storage.period")}</Text>
                  <SelectDropdown<SnapshotPeriod> value={period()} size="sm" fullWidth disabled={busy()} accessibilityLabel="snapshot-storage-period"
                    options={[
                      { value: "thirtyDays", label: tr("storage.thirtyDays") },
                      { value: "sevenDays", label: tr("storage.sevenDays") },
                      { value: "all", label: tr("storage.all") },
                    ]} onChange={value => {
                      if (value === period()) return;
                      period.set(value);
                      outcome.set(null);
                      void scan();
                    }} />
                </View>
              </View>
              <If when={scanning() || !count() || excluded() > 0}>
                <Text style={textStyle("caption")}>{scanning() ? tr("storage.scanning") : [
                  count() ? "" : tr("storage.noCandidates"),
                  excluded() ? tr("storage.skipped", { sessions: formatCount(excluded()) }) : "",
                ].filter(Boolean).join(" ")}</Text>
              </If>
            </View>
          </SettingsGroup>
        }</If>
      </View>
      <If when={data()}>{overview => <View style={{ gap: space.md }}>
        <If when={overview().scanErrors.length > 0}>
          <InlineBanner tone="warning" message={[tr("storage.incomplete"), ...overview().scanErrors].join("\n")} />
        </If>
        <If when={overview().workspaces.length || overview().unidentifiedBytes}>
          <Text role="header" style={{ ...textStyle("body"), fontWeight: uiFontWeight("600") }}>{tr("storage.breakdown")}</Text>
          <SettingsGroup id="snapshot-usage" title={tr("storage.breakdown")} hideTitle>
            <If when={!compact()}><SnapshotColumns /></If>
            <Each of={overview().workspaces} key={row => row.workspaceId}>{row =>
              <SnapshotWorkspaceRow row={row()} total={overview().totalBytes}
                scanning={scanning()} included={included(row().workspaceId)} />
            }</Each>
            <If when={overview().unidentifiedBytes > 0}>
              <UnidentifiedSnapshots bytes={overview().unidentifiedBytes} total={overview().totalBytes} />
            </If>
          </SettingsGroup>
        </If>
      </View>}</If>
      <If when={outcome()}>{result => <FloatingNotice tone={result().warning ? "warning" : "success"} message={result().message} />}</If>
      <ModalDialog open={confirming()} title={tr("storage.confirmTitle")} size="sm"
        subtitle={tr("storage.confirm", { preview: preview() })} onClose={() => confirming.set(false)}
        footer={<View style={{ flex: 1, flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
          <Button label={tr("common.cancel")} variant="secondary" onPress={() => confirming.set(false)} />
          <Button label={tr("storage.cleanup")} variant="danger" accessibilityLabel="snapshot-storage-confirm"
            onPress={() => void clean()} />
        </View>} />
    </View>
  );
}

function ArchivedSessionsSection() {
  effect(() => {
    const _device = deviceContext();
    const _wsId = activeWorkspace()?.id ?? "";
    const _wsPath = activeWorkspace()?.rootPath ?? "";
    const _total = sessionTotal();
    void _device;
    void _wsId;
    void _wsPath;
    void _total;
    untracked(() => {
      void loadArchivedSessions();
    });
  });
  const rows = () => archivedSessionsFromHost();
  return (
    <View accessibilityLabel="settings-archived">
      <SettingsGroup id="archived" title={tr("settings.page.archived")} extra={<>
        <IconButton icon="refresh" size="xs" tooltip={tr("common.refresh")}
          accessibilityLabel="settings-archived-refresh" disabled={archivedSessionsLoading()}
          onPress={() => void loadArchivedSessions()} />
        <If when={!archivedSessionsLoading() && rows().length > 1}>
          <InlineDeleteConfirm
            confirming={archivedDeleteAllOpen()}
            onConfirmingChange={next => archivedDeleteAllOpen.set(next)}
            label={tr("settings.archived.deleteAll")}
            variant="ghost"
            size="sm"
            loading={archivedDeletingAll()}
            accessibilityLabel="settings-archived-delete-all"
            confirmAccessibilityLabel="settings-archived-delete-all-confirm"
            onConfirm={() => void deleteAllArchived()}
          />
        </If>
      </>}>
        <If when={archivedSessionsLoading()} else={
          <If when={archivedSessionsError()} else={
            <If when={rows().length === 0}>
              <View accessibilityLabel="settings-archived-empty">
                <UiTheme.Provider value={componentAppearance()}>
                  <Empty description={tr("settings.archived.empty")} icon={<Icon name="inbox" size={26} color={palette().border} />}
                    style={{ minHeight: 118, justifyContent: "center" }} />
                </UiTheme.Provider>
              </View>
            </If>
          }>
            {error => <InlineBanner tone="danger" message={error()} />}
          </If>
        }>
          <View style={{ alignItems: "center", padding: space.xl }}><Spinner size={14} color={palette().accent} /></View>
        </If>
        <If when={!archivedSessionsLoading() && !archivedSessionsError()}>
          <Each of={rows()} key={row => row.sessionId}>
            {(row, index) => (
              <SettingsRow label={row().sessionName || row().sessionId} first={index() === 0}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                  <InlineDeleteConfirm
                    label={tr("session.delete")}
                    variant="ghost"
                    size="sm"
                    accessibilityLabel={`settings-archived-delete-${row().sessionId}`}
                    confirmAccessibilityLabel="session-delete-confirm"
                    cancelAccessibilityLabel="session-delete-cancel"
                    onConfirm={() =>
                      void deleteSessionTarget({
                        sessionId: row().sessionId,
                        deviceId: deviceContext(),
                        workspaceId: row().workspaceId || activeWorkspace()?.id || "",
                        title: row().sessionName || row().sessionId,
                        archived: true,
                      }).then(() => void loadArchivedSessions())
                    }
                  />
                  <Button
                    label={tr("settings.archived.restore")}
                    variant="secondary"
                    size="sm"
                    loading={archivedRestoring() === row().sessionId}
                    accessibilityLabel={`settings-archived-restore-${row().sessionId}`}
                    onPress={() => void restoreArchivedSession(row())}
                  />
                </View>
              </SettingsRow>
            )}
          </Each>
        </If>
      </SettingsGroup>
    </View>
  );
}

/** The switch that lets the host scan other applications, with its scope. */
function ExternalDiscoveryRow(props: { disabled: boolean }) {
  const discovery = () => externalSnapshot()?.discovery ?? null;
  const scope = () => tr(activeWorkspace() ? "settings.externalImports.workspaceScope" : "settings.externalImports.userScope");
  return (
    <SettingsRow label={tr("settings.externalImports.discovery")} description={discovery()?.canChange
      ? scope() : tr("settings.externalImports.discoveryReadOnly")} wrap={false}>
      <If when={externalDiscoverySaving()}>
        <Spinner size={13} color={palette().accent} />
      </If>
      <ToggleSwitch
        value={discovery()?.enabled ?? false}
        disabled={props.disabled || !discovery()?.canChange}
        accessibilityLabel="external-discovery-toggle"
        onChange={next => void setAutomaticDiscovery(next)}
      />
    </SettingsRow>
  );
}

function ExternalSourceControlNotice() {
  const messages = { changed: "settings.externalImports.sourceControls.changed", saveFailed: "settings.externalImports.sourceControls.saveFailed",
    revealFailed: "settings.externalImports.sourceControls.revealFailed" } as const;
  return <If when={externalSourceControlError()}>{error => <FloatingNotice tone={error().key === "changed" ? "warning" : "danger"}
    message={[tr(messages[error().key]),
      error().key === "changed" || !error().detail ? "" : localizeHostError(error().detail)].filter(Boolean).join(" ")}
    onDismiss={() => externalSourceControlError.set(null)} />}</If>;
}

/** Resource actions always apply to one source. Discovery itself spans all sources. */
function ExternalResourceSource(props: {
  choices: ReadonlyArray<{ id: string; displayName: string }>;
  ecosystemId: string;
  locked: boolean;
  onSelect: (id: string) => void;
  onRefresh: () => void;
}) {
  const loading = () => externalLoadState() === "loading";
  const emptyText = () => {
    const state = externalSnapshot();
    if (loading()) return tr("common.loading");
    if (state?.discoveryPending) return tr("settings.externalImports.scanning");
    if (state?.discovery && !state.discovery.hasScanned) {
      return tr(state.discovery.enabled ? "settings.externalImports.scanning" : "settings.externalImports.notScanned");
    }
    return tr("settings.externalImports.notDetected");
  };
  return (
    <SettingsGroup id="external-import-sources" title={tr("settings.externalImports.resourceTitle")}
      description={tr("settings.externalImports.resourceHint")}
      extra={<IconButton icon="refresh" size="sm" tooltip={tr("settings.externalImports.refresh")}
        accessibilityLabel="external-import-refresh" loading={loading()}
        disabled={props.locked || loading() || externalSnapshot()?.canRefresh === false} onPress={props.onRefresh} />}>
      <If when={props.choices.length > 0} else={
        <SettingsRow label={tr("settings.externalImports.applications")} description={emptyText()} first />
      }>
        <ConfigRow label={tr("settings.externalImports.applications")} divider={false} wrap={false}
          controlWidth={230} controlAlign="stretch">
          <SelectDropdown size="sm" fullWidth align="end" testID="external-resource-source"
            accessibilityLabel={tr("settings.externalImports.applications")} value={props.ecosystemId}
            disabled={props.locked || loading()} onChange={props.onSelect}
            options={props.choices.map(source => ({
              value: source.id, label: source.displayName, accessibilityLabel: "external-app-" + source.id,
            }))} />
        </ConfigRow>
      </If>
      <If when={externalSnapshot()?.discovery}>
        <ExternalDiscoveryRow disabled={props.locked || loading()} />
      </If>
    </SettingsGroup>
  );
}

function ExternalApplicationCommands(props: { ecosystemId: string; query: string }) {
  const viewed = signal<ExternalCatalogItem | null>(null);
  const source = (item: ExternalCatalogItem) => item.sources.find(row => row.ecosystemId === props.ecosystemId);
  const commands = computed(() => externalSnapshot()?.items.filter(item => item.kind === "command" &&
    item.ecosystemIds.includes(props.ecosystemId) && matchesExternalResource(props.query, item.name, item.description,
      ...item.sources.filter(row => row.ecosystemId === props.ecosystemId).flatMap(row => [row.location, row.displayName]))) ?? []);
  return <><If when={commands().length > 0}
    else={<SettingsRow label={tr(props.query ? "common.noMatchingOptions" : "settings.externalImports.catalog.empty")} first />}>
    <ExternalResourceTable>
    <Each of={commands()} key={item => item.id}>
      {item => <ExternalResourceTableRow title={item().name} description={item().description} source={source(item())?.displayName}
        location={source(item())?.location} status={<Badge label={tr("settings.externalImports.runtimeInventory.discovered")} />}
        actions={<Button label={tr("settings.externalImports.catalog.view")} variant="ghost" size="sm"
          onPress={() => viewed.set(item())} />} />}
    </Each>
    </ExternalResourceTable>
  </If>
  <If when={viewed()}>{item => <ExternalResourceDetails title={item().name} description={item().description}
    source={source(item())?.displayName} location={source(item())?.location} onClose={() => viewed.set(null)} />}</If></>;
}

function ExternalSessionSources(props: {
  choices: ReadonlyArray<{ id: string; displayName: string }>;
  locked: boolean;
  onRefresh: () => void;
}) {
  const reading = () => externalLoadState() === "loading" || sessionDiscoveryLoad() === "loading"
    || removedSessionsState() === "loading" || removedSessionsState() === "idle";
  const device = () => scopeDeviceName();
  return <SettingsGroup id="external-session-sources" title={tr("settings.externalImports.sessionList")}
    description={device() ? tr("settings.externalImports.sessionHintDevice", { device: device() })
      : tr("settings.externalImports.sessionHint")}
    extra={<IconButton icon="refresh" size="sm" tooltip={tr("settings.externalImports.refresh")}
      disabled={props.locked || reading()} loading={reading()} accessibilityLabel="external-session-import-refresh" onPress={props.onRefresh} />}>
    <If when={sessionDiscoveryError()} else={
      <If when={removedSessionsState() === "error"}>
        <InlineBanner tone="danger" message={tr("settings.externalImports.removedLoadFailed")}
          actionLabel={tr("common.retry")} onAction={() => void loadRemovedSessions()} />
      </If>
    }>
      {message => <InlineBanner tone="danger" message={localizeHostError(message())}
        actionLabel={tr(sessionDiscoveryLoad() === "error" ? "common.retry" : "common.refresh")}
        onAction={props.onRefresh} />}
    </If>
    <If when={props.choices.length > 0 && sessionDiscoveryConfig() !== null} else={
      <If when={reading()} else={
        <If when={!sessionDiscoveryError()}>
          <SettingsRow first label={tr("settings.externalImports.sessionDiscoveryUnavailable")} />
        </If>
      }><SettingsLoadingLine /></If>
    }>
      <Each of={props.choices} key={source => source.id}>
        {(source, index) => {
          const id = () => source().id;
          const available = () => canSetSessionDiscovery(id());
          return <ConfigRow label={source().displayName} labelLeading={<ProductBrandIcon productId={id()} size={18} />}
            topDivider={index() > 0} divider={false} wrap={false} testID={`external-app-${id()}`}>
            <If when={sessionDiscoveryBusy() === id()}>
              <Spinner size={13} color={palette().accent} />
            </If>
            <If when={!reading() && !available() && sessionDiscoveryLoad() === "ready"}>
              <Text style={textStyle("caption")}>{tr(removedSessionsState() === "error" ? "common.unavailable" : "settings.externalImports.sessionUnavailable")}</Text>
            </If>
            <ToggleSwitch value={sessionDiscoveryConfig()?.[id()] === true}
              disabled={!available() || reading() || props.locked}
              testID={`external-session-discovery-${id()}`}
              accessibilityLabel={tr("settings.externalImports.sessionDiscovery", { name: source().displayName })}
              onChange={next => void setSessionDiscovery(id(), next)} />
          </ConfigRow>;
        }}
      </Each>
    </If>
    <RemovedExternalSessions />
  </SettingsGroup>;
}

/** The source and workspace are shown together so restoring does not require guessing the source first. */
function RemovedExternalSessions() {
  const expanded = signal(false);
  const rows = removedSessions;
  return (
    <If when={expanded() || rows().length > 0}>
      <ConfigRow label={tr("settings.externalImports.removedTitle")} testID="external-removed-toggle"
        topDivider divider={false} wrap={false} expanded={expanded()} onPress={() => expanded.update(open => !open)}>
        <If when={rows().length > 0}>
          <Text style={textStyle("caption", { tabular: true })}>{formatCount(rows().length)}</Text>
        </If>
        <View style={rotatingChevronStyle(expanded())}>
          <Icon name="chevron-right" size={14} color={palette().textMuted} />
        </View>
      </ConfigRow>
      <If when={expanded()}>
        <If when={removedSessionsState() === "unsupportedHost"}>
          <SettingsRow label={tr("settings.externalImports.removedUnsupported")} first />
        </If>
        <If when={removedSessionsState() === "loading" || removedSessionsState() === "idle"}>
          <SettingsRow label={tr("common.loading")} first />
        </If>
        <If when={removedSessionsState() === "ready" || removedSessionsState() === "error"}>
          <If when={rows().length === 0 && removedSessionsState() === "ready"}>
            <SettingsRow label={tr("settings.externalImports.removedEmpty")} first />
          </If>
          <Each of={rows()} key={row => removedSessionKey(row)}>
            {(row, index) => (
              <>
                <SettingsRow label={row().sessionName} first={index() === 0}
                  description={[EXTERNAL_SESSION_NAMES[row().ecosystemId] ?? row().ecosystemId, row().workspaceName]
                    .filter(Boolean).join(" · ")}>
                  <Button
                    label={tr("settings.externalImports.restore")}
                    variant="secondary"
                    size="sm"
                    loading={removedRestoreBusy() === removedSessionKey(row())}
                    disabled={Boolean(removedRestoreBusy())}
                    accessibilityLabel={`external-removed-restore-${row().sessionId}`}
                    onPress={() => void restoreRemovedSession(row())}
                  />
                </SettingsRow>
                <If when={removedRestoreFailed() === removedSessionKey(row())}>
                  <InlineBanner tone="danger" message={tr("settings.externalImports.restoreFailed")} />
                </If>
              </>
            )}
          </Each>
        </If>
      </If>
    </If>
  );
}

type ExternalImportColumn = "sessions" | "resources";

function ExternalImportSection() {
  const selectedAppId = signal("");
  const column = signal<ExternalImportColumn>("sessions");
  const detail = signal<ExternalResourceDetail | null>(null);
  const search = signal("");
  const query = computed(() => search().trim().toLowerCase());
  const petBusy = signal(false);
  const petSummary = signal<ExternalPetCatalogSummary | null>(null);
  const assetsRefreshVersion = signal(0);
  const appBatchBusy = signal(false);
  const hookBatchState = signal<ExternalAppHookBatchState | null>(null);
  const instructionSummary = signal<{ id: string; status: ExternalResourceStatus } | null>(null);
  let pageStart: ViewRef | null = null;
  const locked = () => appBatchBusy() || petBusy() || Boolean(mcpImportBusy() || (detail() === "hooks" && hookBatchState()?.busy)
    || externalSourceControlBusy() || externalDiscoverySaving() || sessionDiscoveryBusy() || removedRestoreBusy());
  const refresh = () => {
    assetsRefreshVersion.update(version => version + 1);
    void loadExternalImport(true);
  };
  const refreshSessions = () => {
    void loadExternalSessionDiscovery();
    void loadRemovedSessions();
  };
  effect(() => {
    void deviceContext();
    void activeWorkspace()?.id;
    untracked(() => {
      selectedAppId.set("");
      column.set("sessions");
      detail.set(null);
      search.set("");
      petBusy.set(false);
      petSummary.set(null);
      instructionSummary.set(null);
      hookBatchState.set(null);
      syncExternalImportScope();
    });
  });
  effect(() => {
    if (!externalSourceControl()?.discoveryPending || externalLoadState() !== "ready"
      || externalSourceControlBusy() || externalDiscoverySaving()) return;
    const timer = setTimeout(() => void readExternalSourceControl(), 1000);
    cleanup(() => clearTimeout(timer));
  });
  const sessionApps = computed(() => externalImportApplications().filter(app => Object.hasOwn(EXTERNAL_SESSION_NAMES, app.id)));
  const assetApps = externalImportApplications;
  const app = computed(() => assetApps().find(choice => choice.id === selectedAppId()) ?? assetApps()[0] ?? null);
  const appId = () => app()?.id ?? "";
  const hasRuntimeCatalog = () => !app()?.sessionOnly && app()?.resourceTabs === undefined;
  const hasSkills = () => app()?.resourceTabs?.includes("skills") || Boolean(app() && hasRuntimeCatalog());
  const hasHooks = () => app()?.resourceTabs?.includes("hooks") || Boolean(app() && hasRuntimeCatalog());
  const hasInstructions = () => Boolean(appId() && appId() !== "cursor");
  const reviews = () => externalSourceControl()?.runtimeReviews;
  const hasReviews = (kind: ExternalCatalogKind) => {
    const catalog = reviews();
    const belongs = (item: { kind: ExternalCatalogKind; ecosystemIds: string[] }) =>
      item.kind === kind && (item.ecosystemIds.length === 0 || item.ecosystemIds.includes(appId()));
    return catalog?.approvals.some(belongs) || catalog?.conflicts.some(belongs);
  };
  function closeCategory() {
    if (locked()) return;
    detail.set(null);
    search.set("");
  }
  function selectColumn(next: ExternalImportColumn) {
    if (locked() || column() === next) return;
    detail.set(null);
    search.set("");
    petSummary.set(null);
    hookBatchState.set(null);
    instructionSummary.set(null);
    column.set(next);
    pageStart?.reveal({ vertical: "start", animated: false });
  }
  function selectApp(id: string) {
    if (locked() || selectedAppId() === id) return;
    externalMcpNotice.set(null);
    detail.set(null);
    search.set("");
    petSummary.set(null);
    hookBatchState.set(null);
    instructionSummary.set(null);
    selectedAppId.set(id);
  }
  const activeDetail = computed(() => {
    const current = detail();
    return !current || current === "hooks" || current === "instruction" || current === "pets" ? [] : [current];
  });
  const mcpOwners = computed(() => new Map((externalSnapshot()?.items ?? [])
    .filter(item => item.kind === "mcp" && item.ecosystemIds.length > 0).map(item => [item.id, item.ecosystemIds])));
  const appMcpIds = () => [...mcpOwners()].filter(([, ids]) => ids.includes(appId())).map(([id]) => id);
  const unassignedMcpIds = () => mcpImportPlan()?.items.filter(item => !mcpOwners().has(item.candidateId))
    .map(item => item.candidateId) ?? [];

  const availableLabel = () => tr("settings.externalImports.catalog.available");
  const checkingLabel = () => tr("settings.externalImports.catalog.checking");
  const disabledLabel = () => tr("settings.externalImports.catalog.discoveryDisabled");
  const failedLabel = () => tr("settings.externalImports.catalog.failed");
  const countLabel = (count: number) => count > 0
    ? formatPlural(count, "format.itemOne", "format.itemOther")
    : tr("settings.externalImports.catalog.empty");
  const readStatus = (value?: ExternalResourceStatus): string | null => {
    if (value?.state === "unsupported") return null;
    if (value?.state === "ready") return countLabel(value.count);
    if (value?.state === "failed") return failedLabel();
    return value?.state === "loading" ? checkingLabel() : availableLabel();
  };
  const catalogCount = (kind: ExternalCatalogKind) => Math.max(
      externalSnapshot()?.items.filter(item => item.kind === kind && item.ecosystemIds.includes(appId())).length ?? 0,
      reviews()?.items.filter(item => item.kind === kind && item.ecosystemIds.includes(appId())).length ?? 0,
      kind === "mcp" && hasRuntimeCatalog() && mcpOwners().size === 0 ? unassignedMcpIds().length : 0);
  const hasBindings = () => reviews()?.modelBindings.some(item => item.ecosystemIds.includes(appId()));
  function catalogStatus(kind: ExternalCatalogKind): string | null {
    const snapshot = externalSnapshot();
    const count = catalogCount(kind);
    const legacyMcp = kind === "mcp" && hasRuntimeCatalog() && mcpOwners().size === 0 && Boolean(snapshot?.counts.mcpServers);
    if (count > 0) return countLabel(count);
    if (hasReviews(kind) || (kind === "subagent" && hasBindings())) {
      return availableLabel();
    }
    if (!legacyMcp && !app()?.catalogCapabilities?.includes(kind)) return null;
    if (snapshot?.discoveryPending) return checkingLabel();
    if (snapshot?.discovery?.enabled === false) return disabledLabel();
    return snapshot?.discovery?.hasScanned ? countLabel(0) : availableLabel();
  }
  function categoryStatus(kind: ExternalResourceDetail): string | null {
    switch (kind) {
      case "instruction": {
        const summary = instructionSummary();
        return hasInstructions() ? readStatus(summary?.id === appId() ? summary.status : undefined) : null;
      }
      case "skills":
        if (!hasSkills()) return null;
        if (skillsLoading()) return checkingLabel();
        if (skillsLoadedKey() !== skillsCatalogContextKey()) return availableLabel();
        return skillsError() ? failedLabel() : countLabel(externalSkillRows(appId()).length);
      case "hooks": {
        if (!hasHooks()) return null;
        const hook = hookBatchState();
        const summary = hook?.ecosystemId === appId() ? hook.summary : undefined;
        if (summary?.state === "loading" && externalSnapshot()?.discovery?.enabled === false) return disabledLabel();
        return readStatus(summary);
      }
      case "pets": {
        if (appId() !== "codex") return null;
        const summary = petSummary();
        if (summary?.state === "unsupported") return tr("settings.externalImports.catalog.unsupported");
        if (summary?.state === "partial") return tr("settings.externalImports.pets.partial");
        if (summary?.state === "ready") return countLabel(summary.count);
        if (summary?.state === "failed") return failedLabel();
        return summary?.state === "loading" ? checkingLabel() : availableLabel();
      }
      default: return catalogStatus(kind);
    }
  }
  function openCategory(kind: ExternalResourceDetail) {
    if (locked() || categoryStatus(kind) === null) return;
    search.set("");
    detail.set(kind);
  }
  const notice = () => {
    const value = externalMcpNotice();
    if (!value) return "";
    return value.name !== undefined ? tr(value.key, { name: value.name }) : tr(value.key);
  };
  const mcpNotice = () => <If when={notice()}>
    {message => <FloatingNotice tone={externalMcpNotice()?.tone ?? "info"}
      accessibilityLabel="external-mcp-notice" message={message()} onDismiss={() => externalMcpNotice.set(null)} />}
  </If>;
  const manageMcp = () => { closeCategory(); requestSettingsPage("mcp"); };
  const managePets = () => { closeCategory(); requestSettingsPage("pet"); };
  const overview = () => <ExternalResourceOverview ecosystemId={appId()} name={app()?.displayName ?? ""}
    locked={locked()} onOpen={openCategory} status={categoryStatus}
    actions={<If when={hasRuntimeCatalog() && hasHooks() && Boolean(externalSnapshot())}>
      <ExternalAppBatchActions appId={appId()} mcpIds={appMcpIds()} hooks={hookBatchState()} onBusyChange={appBatchBusy.set} />
    </If>} />;
  function canSearch(id: ExternalResourceDetail) {
    switch (id) {
      case "pets": return false;
      case "skills": return externalSkillRows(appId()).length > 0;
      case "instruction": {
        const summary = instructionSummary()?.status;
        return summary?.state === "ready" && summary.count > 0;
      }
      case "hooks": {
        const summary = hookBatchState()?.summary;
        return summary?.state === "ready" && summary.count > 0;
      }
      case "mcp": return catalogCount(id) > 0 || unassignedMcpIds().length > 0 || hasReviews(id);
      default: return catalogCount(id) > 0 || hasReviews(id) || (id === "subagent" && hasBindings());
    }
  }
  const resourceSearch = () => <SearchField size="sm" value={search()} onChange={search.set}
    placeholder={tr("settings.externalImports.catalog.search")} accessibilityLabel="external-resource-search"
    style={{ width: 214, maxWidth: "100%", flexShrink: 1 }} />;
  const categoryDialog = (id: ExternalResourceDetail, content: JSX.Element) => <ModalDialog open
    title={`${app()?.displayName ?? ""} · ${externalResourceCategoryLabel(id)}`} size="xl"
    subtitle={id === "pets" && (petSummary()?.state === "ready" || petSummary()?.state === "partial")
      ? formatPlural(petSummary()?.count ?? 0, "format.itemOne", "format.itemOther") : undefined}
    onClose={closeCategory} hideCloseButton={locked()} closeOnEscape={!locked()} closeOnBackdropPress={!locked()}
    headerActions={<IconButton icon="refresh" size="sm" tooltip={tr("common.refresh")}
      accessibilityLabel={id === "hooks" ? "external-hooks-refresh" : id === "pets" ? "external-pets-refresh" : "external-resource-refresh"}
      disabled={locked() || externalLoadState() === "loading" || externalSnapshot()?.canRefresh === false
        || (id === "pets" && (!externalCompanionAvailableHere() || petSummary()?.state === "loading"))}
      onPress={refresh} />}>
    <View testID="external-resource-catalog" style={{ minWidth: 0 }}>
      <View testID={"external-import-option-" + id} style={{ minWidth: 0, gap: space.md }}>
        <If when={id !== "mcp" && id !== "hooks" && canSearch(id)}><ExternalResourceToolbar search={resourceSearch()} /></If>
        <ExternalSourceControlNotice />
        <If when={id === "mcp"}>{mcpNotice()}</If>
        {content}
      </View>
    </View>
  </ModalDialog>;
  const renderDetail = (id: ExternalResourceDetail) => {
    switch (id) {
      case "mcp":
        return <><If when={mcpOwners().size > 0}
          else={<ExternalMcpImportGroup ownerId="" query={query()} searchControl={canSearch("mcp") ? resourceSearch() : undefined}
            externalBatchBusy={appBatchBusy()} onManage={manageMcp} />}>
          <ExternalMcpImportGroup ownerId={appId()} query={query()} searchControl={canSearch("mcp") ? resourceSearch() : undefined}
            candidateIds={appMcpIds()} externalBatchBusy={appBatchBusy()} onManage={manageMcp} />
          <If when={unassignedMcpIds().length > 0}>
            <ExternalMcpImportGroup ownerId={appId()} query={query()} candidateIds={unassignedMcpIds()} unassigned
              externalBatchBusy={appBatchBusy()} onManage={manageMcp} />
          </If>
        </If>
          <ExternalRuntimeInventory ecosystemId={appId()} kind="mcp" query={query()} />
          <ExternalRuntimeReviewSections ecosystemId={appId()} kind="mcp" query={query()} />
        </>;
      case "hooks":
      case "instruction":
      case "pets":
        return null;
      case "command":
        return <>
          <ExternalApplicationCommands ecosystemId={appId()} query={query()} />
          <ExternalRuntimeReviewSections ecosystemId={appId()} kind="command" query={query()} />
        </>;
      case "tool":
      case "subagent":
        return <>
          <ExternalRuntimeInventory ecosystemId={appId()} kind={id} query={query()} />
          <ExternalRuntimeReviewSections ecosystemId={appId()} kind={id} query={query()} />
        </>;
      case "skills":
        return <ExternalAppSkills ecosystemId={appId()} appName={app()?.displayName ?? ""} refreshVersion={assetsRefreshVersion()} query={query()} />;
    }
  };
  return (
    <View ref={node => { pageStart = node; }} style={{ gap: layout.sectionGap }}>
      <If when={externalBlock() === "remoteWorkspace"}>
        <UnsupportedNote
          title={tr("settings.externalImports.title")}
          message={tr("settings.externalImports.remoteWorkspace")}
        />
      </If>
      <If when={externalBlock() === "incompatible"}>
        <UnsupportedNote
          title={tr("settings.externalImports.title")}
          message={unsupportedOnDevice()}
        />
      </If>
      <If when={externalLoadState() === "error"}>
        <InlineBanner
          tone="danger"
          accessibilityLabel="external-import-error"
          message={`${tr("settings.externalImports.loadFailed")} ${localizeHostError(externalError())}`}
          actionLabel={tr("common.retry")}
          onAction={() => void loadExternalImport(false)}
        />
      </If>
      <If when={externalBlock() === "" && externalLoadState() !== "error"}>
        <SegmentedTabs size={settingsCompact() ? "sm" : "md"} style={{ backgroundColor: palette().surfaceSubtle }} disabled={locked()}
          accessibilityLabel={tr("settings.page.externalImport")} value={column()} onChange={selectColumn} options={[
            { value: "sessions", label: tr("settings.externalImports.sessionsTitle"), testID: "external-import-tab-sessions" },
            { value: "resources", label: tr("settings.externalImports.resourceEntry"), testID: "external-import-tab-resources" },
          ]} />
        <If when={column() === "sessions"} else={
          <View testID="external-import-resources" style={{ minWidth: 0, gap: layout.sectionGap }}>
            <ExternalResourceSource choices={assetApps()} ecosystemId={appId()} locked={locked()} onSelect={selectApp} onRefresh={refresh} />
            <If when={!detail()}><ExternalSourceControlNotice />{mcpNotice()}</If>
            <If when={externalDiscoveryError()}>{err => <FloatingNotice tone="danger" accessibilityLabel="external-discovery-error"
              message={[tr("settings.externalImports.discoverySaveFailed"), localizeHostError(err())].join(" ")} />}</If>
            <If when={externalSnapshot()}>
              <If when={app()}>{overview()}</If>
              <If when={hasHooks()}>
                <ExternalAppHooks ecosystemId={appId()} refreshVersion={assetsRefreshVersion()} query={query()}
                  searchControl={canSearch("hooks") ? resourceSearch() : undefined}
                  visible={detail() === "hooks"} automaticDiscovery={externalSnapshot()?.discovery?.enabled !== false}
                  externalBatchBusy={appBatchBusy()} onBatchStateChange={hookBatchState.set}
                  renderCatalog={content => categoryDialog("hooks", content)} />
              </If>
              <If when={hasInstructions()}>
                <ExternalAppInstructions ecosystemId={appId()} appName={app()?.displayName ?? ""}
                  refreshVersion={assetsRefreshVersion()} query={query()} visible={detail() === "instruction"}
                  onSummaryChange={(id, status) => instructionSummary.set({ id, status })}
                  renderCatalog={content => categoryDialog("instruction", content)} />
              </If>
              <If when={appId() === "codex"}>
                <ExternalAppPets visible={detail() === "pets"} refreshVersion={assetsRefreshVersion()} onManage={managePets}
                  onBusyChange={petBusy.set} onSummaryChange={next => petSummary.update(previous =>
                    previous?.state === next.state && previous.count === next.count ? previous : next)}
                  renderCatalog={content => categoryDialog("pets", content)} />
              </If>
              <Each of={activeDetail()} key={id => id}>{id => {
                // Keep the open review mounted when the host refreshes its rows.
                const kind = id();
                return categoryDialog(kind, untracked(() => renderDetail(kind)));
              }}</Each>
            </If>
          </View>
        }>
          <View testID="external-import-sessions" style={{ minWidth: 0, gap: layout.sectionGap }}>
            <ExternalSessionSources choices={sessionApps()} locked={locked()} onRefresh={refreshSessions} />
          </View>
        </If>
      </If>
    </View>
  );
}

/** Wraps a section drawn by its own component so the navigation can reveal it. */
function Anchor(props: { id: string; children?: JSX.Element }) {
  return <View ref={el => registerSectionAnchor(props.id, el)}>{props.children}</View>;
}

function ModelsPage() {
  useDeviceScopedLoad("models-pools-preload", ensurePools, ensurePools);

  let tabMounts = 0;
  const activeTab = (): ModelsPageTab => {
    const current = modelsPageTab();
    if (current === "pools" && poolsSupported() === false) return "models";
    return current;
  };

  const tabOptions = () => {
    const showIcons = !settingsCompact();
    const options: Array<{
      value: ModelsPageTab;
      label: string;
      icon?: IconName;
      badge?: string | number;
      accessibilityLabel: string;
    }> = [
      {
        value: "models",
        label: tr("settings.models.tabModels"),
        icon: showIcons ? "cpu" : undefined,
        badge: storedModels().length > 0 ? storedModels().length : undefined,
        accessibilityLabel: "models-tab-models",
      },
    ];
    if (poolsSupported() !== false) {
      options.push({
        value: "pools",
        label: tr("settings.pools.title"),
        icon: showIcons ? "layers" : undefined,
        badge: pools().length > 0 ? pools().length : undefined,
        accessibilityLabel: "models-tab-pools",
      });
    }
    options.push({
      value: "network",
      label: tr("settings.models.tabNetwork"),
      icon: showIcons ? "globe" : undefined,
      accessibilityLabel: "models-tab-network",
    });
    return options;
  };

  // Below this width the four tabs no longer fit with their labels: scroll them instead of truncating.
  const scrollTabs = (): boolean =>
    settingsCompact() || (settingsSceneWidth() > 0 && settingsSceneWidth() < 1040);
  const tabBar = () => (
    <SegmentedTabs
      size={settingsCompact() ? "sm" : "md"}
      value={activeTab()}
      style={{ backgroundColor: palette().surfaceSubtle }}
      scrollable={scrollTabs()}
      options={tabOptions()}
      onChange={tab => requestSettingsTransition({ kind: "models-tab", tab })}
    />
  );

  return (
    <View style={{ gap: layout.sectionGap, minWidth: 0 }}>
      <If when={scrollTabs()} else={tabBar()}>
        <Scroll
          wheelLineHeight={desktopWheelLineHeight()}
          smoothWheel
          horizontal={true}
          scrollbar={false}
          accessibilityLabel="models-tabs-scroll"
          style={{ width: "100%", minWidth: 0, flexShrink: 0, overflow: "hidden" }}
          contentStyle={{ flexDirection: "row" }}
        >
          {tabBar()}
        </Scroll>
      </If>

      <Each of={[activeTab()]} key={tab => tab}>
        {tab => {
          const shouldAnimate = tabMounts > 0;
          tabMounts += 1;
          const motion = shouldAnimate ? subtleCrossfadeMotion() : null;
          return (
            <View style={[{ gap: layout.sectionGap }, motion?.style]}>
              <If when={tab() === "models"}>
                <DefaultModelsSection />
                <Anchor id="models">
                  <ModelSection />
                </Anchor>
                <Each of={[deviceContext()]} key={device => device}>
                  {device => <ImageGenerationSettings device={device()} />}
                </Each>
              </If>
              <If when={tab() === "pools"}>
                <Anchor id="pools">
                  <PoolsSection />
                </Anchor>
              </If>
              <If when={tab() === "network"}>
                <FieldSection sectionId="network" />
              </If>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

/** The sections of one page, in the desktop's order. */
function SettingsPageBody(props: { pageId: SettingsPageId }) {
  const page = props.pageId;
  if (page === "general") {
    return (
      <View style={{ gap: space.x3l + space.xs }}>
        <SettingsGroup id="general-language" title={tr("settings.section.language")}>
          <LanguageRow />
        </SettingsGroup>
        <If when={!settingsCompact()}>
          <FieldSection sectionId="general" leading={<LaunchAtLoginRow />} />
          <FieldSection sectionId="general-window" />
        </If>
        <FieldSection sectionId="turn-footer" unavailable={spec => fieldMissing(spec) && defaultForField(spec) === undefined} />
      </View>
    );
  }
  if (page === "appearance") return <AppearanceSection />;
  if (page === "input") {
    return (
      <View style={{ gap: layout.sectionGap }}>
        <FieldSection sectionId="input" />
        <Anchor id="send-policy">
          <SendPolicySection />
        </Anchor>
        <Anchor id="btw-close-confirmation">
          <BtwCloseSettingsSection />
        </Anchor>
      </View>
    );
  }
  if (page === "shortcuts") return <ShortcutsSection />; // wave22-p5
  if (page === "pet") {
    return (
      <SettingsGroup
        id="pet"
        title={tr("settings.page.pet")}
        hideTitle={true}
      >
        <DesktopCompanionRow />
      </SettingsGroup>
    );
  }
  if (page === "profile") {
    return (
      <View style={{ gap: layout.sectionGap }}>
        <SettingsGroup id="profile" title={tr("settings.page.profile")} hideTitle={true}>
          <AccountRow />
        </SettingsGroup>
        <AccountSyncSection />
      </View>
    );
  }
  if (page === "devices") return <AccountDevicesPage />;
  if (page === "openbitfun") return <OpenBitFunSection />;
  if (page === "storage") return (
    <If when={snapshotStorageAvailable()} else={
      <UnsupportedNote title={tr("settings.page.storage")} message={tr("storage.desktopOnly")} />
    }>
      <SnapshotStorageSection />
    </If>
  );
  if (page === "archived") return <ArchivedSessionsSection />;
  if (page === "models") return <ModelsPage />;
  if (page === "session-memory") {
    return (
      <View style={{ gap: layout.sectionGap }}>
        <FieldSection sectionId="session" />
        <Anchor id="task-models">
          <TaskModelsSection />
        </Anchor>
        <MemorySettingsSection />
      </View>
    );
  }
  if (page === "execution") return <ExecutionSettingsPage />;
  if (page === "permissions") {
    return (
      <View style={{ gap: layout.sectionGap }}>
        <PermissionsSection />
        <If when={permissionsSupported() === false}>
          <UnsupportedNote title={tr("settings.page.permissions")} message={unsupportedOnDevice()} />
        </If>
        <FieldSection sectionId="superagent-device" />
      </View>
    );
  }
  if (page === "editor") return (
    <View style={{ gap: layout.sectionGap }}>
      <FieldSection sectionId="editor" />
      <FieldSection sectionId="editor-behavior" />
      <FieldSection sectionId="editor-display">
        <SettingsRow label={tr("settings.field.editorMinimap")} description={tr("settings.editor.nativeUnavailable")}>
          <Text style={{ ...textStyle("label"), color: palette().textMuted }}>{tr("common.unavailable")}</Text>
        </SettingsRow>
      </FieldSection>
    </View>
  );
  if (page === "terminal") return <FieldSection sectionId="terminal" leading={<DefaultShellRow />} />;
  if (page === "workspace") {
    return (
      <View style={{ gap: layout.sectionGap }}>
        <FieldSection sectionId="workspace" />
        <FieldSection sectionId="workspace-search">
          <If when={settingsValuesCurrent() && settingsValues()["app.ai_experience.enable_workspace_search"] === true}>
            <WorkspaceIndexStatus manage workspace={activeWorkspace()} deviceId={deviceContext()}
              budget={settingsValues()["app.ai_experience.workspace_search_budget_gib"]} />
          </If>
        </FieldSection>
        <FieldSection sectionId="git" />
      </View>
    );
  }
  if (page === "external-import") return <ExternalImportSection />;
  if (page === "web-search") return <WebSearchSection />;
  if (page === "desktop-control") {
    return (
      <View style={{ gap: layout.sectionGap }}>
        <BrowserSettings />
        <ComputerUseSection />
        <If when={windowShellId() === "nsh-desktop" && !isRemotePeerContext()}>
          <ExternalControlSection />
        </If>
      </View>
    );
  }
  if (page === "mcp") {
    return <Anchor id="mcp"><McpSection /></Anchor>;
  }
  if (page === "external-agents") {
    return (
      <Anchor id="acp">
        <AcpSection />
        <If when={acpSupported() === false}>
          <UnsupportedNote title={tr("settings.page.externalAgents")} message={unsupportedOnDevice()} />
        </If>
      </Anchor>
    );
  }
  if (page === "usage") return <UsagePage />;
  return (
    <View style={{ gap: layout.sectionGap }}>
      <FieldSection sectionId="diagnostics" />
      <LogFilesSection />
      <ConfigTransferSection />
    </View>
  );
}

/** Save / Discard / Keep editing, shared by Settings text fields and the MCP JSON editor. */
function UnsavedChangesDialog() {
  const saving = signal(false);
  const fields = () => {
    const target = pendingNavigation();
    return target ? transitionFields(target) : [];
  };
  const canSave = () => !saving() && (!acpJsonDirty() || canSaveAcpJson()) && (!mcpJsonDirty() || canSaveMcpJson()) && (!mcpDraftDirty() || canSaveMcpDraft())
    && (!mcpImportDirty() || canImportMcpServers()) && (!poolDraftDirty() || canSavePoolDraft());
  const keepEditing = () => { if (!saving()) pendingNavigation.set(null); };
  const saveAll = async (): Promise<void> => {
    const target = pendingNavigation();
    if (!target || !canSave()) return;
    saving.set(true);
    try {
      let ok = true;
      for (const spec of fields()) {
        if (!(await commitDraft(spec))) ok = false;
      }
      if (ok && acpJsonDirty()) ok = await saveAcpJson();
      if (ok && mcpJsonDirty()) ok = await commitMcpJson();
      if (ok && mcpDraftDirty()) ok = await commitMcpDraft();
      if (ok && mcpImportDirty()) ok = await commitMcpImport();
      if (ok && poolDraftDirty()) ok = await savePoolDraft();
      if (pendingNavigation() === target) {
        if (ok) applyPendingNavigation(target);
        else pendingNavigation.set(null);
      }
    } finally {
      saving.set(false);
    }
  };
  return (
    <ModalDialog
      open={pendingNavigation() !== null}
      title={tr("settings.unsaved.title")}
      subtitle={tr("settings.unsaved.subtitle")}
      size="sm"
      accessibilityLabel="settings-unsaved-dialog"
      onClose={keepEditing}
      closeOnEscape={!saving()}
      closeOnBackdropPress={!saving()}
      footer={
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", gap: space.sm, flex: 1 }}>
          <Button
            label={tr("settings.unsaved.keepEditing")}
            variant="ghost"
            size="sm"
            accessibilityLabel="settings-unsaved-keep"
            disabled={saving()}
            onPress={keepEditing}
          />
          <Button
            label={tr("settings.unsaved.discard")}
            variant="secondary"
            size="sm"
            accessibilityLabel="settings-unsaved-discard"
            disabled={saving()}
            onPress={() => {
              const target = pendingNavigation();
              if (!target || saving()) return;
              for (const spec of fields()) clearDraft(spec);
              applyPendingNavigation(target);
            }}
          />
          <Button
            label={tr("common.save")}
            variant="primary"
            size="sm"
            loading={saving()}
            disabled={!canSave()}
            accessibilityLabel="settings-unsaved-save"
            onPress={() => void saveAll()}
          />
        </View>
      }
    >
      <View style={{ gap: space.sm }}>
        <Each of={fields()} key={spec => spec.id}>
          {spec => (
            <Text style={textStyle("caption")}>
              {`${fieldLabel(spec())}: ${spec().masked ? tr("settings.account.maskedValue") : draftOf(spec())}`}
            </Text>
          )}
        </Each>
        <If when={acpJsonDirty()}>
          <Text style={textStyle("caption")}>{tr("settings.acp.jsonTitle")}</Text>
        </If>
        <If when={mcpJsonDirty()}>
          <Text style={textStyle("caption")}>{tr("settings.mcp.jsonEditorTitle")}</Text>
        </If>
        <If when={mcpDraftDirty()}>
          <Text style={textStyle("caption")}>{mcpDraft()?.originalId
            ? tr("settings.mcp.editServerTitle", { id: mcpDraft()!.originalId! }) : tr("settings.mcp.newServerTitle")}</Text>
        </If>
        <If when={mcpImportDirty()}>
          <Text style={textStyle("caption")}>{tr("settings.mcp.importTitle")}</Text>
        </If>
        <If when={poolDraftDirty()}>
          <Text style={textStyle("caption")}>{tr("settings.pools.title")}</Text>
        </If>
      </View>
    </ModalDialog>
  );
}

const settingsPageOffsets = new Map<SettingsPageId, number>();
let settingsScrollDevice: string | null = null;
let lastSettingsLocale: AppLocale | null = null;

function settingsScrollBottomInset(): number {
  return platform.name === "harmonyos" ? safeArea().bottom : 0;
}

function SettingsPageViewport(props: { pageId: SettingsPageId; deviceId: string; shellBackButton?: boolean }) {
  // The parent keys this viewport by page and device. Save offsets only in the
  // active device context, and let an explicit section request win over an offset.
  const { pageId, deviceId } = props;
  // SmoothSwap animates the entire page. A second fade only belongs to a
  // delayed body that replaces the loading message after the page arrives.
  const loadingAtMount = !untracked(settingsLoaded);
  if (settingsScrollDevice !== deviceId) {
    settingsScrollDevice = deviceId;
    settingsPageOffsets.clear();
  }
  const saved = activeSettingsAnchor() ? 0 : settingsPageOffsets.get(pageId) ?? 0;
  let restoring = saved > 0;
  let viewport: ScrollRef | null = null;
  let viewportHeight = 0;
  let contentHeight = 0;
  const formViewportWidth = signal(0);
  const compactForm = () => {
    if (!formViewportWidth()) return settingsCompact();
    // Leave room for the three numeric columns at the user's text scale.
    if (pageId === "storage") {
      return Math.min(SETTINGS_CONTENT_MAX, formViewportWidth() - settingsGutter() * 2) <= textSize(SETTINGS_FORM_STACK_WIDTH);
    }
    return formViewportWidth() <= SETTINGS_FORM_STACK_WIDTH;
  };
  let lastRestoration = 0;
  const page = () => settingsPageEntry(pageId);
  const showBack = () => settingsCompact() && !props.shellBackButton;
  const showSync = () => settingsScopeOf(pageId) === "preferences" && accountSyncCaptionShown();
  const showTarget = () => pageId === "desktop-control" && Boolean(scopeDeviceName() || computerUseStatus()?.platform);
  const stopRestoring = () => { restoring = false; };
  const restore = () => {
    if (activeSettingsAnchor()) stopRestoring();
    if (!restoring || !settingsLoaded() || !viewport || viewportHeight <= 0) return;
    const y = Math.min(saved, Math.max(0, contentHeight - viewportHeight));
    if (y <= 0 || y === lastRestoration) return;
    lastRestoration = y;
    viewport.scrollTo({ y, animated: false });
  };
  return (
    <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel scrollEventThrottle={64} ref={node => { viewport = node; }} testID="settings-page-scroll"
      style={{ flex: 1, minHeight: 0 }} contentStyle={{ alignItems: "center" }}
      onLayout={event => {
        viewportHeight = event.bounds.size.height;
        formViewportWidth.set(event.bounds.size.width);
        queueMicrotask(restore);
      }}
      onWheel={stopRestoring} onTouchStart={stopRestoring} onKeyDown={stopRestoring}
      onScrollDragStart={stopRestoring}
      onScroll={event => {
        if (activeSettingsAnchor() || Math.abs(event.offset.y - saved) < 1) stopRestoring();
        if (!restoring && settingsLoaded() && settingsScrollDevice === deviceId) {
          settingsPageOffsets.set(pageId, Math.max(0, event.offset.y));
        }
      }}>
      <View onLayout={event => { contentHeight = event.bounds.size.height; queueMicrotask(restore); }} style={{
        userSelect: "text", width: "100%", maxWidth: SETTINGS_CONTENT_MAX + settingsGutter() * 2, minWidth: 0,
        paddingHorizontal: settingsGutter(),
        paddingTop: settingsCompact() ? space.lg : space.xl,
        paddingBottom: space.x5l + settingsScrollBottomInset(), gap: pageId === "storage" ? (settingsCompact() ? space.xs : space.xl)
          : settingsCompact() ? space.x3l : space.x3l + space.xs,
      }}>
        <If when={!settingsCompact() || showBack() || showSync() || showTarget()}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <If when={showBack()}>
              <Button label={tr("nav.settings")} variant="ghost" size="sm" leadingIcon="chevron-left"
                accessibilityLabel="settings-compact-pages" style={{ minHeight: layout.touchTarget, flexShrink: 0 }}
                onPress={() => requestSettingsTransition({ kind: "compact-list" })} />
            </If>
            <If when={!settingsCompact() || showSync()}>
              <View selectable style={{ flex: 1, minWidth: 0, gap: space.xs }}>
                <If when={!settingsCompact()}>
                  <UiTheme.Provider value={componentAppearance()}>
                    <PageHeader level={2} titleTestID="settings-page-title" title={tr(page().labelKey)} />
                  </UiTheme.Provider>
                </If>
                <If when={showSync()}>
                  <Text accessibilityLabel="settings-synced" style={textStyle("caption", { color: palette().textMuted })}>
                    {tr("settings.synced")}
                  </Text>
                </If>
              </View>
            </If>
            <If when={showTarget()}>
              <Text style={{ ...textStyle("caption"), marginLeft: "auto", color: palette().textSecondary, flexShrink: 1,
                minWidth: 0, numberOfLines: 1, textOverflow: "ellipsis" }} accessibilityLabel="control-target">
                {tr("settings.desktopControl.device", { name: controlDeviceLabel() })}
              </Text>
            </If>
          </View>
        </If>
        <If when={settingsNotice()}>
          {notice => <FloatingNotice tone={settingsNoticeTone(notice())} message={localizeHostError(notice())}
            onDismiss={() => settingsNotice.set("")} />}
        </If>
        <If when={settingsLoaded()} else={<Text style={textStyle("caption")}>{tr("settings.loading")}</Text>}>
          <View style={loadingAtMount ? subtleCrossfadeMotion().style : undefined}>
            <ConfigFormCompactContext.Provider value={compactForm}>
              <SettingsTextSelectionContext.Provider value={true}>
                <SettingsPageBody pageId={pageId} />
              </SettingsTextSelectionContext.Provider>
            </ConfigFormCompactContext.Provider>
          </View>
        </If>
      </View>
    </Scroll>
  );
}

export function SettingsScene(props: { dockedNavigation?: boolean; shellBackButton?: boolean } = {}) {
  cleanup(registerSettingsExitGuard(proceed => requestSettingsTransition({ kind: "scene", proceed })));
  void loadAccountState();
  // Whether Preferences say "Synced with your account" is the backend's answer.
  void loadAccountSync();
  void loadSettingsValues();
  void loadModels();
  let lastSettingsDevice: string | null = null;
  effect(() => {
    const ctx = deviceContext();
    if (lastSettingsDevice !== null && ctx !== lastSettingsDevice) {
      untracked(() => {
        void loadSettingsValues();
        void loadModels();
      });
    }
    lastSettingsDevice = ctx;
  });
  // A page-level success (the interface language) is a toast, so the page never jumps.
  effect(() => {
    const notice = settingsNotice();
    if (!notice || settingsNoticeTone(notice) !== "success") return;
    untracked(() => {
      pushToast(localizeHostError(notice), "success");
      settingsNotice.set("");
    });
  });
  effect(() => {
    const activeLocale = currentLocale();
    if (lastSettingsLocale !== null && activeLocale !== lastSettingsLocale) {
      const notice = settingsNotice();
      if (notice) {
        const expectedForActive = tr("settings.notice.languageSaved", {
          label: localeMeta(activeLocale).nativeName,
        });
        if (notice !== expectedForActive) {
          settingsNotice.set("");
        }
      }
    }
    lastSettingsLocale = activeLocale;
  });
  // Leaving Settings resets compact state, search filter, OAuth pollers, and per-device load markers.
  cleanup(() => {
    closeMcpAuth();
    closePoolDraft();
    pendingNavigation.set(null);
    compactPageOpen.set(false);
    settingsSearchQuery.set("");
    memoryProcessingOpen.set(false);
    loadedDeviceForSection.clear();
    deviceScopeSwitchedInSettings = false;
  });
  const currentPage = () => ({ pageId: selectedSettingsPage(), deviceId: deviceContext() });
  const showList = (): boolean => settingsCompact() && !compactPageOpen();
  const swapKey = () => (showList() ? "compact-list" : JSON.stringify([currentPage().deviceId, currentPage().pageId]));
  let lastSwapKey = untracked(swapKey);
  let settingsSwapDir: -1 | 0 | 1 = 0;
  const resolveSettingsSwapDir = (): -1 | 0 | 1 => {
    const next = swapKey();
    if (next === lastSwapKey) return settingsSwapDir;
    const prev = lastSwapKey;
    lastSwapKey = next;
    if (prev === "compact-list" && next !== "compact-list") {
      settingsSwapDir = 1;
      return 1;
    }
    if (prev !== "compact-list" && next === "compact-list") {
      settingsSwapDir = -1;
      return -1;
    }
    settingsSwapDir = 0;
    return 0;
  };
  return (
    <View
      onLayout={trackSettingsWidth}
      style={{ flex: 1, minHeight: 0, flexDirection: "row", backgroundColor: palette().canvas }}
    >
      <If when={!settingsCompact() && !props.dockedNavigation}>
        <View
          accessibilityLabel="settings-scope-list"
          style={{
            width: settingsListWidth(),
            flexShrink: 0,
            minHeight: 0,
            borderRightWidth: layout.chromeBorderWidth,
            borderColor: palette().borderSubtle,
          }}
        >
          <View style={{ paddingHorizontal: settingsNavigationMetrics.padding, paddingTop: settingsNavigationMetrics.padding, flexShrink: 0 }}>
            <UiTheme.Provider value={componentAppearance()}>
              <NavigationItem
                label={tr("common.back")}
                testID="settings-exit-back"
                height={settingsNavigationMetrics.itemHeight}
                onPress={() => {
                  if (canGoBack()) goBackScene();
                  else navigateScene(landingScene());
                }}
                leading={<Icon name="arrow-left" size={14} color={palette().textMuted} />}
              >
                <Text style={{ ...textStyle("label", { color: palette().text }), fontWeight: uiFontWeight("500") }}>
                  {tr("common.back")}
                </Text>
              </NavigationItem>
            </UiTheme.Provider>
          </View>
          <SettingsNavigationPanel />
        </View>
      </If>
      {/* The page clips to its own column so a long unbroken value never draws over the list. */}
      <View style={{ flex: 1, minWidth: 0, minHeight: 0, flexDirection: "column", overflow: "hidden" }}>
        <CaptionDragStrip testID="settings-caption-drag-strip" />
        <SmoothSwap swapKey={swapKey} direction={resolveSettingsSwapDir} skipInitial>
          {key => {
            if (key === "compact-list") return <SettingsNavigationPanel compact />;
            const [deviceId, pageId] = JSON.parse(key) as [string, SettingsPageId];
            return <SettingsPageViewport pageId={pageId} deviceId={deviceId} shellBackButton={props.shellBackButton} />;
          }}
        </SmoothSwap>
      </View>
      <UnsavedChangesDialog />
    </View>
  );
}

export function SettingsDockedNavigation() {
  const exitSettings = () => {
    if (canGoBack()) goBackScene();
    else navigateScene(landingScene());
  };
  return <View accessibilityLabel="settings-scope-list" style={{ flex: 1, minHeight: 0, minWidth: 0 }}>
    <View style={{ paddingHorizontal: settingsNavigationMetrics.padding, paddingBottom: space.xs, flexShrink: 0 }}>
      <UiTheme.Provider value={componentChromeAppearance()}>
        <NavigationItem
          label={tr("common.back")}
          testID="settings-exit-back"
          height={settingsNavigationMetrics.itemHeight}
          onPress={exitSettings}
          leading={<Icon name="arrow-left" size={14} color={palette().chromeTextMuted} />}
        >
          <Text style={{ ...textStyle("label", { color: palette().chromeText }), fontWeight: uiFontWeight("500") }}>
            {tr("common.back")}
          </Text>
        </NavigationItem>
      </UiTheme.Provider>
    </View>
    <SettingsNavigationPanel docked />
  </View>;
}

function SettingsNavText(props: { text: string; query?: string; primary: boolean; selected?: boolean; docked?: boolean }) {
  const match = computed(() => {
    const query = props.query?.trim() ?? "";
    const at = query ? props.text.toLowerCase().indexOf(query.toLowerCase()) : -1;
    return at < 0 ? null : { before: props.text.slice(0, at),
      word: props.text.slice(at, at + query.length), after: props.text.slice(at + query.length) };
  });
  return (
    <Text style={{ ...textStyle(props.primary ? "label" : "caption",
      { color: props.docked
        ? (props.primary ? palette().chromeText : palette().chromeTextMuted)
        : (props.primary ? palette().text : palette().textMuted) }),
      ...(props.selected && props.primary ? { fontWeight: uiFontWeight(settingsNavigationMetrics.selectedWeight) } : {}),
      numberOfLines: 1, textOverflow: "ellipsis" }}>
      <If when={match()} else={props.text}>
        {parts => <>{parts().before}<Text style={{
          backgroundColor: designControlColors()?.settingsSearchMatch ?? palette().accentSoft,
        }}>{parts().word}</Text>{parts().after}</>}
      </If>
    </Text>
  );
}

function SettingsNavRow(props: {
  label: string;
  icon: IconName;
  active: boolean;
  highlighted?: boolean;
  dirty?: boolean;
  compact?: boolean;
  docked?: boolean;
  first?: boolean;
  secondary?: string;
  query?: string;
  accessibilityLabel: string;
  onPress: () => void;
  onHighlight?: () => void;
  rowRef?: (ref: ViewRef | null) => void;
}) {
  const colors = designControlColors;
  const metrics = settingsNavigationMetrics;
  const hasDescription = () => Boolean(props.secondary);
  const iconColor = () => props.docked
    ? (props.active ? palette().chromeText : palette().chromeTextMuted)
    : (props.active ? palette().text : palette().textSecondary);
  return (
    <UiTheme.Provider value={props.docked ? componentChromeAppearance() : componentAppearance()}>
      <View style={{ position: "relative" }}>
        <If when={props.compact && !props.first}><RowSeparator edge="top" /></If>
        <NavigationItem label={props.accessibilityLabel} selected={props.active} pressRef={props.rowRef}
          onPress={props.onPress} onHover={props.onHighlight ? over => { if (over) props.onHighlight?.(); } : undefined}
          height={props.compact || hasDescription() ? layout.touchTarget : metrics.itemHeight - 2}
          leading={<Icon name={props.icon} size={metrics.iconSize} color={iconColor()} />}
          style={{
            paddingHorizontal: props.compact ? SETTINGS_ROW_INSET : metrics.itemPadding,
            ...(props.compact ? { borderRadius: 0 } : {}),
            ...(props.highlighted && !props.active
              ? { backgroundColor: props.docked ? palette().chromeHover : (colors()?.navigationHover ?? palette().surfaceSubtle) } : {}),
          }}
          endContent={<>
            <If when={props.dirty}>
              <View accessibilityLabel={tr("settings.unsaved.title")} style={{
                width: space.chip, height: space.chip, flexShrink: 0, borderRadius: radii.pill,
                backgroundColor: palette().warning,
              }} />
            </If>
            <If when={props.compact}>
              <Icon name="chevron-right" size={metrics.iconSize} color={palette().textMuted} />
            </If>
          </>}>
          <View style={{ flex: 1, minWidth: 0, gap: space.hair }}>
            <SettingsNavText text={props.label} query={props.query} primary selected={props.active} docked={props.docked} />
            <If when={props.secondary ?? ""}>
              {detail => <SettingsNavText text={detail()} query={props.query} primary={false} docked={props.docked} />}
            </If>
          </View>
        </NavigationItem>
      </View>
    </UiTheme.Provider>
  );
}

function SettingsNavGroupLabel(props: { label: string; extra?: JSX.Element; docked?: boolean }) {
  return <UiTheme.Provider value={props.docked ? componentChromeAppearance() : componentAppearance()}>
    <NavigationHeading label={props.label} actions={<If when={Boolean(props.extra)}>
      <View style={{ maxWidth: "68%", minWidth: 0, flexShrink: 1 }}>{props.extra}</View>
    </If>} />
  </UiTheme.Provider>;
}

/** The devices the Device scope may name: runtime devices (including this device), offline ones listed but disabled. */
function scopeDeviceOptions(): SelectDropdownOption<string>[] {
  return fleetDevices()
    .filter(device => device.hostKind !== "cloud" && device.hostKind !== "phone" && device.hostKind !== "browser")
    .map(device => {
      const offline = device.state === "offline" || device.state === "unreachable";
      return {
        value: device.deviceId,
        label: device.name,
        icon: deviceGlyphIcon(device.hostKind),
        disabled: offline,
        accessibilityLabel: `settings-scope-device-${device.deviceId}`,
      };
    });
}

/**
 * The Device scope chip: which device's settings the Device pages read. It is
 * navigation inside Settings, not a "where should work run" choice. Without
 * the fleet layer there is one device, named as this device.
 */
function DeviceScopeChip() {
  return (
    <If
      when={fleetActive() && scopeDeviceOptions().length > 0}
      else={
        <View
          accessibilityLabel="settings-scope-chip"
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.xs,
            minHeight: controlHeight.sm,
            paddingHorizontal: space.sm,
            minWidth: 0,
            maxWidth: "100%",
          }}
        >
          <Icon name="laptop" size={14} color={palette().textSecondary} />
          <Text
            style={{
              ...textStyle("label", { color: palette().text }),
              flexShrink: 1,
              minWidth: 0,
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {tr("devices.thisDevice")}
          </Text>
        </View>
      }
    >
      <SelectDropdown<string>
        size="sm"
        variant="ghost"
        value={deviceContext() || null}
        options={scopeDeviceOptions()}
        accessibilityLabel="settings-scope-chip"
        onChange={deviceId => requestDeviceScope(deviceId)}
      />
    </If>
  );
}

function SettingsNavigationPanel(props: { compact?: boolean; docked?: boolean }) {
  const metrics = settingsNavigationMetrics;
  const highlighted = signal<string | null>(null);
  const activeNode = signal<ViewRef | null>(null);
  const focused = signal(false);
  const composing = signal(false);
  const dirtyPages = computed(() => {
    const pages = new Set(dirtyFields().flatMap(field => {
      const section = sectionOfField(field);
      return section ? [resolveSettingsPage(section.page)] : [];
    }));
    if (acpJsonDirty()) pages.add("external-agents");
    if (mcpJsonDirty() || mcpDraftDirty() || mcpImportDirty()) pages.add("mcp");
    return pages;
  });
  const searchMode = () => settingsSearchQuery().trim().length > 0;
  const inset = () => props.compact ? layout.phoneGutter : metrics.padding;
  const rowRefs = new Map<string, ViewRef>();
  let input: InputRef | null = null;
  let viewport: ScrollRef | null = null;

  const highlight = (hit: SettingsSearchHit | undefined, reveal = false) => {
    const node = hit ? rowRefs.get(hit.key) ?? null : null;
    highlighted.set(hit?.key ?? null);
    activeNode.set(node);
    if (reveal) node?.reveal({ vertical: "nearest", animated: false });
  };
  const edit = (value: string) => {
    settingsSearchQuery.set(value);
    highlight(undefined);
    viewport?.scrollTo({ y: 0, animated: false });
  };
  const clear = () => { edit(""); input?.focus(); };
  const submit = () => {
    if (composing()) return;
    const hits = settingsSearchResults();
    const hit = hits.find(entry => entry.key === highlighted()) ?? (hits.length === 1 ? hits[0] : undefined);
    if (hit) openSettingsSearchHit(hit);
  };

  const move = ({ keystroke }: { keystroke: string }) => {
    const hits = settingsSearchResults();
    const at = hits.findIndex(hit => hit.key === highlighted());
    if (keystroke === "home") highlight(hits[0], true);
    else if (keystroke === "end") highlight(hits.at(-1), true);
    else if (keystroke === "down") highlight(hits[Math.min(hits.length - 1, at + 1)], true);
    else highlight(at > 0 ? hits[at - 1] : undefined, true);
  };
  const searching = () => searchMode() && !pendingNavigation();
  bindPickerNavigation(focused, composing, () => searching() && settingsSearchResults().length > 0,
    { up: move, down: move, home: move, end: move });
  effect(() => focused() && !composing() && searching()
    ? keymap.bind("escape", clear, { when: "always", overFocused: true })
    : undefined);
  cleanup(() => {
    focused.set(false);
    composing.set(false);
  });

  return (
    <View style={{ flex: 1, minHeight: 0, minWidth: 0, gap: props.docked || props.compact ? space.sm : metrics.gap,
      paddingTop: props.compact ? 0 : props.docked ? space.xs : inset() }}>
      <View style={{ flexShrink: 0, paddingHorizontal: inset() }}>
        <SearchField value={settingsSearchQuery()} onChange={edit} onSubmit={submit} onClear={clear}
          surface={props.compact ? "filter" : undefined}
          pill={props.compact ? false : undefined}
          inputRef={node => { input = node; }}
          onFocus={() => focused.set(true)}
          onBlur={() => {
            focused.set(false);
            composing.set(false);
          }}
          onCompositionChange={value => composing.set(value)}
          accessibilityExpanded={searchMode()} accessibilityActiveDescendant={activeNode()}
          placeholder={tr("settings.search.placeholder")} size="sm"
          accessibilityLabel={props.compact ? "settings-compact-search" : "settings-search"} />
      </View>
      <Scroll wheelLineHeight={desktopWheelLineHeight()} smoothWheel ref={node => { viewport = node; }} testID="settings-navigation-scroll"
        style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled"
        contentStyle={{ paddingHorizontal: inset(), paddingBottom: space.xl + (props.docked ? 0 : settingsScrollBottomInset()) }}>
        <If when={searchMode()} else={
          <View style={{ gap: props.compact ? space.lg : space.md }}>
            <Each of={SETTINGS_PAGE_GROUPS} key={group => group.id}>
              {group => {
                const heading = () => tr(group().labelKey);
                const extra = () => group().id === "device" ? <DeviceScopeChip /> : undefined;
                return <View testID={"settings-page-group-" + group().id}>
                  <If when={props.compact} else={<SettingsNavGroupLabel label={heading()} extra={extra()} docked={props.docked} />}>
                    <SectionHeader title={heading()} extra={extra()} />
                  </If>
                  <View style={props.compact ? insetGroupStyle() : { gap: space.hair }}>
                    <Each of={visibleSettingsPages(group())} key={entry => entry.id}>
                      {(entry, index) => <SettingsNavRow
                        label={tr(entry().labelKey)} icon={entry().icon} compact={props.compact} docked={props.docked} first={index() === 0}
                        active={!props.compact && selectedSettingsPage() === entry().id} dirty={dirtyPages().has(entry().id)}
                        accessibilityLabel={(props.compact ? "settings-compact-page-" : "nav-settings-page-") + entry().id}
                        onPress={() => requestSettingsPage(entry().id)} /> }
                    </Each>
                  </View>
                </View>;
              }}
            </Each>
          </View>
        }>
          <If when={settingsSearchResults().length > 0} else={
            <Text style={{ ...textStyle("caption"), textAlign: "center", padding: space.md }}>
              {tr("settings.search.empty")}
            </Text>
          }>
            <View role="listbox" style={props.compact ? insetGroupStyle() : { gap: space.hair }}>
              <Each of={settingsSearchResults()} key={hit => hit.key}>
                {(hit, index) => <SettingsNavRow
                  label={hit().anchor ? hit().context + " › " + hit().label : hit().context}
                  secondary={hit().detail} icon={hit().icon} query={settingsSearchQuery()}
                  compact={props.compact} docked={props.docked} first={index() === 0}
                  active={!props.compact && selectedSettingsPage() === hit().pageId && (hit().anchor ?? null) === activeSettingsAnchor()}
                  dirty={dirtyPages().has(hit().pageId)} highlighted={highlighted() === hit().key}
                  accessibilityLabel={(props.compact ? "settings-compact-hit-" : "settings-search-hit-") + hit().key.replace(/:/g, "-")}
                  onHighlight={() => highlight(hit())} onPress={() => openSettingsSearchHit(hit())}
                  rowRef={node => {
                    const key = hit().key;
                    if (node) rowRefs.set(key, node); else rowRefs.delete(key);
                    if (highlighted() === key) activeNode.set(node);
                  }} /> }
              </Each>
            </View>
          </If>
        </If>
      </Scroll>
    </View>
  );
}

// ── wave22-p5: Preferences › Shortcuts ────────────────────────────────────────

function KeyCaps(props: { keystroke: string }) {
  const label = (): string => {
    try {
      return keymap.label(props.keystroke);
    } catch {
      return props.keystroke;
    }
  };
  const tokens = () => splitKeyHintTokens(label());
  return (
    <View
      accessibilityLabel={label()}
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: keyHintTokenGap(tokens(), space.xs),
        paddingHorizontal: space.chip,
        minHeight: space.xxl,
        borderRadius: radii.sm,
        borderWidth: 1,
        borderColor: palette().borderSubtle,
        backgroundColor: palette().surfaceTertiary,
      }}
    >
      <Each of={tokens()} key="index">
        {part => (
          <Text style={textStyle("label", { color: palette().textSecondary, tabular: true })}>{part()}</Text>
        )}
      </Each>
    </View>
  );
}

async function storeShortcut(definition: ShortcutDefinition, keystroke: string): Promise<void> {
  const reserved = keystrokeReservedReason(keystroke);
  if (reserved) {
    shortcutNotice.set(tr(reserved === "browser" ? "shortcuts.reservedByBrowser" : "shortcuts.reservedBySystem"));
    return;
  }
  const taken = shortcutUsing(keystroke, definition.id);
  if (taken) {
    shortcutNotice.set(tr("shortcuts.conflict", { action: tr(taken.labelKey) }));
    return;
  }
  try {
    await setShortcut(definition.id, keystroke);
    shortcutNotice.set("");
  } catch (error) {
    shortcutNotice.set(localizeHostError(error instanceof Error ? error.message : String(error)));
  } finally {
    shortcutRecording.set(null);
  }
}

function ShortcutRecorder(props: { definition: ShortcutDefinition }) {
  cleanup(() => {
    if (shortcutRecording() === props.definition.id) shortcutRecording.set(null);
  });
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
      <View
        ref={node => node?.focus()}
        focusable={true}
        captureKeys="all"
        accessibilityLabel={`shortcut-recorder-${props.definition.id}`}
        onKeyDown={event => {
          if (event.key === "Escape") {
            shortcutRecording.set(null);
            return;
          }
          const keystroke = keystrokeFromKeyEvent(event);
          if (keystroke) void storeShortcut(props.definition, keystroke);
        }}
        onBlur={() => {
          if (shortcutRecording() === props.definition.id) shortcutRecording.set(null);
        }}
        style={{
          paddingHorizontal: space.sm,
          minHeight: compactLayout() ? layout.touchTarget : controlHeight.sm,
          justifyContent: "center",
          borderRadius: radii.md,
          borderWidth: 1,
          borderColor: palette().accent,
        }}
      >
        <Text style={textStyle("label", { color: palette().textSecondary })}>{tr("shortcuts.recording")}</Text>
      </View>
      <IconButton
        icon="close"
        size="sm"
        tooltip={tr("common.cancel")}
        accessibilityLabel={`shortcut-cancel-${props.definition.id}`}
        onPress={() => shortcutRecording.set(null)}
      />
    </View>
  );
}

function ShortcutRow(props: { definition: ShortcutDefinition; first: boolean }) {
  const overridden = () => props.definition.id in keybindingOverrides();
  return (
    <SettingsRow label={tr(props.definition.labelKey)} first={props.first}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, marginLeft: "auto" }}>
        <If
          when={shortcutRecording() === props.definition.id}
          else={
            <>
              <View accessibilityLabel={`shortcut-keys-${props.definition.id}`}>
                <KeyCaps keystroke={effectiveKeystroke(props.definition)} />
              </View>
              <If when={keystrokeReservedReason(effectiveKeystroke(props.definition))}>
                {reason => (
                  <Text style={{ color: palette().textMuted, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.4) }}>
                    {tr(reason() === "browser" ? "shortcuts.reservedByBrowser" : "shortcuts.reservedBySystem")}
                  </Text>
                )}
              </If>
              <Button
                label={tr("shortcuts.change")}
                variant="ghost"
                size="sm"
                accessibilityLabel={`shortcut-change-${props.definition.id}`}
                onPress={() => {
                  shortcutNotice.set("");
                  shortcutRecording.set(props.definition.id);
                }}
              />
            </>
          }
        >
          <ShortcutRecorder definition={props.definition} />
        </If>
        <If when={overridden()}>
          <IconButton
            icon="undo"
            size="sm"
            tooltip={tr("shortcuts.reset")}
            accessibilityLabel={`shortcut-reset-${props.definition.id}`}
            onPress={() => void resetShortcut(props.definition.id).catch(() => undefined)}
          />
        </If>
      </View>
    </SettingsRow>
  );
}

function ShortcutsSection() {
  void loadKeybindings();
  return (
    <SettingsGroup
      id="shortcuts"
      title={tr("settings.shortcuts.title")}
      hideTitle={repeatsPageTitle(tr("settings.shortcuts.title"))}
      description={tr("shortcuts.body")}
      notice={shortcutNotice()}
      onDismissNotice={() => shortcutNotice.set("")}
      extra={
        <If when={Object.keys(keybindingOverrides()).length > 0}>
          <Button
            label={tr("shortcuts.resetAll")}
            variant="ghost"
            size="sm"
            accessibilityLabel="shortcut-reset-all"
            onPress={() => void resetAllShortcuts().catch(() => undefined)}
          />
        </If>
      }
    >
      <Each of={[...SHORTCUT_DEFINITIONS]} key={definition => definition.id}>
        {(definition, index) => <ShortcutRow definition={definition()} first={index() === 0} />}
      </Each>
    </SettingsGroup>
  );
}

// ── wave22-p5: Device › Browser and desktop control › permissions ─────────────

const COMPUTER_PERMISSION_LABELS: Record<string, MessageKey> = {
  accessibility: "computerUse.kind.accessibility",
  screen_recording: "computerUse.kind.screenRecording",
  input_posting: "computerUse.kind.inputPosting",
  input_monitoring: "computerUse.kind.inputMonitoring",
};

const COMPUTER_PERMISSION_STATES: Record<string, MessageKey> = {
  granted: "computerUse.state.granted",
  required: "computerUse.state.required",
  session_required: "computerUse.state.sessionRequired",
  not_required: "computerUse.state.notRequired",
  unavailable: "computerUse.state.unavailable",
};

// Keep the field registry as the single owner of paths, defaults and search entries.
const controlFields = SETTINGS_SECTIONS.find(section => section.id === "tools")!.fields;
const preferredBrowser = controlFields.find(field => field.id === "preferred-browser")!;

function controlDeviceLabel(): string {
  const os = computerUseStatus()?.platform;
  const platform = os === "macos" ? "macOS" : os === "windows" ? "Windows" : os === "linux" ? "Linux" : os;
  return [scopeDeviceName(), platform].filter(Boolean).join(" · ");
}

function BrowserSettings() {
  return (
    <Anchor id="tools">
      <SectionNoticeBanner notice={sectionNotice("tools")} onDismiss={() => setSectionNotice("tools", "")} />
      <ExternalBrowserSection preference={String(fieldDisplay(preferredBrowser) || preferredBrowser.emptyMeans)}
        saving={fieldSaving(preferredBrowser)} onRefresh={() => void loadBrowserChoices(true)}>
        <FieldRow spec={preferredBrowser} first disabled={externalBrowserAction() !== null || externalBrowserUnsupported()} />
        <FieldRow spec={controlFields.find(field => field.id === "browser-control-auto-connect")!} disabled={externalBrowserUnsupported()} />
      </ExternalBrowserSection>
    </Anchor>
  );
}

function permissionDescription(row: ComputerPermissionRow): string | undefined {
  const platform = computerUseStatus()?.platform;
  if (row.kind === "accessibility") {
    if (platform === "windows") return tr("computerUse.help.windowsInput");
    if (platform === "linux") return tr("computerUse.help.linuxAccess");
    if (platform === "macos") return tr("computerUse.help.access");
  }
  if (row.kind === "screen_recording") {
    if (platform === "windows") {
      if (row.state !== "unavailable") return tr("computerUse.help.windowsCapture");
      // Earlier hosts distinguish an unavailable desktop and missing graphics capture in detail only.
      if (row.detail?.startsWith("Windows interactive desktop")) return tr("computerUse.help.windowsLocked");
      if (row.detail?.startsWith("Windows Graphics Capture")) return tr("computerUse.help.windowsUnsupported");
      return tr("computerUse.help.windowsUnavailable");
    }
    if (platform === "macos") return tr(row.state === "unavailable"
      ? "computerUse.help.unlock" : "computerUse.help.capture");
    if (platform === "linux") return tr("computerUse.help.linuxCapture");
  }
  if (platform === "linux" && row.kind === "input_posting") return tr("computerUse.help.linuxInput");
  return row.detail && localizeHostError(row.detail);
}

function ComputerPermissionRowView(props: { row: () => ComputerPermissionRow }) {
  const label = () => {
    if (computerUseStatus()?.platform === "windows") {
      if (props.row().kind === "accessibility") return tr("computerUse.inputControl");
      if (props.row().kind === "screen_recording") return tr("computerUse.captureDisplay");
    }
    const key = COMPUTER_PERMISSION_LABELS[props.row().kind];
    return key ? tr(key) : props.row().kind;
  };
  const stateWord = () => {
    const key = COMPUTER_PERMISSION_STATES[props.row().state];
    return key ? tr(key) : props.row().state;
  };
  const needsAction = () => props.row().state === "required" || props.row().state === "session_required";
  return (
    <SettingsRow label={label()} description={permissionDescription(props.row())}>
      <View
        style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, marginLeft: "auto" }}
        testID={`computer-use-${props.row().kind}`}
      >
        <Text style={textStyle("caption", { color: needsAction() || props.row().state === "unavailable" ? stateColor("needs_you") : palette().textSecondary })}>
          {stateWord()}
        </Text>
        <If when={needsAction() && props.row().requestable}>
          <Button
            label={tr("computerUse.requestAccess")}
            tooltip={tr("computerUse.request", { permission: label() })}
            variant="outline"
            size="sm"
            loading={computerUseBusy() === props.row().kind}
            disabled={Boolean(computerUseBusy()) || computerUseState() === "loading"}
            testID={`computer-use-request-${props.row().kind}`}
            accessibilityLabel={`${stateWord()} · ${tr("computerUse.request", { permission: label() })}`}
            onPress={() => void requestComputerPermission(props.row().kind)}
          />
        </If>
        <If when={needsAction() && Boolean(props.row().settingsUrl)}>
          <Button
            label={tr("computerUse.openSettings")}
            variant="ghost"
            size="sm"
            disabled={Boolean(computerUseBusy()) || computerUseState() === "loading"}
            testID={`computer-use-open-${props.row().kind}`}
            accessibilityLabel={`${tr("computerUse.openSettings")} · ${label()}`}
            onPress={() => void openComputerUseSettings(props.row().kind)}
          />
        </If>
      </View>
    </SettingsRow>
  );
}

interface ExternalControlSettings {
  enabled: boolean;
  listening: boolean;
  port: number;
  endpoint: string;
  error: string | null;
  token: string | null;
  grants: { id: string; name: string; workspaceIds: string[]; origin: string | null }[];
  workspaces: { id: string; name: string }[];
}

type ExternalControlRequest =
  | { operation: "status" }
  | { operation: "setEnabled"; enabled: boolean; port: number }
  | { operation: "issue"; name: string; workspaceIds: string[]; origin?: string }
  | { operation: "revoke"; id: string };

function ExternalControlSection() {
  const compact = ConfigFormCompactContext();
  const settings = signal<ExternalControlSettings | null>(null);
  const busy = signal(false);
  const notice = signal("");
  const port = signal("");
  const name = signal("");
  const origin = signal("");
  const selected = signal<string[]>([]);
  const menuOpen = signal(false);
  const menuAnchor = signal<ViewRef | null>(null);
  const workspaces = () => settings()?.workspaces ?? [];
  const allSelected = () => workspaces().length > 0 && selected().length === workspaces().length;
  const selectionLabel = () => {
    if (workspaces().length === 0) return tr("externalControl.noWorkspaces");
    if (selected().length === 0) return tr("common.selectEllipsis");
    if (selected().length === 1) return workspaces().find(ws => ws.id === selected()[0])!.name;
    return tr("externalControl.selectedCount", { count: formatCount(selected().length) });
  };
  let mounted = true;
  cleanup(() => { mounted = false; });
  const validPort = () => /^\d+$/.test(port()) && Number(port()) >= 1 && Number(port()) <= 65535;

  async function run(request: ExternalControlRequest) {
    if (busy()) return;
    busy.set(true);
    notice.set("");
    try {
      const result = await invokeCommand<ExternalControlSettings>("desktop_external_control", request);
      if (!mounted) return;
      selected.update(ids => ids.filter(id => result.workspaces.some(ws => ws.id === id)));
      settings.set(result);
      port.set(String(result.port));
      if (request.operation === "issue") {
        name.set("");
        origin.set("");
        selected.set([]);
      }
    } catch (error) {
      if (mounted) notice.set(isCommandUnavailable(error, "desktop_external_control")
        ? tr("settings.notice.hostUpdateRequired") : errorMessageOf(error));
    } finally {
      if (mounted) busy.set(false);
    }
  }

  void run({ operation: "status" });
  return (
    <SettingsGroup id="external-control" title={tr("externalControl.title")}
      description={tr("externalControl.description")}>
      <If when={notice() || settings()?.error}>
        {error => <FloatingNotice tone="danger" message={localizeHostError(error())}
          action={<Button size="sm" label={tr("common.retry")} disabled={busy() || (!!settings()?.enabled && !validPort())}
            onPress={() => void run(settings()?.enabled && !settings()?.listening
              ? { operation: "setEnabled", enabled: true, port: Number(port()) } : { operation: "status" })} />} />}
      </If>
      <SettingsRow first label={tr("externalControl.enable")}>
        <ToggleSwitch accessibilityLabel="external-control-enabled" value={settings()?.enabled === true}
          disabled={!settings() || busy() || !validPort()}
          onChange={enabled => void run({ operation: "setEnabled", enabled, port: Number(port()) })} />
      </SettingsRow>
      <If when={settings() && !settings()?.listening}>
        <SettingsRow wrap={false} label={tr("externalControl.port")}>
          <TextField size="sm" style={{ width: 96, maxWidth: "100%" }} value={port()} onChange={value => port.set(value)} accessibilityLabel="external-control-port" />
        </SettingsRow>
      </If>
      <If when={settings()?.listening}>
        <View>
          <SettingsRow wrap={false} label={tr("externalControl.endpoint")}>
            <Text style={textStyle("mono")}>{settings()?.endpoint}</Text>
          </SettingsRow>
          <SettingsRow wrap={false} label={tr("externalControl.name")}>
            <TextField size="sm" style={{ width: 220, maxWidth: "100%" }} value={name()} onChange={value => name.set(value)} accessibilityLabel="external-control-name" />
          </SettingsRow>
          <SettingsRow wrap={false} label={tr("externalControl.workspaces")}>
            <View ref={menuAnchor.set} style={{ maxWidth: "100%" }}>
              <Button label={selectionLabel()} variant="outline" size="sm" trailingIcon="chevron-down"
                accessibilityLabel="external-control-workspaces" disabled={busy() || !workspaces().length}
                onPress={() => menuOpen.set(!menuOpen())} />
            </View>
            <DropdownMenu open={menuOpen()} anchor={menuAnchor()} align="end" onClose={() => menuOpen.set(false)}
              items={[
                {
                  id: "all", label: tr("shell.menu.selectAll"), active: allSelected(), keepOpenOnSelect: true,
                  onSelect: () => selected.set(allSelected() ? [] : workspaces().map(ws => ws.id)),
                },
                ...workspaces().map((ws, index) => ({
                  id: `workspace-${ws.id}`, label: ws.name, separator: index === 0,
                  active: selected().includes(ws.id), keepOpenOnSelect: true,
                  onSelect: () => selected.update(ids => ids.includes(ws.id)
                    ? ids.filter(id => id !== ws.id) : [...ids, ws.id]),
                })),
              ]} />
          </SettingsRow>
          <SettingsRow stacked label={tr("externalControl.origin")} description={tr("externalControl.originHint")}>
            <TextField value={origin()} onChange={value => origin.set(value)} accessibilityLabel="external-control-origin" />
          </SettingsRow>
          <View style={{ alignItems: "flex-end", paddingHorizontal: configRowInset(compact()), paddingBottom: space.md }}>
            <Button label={tr("externalControl.issue")} accessibilityLabel="external-control-issue"
              disabled={busy() || !name().trim() || selected().length === 0}
              onPress={() => void run({ operation: "issue", name: name().trim(), workspaceIds: selected(), origin: origin().trim() || undefined })} />
          </View>
          <If when={settings()?.token}>
            {token => <SettingsRow stacked label={tr("externalControl.token")} description={tr("externalControl.tokenHint")}>
              <Text accessibilityLabel="external-control-token" style={textStyle("body")}>{token()}</Text>
              <Button label={tr("common.copy")} onPress={() => void Clipboard.writeText(token()).then(
                () => pushToast(tr("common.copied"), "success"), error => notice.set(errorMessageOf(error)))} />
            </SettingsRow>}
          </If>
        </View>
      </If>
      <Each of={settings()?.grants ?? []} key={grant => grant.id}>
        {grant => <SettingsRow label={grant().name}
          description={grant().workspaceIds.map(id => settings()?.workspaces.find(ws => ws.id === id)?.name ?? id).join(", ")}>
          <Button label={tr("externalControl.revoke")} disabled={busy()}
            onPress={() => void run({ operation: "revoke", id: grant().id })} />
        </SettingsRow>}
      </Each>
    </SettingsGroup>
  );
}

function ComputerUseSection() {
  effect(() => {
    deviceContext();
    backendConnection();
    untracked(() => {
      resetComputerUse();
      void loadComputerUseStatus();
    });
  });
  const loading = () => computerUseState() === "loading";
  return (
    <SettingsGroup id="computer-use" title={tr("computerUse.title")}
      notice={computerUseState() === "failed" ? "" : computerUseNotice()}
      onDismissNotice={() => computerUseNotice.set("")}
      extra={<IconButton icon="refresh" size="sm" tooltip={tr("computerUse.refresh")}
        disabled={loading() || Boolean(computerUseBusy())}
        accessibilityLabel="computer-use-refresh" onPress={() => void loadComputerUseStatus()} />}>
      <FieldRow spec={controlFields.find(field => field.id === "computer-use")!} first disabled={computerUseState() === "unsupported"} />
      <If when={computerUseState() === "unsupported"}>
        <SettingsRow label={unsupportedOnDevice()} />
      </If>
      <If when={loading() && !computerUseStatus()}><SettingsLoadingLine /></If>
      <If when={computerUseState() === "failed"}>
        <SettingsRow label={tr("computerUse.readFailed")} description={localizeHostError(computerUseNotice())}>
          <Button size="sm" variant="ghost" label={tr("common.retry")} onPress={() => void loadComputerUseStatus()} />
        </SettingsRow>
      </If>
      <Each of={computerUseStatus()?.permissions ?? []} key={row => row.kind}>
        {row => <ComputerPermissionRowView row={row} />}
      </Each>
    </SettingsGroup>
  );
}

// ── Device › Diagnostics › settings export and import ──

async function exportSettingsToClipboard(): Promise<void> {
  try {
    await copyConfigExport();
    pushToast(tr("configTransfer.copied", { device: scopeDeviceName() || tr("configTransfer.thisDevice") }), "success");
  } catch (error) {
    pushToast(localizeHostError(error instanceof Error ? error.message : String(error)), "error");
  }
}

async function runConfigImport(): Promise<void> {
  const outcome = await importConfigText();
  if (outcome?.success) {
    pushToast(
      outcome.warnings.length > 0
        ? tr("configTransfer.importedWithWarnings", { count: outcome.warnings.length })
        : tr("configTransfer.imported"),
      "success",
    );
    void loadSettingsValues();
  }
}

function configImportErrorText(): string {
  const code = configImportError();
  if (code === "invalidJson") return tr("configTransfer.invalidJson");
  if (code === "tooLarge") return tr("configTransfer.tooLarge");
  if (code === "failed") return tr("configTransfer.failed");
  return localizeHostError(code);
}

function ConfigImportDialog() {
  return (
    <ModalDialog
      open={configImportOpen()}
      title={tr("configTransfer.importTitle")}
      subtitle={tr("configTransfer.importBody", { device: scopeDeviceName() || tr("configTransfer.thisDevice") })}
      size="md"
      accessibilityLabel="config-import-dialog"
      onClose={() => closeConfigImport()}
      footer={
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, flex: 1 }}>
          <Button
            label={tr("configTransfer.chooseFile")}
            variant="ghost"
            size="sm"
            leadingIcon="file"
            accessibilityLabel="config-import-choose"
            onPress={() => void pickConfigFile().catch(() => undefined)}
          />
          <View style={{ flex: 1 }} />
          <Button label={tr("common.cancel")} variant="secondary" size="sm" onPress={() => closeConfigImport()} />
          <Button
            label={tr("configTransfer.import")}
            variant="primary"
            size="sm"
            loading={configTransferBusy() === "import"}
            disabled={!configImportText().trim()}
            accessibilityLabel="config-import-confirm"
            onPress={() => void runConfigImport()}
          />
        </View>
      }
    >
      <View style={{ gap: space.sm }}>
        <If when={configImportName()}>
          <Text style={textStyle("caption", { color: palette().textMuted })}>{configImportName()}</Text>
        </If>
        <TextField
          multiline
          monospace
          minHeight={space.x6l * 2}
          placeholder={tr("configTransfer.pastePlaceholder")}
          value={configImportText()}
          accessibilityLabel="config-import-text"
          onChange={value => configImportText.set(value)}
        />
        <If when={configImportError()}>
          <Text accessibilityLabel="config-import-error" style={textStyle("caption", { color: stateColor("failed") })}>
            {configImportErrorText()}
          </Text>
        </If>
      </View>
    </ModalDialog>
  );
}

function ConfigTransferSection() {
  return (
    <SettingsGroup id="config-transfer" title={tr("configTransfer.title")}>
      <SettingsRow label={tr("configTransfer.export")} description={tr("configTransfer.exportBody")} first={true}>
        <Button
          label={tr("configTransfer.copy")}
          variant="secondary"
          size="sm"
          loading={configTransferBusy() === "export"}
          accessibilityLabel="config-export-copy"
          onPress={() => void exportSettingsToClipboard()}
        />
      </SettingsRow>
      <SettingsRow label={tr("configTransfer.importRow")} description={tr("configTransfer.importRowBody")}>
        <Button
          label={tr("configTransfer.importEllipsis")}
          variant="secondary"
          size="sm"
          accessibilityLabel="config-import-open"
          onPress={() => openConfigImport()}
        />
      </SettingsRow>
      <ConfigImportDialog />
    </SettingsGroup>
  );
}

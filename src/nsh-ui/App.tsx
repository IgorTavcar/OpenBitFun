import {
  batch,
  cleanup,
  Clipboard,
  computed,
  effect,
  ErrorBoundary,
  keyboardFrame,
  keymap,
  lifecycle,
  mount,
  PanResponder,
  platform,
  safeArea,
  Scroll,
  signal,
  Text,
  View,
  type JSX,
  type Point,
  type PressEvent,
  type ScrollRef,
  type ViewRef,
  untracked,
} from "nsh";
import { Button as NativeButton, TitleBar } from "nsh/base";
import {
  backendConnection,
  bindWindowShell,
  closeWindow,
  connectionError,
  connectionState,
  entryDeviceId,
  fleetActive,
  fleetHandshakePending,
  hideMainWindowAfterCloseRequest,
  inAppUpdatesAvailable,
  initWindowChrome,
  invokeCommand,
  listenEvent,
  minimizeMainWindowToTray,
  minimizeWindow,
  nativeWindow,
  onMainWindowCloseRequest,
  openHostEventChannel,
  pageDrawsWindowControls,
  quitApplication,
  settleFleetHandshake,
  shellMenuShortcutIds,
  startShellIntegration,
  startWindowDrag,
  toggleWindowFullscreen,
  toggleWindowMaximize,
  trafficLightInsetPx,
  usesNativeDragRegions,
  windowControlsRightInsetPx,
  windowFullscreen,
  windowMaximized,
  windowPlatform,
  windowShellId,
} from "./src/bridge";
import { SessionWhiteboard } from "./src/ui/SessionWhiteboard";
import { bindWhiteboardInspector } from "./src/sessionWhiteboard";
import { CaptionActionStrip, SceneAtWindowTop, SceneCaptionInset, SceneLeadingNavigation, SceneToolbarBottomPadding, SceneWorkbenchTabs } from "./src/ui/titleBar";
import { ToolbarSeparator } from "./src/ui/Toolbar";
import { closeActiveWorkbenchTab, moveWorkbenchSelection, trackWorkbenchTabs, workbenchTabCount, WorkbenchTabs } from "./src/ui/workbenchTabs";
import { UiTheme } from "../../design-system/packages/nsh-ui/src/appearance";
import { WorkbenchCanvas } from "../../design-system/packages/nsh-ui/src/workbench";
import { ScrollArea } from "../../design-system/packages/nsh-ui/src/content";
import { MobileTabBar, SideDrawer } from "../../design-system/packages/nsh-ui/src/mobile";
import { NavigationItem, NavigationLabel, NavigationPanel, PillTabs, SplitViewSurface, ToolbarGroup } from "../../design-system/packages/nsh-ui/src/navigation";
import { initialUrlScene, installSystemBack } from "./src/navigationHistory";
import { subscribeAgentEvents } from "./src/agentEvents";
import { installBackendResync } from "./src/backendResync";
import { installControlPresenter, presentControlTarget, resolveControlDestination,
  type ControlDestination, type ControlPresenterActions } from "./src/controlPresenter";
import { capabilitySearchItems, ensureCapabilityCatalogLoaded } from "./src/capabilitySearch";
import { installServedBackend } from "./src/servedBackend";
import { controllerPort } from "./src/controller/controllerPort";
import { SessionActionDialogs } from "./src/ui/sessionActions";
import { WorkspaceActionDialogs, workspaceGlyphIcon } from "./src/ui/workspaceActions";
import {
  applyControllerUiUpdate,
  controllerUiUpdate,
  controllerUiUpdating,
  dismissControllerUiUpdate,
  signOutController,
} from "./src/controller/controllerStore";
import { ControllerShell } from "./src/controller/ControllerShell";
import { loadLocalDeviceId, localDeviceId } from "./src/devicePrefsStore";
import { basename, formatPercent } from "./src/format";
import {
  isAuthRequiredError,
  localizeHostError,
  tr,
  type MessageKey,
} from "./src/i18n";
import { accountDisplay } from "./src/accountDisplay";
import {
  accountStatus,
  isAccountSignedIn,
  loadAccountState,
  signOutAccount,
} from "./src/homeStore";
import { pendingPermissions, startPermissionPrompts } from "./src/permissionStore";
import { startQuestionPrompts } from "./src/userQuestionStore";
import { loadBtwClosePreference, sideQuestionOpen } from "./src/btwStore";
import {
  activeScene,
  activeSessionId,
  activeWorkspace,
  AUX_DEFAULT_HEIGHT,
  AUX_DEFAULT_WIDTH,
  AUX_MAX_HEIGHT,
  AUX_MAX_WIDTH,
  AUX_MIN_HEIGHT,
  AUX_MIN_WIDTH,
  auxOwnerPane,
  auxPaneDisplayMode,
  auxPaneHeight,
  auxPaneMaximized,
  auxPaneOpen,
  auxPaneOverlayWidth,
  auxPaneSide,
  auxPaneTab,
  auxPaneWidth,
  canGoBack,
  canGoForward,
  clearError,
  collapsedWorkspaces,
  deleteSessionRow,
  deviceContext,
  drawerOpen,
  goBackScene,
  goForwardScene,
  initAppLocale,
  lastError,
  libraryTab,
  forgetRecentWorkspace,
  loadMoreSessions,
  loadShellLayout,
  loadWorkspaces,
  NAV_COLLAPSE_WIDTH,
  NAV_DEFAULT_WIDTH,
  navWidth,
  navigateScene,
  openInAuxPane,
  openPathWorkspace,
  openRecentWorkspace,
  flushShellLayout,
  persistShellLayout,
  recentWorkspaces,
  renameSession,
  runningTurns,
  selectSession,
  sessionGrouping,
  sessionHasMore,
  sessionTotal,
  splitPaneOpen,
  setAuxOwnerPane,
  setAuxPaneHeight,
  setAuxPaneMaximized,
  setAuxPaneOverlayWidth,
  setAuxPaneSide,
  setAuxPaneWidth,
  setNavWidth,
  SESSION_PANE_MIN_WIDTH,
  swapAuxPanes,
  toggleAuxDockBottom,
  toggleAuxPane,
  toggleDrawer,
  workspaces,
  workspacesLoaded,
  type AuxPaneSide,
  type AuxPaneTab,
  type SceneId,
  resolveSceneAlias,
  landingScene,
  navHistory,
  replaceCurrentScene,
  resetNavigation,
} from "./src/state";
import {
  APPEARANCE_PRESETS,
  SurfaceContext,
  appearanceId,
  appearanceMode,
  concentricRadius,
  componentAppearance,
  componentChromeAppearance,
  controlHeight,
  designControlColors,
  elevationShadow,
  fontMono,
  fontSans,
  inputFontSans,
  isLightAppearance,
  palette,
  radii,
  resolvedScheme,
  selectAppearancePreset,
  syncGlobalNativeTheme,
  textLineHeight,
  textSize,
  textTracking,
  type AppearanceId,
  compactLayout,
  usesPhoneLayout,
  layout,
  macToolbarBottomPadding,
  macWindowControlsInset,
  space,
  textStyle,
  touchSlop,
  uiFontScale,
} from "./src/theme";
import { applyAppearance, loadAppearance, syncAppearanceFromHost } from "./src/themeStore";
import { loadFontPreference, loadLocalFontPreference } from "./src/fontPreferenceStore";
import { loadContentWidth, syncContentWidthFromHost } from "./src/contentWidthStore";
import { selectedSidebarNavId, sidebarNavEntryById, type SidebarNavEntry } from "./src/sidebarNavigation";
import {
  effectiveSidebarPins,
  loadSidebarPins,
  sidebarPinsReadOnly,
  syncSidebarPinsFromHost,
  unpinSidebarItem,
} from "./src/sidebarNavigationStore";
import { createContextMenuTrigger } from "./src/ui/touchInteraction";
import { runAfterInitialHydration } from "./src/startupScheduler";
import { initAccountSync } from "./src/accountSyncStore";
// wave24-replica: account records (agents, skills, routines, cards, pets, ...).
import { initAccountRecords } from "./src/accountRecordsStore";
import {
  bindAppShortcut,
  codeEditorFocused,
  dispatchShortcutAction,
  effectiveKeystroke,
  isCaretShortcut,
  keybindingOverrides,
  loadKeybindings,
  markdownVisualFocused,
  registerShortcutAction,
  shortcutDefinition,
  shortcutLabelFor,
  shortcutRecording,
  terminalFocused,
} from "./src/shortcutsStore"; // wave22-p5
import { closeSpacePage, installSpaceAgentSurface } from "./src/spaceViewStore"; // wave22-p4
import { ensureQuickActions } from "./src/quickActionStore";
import { reconcileActiveSessionsOnFocus, statusOfSession } from "./src/sessionStatusStore";

import { openFile, openFileAt, requestCloseTab } from "./src/fileStore";
import { closeTerminalTab, terminalId } from "./src/terminalStore";
import {
  listSessions,
  type SessionSummary,
  type WorkspaceRecord,
} from "./src/api";
import {
  closeGlobalSearch,
  openGlobalSearch,
  openGlobalSearchFromRef,
  runSearchItem,
  searchOpen,
  type SearchItem,
} from "./src/globalSearchStore";
import {
  activeRemoteWorkspace,
  authPromptOpen,
  loadSavedConnections,
  newWorkspaceModalOpen,
  openNewWorkspaceModal,
  pickDirectoryForDevice,
  portForwardModalOpen,
  quickConnectSavedConnection,
  remoteFileBrowserOpen,
  savedConnections,
  sshConnectionModalOpen,
} from "./src/sshRemoteStore";
import { Icon, type IconName } from "./src/ui/icons";
import { GlobalSearchPanel } from "./src/ui/GlobalSearchPanel";
import { ImageLightboxHost } from "./src/ui/ImageLightbox";
import {
  MOTION_DURATION,
  SelectionCapsule,
  SmoothSwap,
  createDirectionTracker,
  createSheetMotion,
  dockedPaneEnterMotion,
  dockedPaneEnterSpec,
  paintTransition,
  pressTransition,
  tactileActiveStyle,
  type CapsuleFrame,
} from "./src/ui/motion";
import {
  FloatingNotice,
  ContextMenuOverlay,
  DropdownMenu,
  SelectDropdown,
  ModalDialog,
  ToastHost,
  pushToast,
  registerEscapeDismiss,
  type DropdownMenuItem,
} from "./src/ui/overlays";
import {
  Badge,
  Button,
  IconButton,
  KbdHint,
  SplitHandle,
  splitDragging,
  StatusDot,
  TooltipBubble,
  dismissAllTooltips,
  focusRingStyle,
  type ControlSurface,
} from "./src/ui/primitives";
import {
  AccountAuthModal,
  onAccountAuthChanged,
  openAccountAuthModal,
} from "./src/ui/AccountAuthModal";
import { RemoteDisclaimerModal } from "./src/ui/RemoteDisclaimerModal";
import { createLazyScene } from "./src/ui/lazyScene";
import { AboutDialog, openAboutDialog, type AboutUpdateState } from "./src/ui/AboutDialog";
import { LanWebUiDialog, openLanWebUiDialog } from "./src/ui/LanWebUiDialog";
import {
  clearNotifications,
  markAllNotificationsRead,
  notifications,
  startNotifications,
  unreadNotificationCount,
} from "./src/notificationStore";
import { SessionsScene, SideQuestionCloseDialog } from "./src/scenes/SessionsScene";
import { MiniAppAuxPane } from "./src/ui/miniAppFrame";
import { expandAuxSpaceToPage, openSpace } from "./src/spaceViewStore";
import { COMPACT_CHAT_WIDTH, CompactChatWebOverlay } from "./src/compactChatWindow";
import { closeCompactChat, compactChatNativeAvailable, compactChatOpen, openCompactChat } from "./src/miniAppChatBridge";
import { SessionListScene } from "./src/scenes/SessionListScene";
import { DeviceActionDialogs } from "./src/deviceActions";
import { LibraryScopeChip } from "./src/scenes/LibraryChrome";
import { ConversationHistory, BitMatrixGlyph } from "./src/ui/jobs";
import {
  activeConversationId,
  newConversation,
  openConversation,
  startSuperagentStore,
  superagentPhase,
  superagentStatus,
} from "./src/superagentStore";
import { startAttentionStore } from "./src/attentionStore";
import { fleetUnavailable } from "./src/fleetStore";
import {
  auxPaneScopeInfo,
  auxShowScopeSwitcher,
  splitPanesHaveDifferentWorkspaces,
  type AuxPaneScopeInfo,
} from "./src/auxScope";
import { PhoneTabBar, deviceGlyphIcon, type PhoneTab } from "./src/ui/fleet";
import { PhoneMaterial } from "./src/ui/phone/PhoneMaterial";
import { PhoneNavigationBar } from "./src/ui/phone/PhoneNavigationBar";
import { PhoneEdgeBackGesture } from "./src/ui/phone/PhoneEdgeBackGesture";
import { WhiteboardRenderer } from "./src/ui/WhiteboardRenderer";
import { BrowserPageLayer, BrowserScene } from "./src/scenes/BrowserScene";
import type { SettingsPageId } from "./src/settingsStore";
import { ensureSettingsModule, openSettingsPage as openSettingsPageLazy, popSettingsCompactSubpage, settingsCompactSubpageTitle, settingsModule } from "./src/settingsNav";

const { Component: LazyOpenBitFunScene, ready: openBitFunSceneReady } = createLazyScene(() =>
  import("./src/scenes/OpenBitFunScene").then(m => m.OpenBitFunScene));
const LazyLibraryScene = createLazyScene(() => import("./src/scenes/LibraryScene").then(m => m.LibraryScene)).Component;
const LazyOverviewScene = createLazyScene(() => import("./src/scenes/OverviewScene").then(m => m.OverviewScene)).Component;
const LazyRoutinesScene = createLazyScene<{ taskBoard?: boolean }>(() => import("./src/scenes/RoutinesScene").then(m => m.RoutinesScene)).Component;
const { Component: LazyFilesScene, ready: filesSceneReady } = createLazyScene<{ compact?: boolean }>(() =>
  import("./src/scenes/FilesScene").then(m => m.FilesScene));
const { Component: LazyGitScene, ready: gitSceneReady } = createLazyScene<{ compact?: boolean }>(() =>
  import("./src/scenes/GitScene").then(m => m.GitScene));
const { Component: LazyTerminalScene, ready: terminalSceneReady } = createLazyScene<{ compact?: boolean }>(() =>
  import("./src/scenes/TerminalScene").then(m => m.TerminalScene));
const LazySettingsScene = createLazyScene<{ dockedNavigation?: boolean; shellBackButton?: boolean }>(() => ensureSettingsModule().then(m => {
  if (!m) throw new Error("SettingsScene chunk unavailable");
  return m.SettingsScene;
})).Component;
const LazySettingsNavigation = createLazyScene(() => ensureSettingsModule().then(m => {
  if (!m) throw new Error("SettingsScene chunk unavailable");
  return m.SettingsDockedNavigation;
})).Component;
const LazySshWorkspaceModals = createLazyScene(
  () => import("./src/ui/SshWorkspaceModals").then(m => m.SshWorkspaceModals),
  { overlay: true },
).Component;

const sshModalsEverOpened = signal(false);
const anySshModalOpen = computed(() =>
  newWorkspaceModalOpen() ||
  sshConnectionModalOpen() ||
  authPromptOpen() ||
  remoteFileBrowserOpen() ||
  portForwardModalOpen(),
);
// wave23-E: Super Agent gated off; the sidebar is the account's device → workspace → session tree.
import { superAgentUi } from "./src/productGates";
import { DeviceSidebarTree } from "./src/ui/deviceSidebar";
import { SidebarRow } from "./src/ui/SidebarRow";
import { SpaceShortcuts, spaceShortcutActive } from "./src/ui/SpaceShortcuts";
import { newSessionHere } from "./src/deviceTree";

// A page served by a backend connects back to it over OBP (before any command runs).
installServedBackend();
openHostEventChannel();
subscribeAgentEvents();
installBackendResync();

interface SceneMeta {
  labelKey: MessageKey;
  icon: IconName;
}

const SCENE_META: Record<SceneId, SceneMeta> = {
  openbitfun: { labelKey: "nav.superAgent", icon: "sparkles" },
  "all-sessions": { labelKey: "nav.sessions", icon: "message-circle" },
  device: { labelKey: "nav.sessions", icon: "laptop" },
  library: { labelKey: "nav.library", icon: "package" },
  home: { labelKey: "nav.superAgent", icon: "home" },
  overview: { labelKey: "nav.overview", icon: "home" },
  "task-board": { labelKey: "nav.taskBoard", icon: "clock" },
  sessions: { labelKey: "nav.sessions", icon: "message-circle" },
  assistants: { labelKey: "nav.assistants", icon: "agent" },
  agents: { labelKey: "nav.agents", icon: "cpu" },
  skills: { labelKey: "nav.skills", icon: "sparkles" },
  routines: { labelKey: "nav.routines", icon: "calendar" },
  spaces: { labelKey: "nav.spaces", icon: "shapes" },
  files: { labelKey: "nav.files", icon: "folder" },
  git: { labelKey: "nav.git", icon: "git-branch" },
  terminal: { labelKey: "nav.terminal", icon: "terminal-square" },
  browser: { labelKey: "nav.browser", icon: "globe" },
  devices: { labelKey: "nav.devices", icon: "link" },
  settings: { labelKey: "nav.settings", icon: "settings" },
};

const PRESET_LABEL_KEYS: Record<AppearanceId, MessageKey> = {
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

const PRIMARY_NAV_SCENES: ReadonlyArray<SceneId> = ["home", "sessions", "assistants"];
const STUDIO_ONLY_SCENES: ReadonlyArray<SceneId> = ["agents", "skills", "routines", "spaces"];
const WORKBENCH_NAV_SCENES: ReadonlyArray<SceneId> = ["files", "git", "terminal", "browser"];

/** The conversation inspector shares its tabs with the session toolbar. */
const AUX_TABS: ReadonlyArray<{ id: AuxPaneTab; labelKey: MessageKey; shortLabelKey?: MessageKey; icon: IconName; scene?: SceneId }> = [
  { id: "git", labelKey: "tools.changes", shortLabelKey: "tools.shortChanges", icon: "git-branch", scene: "git" },
  { id: "files", labelKey: "tools.files", icon: "folder", scene: "files" },
  { id: "terminal", labelKey: "tools.terminal", shortLabelKey: "tools.shortTerminal", icon: "terminal", scene: "terminal" },
  { id: "browser", labelKey: "tools.browser", shortLabelKey: "tools.shortBrowser", icon: "globe", scene: "browser" },
  { id: "whiteboard", labelKey: "tools.whiteboard", shortLabelKey: "tools.shortWhiteboard", icon: "shapes" },
  { id: "space", labelKey: "nav.spaces", icon: "layout-grid", scene: "spaces" },
];

interface SearchCommandDef {
  id: string;
  target: SceneId | "";
  aliases: ReadonlyArray<string>;
  labelKey: MessageKey;
  detailKey: MessageKey;
}

const SEARCH_COMMANDS: ReadonlyArray<SearchCommandDef> = [
  {
    id: "command:open-project", target: "", aliases: ["open project", "open folder"],
    labelKey: "search.actionOpenProject", detailKey: "search.actionOpenProjectDetail",
  },
  {
    id: "command:new-project", target: "", aliases: ["new project", "create project", "new workspace"],
    labelKey: "search.actionNewProject", detailKey: "search.actionNewProjectDetail",
  },
  {
    id: "command:new-session",
    target: "",
    aliases: ["new session", "new", "create", "thread"],
    labelKey: "search.cmdNewSession",
    detailKey: "search.cmdNewSessionDetail",
  },
  {
    id: "command:home",
    target: "openbitfun",
    aliases: ["openbitfun", "super agent", "home", "conversation", "new conversation"],
    labelKey: "search.cmdOpenBitFun",
    detailKey: "search.cmdOpenBitFunDetail",
  },
  {
    id: "command:sessions",
    target: "all-sessions",
    aliases: ["sessions", "all sessions", "go to sessions", "chat"],
    labelKey: "search.cmdSessions",
    detailKey: "search.cmdSessionsDetail",
  },
  {
    id: "command:assistants",
    target: "assistants",
    aliases: ["assistants", "go to assistants", "persona"],
    labelKey: "search.cmdAssistants",
    detailKey: "search.cmdAssistantsDetail",
  },
  {
    id: "command:agents",
    target: "agents",
    aliases: ["agents", "go to agents", "bots", "subagents"],
    labelKey: "search.cmdAgents",
    detailKey: "search.cmdAgentsDetail",
  },
  {
    id: "command:skills",
    target: "skills",
    aliases: ["skills", "go to skills", "marketplace"],
    labelKey: "search.cmdSkills",
    detailKey: "search.cmdSkillsDetail",
  },
  {
    id: "command:routines",
    target: "routines",
    aliases: ["routines", "go to routines", "cron", "schedule"],
    labelKey: "search.cmdRoutines",
    detailKey: "search.cmdRoutinesDetail",
  },
  {
    id: "command:overview",
    target: "overview",
    aliases: ["overview", "home", "personal overview", "首页"],
    labelKey: "search.cmdOverview",
    detailKey: "search.cmdOverviewDetail",
  },
  {
    id: "command:task-board",
    target: "task-board",
    aliases: ["task board", "todos", "tasks", "任务看板", "待办"],
    labelKey: "search.cmdTaskBoard",
    detailKey: "search.cmdTaskBoardDetail",
  },
  {
    id: "command:library",
    target: "library",
    aliases: ["library", "go to library", "资源库"],
    labelKey: "search.cmdLibrary",
    detailKey: "search.cmdLibraryDetail",
  },
  {
    id: "command:files",
    target: "files",
    aliases: ["files", "go to files", "explorer"],
    labelKey: "search.cmdFiles",
    detailKey: "search.cmdFilesDetail",
  },
  {
    id: "command:git",
    target: "git",
    aliases: ["git", "go to git", "source control", "diff"],
    labelKey: "search.cmdGit",
    detailKey: "search.cmdGitDetail",
  },
  {
    id: "command:terminal",
    target: "terminal",
    aliases: ["terminal", "go to terminal", "shell"],
    labelKey: "search.cmdTerminal",
    detailKey: "search.cmdTerminalDetail",
  },
  {
    id: "command:browser",
    target: "browser",
    aliases: ["browser", "go to browser", "web", "open browser"],
    labelKey: "search.cmdBrowser",
    detailKey: "search.cmdBrowserDetail",
  },
  {
    id: "command:spaces",
    target: "spaces",
    aliases: ["spaces", "go to spaces", "miniapps"],
    labelKey: "search.cmdSpaces",
    detailKey: "search.cmdSpacesDetail",
  },
  {
    id: "command:devices",
    target: "devices",
    aliases: ["devices", "go to devices", "by device", "remote"],
    labelKey: "search.cmdDevices",
    detailKey: "search.cmdDevicesDetail",
  },
  {
    id: "command:settings",
    target: "settings",
    aliases: ["settings", "go to settings", "preferences"],
    labelKey: "search.cmdSettings",
    detailKey: "search.cmdSettingsDetail",
  },
];

const studioGroupOpen = signal(true);
const appearanceMenuOpen = signal(false);
const appearanceTriggerRef = signal<ViewRef | null>(null);
const remoteMenuOpen = signal(false);
const remoteTriggerRef = signal<ViewRef | null>(null);
const deviceMenuOpen = signal(false);
const deviceTriggerRef = signal<ViewRef | null>(null);
const topbarWorkspaceMenuOpen = signal(false);
const topbarWorkspaceTriggerRef = signal<ViewRef | null>(null);
const workspaceActionMenuId = signal<string | null>(null);
const workspaceActionAnchor = signal<ViewRef | null>(null);
const workspaceContextPoint = signal<Point | null>(null);

const sessionActivityCount = computed(
  () => Object.keys(runningTurns()).length + pendingPermissions().length,
);

/**
 * Saved SSH hosts that are not already mounted in the Workspaces tree, avoiding
 * visually cloning an active remote workspace identically under SSH HOSTS.
 */
const unmountedSshHosts = computed(() => {
  const openConnectionIds = new Set(
    workspaces()
      .map(ws => ws.connectionId)
      .filter((id): id is string => Boolean(id)),
  );
  return savedConnections().filter(conn => !openConnectionIds.has(conn.id));
});

/** The width the sidebar drag has reached, beyond the clamp, while a drag runs. */
let navDragWidth: number | null = null;
const AUX_RESIZE_HANDLE_WIDTH = 9;

/** Re-reads this device's id and the account after a sign-in. */
function refreshAccountFacts(): void {
  void Promise.all([loadLocalDeviceId(), loadAccountState()]);
}

function handleTitlebarPressDown(event: PressEvent): void {
  if (event.clickCount >= 2) {
    toggleWindowMaximize();
    return;
  }
  startWindowDrag();
}

/**
 * How an empty stretch of a title bar moves the window. A native NSH window
 * declares the region (`desktop={{ windowDrag }}`: the system drags it and a
 * double click zooms); the Tauri webview starts the drag on the press.
 */
function titlebarDragRegionProps(): {
  desktop?: { windowDrag: boolean };
  onPressDown?: (event: PressEvent) => void;
} {
  if (!nativeWindow() || hasWindowsTitleBar()) return {};
  return usesNativeDragRegions() ? { desktop: { windowDrag: true } } : { onPressDown: handleTitlebarPressDown };
}

/** The bar around those stretches: draggable where the system drags (its buttons stay pressable). */
function titlebarBarProps(): { desktop?: { windowDrag: boolean } } {
  return !hasWindowsTitleBar() && usesNativeDragRegions() ? { desktop: { windowDrag: true } } : {};
}

function toggleStudioGroup(): void {
  studioGroupOpen.update(open => !open);
}

function toggleWorkspaceCollapsed(workspaceId: string): void {
  collapsedWorkspaces.update(cur => ({
    ...cur,
    [workspaceId]: !cur[workspaceId],
  }));
}

function expandWorkspace(workspaceId: string): void {
  if (!collapsedWorkspaces()[workspaceId]) return;
  collapsedWorkspaces.update(cur => {
    const next = { ...cur };
    delete next[workspaceId];
    return next;
  });
}

function basenameLabel(rootPath: string, name?: string): string {
  if (name && name.trim()) return name.trim();
  // `basename` reads both separators: a Windows workspace is `C:\\work\\app`.
  return basename(rootPath) || rootPath || tr("nav.workspaceFallback");
}

function sessionDisplayTitle(session: { sessionId: string; sessionName?: string }): string {
  const title = session.sessionName?.trim();
  return title && title.length > 0 ? title : session.sessionId;
}

function isLocalhostHost(host?: string | null): boolean {
  const normalized = (host ?? "").trim().toLowerCase();
  return (
    normalized === "" ||
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

/**
 * Returns the real remote host label for a workspace, filtering out the
 * `"localhost"` sentinel that Rust `WorkspaceInfoDto` attaches to every local
 * and assistant workspace.
 */
function remoteSshHost(ws: {
  workspaceKind?: string;
  connectionId?: string;
  sshHost?: string;
}): string | undefined {
  const host = (ws.sshHost ?? "").trim();
  if (!host || isLocalhostHost(host)) return undefined;
  const kind = (ws.workspaceKind ?? "").trim().toLowerCase();
  if (kind === "assistant") return undefined;
  return host;
}

function isRemoteWorkspaceRecord(ws: {
  workspaceKind?: string;
  connectionId?: string;
  sshHost?: string;
}): boolean {
  const kind = (ws.workspaceKind ?? "").trim().toLowerCase();
  if (kind === "assistant") return false;
  return Boolean(
    ws.connectionId?.trim() ||
      remoteSshHost(ws) ||
      kind === "remote" ||
      kind.includes("ssh") ||
      kind.includes("remote") ||
      kind.includes("docker") ||
      kind.includes("container") ||
      kind.includes("wsl"),
  );
}

function workspaceKindIcon(ws: {
  workspaceKind?: string;
  connectionId?: string;
  sshHost?: string;
}): IconName {
  const kind = (ws.workspaceKind ?? "").trim().toLowerCase();
  if (kind === "assistant" || kind.includes("assistant")) return "agent";
  if (kind.includes("docker") || kind.includes("container")) return "container";
  if (kind.includes("wsl")) return "terminal";
  if (isRemoteWorkspaceRecord(ws)) return "server";
  return "folder";
}

function sceneGroupKey(): string {
  switch (activeScene()) {
    case "home":
    case "openbitfun":
      return superAgentUi() ? "openbitfun" : "sessions";
    case "all-sessions":
    case "devices":
    case "device":
      // The phone's session list; a wide window lists sessions in its sidebar.
      return compactShell() ? "all-sessions" : "sessions";
    case "library":
    case "assistants":
    case "agents":
    case "skills":
    case "routines":
    case "spaces":
      return "library";
    case "files":
      return "files";
    case "git":
      return "git";
    case "terminal":
      return "terminal";
    case "settings":
      return "settings";
    case "browser":
      return "browser";
    case "overview":
      return "overview";
    case "task-board":
      return "task-board";
    default:
      return "sessions";
  }
}

function sceneElementForGroup(group: string) {
  switch (group) {
    case "openbitfun":
      return <LazyOpenBitFunScene />;
    case "all-sessions":
      return <SessionListScene />;
    case "library":
      return <LazyLibraryScene />;
    case "overview":
      return <LazyOverviewScene />;
    case "task-board":
      return <LazyRoutinesScene taskBoard />;
    case "files":
      return <LazyFilesScene />;
    case "git":
      return <LazyGitScene />;
    case "terminal":
      return <LazyTerminalScene />;
    case "settings":
      return <LazySettingsScene dockedNavigation={sidebarDocked()} shellBackButton={compactShell()} />;
    case "browser":
      return <BrowserScene />;
    default:
      return (
        <If
          when={!compactChatOpen()}
          else={
            <View
              testID="compact-chat-main-placeholder"
              style={{
                flex: 1,
                minHeight: 0,
                alignItems: "center",
                justifyContent: "center",
                gap: space.md,
                padding: space.xxl,
                paddingRight: !compactChatNativeAvailable() ? COMPACT_CHAT_WIDTH + space.xxl : space.xxl,
                backgroundColor: palette().canvas,
              }}
            >
              <Text style={{ ...textStyle("body", { color: palette().textSecondary }), textAlign: "center" }}>
                {tr("shell.compactModeActiveNotice")}
              </Text>
              <Button
                label={tr("shell.compactModeReturn")}
                variant="secondary"
                size="sm"
                accessibilityLabel="compact-chat-return-main"
                onPress={() => closeCompactChat({ restoreMain: true })}
              />
            </View>
          }
        >
          <SessionsScene overlayInset={sessionPanelOverlayInset} auxPaneHosted />
        </If>
      );
  }
}

function auxElementForTab(tab: string) {
  switch (tab) {
    case "whiteboard": return <WhiteboardSlot />;
    case "git":
      return <LazyGitScene compact />;
    case "terminal":
      return <LazyTerminalScene compact />;
    case "browser":
      return <BrowserScene compact />;
    case "space":
      return <MiniAppAuxPane />;
    default:
      return <LazyFilesScene compact />;
  }
}

// ── Sidebar (visual spec §4.2 and §3 "Sidebar row", ux-redesign §3.5) ────────
// The sidebar holds conversations, not devices: OpenBitFun and Search,
// the conversation history (UI-B's `ConversationHistory`), then All sessions,
// Library and the account row. Devices, versions and routes never appear here.

/** The sidebar's title row: the traffic lights' inset, sidebar toggle, back and forward. */
function NavBar(props: { windowInset?: number } = {}) {
  const topInset = () => sidebarTopBarInset() - (props.windowInset ?? 0);
  return (
    <View
      {...titlebarBarProps()}
      style={{
        height: layout.topBarHeight + topInset(),
        flexShrink: 0,
        paddingLeft: Math.max(space.sm, trafficLightInsetPx() - (props.windowInset ?? 0)),
        paddingRight: space.sm,
        paddingTop: topInset(),
        paddingBottom: floatingCanvas() ? layout.chromeBorderWidth + windowToolbarBottomPadding() : 0,
        flexDirection: "row",
        alignItems: "center",
        gap: space.xs,
      }}
    >
      <UiTheme.Provider value={componentChromeAppearance()}>
        <ToolbarGroup style={{ gap: space.hair, flexShrink: 0 }}>
          <IconButton
            icon="square-padding-left"
            size="xs"
            surface="chrome"
            accessibilityLabel="toggle-drawer"
            tooltip={<TooltipBubble text={tr("nav.toggleSidebar")} shortcut={shortcutLabelFor("panel.toggleLeft")} />}
            onPress={toggleDrawer}
          />
          <IconButton
            icon="chevron-left"
            size="xs"
            surface="chrome"
            disabled={!canGoBack()}
            accessibilityLabel="nav-back"
            tooltip={tr("common.back")}
            onPress={goBackScene}
          />
          <IconButton
            icon="chevron-right"
            size="xs"
            surface="chrome"
            disabled={!canGoForward()}
            accessibilityLabel="nav-forward"
            tooltip={tr("common.forward")}
            onPress={goForwardScene}
          />
        </ToolbarGroup>
      </UiTheme.Provider>
      <View
        focusable={false}
        {...titlebarDragRegionProps()}
        style={{ flex: 1, minWidth: 0, height: "100%", cursor: "default" }}
      />
    </View>
  );
}

/** The name the account row shows: the backend's identity projection (`accountDisplay`), else "Sign in". */
function accountLabel(): string {
  const display = accountDisplay();
  if (!display.signedIn) return tr("nav.signIn");
  return display.identity?.displayName || tr("signin.signedIn");
}

function AccountAvatar(props: { size: number; testID?: string }) {
  const onChrome = () => SurfaceContext() === "chrome";
  return (
    <View
      testID={props.testID}
      style={{
        width: props.size,
        height: props.size,
        borderRadius: radii.pill,
        backgroundColor: onChrome() ? palette().chromeActive : palette().chip,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      <If
        when={accountDisplay().identity?.initial ?? ""}
        else={
          <Icon
            name="user"
            size={Math.round(props.size * 0.6)}
            color={onChrome() ? palette().chromeTextMuted : palette().textMuted}
          />
        }
      >
        <Text
          style={{
            ...textStyle("micro", {
              color: onChrome() ? palette().chromeText : palette().text,
            }),
            fontVariant: undefined,
          }}
        >
          {accountDisplay().identity?.initial ?? ""}
        </Text>
      </If>
    </View>
  );
}

const accountMenuOpen = signal(false);
const accountMenuAnchor = signal<ViewRef | null>(null);

function accountMenuItems(): DropdownMenuItem[] {
  const items: DropdownMenuItem[] = [
    {
      id: "account-compact-mode",
      label: tr("shell.compactMode"),
      icon: "minimize",
      accessibilityLabel: "account-menu-compact-mode",
      onSelect: () => void openCompactChat("compact", { preferPrimaryAssistant: false }),
    },
  ];
  if (windowShellId() === "nsh-desktop" && !controllerPort()) {
    items.push({
      id: "account-lan-webui",
      label: tr("devices.obp.lanWebUi"),
      icon: "globe",
      accessibilityLabel: "account-menu-lan-webui",
      onSelect: () => openLanWebUiDialog(),
    });
  }
  if (updatePhase() === "ready") {
    items.push({
      id: "account-restart-update",
      label: tr("shell.restartToUpdate"),
      icon: "refresh",
      accessibilityLabel: "footer-update-install",
      onSelect: openAppUpdatePrompt,
    });
  } else if (inAppUpdatesAvailable()) {
    items.push({ ...updateMenuItem() });
  }
  items.push({
    id: "account-about",
    label: tr("shell.about.title"),
    icon: "info",
    accessibilityLabel: "footer-about",
    onSelect: () => openAboutDialog(),
  });
  items.push(
    controllerPort()
      ? {
          // A browser or phone signs out of the page's account, not the device's.
          id: "account-sign-out",
          label: tr("launcher.signOut"),
          icon: "log-out",
          separator: true,
          accessibilityLabel: "account-menu-sign-out",
          onSelect: () => void signOutController(),
        }
      : isAccountSignedIn()
      ? {
          id: "account-sign-out",
          label: tr("devices.signOut"),
          icon: "log-out",
          separator: true,
          accessibilityLabel: "account-menu-sign-out",
          onSelect: () => void signOutAccount(),
        }
      : {
          id: "account-sign-in",
          label: tr("nav.signIn"),
          icon: "log-in",
          separator: true,
          accessibilityLabel: "sidebar-account-sign-in",
          onSelect: () => openAccountAuthModal(),
        },
  );
  return items;
}

/** "(B) Bob ⚙": the account menu, and Settings one press away. */
function AccountRow() {
  return (
    <View
      ref={el => accountMenuAnchor.set(el)}
      style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingLeft: navPanelLeftPadding(), paddingRight: space.sm, paddingBottom: space.sm }}
    >
      <UiTheme.Provider value={componentChromeAppearance()}>
        <NavigationItem label="account-row" expanded={accountMenuOpen()} style={{ flex: 1 }}
          onPress={() => accountMenuOpen.update(open => !open)}
          leading={<AccountAvatar size={space.xl} testID="sidebar-account-avatar" />}
          endContent={<If when={isUpdateDownloading()}><AppUpdateProgress /></If>}
          actions={<>
            <If when={updatePhase() === "available"}>
              <IconButton icon="download" size="xs" variant="primary" shape="circle"
                testID="account-update-download"
                accessibilityLabel={tr("shell.updates.download", { version: updateVersion() })}
                tooltip={tr("shell.updates.download", { version: updateVersion() })}
                onPress={() => void downloadAppUpdate()} />
            </If>
            <If when={updatePhase() === "ready"}>
              <IconButton icon="refresh" size="xs" variant="primary" shape="circle"
                testID="account-update-restart"
                accessibilityLabel={tr("shell.restartToUpdate")}
                tooltip={tr("shell.restartToUpdate")}
                onPress={openAppUpdatePrompt} />
            </If>
          </>}>
          <NavigationLabel testID="sidebar-account-label">{accountLabel()}</NavigationLabel>
        </NavigationItem>
      </UiTheme.Provider>
      <IconButton
        icon="settings"
        testID="nav-settings-button"
        size="sm"
        surface="chrome"
        active={activeScene() === "settings"}
        iconColor={activeScene() === "settings" ? palette().chromeAccent : undefined}
        accessibilityLabel={tr("nav.settings")}
        tooltip={<TooltipBubble text={tr("nav.settings")} shortcut={shortcutLabelFor("scene.openSettings")} />}
        style={{
          width: layout.navItemHeight,
          height: layout.navItemHeight,
          borderWidth: 0,
          borderColor: "transparent",
        }}
        onPress={() => {
          if (activeScene() === "settings") {
            if (canGoBack()) {
              goBackScene();
            } else {
              navigateScene(landingScene());
            }
            return;
          }
          navigateScene("settings");
        }}
      />
      <DropdownMenu
        open={accountMenuOpen()}
        anchor={accountMenuAnchor()}
        placement="top"
        align="start"
        items={accountMenuItems()}
        onClose={() => accountMenuOpen.set(false)}
      />
    </View>
  );
}

/**
 * ⌘N and the sidebar's New session: a session in the selected workspace on its
 * device (the device context), or the new-workspace sheet when nothing is
 * selected yet.
 */
async function startNewSession(): Promise<void> {
  const workspace = activeWorkspace();
  if (!workspace) {
    await openNewWorkspaceModal();
    return;
  }
  await newSessionHere(workspace.id, deviceContext());
}

function startNewConversation(): void {
  // wave23-E: with Super Agent gated off (`productGates.ts`), ⌘N starts a session.
  if (!superAgentUi()) {
    void startNewSession();
    return;
  }
  newConversation();
  navigateScene("openbitfun");
}

function showCloudHistory(): boolean {
  if (!superAgentUi()) return false;
  if (superagentPhase() === "signed_out") return false;
  if (accountStatus()?.loggedIn === false && !superagentStatus()?.signedIn) return false;
  return true;
}

function NavPanel(props: { onNavigate?: () => void }) {
  return (
    <If when={sidebarDocked() && activeScene() === "settings"} else={
      <If when={superAgentUi()} else={<DeviceNavPanel onNavigate={props.onNavigate} />}>
        <SuperAgentNavPanel onNavigate={props.onNavigate} />
      </If>
    }>
      <SidebarPanel label={tr("settings.navigation")} footer={<AccountRow />}>
        <LazySettingsNavigation />
      </SidebarPanel>
    </If>
  );
}

function SidebarPanel(props: { label: string; children: JSX.Element; footer: JSX.Element }) {
  return (
    <UiTheme.Provider value={componentChromeAppearance()}>
      <NavigationPanel label={props.label} scroll={false}
        style={{ width: "100%", flex: 1, padding: 0, gap: 0, backgroundColor: "transparent" }}
        bodyStyle={{ gap: 0 }}
        footerStyle={{
          flexDirection: "column",
          alignItems: "stretch",
          flexShrink: 0,
          paddingHorizontal: 0,
          paddingTop: space.sm,
          gap: layout.navItemGap,
        }}
        footer={props.footer}>
        {props.children}
      </NavigationPanel>
    </UiTheme.Provider>
  );
}

function PinnedSidebarItem(props: {
  entry: () => SidebarNavEntry;
  active: () => boolean;
  onNavigate?: () => void;
}) {
  const contextAt = signal<Point | null>(null);
  const contextTrigger = createContextMenuTrigger(pos => contextAt.set(pos));
  const menuItems = (): DropdownMenuItem[] => {
    const entry = props.entry();
    return [
      {
        id: `sidebar-unpin-${entry.id}`,
        label: tr("nav.unpinItem"),
        icon: "close",
        disabled: sidebarPinsReadOnly(),
        accessibilityLabel: `sidebar-context-unpin-${entry.id}`,
        onSelect: () => unpinSidebarItem(entry.id, desktopWorkbench()),
      },
      {
        id: `sidebar-customize-${entry.id}`,
        label: tr("nav.customizeSidebar"),
        icon: "settings",
        separator: true,
        accessibilityLabel: `sidebar-context-customize-${entry.id}`,
        onSelect: () => {
          navigateScene("settings");
          openSettingsPageLazy("appearance", "sidebar-navigation");
          props.onNavigate?.();
        },
      },
    ];
  };
  return (
    <>
      <SidebarRow
        label={tr(props.entry().labelKey)}
        icon={props.entry().icon}
        active={props.active()}
        accessibilityLabel={props.entry().accessibilityLabel}
        onContextMenu={contextTrigger.onContextMenu}
        onLongPress={contextTrigger.onLongPress}
        onPress={() => {
          props.entry().open({ spaceShortcutActive: spaceShortcutActive() });
          props.onNavigate?.();
        }}
      />
      <ContextMenuOverlay
        open={contextAt() !== null}
        position={contextAt()}
        items={menuItems()}
        onClose={() => contextAt.set(null)}
      />
    </>
  );
}

/**
 * The sidebar while Super Agent is gated off: Search and customizable pinned
 * entries at the top; the account's devices → workspaces → sessions tree in the
 * middle; and the account row with Settings anchored at the bottom.
 */
function DeviceNavPanel(props: { onNavigate?: () => void }) {
  // Fit the leading icons and the trailing workspace actions with the same inset on both sides.
  const dividerInset = () => Math.min(navPanelLeftPadding() + space.sm, space.sm + space.xs);
  const pinnedEntries = computed(() =>
    effectiveSidebarPins(desktopWorkbench()).flatMap(id => {
      const entry = sidebarNavEntryById(id);
      return entry ? [entry] : [];
    }),
  );
  const activePinnedId = computed(() =>
    selectedSidebarNavId(
      pinnedEntries().map(entry => entry.id),
      {
        scene: activeScene(),
        libraryTab: libraryTab(),
        spaceShortcutActive: spaceShortcutActive(),
      },
    ),
  );
  return (
    <SidebarPanel label={tr("nav.sessions")} footer={<AccountRow />}>
      <View style={{ paddingLeft: navPanelLeftPadding(), paddingRight: space.sm, gap: layout.navItemGap, flexShrink: 0 }}>
        {(() => {
          let searchRowRef: ViewRef | null = null;
          return (
            <View ref={el => { searchRowRef = el; }}>
              <SidebarRow
                label={tr("search.trigger")}
                variant="search"
                icon="search"
                active={false}
                accessibilityLabel="global-search-trigger"
                onPress={() => {
                  props.onNavigate?.();
                  void openGlobalSearchFromRef(searchRowRef);
                }}
                trailing={<KbdHint keys={shortcutLabelFor("search.global")} surface="chrome" />}
              />
            </View>
          );
        })()}
        <If when={pinnedEntries().length > 0}>
          <View testID="sidebar-pinned-items" style={{ marginTop: space.sm, gap: layout.navItemGap }}>
            <Each of={pinnedEntries()} key={entry => entry.id}>
              {entry => (
                <PinnedSidebarItem
                  entry={entry}
                  active={() => activePinnedId() === entry().id}
                  onNavigate={props.onNavigate}
                />
              )}
            </Each>
          </View>
        </If>
      </View>
      <View
        style={{
          height: space.lg,
          flexShrink: 0,
          paddingHorizontal: dividerInset(),
          justifyContent: "center",
          pointerEvents: "none",
        }}
      >
        <View
          testID="sidebar-library-divider"
          style={{ height: layout.chromeBorderWidth, backgroundColor: palette().chromeBorder }}
        />
      </View>
      <ScrollArea
        smoothWheel
        scrollbarVisibility="always"
        label="sidebar-tree-scroll"
        style={{ flex: 1, minHeight: 0 }}
        contentStyle={{ paddingLeft: navPanelLeftPadding(), paddingRight: space.sm, paddingBottom: space.md }}
      >
        <SpaceShortcuts onNavigate={props.onNavigate} />
        <DeviceSidebarTree onNavigate={props.onNavigate} />
      </ScrollArea>
    </SidebarPanel>
  );
}

/**
 * The Super Agent sidebar (shown only while that gate is on, `productGates.ts`):
 * the cloud conversations, then the account's device tree.
 */
function SuperAgentNavPanel(props: { onNavigate?: () => void }) {
  return (
    <SidebarPanel label={tr("nav.superAgent")} footer={<>
      <View style={{ paddingLeft: navPanelLeftPadding(), paddingRight: space.sm }}>
        <SidebarRow
          label={tr("nav.library")}
          icon="package"
          active={activeScene() === "library" && !spaceShortcutActive()}
          accessibilityLabel="nav-library"
          onPress={() => {
            if (spaceShortcutActive()) closeSpacePage();
            navigateScene("library");
            props.onNavigate?.();
          }}
        />
      </View>
      <AccountRow />
    </>}>
      <View style={{ paddingLeft: navPanelLeftPadding(), paddingRight: space.sm, gap: layout.navItemGap, flexShrink: 0 }}>
        <SidebarRow
          label={tr("nav.superAgent")}
          leading={<BitMatrixGlyph size={14} color={palette().chromeText} />}
          active={activeScene() === "openbitfun" && !activeConversationId()}
          accessibilityLabel="nav-openbitfun"
          onPress={() => {
            navigateScene("openbitfun");
            props.onNavigate?.();
          }}
          trailing={
            <IconButton
              icon="plus"
              size="xs"
              surface="chrome"
              accessibilityLabel="nav-new-conversation"
              tooltip={<TooltipBubble text={tr("sa.newConversation")} shortcut={shortcutLabelFor("chat.newSession")} />}
              onPress={() => {
                startNewConversation();
                props.onNavigate?.();
              }}
            />
          }
        />
        {(() => {
          let searchRowRef: ViewRef | null = null;
          return (
            <View ref={el => { searchRowRef = el; }}>
              <SidebarRow
                label={tr("search.trigger")}
                variant="search"
                icon="search"
                active={false}
                accessibilityLabel="global-search-trigger"
                onPress={() => {
                  props.onNavigate?.();
                  void openGlobalSearchFromRef(searchRowRef);
                }}
                trailing={<KbdHint keys={shortcutLabelFor("search.global")} surface="chrome" />}
              />
            </View>
          );
        })()}
      </View>
      <ScrollArea
        smoothWheel
        scrollbarVisibility="always"
        label="sidebar-history"
        style={{ flex: 1, minHeight: 0, marginTop: space.lg }}
        contentStyle={{ paddingLeft: navPanelLeftPadding(), paddingRight: space.sm, paddingBottom: space.md }}
      >
        <If when={showCloudHistory()}>
          <ConversationHistory onOpen={props.onNavigate} />
        </If>
        {/* The account's devices → workspaces → sessions, under the cloud conversations. */}
        <View style={{ marginTop: showCloudHistory() ? space.lg : 0 }}>
          <SpaceShortcuts onNavigate={props.onNavigate} />
          <DeviceSidebarTree onNavigate={props.onNavigate} />
        </View>
      </ScrollArea>
    </SidebarPanel>
  );
}
function errorText(error: unknown): string {
  return localizeHostError(error instanceof Error ? error.message : String(error));
}

// ── App updates (the desktop's update menu: check, download, install) ─────────
// Every update command is controller local, so a driven peer never answers them.

type UpdatePhase = "idle" | "checking" | "available" | "downloading" | "verifying" | "ready" | "installing";
type UpdateDownload = { version: string; phase: "downloading" | "verifying"; fraction: number | null };
type PendingAppUpdate = { version?: string; installError?: string };
type AppUpdateStatus = {
  download: UpdateDownload | null;
  pending: PendingAppUpdate | null;
  available?: { latestVersion?: string } | null;
};
const updatePhase = signal<UpdatePhase>("idle");
const updateVersion = signal<string>("");
const updateFraction = signal<number | null>(null);
const updateUpToDate = signal<boolean>(false);
const updateError = signal<string>("");
const updatePromptOpen = signal(false);
let updateRevision = 0;

function isUpdateDownloading(): boolean {
  return updatePhase() === "downloading" || updatePhase() === "verifying";
}

function updateProgressLabel(): string {
  if (updatePhase() === "verifying") return tr("shell.updates.verifying");
  const label = tr("shell.updates.downloading");
  const percent = formatPercent(updateFraction());
  return percent ? `${label} ${percent}` : label;
}

function AppUpdateProgress() {
  const width = space.xl + space.lg;
  return (
    <View
      role="progressbar"
      testID="app-update-progress"
      accessibilityLabel={updateProgressLabel()}
      accessibilityValue={{ text: updateProgressLabel() }}
      tooltip={<TooltipBubble text={updateProgressLabel()} />}
      style={{ flexShrink: 0, width, alignItems: "center", gap: space.hair }}
    >
      <Text style={textStyle("micro", { color: palette().chromeTextMuted, tabular: true })}>
        {formatPercent(updateFraction()) || "…"}
      </Text>
      <If when={updateFraction() !== null}>
        <View style={{ width: "100%", height: 3, borderRadius: radii.pill, backgroundColor: palette().chromeBorder, overflow: "hidden" }}>
          <View style={{ width: width * (updateFraction() ?? 0), height: "100%", backgroundColor: palette().chromeAccent }} />
        </View>
      </If>
    </View>
  );
}

function applyUpdateDownload(download: UpdateDownload): void {
  // The legacy progress payload has only byte counts. Its command response
  // still completes a manual update on an older desktop backend.
  if (!download?.version || updatePhase() === "installing") return;
  updateRevision++;
  updateError.set("");
  updateUpToDate.set(false);
  updateVersion.set(download.version);
  updateFraction.set(download.fraction);
  updatePromptOpen.set(false);
  updatePhase.set(download.phase);
}

function showAvailableUpdate(version: string): void {
  updateUpToDate.set(false);
  updatePromptOpen.set(false);
  updateVersion.set(version);
  updatePhase.set("available");
}

function openAppUpdatePrompt(): void {
  if (updatePhase() === "ready") updatePromptOpen.set(true);
}

function showReadyUpdate(pending: PendingAppUpdate | null, prompt: boolean): void {
  if (!pending?.version || updatePhase() === "installing") return;
  const changed = pending.version !== updateVersion() || updatePhase() !== "ready";
  updateUpToDate.set(false);
  updateVersion.set(pending.version);
  updatePhase.set("ready");
  if (pending.installError) {
    const message = errorText(pending.installError);
    updateError.set(message);
    pushToast(tr("shell.updates.failed", { error: message }), "error");
  } else {
    updateError.set("");
    if (prompt && changed) openAppUpdatePrompt();
  }
}

async function readPendingUpdate(prompt = false, recoverMissingDownload = false): Promise<void> {
  if (!inAppUpdatesAvailable()) return;
  const revision = ++updateRevision;
  try {
    const status = await invokeCommand<AppUpdateStatus | PendingAppUpdate | null>("get_pending_update", {
      includeDownload: true,
    });
    if (revision !== updateRevision) return;
    if (status && "download" in status) {
      if (status.download) {
        applyUpdateDownload(status.download);
        return;
      }
      if (updatePhase() === "installing" || (isUpdateDownloading() && !prompt && !recoverMissingDownload)) return;
      if (status.available?.latestVersion) {
        showAvailableUpdate(status.available.latestVersion);
      } else if (status.pending) {
        showReadyUpdate(status.pending, prompt);
      } else if (isUpdateDownloading()) {
        updatePhase.set("available");
      } else if (status.available === null && updatePhase() === "available") {
        updatePhase.set("idle");
      }
    } else {
      showReadyUpdate(status, prompt);
    }
  } catch (error) {
    console.warn("Failed to read pending update", error);
  }
}

async function checkForAppUpdates(): Promise<void> {
  if (updatePhase() === "checking" || isUpdateDownloading() || updatePhase() === "installing") {
    return;
  }
  updateRevision++;
  const previous = updatePhase();
  updateError.set("");
  updateUpToDate.set(false);
  updatePhase.set("checking");
  try {
    const result = await invokeCommand<{
      updateAvailable?: boolean;
      currentVersion?: string;
      latestVersion?: string | null;
    }>("check_for_updates", {});
    if (updatePhase() !== "checking") return;
    if (result?.updateAvailable && result.latestVersion) {
      updateUpToDate.set(false);
      if (previous === "ready" && updateVersion() === result.latestVersion) {
        updatePhase.set("ready");
        pushToast(tr("shell.updates.readyVersion", { version: result.latestVersion }), "info");
      } else {
        showAvailableUpdate(result.latestVersion);
        pushToast(tr("shell.updates.available", { version: result.latestVersion }), "info");
      }
    } else {
      updatePhase.set(previous === "ready" ? "ready" : "idle");
      updateUpToDate.set(previous !== "ready");
      pushToast(tr("shell.updates.upToDate", { version: result?.currentVersion ?? "" }), "success");
    }
  } catch (error) {
    if (updatePhase() !== "checking") return;
    updatePhase.set(previous === "ready" ? "ready" : "idle");
    const message = errorText(error);
    updateError.set(message);
    pushToast(tr("shell.updates.failed", { error: message }), "error");
  }
}

async function downloadAppUpdate(): Promise<void> {
  const expected = updateVersion();
  if (!expected || updatePhase() !== "available") return;
  updateRevision++;
  updateError.set("");
  updateUpToDate.set(false);
  updateFraction.set(null);
  updatePhase.set("downloading");
  try {
    const pending = await invokeCommand<PendingAppUpdate>("download_update", {
      expectedVersion: expected,
    });
    if (updateVersion() !== expected && updateVersion() !== pending?.version) return;
    showReadyUpdate(pending?.version ? pending : { version: expected }, true);
  } catch (error) {
    showUpdateDownloadFailure(expected, error);
  }
}

function showUpdateDownloadFailure(version: string, error: unknown): void {
  if (!isUpdateDownloading() || updateVersion() !== version) return;
  updateRevision++;
  updatePhase.set("available");
  const message = errorText(error);
  updateError.set(message);
  pushToast(tr("shell.updates.failed", { error: message }), "error");
}

async function installAppUpdate(): Promise<void> {
  const version = updateVersion();
  if (!version || updatePhase() !== "ready") return;
  updateRevision++;
  updatePromptOpen.set(false);
  updateError.set("");
  updatePhase.set("installing");
  try {
    await invokeCommand<unknown>("install_pending_update", { version });
  } catch (error) {
    updatePhase.set("ready");
    const message = errorText(error);
    updateError.set(message);
    pushToast(tr("shell.updates.failed", { error: message }), "error");
  }
}

function aboutUpdateState(): AboutUpdateState {
  return {
    phase: updatePhase(),
    version: updateVersion(),
    fraction: updateFraction(),
    upToDate: updateUpToDate(),
    error: updateError(),
    onCheck: () => void checkForAppUpdates(),
    onDownload: () => void downloadAppUpdate(),
    onInstall: openAppUpdatePrompt,
  };
}

function updateMenuItem(): DropdownMenuItem {
  // A native NSH window does not run Tauri's updater; the menu says so instead of failing.
  if (!inAppUpdatesAvailable()) {
    return {
      id: "footer-updates",
      label: tr("shell.updates.check"),
      icon: "refresh",
      disabled: true,
      hint: tr("shell.updates.unsupported"),
    };
  }
  switch (updatePhase()) {
    case "checking":
      return { id: "footer-updates", label: tr("shell.updates.checking"), icon: "refresh", disabled: true };
    case "available":
      return {
        id: "footer-updates",
        label: tr("shell.updates.download", { version: updateVersion() }),
        icon: "download",
        accessibilityLabel: "footer-update-download",
        onSelect: () => void downloadAppUpdate(),
      };
    case "downloading":
    case "verifying":
      return { id: "footer-updates", label: updateProgressLabel(), icon: "download", disabled: true };
    case "ready":
      return {
        id: "footer-updates",
        label: tr("shell.updates.install", { version: updateVersion() }),
        icon: "refresh",
        accessibilityLabel: "footer-update-install",
        onSelect: openAppUpdatePrompt,
      };
    case "installing":
      return { id: "footer-updates", label: tr("shell.updates.installing"), icon: "refresh", disabled: true };
    default:
      return {
        id: "footer-updates",
        label: tr("shell.updates.check"),
        icon: "refresh",
        accessibilityLabel: "footer-update-check",
        onSelect: () => void checkForAppUpdates(),
      };
  }
}

/**
 * Minimize / maximize / close for the frameless Windows and Linux window
 * (`decorations(false)`); macOS keeps its native traffic lights, so this draws
 * nothing there. Close goes through the native close request, which the desktop
 * turns into `openbitfun_main_window_close_requested`.
 */
function WindowControlButton(props: {
  id: "minimize" | "maximize" | "close";
  label: string;
  onPress: () => void;
  children: (hovered: () => boolean) => JSX.Element;
}) {
  const wide = () => windowPlatform() === "windows";
  const hovered = signal(false);
  return (
    <View
      role="button"
      accessibilityLabel={`window-${props.id}`}
      tooltip={<TooltipBubble text={props.label} />}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      onPress={props.onPress}
      style={{
        width: wide() ? 46 : 28,
        height: wide() ? 44 : 28,
        flexShrink: 0,
        borderRadius: wide() ? 0 : radii.sm,
        borderCurve: "continuous",
        alignItems: "center",
        justifyContent: "center",
        cursor: "pointer",
        userSelect: "none",
        ...paintTransition(MOTION_DURATION.fast),
      }}
      hoverStyle={{
        backgroundColor:
          props.id === "close" && wide() ? palette().danger : palette().surfaceSubtle,
      }}
      activeStyle={{ opacity: 0.8 }}
      focusVisibleStyle={{
        outlineWidth: 2,
        outlineColor: props.id === "close" ? palette().danger : palette().borderFocus,
        outlineOffset: -2,
      }}
    >
      {props.children(hovered)}
    </View>
  );
}

function WindowControls() {
  const glyph = () => palette().textSecondary;
  const wide = () => windowPlatform() === "windows";
  return (
    <If when={pageDrawsWindowControls()}>
      <View
        accessibilityLabel="window-controls"
        style={{
          flexDirection: "row",
          alignItems: "center",
          alignSelf: wide() ? "stretch" : "center",
          gap: wide() ? 0 : space.hair,
          marginRight: wide() ? -space.sm : 0,
          marginLeft: space.xs,
          flexShrink: 0,
        }}
      >
        <WindowControlButton id="minimize" label={tr("shell.window.minimize")} onPress={minimizeWindow}>
          {() => <View style={{ width: 10, height: 1, backgroundColor: glyph() }} />}
        </WindowControlButton>
        <WindowControlButton
          id="maximize"
          label={windowMaximized() ? tr("shell.window.restore") : tr("shell.window.maximize")}
          onPress={toggleWindowMaximize}
        >
          {() => (
            <If
              when={windowMaximized()}
              else={
                <View
                  style={{ width: 10, height: 10, borderWidth: 1, borderColor: glyph(), borderRadius: space.hair }}
                />
              }
            >
              <View style={{ width: 11, height: 11 }}>
                <View
                  style={{
                    position: "absolute",
                    right: 0,
                    top: 0,
                    width: 8,
                    height: 8,
                    borderTopWidth: 1,
                    borderRightWidth: 1,
                    borderColor: glyph(),
                    borderTopRightRadius: space.hair,
                  }}
                />
                <View
                  style={{
                    position: "absolute",
                    left: 0,
                    bottom: 0,
                    width: 8,
                    height: 8,
                    borderWidth: 1,
                    borderColor: glyph(),
                    borderRadius: space.hair,
                  }}
                />
              </View>
            </If>
          )}
        </WindowControlButton>
        <WindowControlButton id="close" label={tr("shell.window.close")} onPress={closeWindow}>
          {hovered => (
            <Icon
              name="close"
              size={12}
              color={hovered() && wide() ? palette().canvas : glyph()}
            />
          )}
        </WindowControlButton>
      </View>
    </If>
  );
}

/**
 * Opens a folder on the active device as a workspace: uses the native OS picker
 * on this desktop machine, and the in-app host directory browser on fleet peers,
 * browsers, and phones.
 */
async function pickAndOpenWorkspaceFolder(): Promise<void> {
  try {
    await pickDirectoryForDevice({
      title: tr("shell.pickFolderTitle"),
      onSelect: selected => {
        void openPathWorkspace(selected);
      },
    });
  } catch (error) {
    pushToast(tr("shell.pickFolderUnavailable", { error: errorText(error) }), "warning");
  }
}

type CloseButtonBehavior = "minimize_to_tray" | "quit" | "ask";
const closeAskOpen = signal(false);
let closeRequestHandling = false;

async function minimizeToTray(): Promise<void> {
  await minimizeMainWindowToTray();
}

async function quitApp(): Promise<void> {
  await flushShellLayout();
  await quitApplication();
}

/**
 * The desktop prevents the native close and asks the page what to do, as it
 * asks the React surface (`AppLayout.tsx`): macOS hides the window, Windows and
 * Linux follow `app.close_button_behavior` (minimize to tray by default).
 *
 * backend-owned: the stored preference is the backend's; only the choice of
 * which shell call carries it out belongs here.
 */
async function handleMainWindowCloseRequest(): Promise<void> {
  if (closeRequestHandling) return;
  closeRequestHandling = true;
  try {
    if (windowPlatform() === "macos" || trafficLightInsetPx() > 0) {
      try {
        await hideMainWindowAfterCloseRequest();
      } catch (error) {
        console.error("Failed to hide main window after close request", error);
      }
      return;
    }
    let behavior: CloseButtonBehavior = "minimize_to_tray";
    try {
      const stored = await invokeCommand<unknown>("get_config", {
        path: "app.close_button_behavior",
        skipRetryOnNotFound: true,
      });
      if (stored === "quit" || stored === "ask" || stored === "minimize_to_tray") behavior = stored;
    } catch {
      // A host that stores no preference closes to the tray, as the desktop does.
    }
    if (behavior === "ask") {
      closeAskOpen.set(true);
      return;
    }
    try {
      if (behavior === "quit") await quitApp();
      else await minimizeToTray();
    } catch (error) {
      console.error("Failed to handle close request", error);
      await quitApp().catch(() => undefined);
    }
  } finally {
    closeRequestHandling = false;
  }
}

function CloseAskDialog() {
  const choose = (quit: boolean) => {
    closeAskOpen.set(false);
    void (quit ? quitApp() : minimizeToTray()).catch(error => {
      console.error("Failed to handle close choice", error);
      pushToast(localizeHostError(error instanceof Error ? error.message : String(error)), "error");
    });
  };
  return (
    <ModalDialog
      open={closeAskOpen()}
      title={tr("shell.closeDialog.title")}
      size="sm"
      accessibilityLabel="close-ask-dialog"
      onClose={() => closeAskOpen.set(false)}
      footer={
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
          <Button
            label={tr("shell.closeDialog.minimizeToTray")}
            variant="secondary"
            size="sm"
            accessibilityLabel="close-ask-tray"
            onPress={() => choose(false)}
          />
          <Button
            label={tr("shell.closeDialog.quit")}
            variant="danger"
            size="sm"
            accessibilityLabel="close-ask-quit"
            onPress={() => choose(true)}
          />
        </View>
      }
    >
      <Text
        style={{
          color: palette().textSecondary,
          fontSize: textSize(13),
          lineHeight: textLineHeight(13, 1.5),
        }}
      >
        {tr("shell.closeDialog.message")}
      </Text>
    </ModalDialog>
  );
}

/** A `file:` URL a file manager drags, as a local path (`/C:/x` becomes `C:/x`). */
function pathFromFileUri(uri: string): string | null {
  try {
    const url = new URL(uri);
    if (url.protocol !== "file:") return null;
    const host = url.hostname && url.hostname.toLowerCase() !== "localhost" ? `//${url.hostname}` : "";
    const path = decodeURIComponent(url.pathname);
    if (host) return `${host}${path}`;
    return /^\/[A-Za-z]:\//.test(path) ? path.slice(1) : path;
  } catch {
    return null;
  }
}

/**
 * A file dropped on a scene outside the composer (which attaches drops itself)
 * opens in Files when it lives in the active local workspace on this machine.
 * A dropped local file cannot be opened in a remote workspace or on another
 * peer device, which is said rather than forwarded to a remote disk.
 */
async function handleSceneFileDrop(uris: string[]): Promise<void> {
  const paths = uris.map(pathFromFileUri).filter((p): p is string => Boolean(p));
  if (paths.length === 0) return;
  const ws = activeWorkspace();
  if (!ws) {
    pushToast(tr("shell.drop.noWorkspace"), "warning");
    return;
  }
  const onRemotePeer =
    Boolean(controllerPort()) ||
    (fleetActive() && Boolean(deviceContext()) && Boolean(entryDeviceId()) && deviceContext() !== entryDeviceId());
  if (isRemoteWorkspaceRecord(ws) || onRemotePeer) {
    pushToast(tr("shell.drop.remoteUnsupported"), "warning");
    return;
  }
  const isWindowsRoot = /^[A-Za-z]:[\\/]/.test(ws.rootPath) || ws.rootPath.startsWith("\\\\");
  const normalizeForCompare = (value: string) =>
    isWindowsRoot ? value.replace(/\//g, "\\").toLowerCase() : value;
  const rootRaw = ws.rootPath === "/" ? "/" : ws.rootPath.replace(/[\\/]+$/, "");
  const rootCmp = normalizeForCompare(rootRaw);
  const sep = isWindowsRoot ? "\\" : "/";
  const inside = paths.find(path => {
    const cmp = normalizeForCompare(path);
    if (rootCmp === "/") return cmp.startsWith("/");
    return cmp === rootCmp || cmp.startsWith(`${rootCmp}${sep}`);
  });
  if (!inside) {
    pushToast(tr("shell.drop.outsideWorkspace", { name: basenameLabel(ws.rootPath, ws.name) }), "warning");
    return;
  }
  const openPath = isWindowsRoot ? inside.replace(/\//g, "\\") : inside;
  navigateScene("files");
  await openFileAt(openPath);
}

/**
 * What a scene that threw draws instead of a blank pane: the error, a retry that
 * remounts it, and a way back to Sessions. The rest of the shell keeps working.
 */
function SceneErrorCard(props: { error: unknown; reset: () => void; area: "scene" | "aux" }) {
  const message =
    props.error instanceof Error ? props.error.message : String(props.error ?? "");
  console.error(`The ${props.area} view failed to render`, props.error);
  return (
    <View
      accessibilityLabel={`${props.area}-error-card`}
      style={{ flex: 1, minHeight: 0, alignItems: "center", justifyContent: "center", padding: space.xl }}
    >
      <View
        style={{
          width: "100%",
          maxWidth: 420,
          alignItems: "center",
          gap: space.md,
        }}
      >
        <Icon name="alert-circle" size={28} color={palette().danger} />
        <Text
          style={{
            ...textStyle("sectionTitle", { color: palette().text }),
            textAlign: "center",
          }}
        >
          {tr("shell.error.title")}
        </Text>
        <Text
          style={{
            color: palette().textSecondary,
            fontFamily: fontMono(),
            fontSize: textSize(12),
            lineHeight: textLineHeight(12, 1.45),
            textAlign: "center",
            numberOfLines: 6,
            textOverflow: "ellipsis",
            maxWidth: "100%",
          }}
        >
          {message || tr("shell.error.unknown")}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: space.sm, marginTop: space.xs }}>
          <Button
            label={tr("shell.error.retry")}
            variant="primary"
            size="sm"
            leadingIcon="refresh"
            accessibilityLabel={`${props.area}-error-retry`}
            onPress={props.reset}
          />
          <Button
            label={tr("common.copy")}
            variant="secondary"
            size="sm"
            leadingIcon="copy"
            accessibilityLabel={`${props.area}-error-copy`}
            onPress={() => {
              void Clipboard.writeText(message || tr("shell.error.unknown")).then(
                () => pushToast(tr("shell.about.copied"), "success"),
                () => undefined,
              );
            }}
          />
          <If when={props.area === "scene"}>
            <Button
              label={tr("shell.error.backToSessions")}
              variant="ghost"
              size="sm"
              onPress={() => {
                navigateScene("sessions");
                props.reset();
              }}
            />
          </If>
        </View>
      </View>
    </View>
  );
}

/** Live target edge shown as a drop-zone preview while dragging AuxPane's header. */
const auxDockDropPreview = signal<AuxPaneSide | null>(null);

interface PanPoint {
  x: number;
  y: number;
}

/**
 * Resolve the pointer's surface coordinates from a PanResponder callback.
 * When the last touch/button lifts (`onPanResponderRelease`), NSH runs
 * `onResponderEnd` with zero active touches and resets `state.moveX`/`moveY`
 * to `0`, so release handling reads the lifted event's `pageX`/`pageY` (with
 * fallback to the last move point or `x0 + dx`, `y0 + dy`).
 */
function panPointerPosition(
  e: { pageX?: number; pageY?: number },
  state: { numberActiveTouches: number; moveX: number; moveY: number; x0: number; y0: number; dx: number; dy: number },
  fallback: PanPoint | null = null,
): PanPoint | null {
  if (state.numberActiveTouches > 0 && Number.isFinite(state.moveX) && Number.isFinite(state.moveY)) {
    return { x: state.moveX, y: state.moveY };
  }
  const hasOrigin = Number.isFinite(state.x0) && Number.isFinite(state.y0);
  const derived = hasOrigin ? { x: state.x0 + state.dx, y: state.y0 + state.dy } : null;
  if (Number.isFinite(e.pageX) && Number.isFinite(e.pageY)) {
    const px = e.pageX as number;
    const py = e.pageY as number;
    // Guard against a host reporting (0, 0) on release when the gesture ended elsewhere.
    if (px === 0 && py === 0 && derived && Math.hypot(derived.x, derived.y) > 4) {
      return fallback ?? derived;
    }
    return { x: px, y: py };
  }
  return fallback ?? derived;
}

function resolveAuxDockTarget(dx: number, dy: number, pos: PanPoint | null): AuxPaneSide | null {
  if (Math.hypot(dx, dy) < 32) return null;
  const w = shellWidth();
  const h = shellHeight();
  const current = auxPaneSide();
  if (h > 0 && pos && pos.y >= (hasWindowsTitleBar() ? layout.windowsTitleBarHeight : 0) + h * 0.66) {
    return "bottom";
  }
  if (current !== "bottom" && dy > 72 && Math.abs(dy) >= Math.abs(dx) * 0.8) {
    return "bottom";
  }
  if (w > 0 && pos) {
    const navOffset = sidebarDocked() ? navWidth() : 0;
    const canvasW = Math.max(1, w - navOffset);
    const relX = (pos.x - navOffset) / canvasW;
    if (current === "bottom" && dy < -60) {
      if (dx <= -150 && relX < 0.62) return "left";
      return relX < 0.5 ? "left" : "right";
    }
    if (relX <= 0.3) return "left";
    if (relX >= 0.68) return "right";
  }
  if (current === "bottom" && dy < -60) {
    return dx < 0 ? "left" : "right";
  }
  if (dx < -100 && current === "right") return "left";
  if (dx > 100 && current === "left") return "right";
  return current;
}

function AuxPane(props: { captionInset?: () => number } = {}) {
  const headerWidth = signal(0);
  const scopeMenuOpen = signal(false);
  const scopeAnchor = signal<ViewRef | null>(null);
  const showScope = () => !compactShell() && auxShowScopeSwitcher();
  // Adaptive 3-tier pill tabs: full icon+label pills when wide, 5 icon-only + active
  // icon+label pill when medium, and dropdown picker when narrow. Only tab text scales
  // with uiFontScale(); icons, paddings, gaps, drag handle, and action buttons stay fixed.
  const availHeaderWidth = () =>
    headerWidth() - (props.captionInset?.() ?? 0) - (showScope() ? 176 : 0);
  const useTabPicker = () =>
    headerWidth() > 0 && availHeaderWidth() < Math.round(304 + 80 * uiFontScale());
  const useCompactTabPills = () =>
    !compactShell() && headerWidth() > 0 && availHeaderWidth() < Math.round(340 + 310 * uiFontScale());
  const draggingHeader = signal(false);
  let lastDragPos: PanPoint | null = null;
  cleanup(() => {
    if (draggingHeader()) {
      draggingHeader.set(false);
      auxDockDropPreview.set(null);
    }
    lastDragPos = null;
  });

  const auxScopeChip = () => {
    const info0 = () => auxPaneScopeInfo(0);
    const info1 = () => auxPaneScopeInfo(1);
    const activeInfo = () => (auxOwnerPane() === 1 ? info1() : info0());
    const diffWorkspaces = () => splitPanesHaveDifferentWorkspaces();
    const diffDevices = () => {
      const a = info0();
      const b = info1();
      return Boolean(a.deviceId && b.deviceId && a.deviceId !== b.deviceId);
    };
    const labelFor = (info: AuxPaneScopeInfo) => {
      if (diffWorkspaces()) {
        const ws = info.workspaceName || info.sessionTitle;
        if (diffDevices() && info.deviceName) return `${info.deviceName} · ${ws}`;
        return ws;
      }
      return info.sessionTitle || info.workspaceName;
    };
    const hintFor = (info: AuxPaneScopeInfo) => {
      if (diffWorkspaces()) {
        return info.sessionTitle && info.sessionTitle !== info.workspaceName ? info.sessionTitle : undefined;
      }
      return info.workspaceName || undefined;
    };
    const menuItems = (): DropdownMenuItem[] => [
      {
        id: "aux-scope-pane-0",
        accessibilityLabel: "aux-scope-pane-0",
        label: labelFor(info0()),
        hint: hintFor(info0()),
        icon: diffDevices() ? deviceGlyphIcon(info0().deviceKind) : undefined,
        active: auxOwnerPane() === 0,
        onSelect: () => {
          scopeMenuOpen.set(false);
          setAuxOwnerPane(0);
        },
      },
      {
        id: "aux-scope-pane-1",
        accessibilityLabel: "aux-scope-pane-1",
        label: labelFor(info1()),
        hint: hintFor(info1()),
        icon: diffDevices() ? deviceGlyphIcon(info1().deviceKind) : undefined,
        active: auxOwnerPane() === 1,
        onSelect: () => {
          scopeMenuOpen.set(false);
          setAuxOwnerPane(1);
        },
      },
    ];
    return (
      <If when={showScope()}>
        <View
          ref={el => scopeAnchor.set(el)}
          style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 1, minWidth: 0 }}
        >
          <View
            focusable={false}
            style={{ width: 1, height: 12, backgroundColor: palette().borderSubtle, flexShrink: 0 }}
          />
          <View
            testID="aux-scope-switcher"
            role="button"
            accessibilityLabel="aux-scope-switcher"
            accessibilityState={{ expanded: scopeMenuOpen() }}
            onPress={() => scopeMenuOpen.update(open => !open)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.xs,
              height: controlHeight.xs,
              paddingHorizontal: space.xs,
              borderRadius: radii.sm,
              borderCurve: "continuous",
              minWidth: 0,
              maxWidth: 164,
              flexShrink: 1,
              cursor: "pointer",
              userSelect: "none",
              backgroundColor: scopeMenuOpen() ? palette().panelHover : "transparent",
              ...pressTransition(MOTION_DURATION.fast),
            }}
            hoverStyle={{ backgroundColor: palette().panelHover }}
            activeStyle={tactileActiveStyle(0.97)}
            focusVisibleStyle={focusRingStyle()}
          >
            <If when={diffDevices()}>
              <Icon name={deviceGlyphIcon(activeInfo().deviceKind)} size={11} color={palette().textMuted} />
            </If>
            <Text
              style={{
                ...textStyle("caption", { color: palette().textSecondary }),
                fontWeight: "500",
                minWidth: 0,
                flexShrink: 1,
                numberOfLines: 1,
                textOverflow: "ellipsis",
              }}
            >
              {labelFor(activeInfo())}
            </Text>
            <Icon name="chevron-down" size={11} color={palette().textMuted} />
          </View>
          <DropdownMenu
            open={scopeMenuOpen()}
            anchor={scopeAnchor()}
            align="start"
            items={menuItems()}
            onClose={() => scopeMenuOpen.set(false)}
          />
        </View>
      </If>
    );
  };
  const expand = () => {
    if (auxPaneTab() === "space" && openSpace()) {
      expandAuxSpaceToPage();
      return;
    }
    const tab = AUX_TABS.find(item => item.id === auxPaneTab());
    if (tab?.id === "whiteboard") { setAuxPaneMaximized(); return; }
    toggleAuxPane();
    navigateScene(tab?.scene ?? "files");
  };
  const closeIcon = (): IconName => {
    if (compactShell()) return "close";
    if (auxPaneSide() === "right") return "square-padding-right";
    if (auxPaneSide() === "left") return "square-padding-left";
    return "close";
  };
  // A host that still overlays its caption on this pane keeps the controls at the leading edge.
  const controlsLead = () => (props.captionInset?.() ?? 0) > 0;
  const controls = () => (
    <View
      testID="aux-pane-controls"
      style={{ flexDirection: controlsLead() ? "row-reverse" : "row", alignItems: "center", gap: space.hair, flexShrink: 0 }}
    >
      <If when={!compactShell()}>
        <>
          <IconButton
            icon={auxPaneSide() === "bottom" ? "panel-right" : "panel-bottom"}
            size="xs"
            accessibilityLabel="aux-dock-toggle"
            tooltip={auxPaneSide() === "bottom" ? tr("nav.dockRight") : tr("nav.dockBottom")}
            onPress={toggleAuxDockBottom}
          />
          <IconButton
            icon={auxPaneTab() === "whiteboard" && auxPaneMaximized() ? "minimize" : "maximize"}
            size="xs"
            accessibilityLabel="aux-expand"
            tooltip={tr(auxPaneTab() === "whiteboard" && auxPaneMaximized() ? "shell.window.restore" : "shell.openFullWidth")}
            onPress={expand}
          />
        </>
      </If>
      <IconButton
        icon={closeIcon()}
        size={compactShell() ? "md" : "xs"}
        iconSize={compactShell() ? 18 : undefined}
        testID={!compactShell() && auxPaneOpen() && activeScene() === "sessions" ? "session-tools-toggle" : undefined}
        accessibilityLabel="aux-close"
        tooltip={compactShell() ? undefined : <TooltipBubble text={tr("nav.closeAuxPane")} shortcut={shortcutLabelFor("panel.toggleRight")} />}
        style={compactShell() ? { width: layout.touchTarget, height: layout.touchTarget, borderRadius: radii.pill } : undefined}
        onPress={toggleAuxPane}
      />
    </View>
  );
  const auxTabDirection = createDirectionTracker(
    () => AUX_TABS.map(tab => tab.id),
    () => auxPaneTab(),
  );
  const auxTabFrames = signal<Record<string, CapsuleFrame>>({});
  const recordAuxTabFrame = (id: string, frame: CapsuleFrame) => {
    const old = auxTabFrames()[id];
    if (old && old.x === frame.x && old.y === frame.y && old.width === frame.width && old.height === frame.height) return;
    auxTabFrames.update(current => ({ ...current, [id]: frame }));
  };
  const auxTabItems = () => (
    <UiTheme.Provider value={componentAppearance()}>
      <PillTabs
        role="tablist"
        shape="row"
        size="sm"
        compactInactive={useCompactTabPills()}
        activeId={auxPaneTab()}
        onSelect={id => auxPaneTab.set(id as AuxPaneTab)}
        selectionIndicator={{
          ready: () => Boolean(auxTabFrames()[auxPaneTab()]),
          recordFrame: recordAuxTabFrame,
          view: <SelectionCapsule testID="aux-tab-selection-capsule" value={() => auxPaneTab()} frames={auxTabFrames} style={() => ({
            borderRadius: radii.md,
            borderCurve: "continuous",
            backgroundColor: palette().panelHover,
          })} />,
        }}
        style={{ height: "100%" }}
        items={AUX_TABS.map(tab => ({
          id: tab.id,
          label: tr(tab.labelKey),
          accessibilityLabel: `aux-tab-${tab.id}`,
          tooltip: <TooltipBubble text={tr(tab.labelKey)} />,
          icon: (active, hovered) => (
            <Icon
              name={tab.icon}
              size={13}
              color={active ? palette().text : hovered ? palette().textSecondary : palette().textMuted}
            />
          ),
        }))}
      />
    </UiTheme.Provider>
  );
  const headerDragResponder = PanResponder.create({
    onStartShouldSetPanResponder: () => false,
    onMoveShouldSetPanResponder: (_e, state) => !compactShell() && Math.hypot(state.dx, state.dy) > 8,
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: (e, state) => {
      draggingHeader.set(true);
      lastDragPos = panPointerPosition(e, state);
    },
    onPanResponderMove: (e, state) => {
      const pos = panPointerPosition(e, state, lastDragPos);
      if (pos) lastDragPos = pos;
      const target = resolveAuxDockTarget(state.dx, state.dy, pos);
      auxDockDropPreview.set(target);
    },
    onPanResponderRelease: (e, state) => {
      const pos = panPointerPosition(e, state, lastDragPos);
      const target = resolveAuxDockTarget(state.dx, state.dy, pos);
      lastDragPos = null;
      draggingHeader.set(false);
      auxDockDropPreview.set(null);
      if (target && target !== auxPaneSide()) {
        setAuxPaneSide(target);
      }
    },
    onPanResponderTerminate: () => {
      lastDragPos = null;
      draggingHeader.set(false);
      auxDockDropPreview.set(null);
    },
  });
  return (
    <View
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        flexDirection: "column",
        paddingBottom: compactShell() && keyboardFrame().height === 0 && (auxFillsScene() || !phoneTabScenes().includes(activeScene()))
          ? safeArea().bottom : 0,
        backgroundColor: palette().canvas,
      }}
    >
      <View
        testID="aux-pane-header"
        onLayout={event => headerWidth.set(event.bounds.size.width)}
        style={{
          height: compactShell() ? layout.phoneTopBarHeight : layout.topBarHeight,
          paddingLeft: compactShell() ? space.xs : controlsLead() ? space.sm : space.xs,
          paddingRight: compactShell() ? space.xs : (props.captionInset?.() ?? 0) + space.md,
          paddingBottom: !auxAsSheet() && (auxPaneSide() !== "bottom" || auxFillsScene())
            ? sceneToolbarBottomPadding()
            : 0,
          flexDirection: "row",
          alignItems: "stretch",
          gap: space.xs,
          flexShrink: 0,
          backgroundColor: palette().canvas,
          borderBottomWidth: 1,
          borderColor: palette().borderSubtle,
        }}
      >
        <If when={controlsLead()}>{controls}</If>
        <If
          when={compactShell()}
          else={
            <View
              style={{
                flex: 1,
                minWidth: 0,
                flexDirection: "row",
                alignItems: "stretch",
                gap: space.sm,
                paddingHorizontal: space.xs,
                overflow: "hidden",
              }}
            >
              <If
                when={useTabPicker()}
                else={auxTabItems()}
              >
                <SelectDropdown
                  testID="aux-tab-picker"
                  variant="ghost"
                  size="sm"
                  style={{ alignSelf: "center" }}
                  options={AUX_TABS.map(tab => ({ value: tab.id, label: tr(tab.labelKey), icon: tab.icon }))}
                  value={auxPaneTab()}
                  onChange={tab => auxPaneTab.set(tab)}
                />
              </If>
              {auxScopeChip()}
              {/* Draggable header spacer: pull downwards to dock at bottom, or left/right to move sides. */}
              <View
                {...headerDragResponder.panHandlers}
                accessibilityLabel="aux-dock-drag-handle"
                tooltip={<TooltipBubble text={tr("nav.dragToDock")} />}
                style={{
                  flex: 1,
                  minWidth: 0,
                  alignSelf: "stretch",
                  alignItems: "center",
                  justifyContent: "center",
                  overflow: "hidden",
                  cursor: draggingHeader() ? "grabbing" : "grab",
                  userSelect: "none",
                }}
              >
                <View
                  style={{
                    width: 28,
                    height: 3,
                    borderRadius: radii.pill,
                    backgroundColor: palette().accent,
                    opacity: draggingHeader() ? 1 : 0,
                    ...paintTransition(MOTION_DURATION.fast),
                  }}
                />
              </View>
            </View>
          }
        >
          <UiTheme.Provider value={componentAppearance()}>
            <MobileTabBar
              label="aux-tool-tabs"
              height={layout.phoneTopBarHeight - 1}
              safeAreaBottom={0}
              style={{ flex: 1, minWidth: 0, borderTopWidth: 0, backgroundColor: palette().canvas }}
              tabs={AUX_TABS.map(tab => ({
                id: tab.id,
                testID: `aux-tab-${tab.id}`,
                accessibilityLabel: tr(tab.labelKey),
                label: tr(tab.shortLabelKey && headerWidth() < 480 * uiFontScale() ? tab.shortLabelKey : tab.labelKey),
                selected: auxPaneTab() === tab.id,
                onPress: () => auxPaneTab.set(tab.id),
                renderIcon: color => <Icon name={tab.icon} size={18} color={color} />,
              }))}
            />
          </UiTheme.Provider>
        </If>
        <If when={!controlsLead()}>{controls}</If>
      </View>

      <View style={{ flex: 1, minWidth: 0, minHeight: 0, flexDirection: "column" }}>
        <ErrorBoundary
          fallback={(error, reset) => <SceneErrorCard error={error} reset={reset} area="aux" />}
        >
          <SmoothSwap swapKey={() => auxPaneTab()} direction={auxTabDirection} skipInitial>
            {tab => auxElementForTab(tab)}
          </SmoothSwap>
        </ErrorBoundary>
      </View>
    </View>
  );
}

/**
 * The backend connection, said out loud when it is not answering: a backend
 * that failed to start or an event stream that is reconnecting must not look
 * like an empty app.
 */
function BackendConnectionBanner() {
  const message = () => {
    const state = connectionState();
    if (state === "failed") return tr("shell.backend.failed", { error: connectionError() || "-" });
    if (state === "reconnecting") return tr("shell.backend.reconnecting");
    return "";
  };
  return (
    <If when={message()}>
      <FloatingNotice persistent
        icon="wifi"
        message={message()}
        accessibilityLabel="backend-connection-banner"
        action={
          <Button
            label={tr("common.retry")}
            variant="ghost"
            size="xs"
            accessibilityLabel="backend-connection-retry"
            onPress={() => {
              backendConnection().retry?.();
              openHostEventChannel();
              void loadWorkspaces();
            }}
          />
        }
      />
    </If>
  );
}

function ErrorBanner() {
  return (
    <If when={lastError()}>
      {message => (
        <FloatingNotice
          tone="danger"
          message={localizeHostError(message())}
          action={
            isAuthRequiredError(message()) ? (
              <Button
                label={tr("devices.signInCta")}
                variant="secondary"
                size="xs"
                leadingIcon="log-in"
                accessibilityLabel="error-banner-sign-in"
                onPress={() =>
                  openAccountAuthModal({
                    onSuccess: () => {
                      clearError();
                      refreshAccountFacts();
                    },
                  })
                }
              />
            ) : undefined
          }
          onDismiss={clearError}
        />
      )}
    </If>
  );
}

function settingsSearchItems(query: string): SearchItem[] {
  const mod = settingsModule();
  if (!mod) {
    void ensureSettingsModule();
    return [];
  }
  return mod.findSettingsHits(query, 8).map(hit => ({
    id: "setting:" + (hit.anchor ? hit.key : hit.pageId),
    kind: "setting", label: hit.label, detail: hit.anchor ? hit.context : hit.detail,
    target: hit.pageId, settingsAnchor: hit.anchor,
  }));
}

const shellControlActions: ControlPresenterActions = {
  openSettingsPage: openSettingsPageLazy,
  openFolder: () => void pickAndOpenWorkspaceFolder(),
  newWorkspace: () => void openNewWorkspaceModal({ step: "project" }),
  newSession: () => runShellShortcut("chat.newSession"),
};

function canPickSearchWorkspace(): boolean {
  const shell = windowShellId();
  return shell !== "browser" && shell !== "mobile" &&
    (!fleetActive() || deviceContext() === entryDeviceId());
}

function resolveSearchCapability(destination: ControlDestination) {
  const target = resolveControlDestination(destination, true);
  if (target?.kind === "settings") {
    const mod = settingsModule();
    if (mod && !mod.canOpenSettingsSearchTarget(target.page, target.anchor)) return null;
    if (!mod) void ensureSettingsModule();
  }
  if (target?.kind === "action" && target.action === "project.open" && !canPickSearchWorkspace()) return null;
  return target;
}

function searchCapabilities(query: string): SearchItem[] {
  return capabilitySearchItems(query, resolveSearchCapability);
}

function runShellSearchItem(item: SearchItem): void {
  if (item.controlDestination) {
    const target = resolveSearchCapability(item.controlDestination);
    if (!target) {
      pushToast(tr("search.destinationUnavailable"), "warning");
      return;
    }
    closeGlobalSearch();
    presentControlTarget(target, shellControlActions);
    return;
  }
  if (item.id === "command:new-session") {
    closeGlobalSearch();
    void startNewSession();
    return;
  }
  if (item.id === "command:open-project") {
    if (!canPickSearchWorkspace()) {
      pushToast(tr("search.destinationUnavailable"), "warning");
      return;
    }
    closeGlobalSearch();
    void pickAndOpenWorkspaceFolder();
    return;
  }
  if (item.id === "command:new-project") {
    closeGlobalSearch();
    void openNewWorkspaceModal({ step: "project" });
    return;
  }
  if (item.kind === "setting") {
    closeGlobalSearch();
    navigateScene("settings");
    openSettingsPageLazy(item.target as SettingsPageId, item.settingsAnchor);
    return;
  }
  if (item.kind === "command" && !compactShell() && activeScene() === "sessions" && activeSessionId()
    && (!auxPaneOpen() || auxPaneTab() !== item.target)
    && (item.target === "files" || item.target === "terminal")) {
    closeGlobalSearch();
    openInAuxPane(item.target);
    return;
  }
  void runSearchItem(item);
}

function localizedCommandItems(rawNeedle: string): SearchItem[] {
  const needle = rawNeedle.trim().toLowerCase();
  return SEARCH_COMMANDS.filter(cmd => {
    // wave23-E: "Go to Super Agent" only while that gate is on (`productGates.ts`).
    if (cmd.target === "openbitfun" && !superAgentUi()) return false;
    if (cmd.id === "command:open-project" && !canPickSearchWorkspace()) return false;
    if (!needle) return true;
    const label = tr(cmd.labelKey).toLowerCase();
    const detail = tr(cmd.detailKey).toLowerCase();
    return (
      label.includes(needle) ||
      detail.includes(needle) ||
      cmd.aliases.some(alias => alias.includes(needle))
    );
  }).map(cmd => ({
    id: cmd.id,
    kind: "command" as const,
    label: tr(cmd.labelKey),
    detail: tr(cmd.detailKey),
    target: cmd.target,
  }));
}

const COMMAND_ICONS: Readonly<Record<string, IconName>> = {
  "": "edit",
  openbitfun: "sparkles",
  "all-sessions": SCENE_META["all-sessions"].icon,
  assistants: "agent",
  agents: "shapes",
  skills: "bolt",
  routines: "clock",
  overview: "home",
  "task-board": "clock",
  library: "package",
  files: "folder",
  git: "git-branch",
  terminal: "terminal",
  browser: "globe",
  spaces: "layout-grid",
  devices: "laptop",
  settings: "settings",
};

function searchItemIcon(item: SearchItem, fallback: IconName): IconName {
  if (item.kind === "workspace" || item.kind === "assistant") {
    return workspaceGlyphIcon(item.iconGlyph, fallback);
  }
  if (item.kind !== "command") return fallback;
  if (item.id === "command:open-project") return "folder";
  if (item.id === "command:new-project") return "plus";
  if (item.id === "command:new-session") return SCENE_META.sessions.icon;
  return COMMAND_ICONS[item.target] ?? fallback;
}

function toggleTerminalPanel(): void {
  if (auxPaneOpen() && auxPaneTab() === "terminal") {
    toggleAuxPane();
    return;
  }
  if (activeScene() === "terminal") {
    if (canGoBack()) goBackScene();
    else navigateScene("sessions");
    return;
  }
  openInAuxPane("terminal");
}

function closeActiveTab(): void {
  const active = activeScene();
  const auxFiles = auxPaneOpen() && auxPaneTab() === "files";
  const auxTerminal = auxPaneOpen() && auxPaneTab() === "terminal";
  const filePath = openFile()?.path ?? null;
  const activeTermId = terminalId();
  if ((active === "files" || (auxFiles && (codeEditorFocused() || markdownVisualFocused() || active !== "terminal"))) && filePath) {
    requestCloseTab(filePath);
    return;
  }
  if ((active === "terminal" || auxTerminal) && activeTermId) {
    void closeTerminalTab(activeTermId);
    return;
  }
  if (auxFiles && filePath) {
    requestCloseTab(filePath);
    return;
  }
  if (showWorkbenchTabStrip()) closeActiveWorkbenchTab();
}

/**
 * The shell's shortcuts. Ids follow the desktop's shortcut registry so a user
 * override stored in `app.keybindings` (`{ __version__: 1, overrides: { id: { key,
 * ctrl, shift, alt, meta } } }`, or the legacy flat map) rebinds the same action
 * here. OS-window fullscreen (F11, Control+Command+F) is a platform-reserved key
 * NSH does not let an app bind, so it is offered as a command instead.
 */
const SHELL_SHORTCUTS: ReadonlyArray<{ id: string; keystroke: string; run: () => void; enabled?: () => boolean }> = [
  { id: "search.global", keystroke: "mod+k", run: () => openGlobalSearch("", { trigger: "keyboard" }) },
  { id: "panel.toggleLeft", keystroke: "mod+b", run: () => toggleDrawer() },
  { id: "panel.toggleRight", keystroke: "mod+j", run: () => toggleAuxPane() },
  { id: "panel.toggleTerminal", keystroke: "ctrl+`", run: () => toggleTerminalPanel() },
  { id: "tab.close", keystroke: "mod+w", run: () => closeActiveTab() },
  { id: "tab.previous", keystroke: "mod+shift+[", enabled: () => showWorkbenchTabStrip(), run: () => moveWorkbenchSelection(-1) },
  { id: "tab.next", keystroke: "mod+shift+]", enabled: () => showWorkbenchTabStrip(), run: () => moveWorkbenchSelection(1) },
  { id: "scene.openSettings", keystroke: "mod+,", run: () => navigateScene("settings") },
  // A new conversation with OpenBitFun; a direct session starts from All sessions (New session here).
  { id: "chat.newSession", keystroke: "mod+n", run: () => startNewConversation() },
];

function runShellShortcut(id: string): void {
  const shortcut = SHELL_SHORTCUTS.find(item => item.id === id);
  if (shortcut && shortcut.enabled?.() !== false) shortcut.run();
}

function bindShellShortcuts(): void {
  // Register every shell shortcut on the action stack so focused RichEditors
  // (PromptReferenceEditor, MarkdownDocumentEditor) can forward them on desktop and web.
  for (const shortcut of SHELL_SHORTCUTS) {
    cleanup(registerShortcutAction(shortcut.id, () => {
      if (shortcut.enabled?.() === false) return false;
      shortcut.run();
      return true;
    }));
  }
  // A native application menu carries some of these keys itself; binding them
  // again would run the action twice.
  const menuOwned = shellMenuShortcutIds();
  // wave22-p5 shortcut remapping: overrides live in `shortcutsStore.ts`, and any
  // edit in Settings › Shortcuts rebinds live without a restart. All bindings
  // suspend while `shortcutRecording()` is active so `ShortcutRecorder` can capture
  // keys that are already bound.
  for (const shortcut of SHELL_SHORTCUTS) {
    effect(() => {
      if (shortcutRecording() || shortcut.enabled?.() === false) return;
      // Track overrides and focus context so `overFocused` adapts cleanly for Terminal & Markdown.
      keybindingOverrides();
      terminalFocused();
      codeEditorFocused();
      markdownVisualFocused();
      const def = shortcutDefinition(shortcut.id);
      const keystroke = def ? effectiveKeystroke(def) : shortcut.keystroke;
      if (menuOwned.has(shortcut.id) && !isCaretShortcut(keystroke)) return;
      return bindAppShortcut(shortcut.id, keystroke, shortcut.run);
    });
  }
  cleanup(runAfterInitialHydration(() => void loadKeybindings()));
}

async function toggleMainWindowFullscreen(): Promise<void> {
  try {
    await toggleWindowFullscreen();
  } catch (error) {
    pushToast(errorText(error), "error");
  }
}

// ── Responsive shell: one UI from phone to desktop ───────────────────────────

/** Width and height of the whole window, measured on the root view. */
const shellWidth = signal(0);
const shellHeight = signal(0);
/** Phone-sized layouts: the sidebar becomes an overlay drawer and side panes fill the scene. */
const compactShell = computed(() => usesPhoneLayout(shellWidth(), shellHeight()));
/** Track workbench tabs on all desktop/tablet widths; show on native desktop or in WebUI once 2+ tabs exist. */
const trackableWorkbench = computed(() => shellWidth() > 0 && !compactShell());
const desktopWorkbench = computed(() => nativeWindow() && trackableWorkbench());
const showWorkbenchTabStrip = computed(() =>
  desktopWorkbench() || (!compactShell() && activeScene() !== "settings" && workbenchTabCount() >= 2),
);
/** 720–959: the sidebar is an overlay drawer instead of docking. */
const overlayNav = computed(() => !compactShell() && shellWidth() > 0 && shellWidth() < layout.mediumDockMinWidth);
const sidebarDocked = computed(() => drawerOpen() && !compactShell() && !overlayNav());

const nativeWindowsCanvas = computed(() => nativeWindow() && windowPlatform() === "windows");
const nativeMacCanvas = computed(() => nativeWindow() && windowPlatform() === "macos" && !compactShell());
const windowToolbarBottomPadding = computed(() => nativeMacCanvas() ? macToolbarBottomPadding : 0);
// Windows hosts the native minimize/maximize/close caption buttons in a dedicated
// top title bar row so scene toolbars and headers stay unobstructed below it.
const hasWindowsTitleBar = computed(() =>
  nativeWindowsCanvas() && !windowFullscreen() && !pageDrawsWindowControls(),
);
const workspaceCaptionInset = computed(() => hasWindowsTitleBar() ? 0 : windowControlsRightInsetPx());
const joinedWindowsCanvas = computed(() => nativeWindowsCanvas() && sidebarDocked());
const floatingCanvas = computed(() => !compactShell() && !nativeWindowsCanvas());
const canvasEdgeInset = computed(() => floatingCanvas() ? layout.canvasInset : 0);
const canvasTopInset = computed(() => workspaceCaptionInset() > 0 ? 0 : canvasEdgeInset());
const navPanelLeftPadding = computed(() => {
  const windowInset = sidebarDocked() ? canvasTopInset() : 0;
  // The sidebar rows already inset their leading icon or text by space.sm.
  if (nativeMacCanvas()) return Math.max(0, macWindowControlsInset - windowInset - space.sm);
  return windowInset > 0 ? 0 : space.sm;
});
const canvasLeftInset = computed(() => !floatingCanvas() || sidebarDocked() ? 0 : layout.canvasInset);
const canvasFrameWidth = computed(() => floatingCanvas() ? layout.chromeBorderWidth : 0);
const sidebarTopBarInset = computed(() => canvasTopInset() + canvasFrameWidth());
const collapsedNavInset = computed(() =>
  trafficLightInsetPx() > 0
    ? Math.max(space.sm, trafficLightInsetPx() - canvasLeftInset() - canvasFrameWidth())
    : space.sm,
);
// Keep the floating canvas's existing docking threshold. On Windows the canvas meets the frame on every edge.
const canvasWidthAllowance = computed(() => floatingCanvas() ? 2 * layout.canvasInset : 0);

function auxFillsScene(): boolean {
  return auxPaneMaximized() || compactShell();
}

const auxCanvasWidth = computed(() => {
  const navAllowance = sidebarDocked() ? navWidth() : 0;
  return Math.max(0, shellWidth() - navAllowance - canvasWidthAllowance());
});
const twoSessionPanes = computed(() => splitPaneOpen() || sideQuestionOpen());
const dockedConversationInspector = computed(() =>
  nativeWindow() && activeScene() === "sessions" && !twoSessionPanes()
  && (auxPaneTab() === "files" || auxPaneTab() === "terminal"),
);
const dockedCanvasMinWidth = computed(() =>
  dockedConversationInspector() ? layout.inspectorMinWidth : layout.canvasMinWidth,
);
const auxMinimumOverlayCanvas = computed(() =>
  twoSessionPanes() ? SESSION_PANE_MIN_WIDTH * 2 + AUX_RESIZE_HANDLE_WIDTH
    : Math.min(layout.canvasMinWidth, Math.floor(auxCanvasWidth() / 2)),
);
const auxAsOverlay = computed(() =>
  activeScene() === "sessions" && auxPaneDisplayMode() === "overlay"
  && !auxFillsScene() && auxPaneSide() !== "bottom"
  && auxCanvasWidth() >= auxMinimumOverlayCanvas() + AUX_MIN_WIDTH + AUX_RESIZE_HANDLE_WIDTH,
);
const overlayAuxMaxWidth = computed(() =>
  Math.max(AUX_MIN_WIDTH, Math.min(AUX_MAX_WIDTH, auxCanvasWidth() - auxMinimumOverlayCanvas() - AUX_RESIZE_HANDLE_WIDTH)),
);
const overlayAuxWidth = computed(() => Math.min(overlayAuxMaxWidth(), auxPaneOverlayWidth()));
const sessionPanelOverlayInset = computed(() =>
  auxPaneOpen() && auxAsOverlay()
    ? { side: auxPaneSide() === "left" ? "left" as const : "right" as const,
        width: overlayAuxWidth() + AUX_RESIZE_HANDLE_WIDTH }
    : null,
);

/**
 * Use a resizable sheet if the minimum inspector and the canvas no longer fit.
 * A single desktop conversation can use a narrower canvas beside its tools.
 * This never depends on the user's live
 * `auxPaneWidth()` so dragging the split handle wider or narrower never flips
 * between docked and sheet modes mid-drag.
 */
const auxAsSheet = computed(() => {
  if (auxFillsScene() || auxPaneSide() === "bottom" || auxAsOverlay()) return false;
  const width = shellWidth();
  if (width <= 0) return false;
  const canvasAllowance = auxCanvasWidth() - AUX_MIN_WIDTH - AUX_RESIZE_HANDLE_WIDTH;
  return canvasAllowance < (twoSessionPanes() ? layout.splitCanvasMinWidth : dockedCanvasMinWidth());
});

const auxAtCanvasRight = computed(() =>
  auxPaneOpen() && (auxFillsScene() || (auxPaneSide() === "right" && !auxAsSheet())),
);

const sceneCanHostNavigation = computed(() => {
  if (auxPaneOpen() && (auxFillsScene() || (auxPaneSide() === "left" && !auxAsSheet()))) return false;
  switch (sceneGroupKey()) {
    case "sessions": return !compactChatOpen();
    case "openbitfun": return openBitFunSceneReady() && Boolean(activeConversationId());
    case "files": return filesSceneReady();
    case "git": return gitSceneReady();
    case "terminal": return terminalSceneReady();
    case "browser": return true;
    default: return false;
  }
});
const inlineSceneNavigation = computed(() =>
  !hasWindowsTitleBar() && !compactShell() && !sidebarDocked() && !pageDrawsWindowControls() && sceneCanHostNavigation(),
);
const collapsedSceneNavigation = {
  inset: collapsedNavInset,
  actions: () => <TopBarNavActions />,
};
const sceneLeadingNavigation = () => inlineSceneNavigation() && !drawerOpen() ? collapsedSceneNavigation : null;

function showSceneTopBar(): boolean {
  return !hasWindowsTitleBar() && ((!sidebarDocked() && !inlineSceneNavigation()) || pageDrawsWindowControls());
}

const sceneToolbarBottomPadding = computed(() => showSceneTopBar() ? 0 : windowToolbarBottomPadding());

function sceneAtWindowTop(): boolean {
  return !hasWindowsTitleBar() && usesNativeDragRegions() && !compactShell() && !showSceneTopBar();
}

function showCaptionDivider(): boolean {
  if (workspaceCaptionInset() <= 0 || compactShell()) return false;
  if (auxPaneOpen() && auxAsSheet() && auxPaneSide() === "right") return true;
  if (showSceneTopBar()) return false;
  if (auxAtCanvasRight()) return true;
  const group = sceneGroupKey();
  if (group === "sessions") return true;
  if (WORKSPACE_TOOL_SCENES.includes(activeScene())) return true;
  if (group === "openbitfun" && Boolean(activeConversationId())) return true;
  return false;
}

function canvasCaptionInset(): number {
  if (compactShell() || showSceneTopBar()) return 0;
  const rightFrame = canvasEdgeInset() + canvasFrameWidth();
  return Math.max(0, workspaceCaptionInset() - rightFrame);
}

function sceneCaptionInset(): number {
  if (auxAtCanvasRight()) return 0;
  return canvasCaptionInset();
}

/** Maximum docked aux pane height when positioned at the bottom (68% of the canvas height). */
const dockedAuxMaxHeight = computed(() => {
  const height = shellHeight();
  if (height <= 0) return AUX_MAX_HEIGHT;
  const canvasHeight = Math.max(
    0,
    height - (nativeWindowsCanvas() ? 0 : layout.canvasInset * 2) - layout.topBarHeight,
  );
  const maxByCol = Math.floor(canvasHeight * 0.68) - 9;
  return Math.max(AUX_MIN_HEIGHT, Math.min(AUX_MAX_HEIGHT, maxByCol));
});

/** Effective bottom-docked aux pane height clamped to the current window. */
const dockedAuxHeight = computed(() => Math.max(AUX_MIN_HEIGHT, Math.min(dockedAuxMaxHeight(), auxPaneHeight())));

/** Maximum docked aux pane width for the current window (leaves room for 1 or 2 session panes). */
const dockedAuxMaxWidth = computed(() => {
  const width = shellWidth();
  if (width <= 0) return AUX_MAX_WIDTH;
  const sceneRowWidth = auxCanvasWidth();
  const maxShare = twoSessionPanes() ? 0.38 : 0.68;
  const maxByRow = Math.floor(sceneRowWidth * maxShare) - AUX_RESIZE_HANDLE_WIDTH;
  const minDualSessions = Math.max(SESSION_PANE_MIN_WIDTH * 2 + AUX_RESIZE_HANDLE_WIDTH, 649);
  const maxBySplit = twoSessionPanes()
    ? sceneRowWidth - minDualSessions - AUX_RESIZE_HANDLE_WIDTH
    : AUX_MAX_WIDTH;
  const maxByConversation = dockedConversationInspector()
    ? sceneRowWidth - dockedCanvasMinWidth() - AUX_RESIZE_HANDLE_WIDTH
    : AUX_MAX_WIDTH;
  return Math.max(AUX_MIN_WIDTH, Math.min(AUX_MAX_WIDTH, maxByRow, maxBySplit, maxByConversation));
});

/** Effective docked aux pane width clamped to the current window so reversing drag has no dead zone. */
const dockedAuxWidth = computed(() => Math.max(AUX_MIN_WIDTH, Math.min(dockedAuxMaxWidth(), auxPaneWidth())));

/** Maximum overlay sheet width, leaving room to dismiss it from the opposite edge. */
const sheetAuxMaxWidth = computed(() => {
  const width = shellWidth();
  if (width <= 0) return AUX_MAX_WIDTH;
  return Math.max(AUX_MIN_WIDTH, Math.min(AUX_MAX_WIDTH, Math.round(width - space.xxl * 2)));
});

/** Effective overlay sheet width backed by `auxPaneWidth()` and clamped to the viewport. */
const sheetAuxWidth = computed(() => Math.max(AUX_MIN_WIDTH, Math.min(sheetAuxMaxWidth(), auxPaneWidth())));

function TopBarNavActions(props: { surface?: ControlSurface; showDivider?: boolean }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: hasWindowsTitleBar() ? space.sm + space.hair : space.hair, flexShrink: 0 }}>
      <IconButton
        icon="panel-left"
        size="xs"
        surface={props.surface}
        accessibilityLabel="toggle-drawer"
        tooltip={<TooltipBubble text={tr("nav.toggleSidebar")} shortcut={shortcutLabelFor("panel.toggleLeft")} />}
        onPress={toggleDrawer}
      />
      <IconButton
        icon="chevron-left"
        size="xs"
        surface={props.surface}
        disabled={!canGoBack()}
        accessibilityLabel="topbar-nav-back"
        tooltip={tr("common.back")}
        onPress={goBackScene}
      />
      <IconButton
        icon="chevron-right"
        size="xs"
        surface={props.surface}
        disabled={!canGoForward()}
        accessibilityLabel="topbar-nav-forward"
        tooltip={tr("common.forward")}
        onPress={goForwardScene}
      />
      <If when={props.showDivider ?? true}>
        <ToolbarSeparator testID="collapsed-nav-divider" />
      </If>
    </View>
  );
}

function WindowsTitleBar() {
  return (
    <UiTheme.Provider value={componentChromeAppearance()}>
      <TitleBar testID="windows-title-bar" style={{
        height: layout.windowsTitleBarHeight, flexShrink: 0, alignItems: "center",
        backgroundColor: palette().chromeBg, paddingLeft: space.sm,
      }}>
        <If when={!compactShell()}>
          <TopBarNavActions surface="chrome" showDivider={false} />
        </If>
      </TitleBar>
    </UiTheme.Provider>
  );
}

/**
 * The window chrome for scenes without inline navigation and hosts that need
 * the app to draw window controls.
 */
function SceneTopBar() {
  return (
    <View
      testID="scene-top-bar"
      {...titlebarBarProps()}
      style={{
        height: layout.topBarHeight,
        flexShrink: 0,
        minWidth: 0,
        overflow: "hidden",
        paddingLeft: !drawerOpen() ? collapsedNavInset() : space.sm,
        paddingRight: workspaceCaptionInset() > 0 ? workspaceCaptionInset() : space.sm,
        paddingBottom: windowToolbarBottomPadding(),
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        backgroundColor: palette().canvas,
        borderBottomWidth: layout.chromeBorderWidth,
        borderColor: palette().borderSubtle,
      }}
    >
      <If when={!drawerOpen()}>
        <TopBarNavActions showDivider={showWorkbenchTabStrip()} />
      </If>
      <If when={showWorkbenchTabStrip()} else={<View
        focusable={false}
        {...titlebarDragRegionProps()}
        style={{ flex: 1, minWidth: 0, height: "100%", cursor: "default" }}
      />}>
        <WorkbenchTabs onNewSession={() => void startNewSession()} />
      </If>
      <WindowControls />
    </View>
  );
}

const WORKSPACE_TOOL_SCENES: ReadonlyArray<SceneId> = ["files", "git", "terminal", "browser"];
/** The phone's tabs when Super Agent is enabled (visual spec §3 PhoneTabBar). */
const SUPER_AGENT_PHONE_TAB_SCENES: ReadonlyArray<SceneId> = ["openbitfun", "all-sessions", "library"];
/** With Super Agent gated off, the phone keeps two tabs: Sessions and Library. */
const DEVICE_PHONE_TAB_SCENES: ReadonlyArray<SceneId> = ["all-sessions", "library"];

function phoneTabScenes(): ReadonlyArray<SceneId> {
  return superAgentUi() ? SUPER_AGENT_PHONE_TAB_SCENES : DEVICE_PHONE_TAB_SCENES;
}

// Tab bars, maximized inspectors and Settings scroll content own their bottom inset.
function canvasBottomPadding(): number {
  if (platform.name === "harmonyos") {
    if (activeScene() === "settings") return 0;
    if (compactShell() && (phoneTabScenes().includes(activeScene()) || (auxPaneOpen() && auxFillsScene()))) return 0;
    return Math.max(0, safeArea().bottom - canvasEdgeInset());
  }
  return compactShell() ? keyboardFrame().height : 0;
}

/** The phone's first tab: where a pushed page goes back to when there is no history. */
function phoneHomeScene(): SceneId {
  return phoneTabScenes()[0]!;
}

function phoneTitle(scene: SceneId): string {
  switch (scene) {
    case "openbitfun":
      return tr("nav.superAgent");
    case "all-sessions":
      return tr("nav.sessions");
    case "library":
      return tr("nav.library");
    case "settings":
      return settingsCompactSubpageTitle() || tr("nav.settings");
    case "files":
      return tr("nav.files");
    case "git":
      return tr("nav.git");
    case "terminal":
      return tr("nav.terminal");
    case "browser":
      return tr("nav.browser");
    default:
      return tr("product.name");
  }
}

/**
 * The phone top bar: ☰ conversations | title | avatar on OpenBitFun; the
 * page title on the other tabs (Library adds its scope chip on the right); ‹
 * and the title on pushed pages. A session draws its own header, so there is
 * none here.
 */
function PhoneTopBar() {
  const isTab = () => phoneTabScenes().includes(activeScene());
  const isLibrary = () => activeScene() === "library";
  const handleBack = () => {
    if (activeScene() === "settings" && popSettingsCompactSubpage()) return;
    if (canGoBack()) goBackScene();
    else navigateScene(phoneHomeScene());
  };
  return (
    <PhoneNavigationBar
      accessibilityLabel="phone-top-bar"
      title={phoneTitle(activeScene())}
      root={isTab()}
      leading={
        <If
          when={isTab()}
          else={
            <IconButton
              icon="chevron-left"
              size="md"
              variant="quiet"
              accessibilityLabel="phone-back"
              onPress={handleBack}
              style={{ width: layout.touchTarget, height: layout.touchTarget, borderRadius: radii.pill }}
            />
          }
        >
          <If when={superAgentUi() && activeScene() === "openbitfun"}>
            <IconButton
              icon="menu"
              size="md"
              variant="quiet"
              accessibilityLabel="phone-history"
              tooltip={tr("nav.openHistory")}
              onPress={() => drawerOpen.set(true)}
              style={{ width: layout.touchTarget, height: layout.touchTarget, borderRadius: radii.pill }}
            />
          </If>
        </If>
      }
      trailing={
        <>
          <If when={isLibrary()}>
            <LibraryScopeChip />
          </If>
          <If when={!isLibrary() && activeScene() !== "all-sessions" && activeScene() !== "settings"}>
            <IconButton
              icon="search"
              size="md"
              variant="quiet"
              accessibilityLabel="phone-search"
              tooltip={tr("nav.search")}
              onPress={() => openGlobalSearch("", { trigger: "pointer" })}
              style={{ width: layout.touchTarget, height: layout.touchTarget, borderRadius: radii.pill }}
            />
          </If>
          <If when={isTab()}>
            <NativeButton
              accessibilityLabel="phone-account"
              tooltip={tr("nav.settings")}
              onPress={() => navigateScene("settings")}
              hoverStyle={{ backgroundColor: palette().panelHover }}
              activeStyle={tactileActiveStyle(0.96)}
              focusVisibleStyle={focusRingStyle()}
              style={{
                width: layout.touchTarget,
                height: layout.touchTarget,
                flexShrink: 0,
                alignItems: "center",
                justifyContent: "center",
                borderRadius: radii.pill,
                backgroundColor: "transparent",
                cursor: "pointer",
                userSelect: "none",
                ...pressTransition(MOTION_DURATION.fast),
              }}
            >
              <View accessibilityElementsHidden style={{ pointerEvents: "none" }}>
                <AccountAvatar size={28} />
              </View>
            </NativeButton>
          </If>
        </>
      }
    />
  );
}

function PhoneTabs() {
  const openTab = (scene: SceneId) => {
    if (auxPaneOpen()) auxPaneOpen.set(false);
    navigateScene(scene);
  };
  const tabs = (): PhoneTab[] => (superAgentUi() ? superAgentTabs() : deviceTabs());
  // Sessions (the account's device → workspace → session tree) and Library.
  const deviceTabs = (): PhoneTab[] => [
    {
      id: "all-sessions",
      label: tr("nav.sessions"),
      icon: SCENE_META["all-sessions"].icon,
      active: activeScene() === "all-sessions",
      onPress: () => openTab("all-sessions"),
    },
    {
      id: "library",
      label: tr("nav.library"),
      icon: "package",
      active: activeScene() === "library",
      onPress: () => openTab("library"),
    },
  ];
  const superAgentTabs = (): PhoneTab[] => [
    {
      id: "openbitfun",
      label: tr("nav.superAgent"),
      icon: "matrix",
      active: activeScene() === "openbitfun",
      onPress: () => openTab("openbitfun"),
    },
    {
      id: "all-sessions",
      label: tr("nav.sessions"),
      icon: SCENE_META["all-sessions"].icon,
      active: activeScene() === "all-sessions",
      onPress: () => openTab("all-sessions"),
    },
    {
      id: "library",
      label: tr("nav.library"),
      icon: "package",
      active: activeScene() === "library",
      onPress: () => openTab("library"),
    },
  ];
  return <PhoneTabBar tabs={tabs()} bottomInset={safeArea().bottom} />;
}

function NavigationDrawer(props: {
  open: () => boolean;
  width: () => number;
  label: string;
  panelLabel: string;
  dismissLabel: string;
  children: JSX.Element;
}) {
  const close = () => drawerOpen.set(false);
  const sheet = createSheetMotion({ open: props.open, edge: () => "left", extent: props.width, onDismiss: close });
  effect(() => (props.open() ? registerEscapeDismiss(close) : undefined));
  return <If when={sheet.present()}>
    <SurfaceContext.Provider value="chrome">
      <UiTheme.Provider value={componentChromeAppearance()}>
        <SideDrawer label={props.label} panelLabel={props.panelLabel} dismissLabel={props.dismissLabel}
          width={props.width()} safeTop={safeArea().top} safeBottom={safeArea().bottom}
          interactive={props.open()} onClose={close} panHandlers={sheet.panHandlers}
          dialogAnimation="none"
          backdropStyle={{ opacity: sheet.backdropOpacity }}
          style={{ opacity: sheet.surfaceOpacity(), transform: sheet.surfaceTransform() }}
          overlay={<ToastHost inOverlay />}>
          {props.children}
        </SideDrawer>
      </UiTheme.Provider>
    </SurfaceContext.Provider>
  </If>;
}

/** The phone history drawer slides in from the left and supports swipe and Escape dismissal. */
function CompactDrawer(props: { open: () => boolean }) {
  const width = () => Math.min(
    layout.navDrawerWidth + layout.phoneGutter * 3,
    Math.max(layout.navMediumWidth, shellWidth() * 0.86),
  );
  return <NavigationDrawer open={props.open} width={width} label={tr("nav.history")}
    panelLabel="phone-history-drawer" dismissLabel="compact-drawer-scrim">
      <View
        style={{
          height: layout.phoneTopBarHeight,
          flexShrink: 0,
          paddingHorizontal: space.lg,
          flexDirection: "row",
          alignItems: "center",
          gap: space.xs,
        }}
      >
        <Text style={{ ...textStyle("prose", { color: palette().chromeText }), fontWeight: "600", flex: 1 }}>
          {tr("nav.history")}
        </Text>
        <IconButton
          icon="search"
          size="md"
          surface="chrome"
          accessibilityLabel="phone-drawer-search"
          tooltip={tr("nav.search")}
          onPress={() => {
            drawerOpen.set(false);
            openGlobalSearch("", { trigger: "pointer" });
          }}
          style={{ width: layout.touchTarget, height: layout.touchTarget }}
        />
        <IconButton
          icon="plus"
          size="md"
          surface="chrome"
          accessibilityLabel="phone-new-conversation"
          tooltip={tr("sa.newConversation")}
          onPress={() => {
            drawerOpen.set(false);
            startNewConversation();
          }}
          style={{ width: layout.touchTarget, height: layout.touchTarget }}
        />
      </View>
      <Scroll smoothWheel style={{ flex: 1, minHeight: 0 }} contentStyle={{ paddingHorizontal: space.sm, paddingBottom: space.lg }}>
        <If when={showCloudHistory()}>
          <ConversationHistory onOpen={() => drawerOpen.set(false)} />
        </If>
      </Scroll>
  </NavigationDrawer>;
}

function OverlaySidebarDrawer(props: { open: () => boolean }) {
  return <NavigationDrawer open={props.open} width={() => layout.navDrawerWidth} label={tr("tree.workspaces")}
    panelLabel="overlay-sidebar" dismissLabel="overlay-sidebar-scrim">
    <If when={!hasWindowsTitleBar()}><NavBar /></If>
    <NavPanel onNavigate={() => drawerOpen.set(false)} />
  </NavigationDrawer>;
}

/** The resizable inspector used when the main canvas would be too narrow beside it. */
function AuxPaneSheet() {
  const onLeft = () => auxPaneSide() === "left";
  const sheet = createSheetMotion({
    open: auxPaneOpen,
    edge: () => (onLeft() ? "left" : "right"),
    extent: sheetAuxWidth,
    animateHeadlessExit: true,
    onDismiss: () => toggleAuxPane(),
  });
  let dragWidth: number | null = null;
  effect(() => auxPaneOpen() ? registerEscapeDismiss(() => toggleAuxPane()) : undefined);
  const handleDragState = (dragging: boolean) => {
    dragWidth = dragging ? sheetAuxWidth() : null;
  };
  const handleDelta = (delta: number) => {
    const signed = onLeft() ? delta : -delta;
    const next = (dragWidth ?? sheetAuxWidth()) + signed;
    const clamped = Math.max(AUX_MIN_WIDTH, Math.min(sheetAuxMaxWidth(), Math.round(next)));
    dragWidth = clamped;
    setAuxPaneWidth(clamped);
  };
  const handleReset = () => {
    setAuxPaneWidth(Math.min(AUX_DEFAULT_WIDTH, sheetAuxMaxWidth()));
  };
  return (
    // Mounted in-tree (not inside `<Overlay>`) so `<BrowserPageLayer />` can
    // sit directly above it and display native WebViews inside the sheet's
    // Browser tab, while global overlays (⌘K, modals, dropdowns) stay on top.
    <If when={sheet.present()}>
      <View
        accessibilityElementsHidden={!auxPaneOpen()}
        style={{
          opacity: sheet.backdropOpacity,
          pointerEvents: auxPaneOpen() ? "box-none" : "none",
          position: "absolute",
          left: !onLeft() && sidebarDocked() ? navWidth() : 0,
          top: 0,
          right: 0,
          bottom: 0,
          flexDirection: onLeft() ? "row" : "row-reverse",
        }}
      >
        <View
          role="button"
          accessibilityLabel="aux-pane-sheet-scrim"
          onPress={() => toggleAuxPane()}
          style={{
            position: "absolute",
            left: onLeft() ? sheetAuxWidth() : 0,
            top: 0,
            right: onLeft() ? 0 : sheetAuxWidth(),
            bottom: 0,
            backgroundColor: palette().scrimBg,
          }}
        />
        <View
          {...sheet.panHandlers}
          role="dialog"
          accessibilityLabel="aux-pane-sheet"
          style={{
            paddingBottom: platform.name === "harmonyos" ? safeArea().bottom : 0,
            width: sheetAuxWidth(),
            height: "100%",
            minHeight: 0,
            flexDirection: "column",
            backgroundColor: palette().canvas,
            borderLeftWidth: onLeft() ? 0 : 1,
            borderRightWidth: onLeft() ? 1 : 0,
            borderColor: palette().border,
            boxShadow: elevationShadow(3),
            opacity: sheet.surfaceOpacity(),
            transform: sheet.surfaceTransform(),
          }}
        >
          <AuxPane captionInset={() => onLeft() ? 0 : workspaceCaptionInset()} />
        </View>
        <SplitHandle
          surface="canvas"
          seam={false}
          accessibilityLabel={onLeft() ? "aux-sheet-split-handle-left" : "aux-sheet-split-handle-right"}
          onDragStateChange={handleDragState}
          onDelta={handleDelta}
          onReset={handleReset}
        />
      </View>
    </If>
  );
}

/** The same side panel stays mounted when the workspace changes its presentation. */
function SideAuxPane() {
  const left = () => auxPaneSide() === "left";
  const enter = dockedPaneEnterMotion(untracked(left) ? "left" : "right");
  let lastSide = untracked(auxPaneSide);
  effect(() => {
    const side = auxPaneSide();
    if (side !== lastSide && side !== "bottom") {
      lastSide = side;
      void enter.play(dockedPaneEnterSpec(side));
    }
  });
  const width = () => auxAsOverlay() ? overlayAuxWidth() : dockedAuxWidth();
  const limit = () => auxAsOverlay() ? overlayAuxMaxWidth() : dockedAuxMaxWidth();
  const resize = (next: number) => {
    const clamped = Math.max(AUX_MIN_WIDTH, Math.min(limit(), Math.round(next)));
    if (auxAsOverlay()) setAuxPaneOverlayWidth(clamped);
    else setAuxPaneWidth(clamped);
    return clamped;
  };
  let dragWidth: number | null = null;
  return (
    <View
      testID={auxAsOverlay() ? "session-panel-overlay-pane" : "session-panel-docked-pane"}
      style={{
        position: auxAsOverlay() ? "absolute" : "relative",
        top: auxAsOverlay() ? 0 : undefined,
        bottom: auxAsOverlay() ? 0 : undefined,
        left: auxAsOverlay() && left() ? 0 : undefined,
        right: auxAsOverlay() && !left() ? 0 : undefined,
        zIndex: auxAsOverlay() ? 3 : undefined,
        boxShadow: auxAsOverlay() ? elevationShadow(3) : undefined,
        flexDirection: left() ? "row-reverse" : "row",
        minHeight: 0,
        width: auxAsOverlay() ? width() + AUX_RESIZE_HANDLE_WIDTH : width(),
        flexShrink: 0,
        overflow: auxAsOverlay() ? "hidden" : "visible",
      }}
    >
      <SplitHandle
        surface="canvas"
        seam={false}
        style={auxAsOverlay() ? undefined : {
          position: "absolute",
          top: 0,
          bottom: 0,
          left: left() ? undefined : -4,
          right: left() ? -4 : undefined,
          width: AUX_RESIZE_HANDLE_WIDTH,
          zIndex: 5,
        }}
        accessibilityLabel={auxAsOverlay()
          ? left() ? "aux-overlay-split-handle-left" : "aux-overlay-split-handle-right"
          : left() ? "aux-split-handle-left" : "aux-split-handle-right"}
        onDragStateChange={dragging => { dragWidth = dragging ? width() : null; }}
        onDelta={delta => {
          dragWidth = resize((dragWidth ?? width()) + (left() ? delta : -delta));
        }}
        onReset={() => resize(AUX_DEFAULT_WIDTH)}
      />
      <View style={[{
        flex: 1, minWidth: 0, minHeight: 0, flexDirection: "column", overflow: "hidden",
        borderLeftWidth: !auxAsOverlay() && !left() ? layout.chromeBorderWidth : 0,
        borderRightWidth: !auxAsOverlay() && left() ? layout.chromeBorderWidth : 0,
        borderColor: palette().borderSubtle,
      }, enter.style]}>
        <AuxPane captionInset={() => left() ? 0 : canvasCaptionInset()} />
      </View>
    </View>
  );
}

// Inspector layouts can replace their slot. Keep the Excalidraw document and its
// native WebView mounted in the shell, and move its frame to the current slot.
const whiteboardSlot = signal<ViewRef | null>(null, { equals: false });

function WhiteboardSlot() {
  let view: ViewRef;
  cleanup(() => {
    if (whiteboardSlot() === view) whiteboardSlot.set(null);
  });
  return (
    <View
      ref={node => {
        if (!node) return;
        view = node;
        whiteboardSlot.set(view);
      }}
      onLayout={() => {
        if (whiteboardSlot() === view) whiteboardSlot.set(view);
      }}
      style={{ flex: 1, minHeight: 0, minWidth: 0 }}
    />
  );
}

function WhiteboardLayer() {
  const root = signal<ViewRef | null>(null);
  const frame = signal<{ left: number; top: number; width: number; height: number } | null>(null);
  effect(() => {
    const slot = whiteboardSlot();
    const layer = root();
    // Keep the last frame while the old inspector hands off to the new one.
    if (!slot || !layer) return;
    // A sidebar drag or window resize can move the slot without changing its local bounds.
    sidebarDocked();
    navWidth();
    shellWidth();
    shellHeight();
    auxPaneSide();
    showSceneTopBar();
    let current = true;
    let rafId: number | null = null;
    const measureNow = () => {
      rafId = null;
      if (!current) return;
      void Promise.all([slot.measure(), layer.measure()]).then(([box, origin]) => {
        if (!current || !box || !origin) return;
        frame.set({
          left: box.pagePosition.x - origin.pagePosition.x,
          top: box.pagePosition.y - origin.pagePosition.y,
          width: box.bounds.size.width,
          height: box.bounds.size.height,
        });
      });
    };
    if (typeof requestAnimationFrame === "function" && untracked(splitDragging)) {
      rafId = requestAnimationFrame(measureNow);
    } else {
      measureNow();
    }
    return () => {
      current = false;
      if (rafId !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
    };
  });
  return (
    <View
      ref={node => root.set(node)}
      style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, pointerEvents: "box-none" }}
    >
      <View style={{
        position: "absolute",
        ...frame(),
        visibility: frame() ? "visible" : "hidden",
        overflow: "hidden",
        backgroundColor: palette().canvas,
      }}>
        <ErrorBoundary fallback={(error, reset) => <SceneErrorCard error={error} reset={reset} area="aux" />}>
          <SessionWhiteboard />
        </ErrorBoundary>
      </View>
    </View>
  );
}

/** The device answered without the fleet layer: its other devices need it updated. */
function FleetUpdateNotice() {
  return (
    <If when={Boolean(controllerPort()) && fleetUnavailable() === "entry_without_fleet"}>
      <FloatingNotice persistent icon="info" message={tr("shell.fleetUpdate")} accessibilityLabel="fleet-update-notice" />
    </If>
  );
}

function AppUpdateProgressNotice() {
  return (
    <If when={!drawerOpen() && isUpdateDownloading()}>
      <FloatingNotice persistent icon="download" message={updateProgressLabel()} accessibilityLabel="app-update-progress-notice" />
    </If>
  );
}

function AppUpdateRestartPrompt() {
  return (
    <ModalDialog open={updatePromptOpen()} size="sm" accessibilityLabel="app-update-restart-prompt"
      title={tr("shell.updates.readyVersion", { version: updateVersion() })}
      onClose={() => updatePromptOpen.set(false)}
      footer={<View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        <Button size="sm" variant="secondary" label={tr("shell.updates.later")}
          accessibilityLabel="app-update-restart-later" onPress={() => updatePromptOpen.set(false)} />
        <Button size="sm" variant="primary" label={tr("shell.restartToUpdate")}
          accessibilityLabel="app-update-restart-confirm" onPress={() => void installAppUpdate()} />
      </View>}
    >
      <Text style={textStyle("body", { color: palette().textSecondary })}>{tr("shell.updates.restartMessage")}</Text>
    </ModalDialog>
  );
}

/** The connected device or fleet now ships a newer web UI bundle; reload on the user's cue. */
function WebUiUpdateNotice() {
  const label = () => {
    const update = controllerUiUpdate();
    if (!update) return "";
    return update.version
      ? tr("shell.webUiUpdateVersion", { version: update.version })
      : tr("shell.webUiUpdate");
  };
  return (
    <If when={Boolean(controllerPort()) && Boolean(controllerUiUpdate())}>
      <FloatingNotice persistent
        icon="refresh"
        message={label()}
        accessibilityLabel="web-ui-update-notice"
        dismissLabel="web-ui-update-dismiss" onDismiss={dismissControllerUiUpdate}
        action={<Button label={tr("common.reload")} variant="secondary" size="xs" disabled={controllerUiUpdating()}
          accessibilityLabel="web-ui-update-reload" onPress={() => void applyControllerUiUpdate()} />}
      />
    </If>
  );
}
function StudioApp() {
  bindWhiteboardInspector();
  trackWorkbenchTabs(trackableWorkbench, { includeSettings: desktopWorkbench });
  effect(() => {
    const family = fontSans();
    untracked(() => syncGlobalNativeTheme(family));
  });
  // Fast local-only reads first (zero network RTT): theme, font, content width, layout, window chrome.
  bindWindowShell(() => { void initWindowChrome(); });
  effect(() => {
    if (!inAppUpdatesAvailable()) return;
    const localUpdateEvent = (origin: string) => !origin || origin === entryDeviceId();
    cleanup(listenEvent<UpdateDownload>("openbitfun-update-progress", (download, meta) => {
      if (localUpdateEvent(meta.origin)) applyUpdateDownload(download);
    }));
    cleanup(listenEvent<{ version: string; error: string }>("openbitfun-update-failed", (failure, meta) => {
      if (failure && localUpdateEvent(meta.origin)) showUpdateDownloadFailure(failure.version, failure.error);
    }));
    cleanup(listenEvent("openbitfun-update-ready", (_, meta) => {
      if (localUpdateEvent(meta.origin)) void readPendingUpdate(true);
    }));
    cleanup(listenEvent("update://availability", (_, meta) => {
      if (localUpdateEvent(meta.origin)) void readPendingUpdate();
    }));
    cleanup(listenEvent("backend://events-dropped", (_, meta) => {
      if (localUpdateEvent(meta.origin)) void readPendingUpdate(false, true);
    }));
    untracked(() => { void readPendingUpdate(); });
  });
  const localAppearanceReady = loadAppearance();
  void loadLocalFontPreference();
  const localContentWidthReady = loadContentWidth();
  const localSidebarPinsReady = loadSidebarPins();
  void loadBtwClosePreference();
  initAccountRecords();
  void loadShellLayout();
  // Critical path: load workspaces/navigator + active session transcript first.
  // In fleet mode `state.ts`'s `fleetActive` effect loads workspaces from the
  // fleet navigator once; only load workspaces here on non-fleet connections
  // (or after a pending handshake settles as non-fleet) to avoid duplicate navigator reads.
  if (!fleetActive()) {
    if (fleetHandshakePending()) {
      void settleFleetHandshake().then(() => {
        if (!fleetActive()) void loadWorkspaces({ autoOpenRecent: true });
      });
    } else {
      void loadWorkspaces({ autoOpenRecent: true });
    }
  }
  cleanup(listenEvent("workspace-catalog-changed", () => {
    if (!fleetActive()) void loadWorkspaces();
  }));
  // Register live event listeners immediately; initial host reconciliation & secondary
  // RPCs run right after the first screen hydrates so they never contend with
  // `fleet_navigator` or the active session's `get_session_transcript_view`.
  void startPermissionPrompts();
  void startQuestionPrompts();
  cleanup(startNotifications());
  startAttentionStore();
  startSuperagentStore();
  cleanup(runAfterInitialHydration(() => {
    void initAppLocale();
    void localAppearanceReady.then(() => syncAppearanceFromHost({ initial: true }));
    void loadFontPreference();
    void localContentWidthReady.then(() => syncContentWidthFromHost());
    void localSidebarPinsReady.then(() => syncSidebarPinsFromHost());
    initAccountSync();
    ensureQuickActions();
    void loadAccountState();
    void loadSavedConnections({ probeConnectivity: false });
  }));
  const stopSpaceAgentSurface = installSpaceAgentSurface(); // wave22-p4: the agent opens Spaces inside the app
  cleanup(() => stopSpaceAgentSurface());
  // A scene id older code still sets directly (`activeScene.set("assistants")`) opens its route.
  effect(() => {
    const scene = activeScene();
    if (resolveSceneAlias(scene) !== scene) untracked(() => navigateScene(scene));
  });

  const unsubAccountAuth = onAccountAuthChanged(signedIn => {
    if (signedIn) refreshAccountFacts();
  });
  cleanup(() => unsubAccountAuth());

  // The layout is the user's: written back once a change (a drag runs one per frame)
  // holds still, and at once when the app leaves the foreground, the window is asked
  // to close, or the shell goes away, so the last change is never lost.
  effect(() => {
    if (splitDragging()) return;
    persistShellLayout();
  });
  effect(() => {
    if (lifecycle() !== "active") untracked(() => void flushShellLayout());
  });
  effect(() => {
    const active = lifecycle() === "active";
    const inSessions = activeScene() === "sessions" && !auxPaneMaximized();
    if (active && inSessions) {
      untracked(() => reconcileActiveSessionsOnFocus());
    }
  });
  cleanup(() => void flushShellLayout());

  // Android's back button and the browser's back move through scenes.
  installSystemBack();

  bindWindowShell(() => {
    cleanup(onMainWindowCloseRequest(() => {
      void flushShellLayout();
      void handleMainWindowCloseRequest();
    }));
  });

  // The application menu and the tray are the shell's: the Tauri window builds
  // them natively and asks the page through events, a native NSH window builds
  // them from `nsh/desktop`. Both run the same actions.
  const shellActions: Parameters<typeof startShellIntegration>[0] = {
    newSession: () => runShellShortcut("chat.newSession"),
    openFolder: () => void pickAndOpenWorkspaceFolder(),
    newWorkspace: () => void openNewWorkspaceModal({ step: "project" }),
    save: () => { dispatchShortcutAction("file.save"); },
    closeTab: () => runShellShortcut("tab.close"),
    openSettings: () => runShellShortcut("scene.openSettings"),
    toggleSidebar: () => runShellShortcut("panel.toggleLeft"),
    toggleSidePane: () => runShellShortcut("panel.toggleRight"),
    toggleTerminal: () => runShellShortcut("panel.toggleTerminal"),
    about: () => openAboutDialog(),
    markAllRead: () => markAllNotificationsRead(),
    openSession: target => {
      if (target.conversationId && superAgentUi()) {
        openConversation(target.conversationId);
        navigateScene("openbitfun");
        return;
      }
      if (target.sessionId) {
        selectSession(target.sessionId, target.deviceId || undefined, target.workspaceId || undefined);
        navigateScene("sessions");
      }
    },
    openPetSettings: () => {
      navigateScene("settings");
      openSettingsPageLazy("pet", undefined, true);
    },
  };
  bindWindowShell(() => cleanup(startShellIntegration(shellActions)));

  // Agent requests to open a product surface ("open the MCP settings") land here.
  const stopControlPresenter = installControlPresenter(shellControlActions);
  cleanup(() => stopControlPresenter());

  bindShellShortcuts();

  // Preload search catalogs on Global Search open and mount SSH modals lazily on first open.
  effect(() => {
    if (searchOpen()) {
      ensureCapabilityCatalogLoaded();
      void ensureSettingsModule();
    }
  });
  effect(() => {
    if (anySshModalOpen() && !sshModalsEverOpened()) sshModalsEverOpened.set(true);
  });

  // Set first: routing to the session list reads it (a phone page, else the sidebar).
  effect(() => compactLayout.set(compactShell()));

  // wave23-E: a phone opens on its first screen, the session list (the
  // account's device tree), instead of the desktop's session view; only at
  // start (a desktop window narrowed later keeps what it shows), and never
  // overriding an explicit `#scene=...` hash route such as `#scene=settings`.
  let landingDecided = false;
  const requestedUrlScene = initialUrlScene();
  effect(() => {
    const compact = compactShell();
    // Decided once, when the window first has a width.
    if (landingDecided || shellWidth() <= 0) return;
    landingDecided = true;
    if (!compact || superAgentUi()) return;
    if (requestedUrlScene && requestedUrlScene !== landingScene() && requestedUrlScene !== "all-sessions") return;
    untracked(() => {
      const history = navHistory();
      if (history.length !== 1 || history[0] !== landingScene() || activeScene() !== landingScene()) return;
      resetNavigation("all-sessions");
    });
  });

  // When a phone window widens past the phone breakpoint while on `all-sessions`,
  // sync the route to `sessions` so `#scene=all-sessions` never stays stale in the URL.
  effect(() => {
    if (shellWidth() <= 0 || compactShell()) return;
    if (activeScene() === "all-sessions") {
      untracked(() => replaceCurrentScene("sessions"));
    }
  });

  // Entering a compact layout folds the sidebar away; picking a scene there closes it again.
  let wasOverlay = false;
  effect(() => {
    const overlay = compactShell() || overlayNav();
    if (overlay && !wasOverlay) untracked(() => drawerOpen.set(false));
    wasOverlay = overlay;
  });
  let lastScene = activeScene();
  let lastGroup = sceneGroupKey();
  let swapDir: -1 | 0 | 1 = 0;
  const resolveSceneSwapDirection = (): -1 | 0 | 1 => {
    const current = sceneGroupKey();
    if (current === lastGroup) return swapDir;
    const prev = lastGroup;
    lastGroup = current;
    if (!untracked(compactShell)) {
      swapDir = 0;
      return 0;
    }
    if (prev === "all-sessions" && current === "sessions") {
      swapDir = 1;
      return 1;
    }
    if (prev === "sessions" && current === "all-sessions") {
      swapDir = -1;
      return -1;
    }
    if (current === "settings" && prev !== "settings") {
      swapDir = 1;
      return 1;
    }
    if (prev === "settings" && current !== "settings") {
      swapDir = -1;
      return -1;
    }
    const tabs = untracked(phoneTabScenes);
    const prevIdx = tabs.indexOf(prev as SceneId);
    const nextIdx = tabs.indexOf(current as SceneId);
    if (prevIdx >= 0 && nextIdx >= 0 && prevIdx !== nextIdx) {
      swapDir = nextIdx > prevIdx ? 1 : -1;
      return swapDir;
    }
    swapDir = 0;
    return 0;
  };
  effect(() => {
    const scene = activeScene();
    activeSessionId();
    activeConversationId();
    if (scene !== lastScene) untracked(() => dismissAllTooltips());
    if (untracked(() => compactShell() || overlayNav())) untracked(() => drawerOpen.set(false));
    if (scene !== lastScene && scene !== "sessions" && untracked(() => compactShell() && auxPaneOpen())) {
      untracked(() => auxPaneOpen.set(false));
    }
    lastScene = scene;
  });

  let auxDragHeight: number | null = null;
  const resizeDockedAuxHeight = (signedDelta: number) => {
    const next = (auxDragHeight ?? dockedAuxHeight()) + signedDelta;
    const clamped = Math.max(AUX_MIN_HEIGHT, Math.min(dockedAuxMaxHeight(), Math.round(next)));
    auxDragHeight = clamped;
    setAuxPaneHeight(clamped);
  };

  return (
    <View
      onLayout={event => {
        const width = event.bounds.size.width;
        const height = event.bounds.size.height;
        // During rotation a transient pair of two long edges would exit the phone stack.
        batch(() => {
          if (width > 0 && Math.abs(width - shellWidth()) > 1) shellWidth.set(width);
          if (height > 0 && Math.abs(height - shellHeight()) > 1) shellHeight.set(height);
        });
      }}
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        overflow: "hidden",
        flexDirection: "row",
        backgroundColor: palette().chromeBg,
      }}
    >
      {/* Left Recessed Navigation Chrome */}
      <If when={sidebarDocked()}>
        <SurfaceContext.Provider value="chrome">
          <View
            style={{
              position: "relative",
              zIndex: 2,
              flexDirection: "row",
              height: "100%",
              minHeight: 0,
              maxWidth: "58%",
              flexShrink: 0,
            }}
          >
            <View
              testID="docked-sidebar"
              style={{
                // The saved sidebar width includes the window gutter so moving the
                // sidebar inward keeps the divider and the canvas in place.
                width: navWidth() - canvasTopInset(),
                marginLeft: canvasTopInset(),
                marginTop: hasWindowsTitleBar() ? space.sm : canvasTopInset(),
                paddingBottom: platform.name === "harmonyos" ? safeArea().bottom : 0,
                flexShrink: 1,
                minWidth: layout.navMinWidth - canvasTopInset(),
                maxWidth: layout.navMaxWidth - canvasTopInset(),
                minHeight: 0,
                flexDirection: "column",
                backgroundColor: palette().chromeBg,
              }}
            >
              <If when={!hasWindowsTitleBar()}><NavBar windowInset={canvasTopInset()} /></If>
              <NavPanel />
            </View>
            <SplitHandle
              surface="chrome"
              seam={false}
              accessibilityLabel="nav-split-handle"
              style={{ position: "absolute", top: 0, bottom: 0, right: -6, width: 12 }}
              keyboardResize={{ value: navWidth(), min: layout.navMinWidth, max: layout.navMaxWidth, setValue: setNavWidth }}
              onDragStateChange={dragging => {
                navDragWidth = dragging ? navWidth() : null;
              }}
              onDelta={delta => {
                // The drag follows the pointer past the minimum; far enough left, it folds.
                navDragWidth = (navDragWidth ?? navWidth()) + delta;
                if (navDragWidth < NAV_COLLAPSE_WIDTH) {
                  navDragWidth = null;
                  drawerOpen.set(false);
                  return;
                }
                setNavWidth(navDragWidth);
              }}
              onReset={() => setNavWidth(NAV_DEFAULT_WIDTH)}
            />
          </View>
        </SurfaceContext.Provider>
      </If>

      <WorkbenchCanvas
        testID="shell-canvas"
        floating={floatingCanvas()} joinsSidebar={joinedWindowsCanvas()}
        insetTop={canvasTopInset()} insetOutside={canvasEdgeInset()} insetLeading={canvasLeftInset()}
        paddingLeft={compactShell() ? safeArea().left : 0} paddingRight={compactShell() ? safeArea().right : 0}
        paddingBottom={canvasBottomPadding()}
        radius={layout.canvasRadius} fill={palette().canvas} border={palette().borderSubtle} shadow={palette().shadowSceneEdge}
      >
        <If
          when={!compactShell()}
          else={
            <View style={{ flexShrink: 0, paddingTop: safeArea().top, backgroundColor: palette().canvas }}>
              <If when={activeScene() !== "sessions" && !(auxPaneOpen() && auxFillsScene())}>
                <PhoneTopBar />
              </If>
            </View>
          }
        >
          <If when={showSceneTopBar()}>
            <SceneTopBar />
          </If>
        </If>

        <PhoneEdgeBackGesture enabled={compactShell()}>
          {/* Keep the pane's z-order local. BrowserPageLayer is drawn above the canvas. */}
          <View style={{
            flex: 1, minWidth: 0, minHeight: 0, position: "relative",
            zIndex: auxAsOverlay() ? 0 : undefined,
            flexDirection: auxPaneSide() === "left" ? "row-reverse" : "row",
          }}>
            <If when={!(auxPaneOpen() && auxFillsScene())}>
              <SplitViewSurface
                onFileDrop={event => void handleSceneFileDrop(event.uris)}
                style={{ flexDirection: "column", overflow: "visible" }}
              >
                <ErrorBoundary
                  fallback={(error, reset) => (
                    <>
                      <If when={inlineSceneNavigation()}><SceneTopBar /></If>
                      <SceneErrorCard error={error} reset={reset} area="scene" />
                    </>
                  )}
                >
                  {/* Keyed by canonical scene group so switching primary routes gets a crisp 110ms GPU settle without remounting Library sub-tabs. */}
                  <SceneCaptionInset.Provider value={sceneCaptionInset}>
                    <SceneAtWindowTop.Provider value={sceneAtWindowTop}>
                      <SceneToolbarBottomPadding.Provider value={sceneToolbarBottomPadding}>
                        <SceneLeadingNavigation.Provider value={sceneLeadingNavigation}>
                          <SceneWorkbenchTabs.Provider value={{ visible: () => showWorkbenchTabStrip() && !showSceneTopBar(),
                            render: () => <WorkbenchTabs onNewSession={() => void startNewSession()} /> }}>
                            <SmoothSwap swapKey={sceneGroupKey} direction={resolveSceneSwapDirection} skipInitial>
                              {group => sceneElementForGroup(group)}
                            </SmoothSwap>
                          </SceneWorkbenchTabs.Provider>
                        </SceneLeadingNavigation.Provider>
                      </SceneToolbarBottomPadding.Provider>
                    </SceneAtWindowTop.Provider>
                  </SceneCaptionInset.Provider>
                </ErrorBoundary>
              </SplitViewSurface>
            </If>

            <If when={auxPaneOpen() && auxPaneSide() !== "bottom" && !auxFillsScene() && !auxAsSheet()}>
              <SideAuxPane />
            </If>

            <If when={auxPaneOpen() && auxFillsScene()}>
              <AuxPane captionInset={canvasCaptionInset} />
            </If>
          </View>

          <If when={auxPaneOpen() && auxPaneSide() === "bottom" && !auxFillsScene()}>
            {() => {
              const enter = dockedPaneEnterMotion("bottom");
              return (
                <View
                  accessibilityLabel="aux-pane-bottom"
                  style={{
                    flexDirection: "column",
                    minWidth: 0,
                    height: dockedAuxHeight() + 9,
                    flexShrink: 0,
                    overflow: "hidden",
                  }}
                >
                  <SplitHandle
                    orientation="horizontal"
                    surface="canvas"
                    accessibilityLabel="aux-split-handle-bottom"
                    onDragStateChange={dragging => {
                      auxDragHeight = dragging ? dockedAuxHeight() : null;
                    }}
                    onDelta={delta => resizeDockedAuxHeight(-delta)}
                    onReset={() => setAuxPaneHeight(Math.min(AUX_DEFAULT_HEIGHT, dockedAuxMaxHeight()))}
                  />
                  <View style={[{ flex: 1, minWidth: 0, minHeight: 0, flexDirection: "column" }, enter.style]}>
                    <AuxPane />
                  </View>
                </View>
              );
            }}
          </If>

          {/* Translucent dock target preview while dragging the AuxPane header */}
          <If when={auxDockDropPreview()}>
            {target => (
              <View
                accessibilityLabel={`aux-drop-preview-${target()}`}
                style={{
                  position: "absolute",
                  zIndex: 4,
                  pointerEvents: "none",
                  ...(target() === "bottom"
                    ? { left: space.sm, right: space.sm, bottom: space.sm, height: "34%" }
                    : target() === "left"
                      ? { top: space.sm, bottom: space.sm, left: space.sm, width: "32%" }
                      : { top: space.sm, bottom: space.sm, right: space.sm, width: "32%" }),
                  borderRadius: radii.lg,
                  borderCurve: "continuous",
                  borderWidth: 2,
                  borderColor: palette().accent,
                  backgroundColor: palette().accentSoft,
                }}
              />
            )}
          </If>
        </PhoneEdgeBackGesture>
        <If when={compactShell() && keyboardFrame().height === 0 && phoneTabScenes().includes(activeScene()) && !(auxPaneOpen() && auxFillsScene())}>
          <PhoneTabs />
        </If>
      </WorkbenchCanvas>

      <If when={auxAsSheet()}>
        <AuxPaneSheet />
      </If>
      {/* Embedded browser pages sit at shell root above both the canvas and AuxPaneSheet,
          so native WebViews stay visible in docked, full-width, and sheet inspectors alike. */}
      <If when={!controllerPort()}><WhiteboardRenderer /></If>
      <BrowserPageLayer
        overlayOccluded={Boolean((overlayNav() && drawerOpen()) || (compactShell() && drawerOpen() && superAgentUi()))}
      />
      <If when={auxPaneOpen() && auxPaneTab() === "whiteboard"}>
        <WhiteboardLayer />
      </If>
      <CompactDrawer open={() => compactShell() && drawerOpen() && superAgentUi()} />
      <OverlaySidebarDrawer open={() => overlayNav() && drawerOpen()} />
      <If when={showCaptionDivider()}>
        <View
          testID="window-caption-divider"
          focusable={false}
          style={{
            position: "absolute",
            right: workspaceCaptionInset(),
            top: space.md,
            width: 1,
            height: layout.topBarHeight - 2 * space.md,
            backgroundColor: palette().border,
            pointerEvents: "none",
          }}
        />
      </If>
      <GlobalSearchPanel open={searchOpen} commands={localizedCommandItems} settings={settingsSearchItems} capabilities={searchCapabilities}
        activate={runShellSearchItem} icon={searchItemIcon} shortcut={shortcutLabelFor("search.global")} />
      <AccountAuthModal />
      <RemoteDisclaimerModal />
      <SessionActionDialogs />
      <SideQuestionCloseDialog />
      <DeviceActionDialogs />
      <WorkspaceActionDialogs />
      <If when={sshModalsEverOpened()}>
        <LazySshWorkspaceModals />
      </If>
      <AboutDialog update={inAppUpdatesAvailable() ? aboutUpdateState() : undefined} />
      <AppUpdateRestartPrompt />
      <LanWebUiDialog />
      <CloseAskDialog />
      <ImageLightboxHost />
      <CompactChatWebOverlay />
      <BackendConnectionBanner />
      <FleetUpdateNotice />
      <AppUpdateProgressNotice />
      <WebUiUpdateNotice />
      <ErrorBanner />
    </View>
  );
}

/**
 * A controller without a backend of its own (a browser on the OpenBitFun
 * domain, the phone app) signs in and picks a device first; the studio mounts
 * once a device is connected.
 */
function App() {
  const toastBottomOffset = computed(() => {
    if (!compactShell()) return 0;
    if (auxPaneOpen() && auxFillsScene()) return 0;
    const scene = activeScene();
    if (scene === "sessions" && activeSessionId()) return 136;
    if (phoneTabScenes().includes(scene)) return layout.phoneTabBarHeight + space.sm;
    return 0;
  });
  return (
    <View style={{ flex: 1, minHeight: 0, flexDirection: "column" }}>
      <If when={hasWindowsTitleBar()}>
        <WindowsTitleBar />
      </If>
      {controllerPort() ? <ControllerShell>{() => <StudioApp />}</ControllerShell> : <StudioApp />}
      <ToastHost bottomOffset={toastBottomOffset()} />
    </View>
  );
}

mount(App);

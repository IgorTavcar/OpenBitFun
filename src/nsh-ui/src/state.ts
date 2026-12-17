import { applySteeringReceipt, dismissSteeringBubble, reconcileSteeringBubbles, showSteeringBubble } from "./steeringBubbles";
import { midTurnSendPolicy } from "./sendPolicyStore";
import { beginExternalContinuation, externalSubmissionId, notifyExternalSessionPreferencesChanged, primaryExternalHistory } from "./externalSessionHistory";
import { transferComposerDraft } from "./composerDraftStore";
// Application state. NSH components run once, so the store is plain signals and
// the loaders below; a change re-runs only the bindings that read that signal.

import { batch, computed, effect, signal, Storage, untracked, type Signal } from "nsh";
import { controllerAccount, controllerDevices } from "./controller/controllerStore";
import { readSessionHint, rememberSessionHint, type SessionHint } from "./controller/sessionHint";
import { markInitialHydrationReady, runAfterInitialHydration } from "./startupScheduler";
import { contextUsage, restoreContextUsage } from "./composerStatusStore";
import { isAcpAgentType } from "./shared/acpIdentity";
import { reconcilePlanBuildTurns } from "./planBuildStore";
import { onAccountSettingsApplied } from "./accountSyncStore";
import {
  buildAttachmentContexts,
  composerMessage,
  boardTurnMetadata,
  attachmentNotice,
  type FileAttachment,
  type ImageAttachment,
} from "./attachmentStore";
import { forgetComposerDraft, primaryComposerDraft, stageComposerChange, type ComposerDraftTarget } from "./composerDraftStore";
import { clearAcceptedHandoff, handoffBlockReason, handoffMetadata } from "./acpHandoff";
import { messageWithSessionReferences, type SessionReferenceCandidate, type SessionReferenceDraft } from "./sessionReferences";
import {
  backendConnection,
  entryDeviceId,
  fleetActive,
  invokeCommand,
  listenEvent,
  fleetHandshakePending,
  setFleetDeviceContextReader,
  settleFleetHandshake,
} from "./bridge";
import {
  fleetDeviceById,
  fleetNavigator,
  fleetSessionOwner,
  fleetSessionRow,
  fleetWorkspaceByKey,
  forgetLiveSessionTitle,
  noteLiveSessionTitle,
  patchFleetSessionTitle,
  reconcileLiveSessionTitle,
  refreshFleetNavigator,
  startFleetStore,
} from "./fleetStore";
import type { FleetNavigator, FleetSession, FleetWorkspace, WorkspaceKey } from "./fleetTypes";
import {
  currentLocale,
  loadAppLocale,
  setAppLocale,
  syncLocaleFromHost,
  tr,
  type AppLocale,
} from "./i18n";
import {
  markSessionSeen,
  markSessionSeenIfViewing,
  reconcileSessionReadState,
  reconcileVisibleFleetReadState,
} from "./sessionStatusStore";
import { reuseRows } from "./rowReuse";
import { isCommandUnavailable as isMissingCommand } from "./hostCommands";
import { clearPermissionsForSession } from "./permissionStore";
import {
  clearPromptSuggestion,
  hydratePromptSuggestionFromTranscript,
} from "./promptSuggestionStore";
import { clearQuestionsForSession, loadQuestionMailbox } from "./userQuestionStore";
import { superAgentUi } from "./productGates";
import {
  archiveSession,
  copySession,
  createSession,
  deletePersistedSession,
  forkSession,
  getWorkspaceNavigator,
  getSessionTranscriptView,
  listSessions,
  normalizeSessionSummary,
  openWorkspace,
  openWorkspaceById,
  removeRecentWorkspace,
  type BlankSessionPreference,
  saveSessionName,
  sessionMetadataForSave,
  setActiveWorkspace,
  startDialogTurn,
  stopDialogTurn,
  submitUserMessage,
  unarchiveSession,
  type SubmitUserMessageResult,
  updateSessionMode,
  updateWorkspaceInfo,
  type ExternalCommandSubmission,
  type ExternalTranscriptHistory,
  type SessionPage,
  type SessionSummary,
  type SessionTranscriptView,
  type RunningTurnSnapshot,
  type TranscriptTurnView,
  type WorkspaceRecord,
} from "./api";
import { compactLayout, layout } from "./theme";
import { noteTranscriptSource } from "./toolDetailStore";
import {
  BACKFILL_DELAY_MS,
  BACKFILL_TURN_BATCH,
  countTranscriptItems,
  createTranscriptWindow,
  earlierPageSizeFor,
  earliestTurnIndexOf,
  INITIAL_BACKFILL_MAX_ITEMS,
  INITIAL_BACKFILL_TARGET,
  INITIAL_FAST_TURN_COUNT,
  mergePrependedTurns,
  settledTurnsOf,
  shouldAutoBackfillTurns,
  TAIL_REFRESH_MIN_LIMIT,
  TURN_WINDOW_STEP,
  type TranscriptWindowCursor,
} from "./transcript/windowStore";
import { patchSessionTabTitle, removeSessionTab, workbenchTabs } from "./workbenchTabStore";
import {
  activeSessionId, activeSessionDevice, activeSessionKey,
  secondarySessionId, secondarySessionDevice, secondarySessionKey, splitPaneOpen, sideQuestionOpen,
} from "./sessionIdentity";

export {
  activeSessionId, activeSessionDevice, activeSessionKey,
  secondarySessionId, secondarySessionDevice, secondarySessionKey, splitPaneOpen, sideQuestionOpen,
} from "./sessionIdentity";

/**
 * Routes. `openbitfun` (the conversation), `sessions` (one session),
 * `overview`, `task-board`, `library` and `settings` are shell destinations.
 * `files` / `git` /
 * `terminal` / `browser` are the workspace tools; `all-sessions` is the phone's
 * session list (on a wide window the sidebar lists sessions, so it resolves to
 * `sessions`). The older ids stay valid as aliases (`navigateScene` resolves
 * them). `home` is OpenBitFun, `routines` opens scheduled work, the resource
 * ids open Library tabs, and `device` and `devices` open the session list.
 */
export type SceneId =
  | "openbitfun"
  | "all-sessions"
  | "device"
  | "library"
  | "home"
  | "overview"
  | "task-board"
  | "sessions"
  | "assistants"
  | "agents"
  | "skills"
  | "routines"
  | "files"
  | "git"
  | "terminal"
  | "browser"
  | "spaces"
  | "devices"
  | "settings";

export type AuxPaneTab = "files" | "git" | "terminal" | "browser" | "whiteboard" | "space";
export type AuxPaneSide = "right" | "left" | "bottom";
export type SessionGrouping = "grouped" | "flat";

/** Bumped when a feature (e.g., a sidebar MiniApp calling `app.chat.open`) wants composer focus. */
export const composerFocusRequest = signal(0);
export function requestComposerFocus(): void {
  composerFocusRequest.update(n => n + 1);
}

/**
 * The scene the app opens on: the session view (the last session of the
 * selected workspace, else a new one), or the Super Agent conversation while
 * that gate is on (`productGates.ts`).
 */
export function landingScene(): SceneId {
  return superAgentUi() ? "openbitfun" : "sessions";
}

export const activeScene = signal<SceneId>(landingScene());
export const drawerOpen = signal(true);

export function toggleDrawer(): void {
  drawerOpen.update(v => !v);
}

/** Navigation history across scenes (`NavBar` back/forward). */
export const navHistory = signal<SceneId[]>([landingScene()]);
export const navIndex = signal(0);
export const canGoBack = computed(() => navIndex() > 0);
export const canGoForward = computed(() => navIndex() < navHistory().length - 1);

let settingsExitGuard: ((proceed: () => void) => boolean) | null = null;

export function registerSettingsExitGuard(guard: (proceed: () => void) => boolean): () => void {
  settingsExitGuard = guard;
  return () => { if (settingsExitGuard === guard) settingsExitGuard = null; };
}

function requestSceneChange(target: SceneId, proceed: () => void): boolean {
  if (activeScene() === "settings" && target !== "settings" && settingsExitGuard) return settingsExitGuard(proceed);
  proceed();
  return true;
}

/** Open scene tabs shown in `SceneBar`. */
export const openSceneTabs = signal<SceneId[]>([landingScene()]);

export function openSceneTab(scene: SceneId): void {
  if (!openSceneTabs().includes(scene)) {
    openSceneTabs.update(tabs => [...tabs, scene]);
  }
  activeScene.set(scene);
}

export function closeSceneTab(scene: SceneId): void {
  const currentTabs = openSceneTabs();
  if (currentTabs.length <= 1) return;
  const idx = currentTabs.indexOf(scene);
  const remaining = currentTabs.filter(tab => tab !== scene);
  if (activeScene() === scene) {
    const nextScene = remaining[Math.max(0, idx - 1)] ?? remaining[0] ?? "sessions";
    requestSceneChange(nextScene, () => {
      openSceneTabs.set(remaining);
      commitSceneNavigation(nextScene);
    });
  } else {
    openSceneTabs.set(remaining);
  }
}

/** Reusable resources on the device. Scheduled work has its own route. */
export const LIBRARY_TABS = ["assistants", "agents", "skills", "spaces"] as const;
export type LibraryTab = typeof LIBRARY_TABS[number];
export const libraryTab = signal<LibraryTab>("assistants");

/**
 * The device the session tree unfolds and brings into view next (a device
 * badge asks for it); `null` once the tree has shown it.
 */
export const revealedDevice = signal<string | null>(null);

/**
 * Where the account's sessions are listed: the sidebar's device tree on a wide
 * window, the session list scene (`all-sessions`) on a phone. `device` and
 * `devices` are older ids of the same place.
 */
function sessionListScene(): SceneId {
  if (compactLayout()) return "all-sessions";
  drawerOpen.set(true);
  return "sessions";
}

/**
 * Resolves the older scene ids onto the current routes: `home` is the
 * OpenBitFun conversation, `routines` opens the shared schedule, the resource
 * ids open Library tabs, and
 * `devices`, `device` and `all-sessions` open the session tree (the phone's
 * session list, the desktop's sidebar).
 */
export function resolveSceneAlias(scene: SceneId): SceneId {
  switch (scene) {
    case "openbitfun":
      // The Super Agent scene is gated off (`productGates.ts`): its links land on the session view.
      return superAgentUi() ? scene : "sessions";
    case "home":
      return superAgentUi() ? "openbitfun" : "sessions";
    case "assistants":
    case "agents":
    case "skills":
    case "spaces":
      libraryTab.set(scene);
      return "library";
    case "routines":
      return "task-board";
    case "devices":
    case "device":
    case "all-sessions":
      return sessionListScene();
    default:
      return scene;
  }
}

export function openLibrary(tab?: LibraryTab): void {
  if (tab) libraryTab.set(tab);
  navigateScene("library");
}

/** Shows the account's sessions: the sidebar tree, or the session list on a phone. */
export function openSessionList(): void {
  navigateScene("all-sessions");
}

/** Shows a device in the session tree, unfolded (from a device badge or a job card). */
export function showDevice(deviceId: string): void {
  revealedDevice.set(deviceId);
  openSessionList();
}

export function navigateScene(requested: SceneId, onNavigated?: () => void): void {
  requestSceneChange(requested, () => batch(() => {
    commitSceneNavigation(requested);
    onNavigated?.();
  }));
}

const MAX_NAV_HISTORY = 100;

function commitSceneNavigation(requested: SceneId): void {
  const scene = resolveSceneAlias(requested);
  batch(() => {
    openSceneTab(scene);
    const history = navHistory();
    const idx = navIndex();
    if (history[idx] === scene) return;
    const raw = [...history.slice(0, idx + 1), scene];
    const next = raw.length > MAX_NAV_HISTORY ? raw.slice(raw.length - MAX_NAV_HISTORY) : raw;
    navHistory.set(next);
    navIndex.set(next.length - 1);
  });
}

/** Starts the history over at `scene` (the phone's first screen replacing the landing scene). */
export function resetNavigation(scene: SceneId): void {
  const resolved = resolveSceneAlias(scene);
  batch(() => {
    openSceneTabs.set([resolved]);
    activeScene.set(resolved);
    navHistory.set([resolved]);
    navIndex.set(0);
  });
}

/** Replaces the current history entry in place (e.g. responsive phone→desktop scene sync). */
export function replaceCurrentScene(scene: SceneId): void {
  const resolved = resolveSceneAlias(scene);
  batch(() => {
    const history = navHistory();
    const idx = navIndex();
    if (history[idx] === resolved && activeScene() === resolved) return;
    openSceneTab(resolved);
    const next = history.slice();
    next[idx] = resolved;
    navHistory.set(next);
  });
}

export function goBackScene(): boolean {
  const idx = navIndex();
  return idx > 0 && requestHistoryScene(idx - 1);
}

export function goForwardScene(): boolean {
  const idx = navIndex();
  return idx < navHistory().length - 1 && requestHistoryScene(idx + 1);
}

function requestHistoryScene(index: number): boolean {
  const target = navHistory()[index];
  if (!target) return false;
  return requestSceneChange(target, () => batch(() => {
    navIndex.set(index);
    openSceneTab(target);
  }));
}

/** Right/left/bottom auxiliary workbench pane state (`WorkbenchLayout` / `AuxPane`). */
export const AUX_MIN_WIDTH = 300;
export const AUX_MAX_WIDTH = 1200;
export const AUX_DEFAULT_WIDTH = 460;
export const AUX_MIN_HEIGHT = 180;
export const AUX_MAX_HEIGHT = 760;
export const AUX_DEFAULT_HEIGHT = 320;
export const auxPaneOpen = signal(false);
export const auxPaneTab = signal<AuxPaneTab>("files");
export const auxPaneWidth = signal(AUX_DEFAULT_WIDTH);
export type AuxPaneDisplayMode = "split" | "overlay";
export const auxPaneDisplayMode = signal<AuxPaneDisplayMode>("split");
export const auxPaneOverlayWidth = signal(AUX_DEFAULT_WIDTH);
export const auxPaneHeight = signal(AUX_DEFAULT_HEIGHT);
export const auxPaneMaximized = signal(false);
export const auxPaneSide = signal<AuxPaneSide>("right");
export const auxFileRequest = signal<{ path: string; line?: number } | null>(null);
/** Which split pane (0 = primary/left, 1 = secondary/right) AuxPane is currently pinned to. */
export const auxOwnerPane = signal<0 | 1>(0);

export function setAuxOwnerPane(pane: 0 | 1): void {
  const next: 0 | 1 = splitPaneOpen() && pane === 1 && Boolean(secondarySessionId()) ? 1 : 0;
  if (auxOwnerPane() !== next) auxOwnerPane.set(next);
}

export function setAuxPaneWidth(width: number): void {
  const clamped = Math.max(AUX_MIN_WIDTH, Math.min(AUX_MAX_WIDTH, Math.round(width)));
  auxPaneWidth.set(clamped);
}

export function setAuxPaneOverlayWidth(width: number): void {
  if (!Number.isFinite(width)) return;
  auxPaneOverlayWidth.set(Math.max(AUX_MIN_WIDTH, Math.min(AUX_MAX_WIDTH, Math.round(width))));
}

export function setAuxPaneHeight(height: number): void {
  const clamped = Math.max(AUX_MIN_HEIGHT, Math.min(AUX_MAX_HEIGHT, Math.round(height)));
  auxPaneHeight.set(clamped);
}

export function setAuxPaneSide(side: AuxPaneSide): void {
  auxPaneSide.set(side);
}

export function toggleAuxDockBottom(): void {
  auxPaneSide.update(side => (side === "bottom" ? "right" : "bottom"));
}

export function openInAuxPane(tab: AuxPaneTab, filePath?: string | null, ownerPane?: 0 | 1, line?: number): void {
  const wasOpen = auxPaneOpen();
  batch(() => {
    if (ownerPane !== undefined) {
      setAuxOwnerPane(ownerPane);
    } else if (!wasOpen) {
      setAuxOwnerPane(focusedPane());
    }
    auxPaneTab.set(tab);
    if (filePath !== undefined) {
      auxFileRequest.set(filePath ? { path: filePath, line } : null);
    }
    auxPaneOpen.set(true);
  });
}

export function toggleAuxPane(ownerPane?: 0 | 1): void {
  const next = !auxPaneOpen();
  batch(() => {
    if (next) {
      setAuxOwnerPane(ownerPane ?? focusedPane());
    } else {
      auxPaneMaximized.set(false);
    }
    auxPaneOpen.set(next);
  });
}

export function setAuxPaneMaximized(maximized?: boolean): void {
  const next = typeof maximized === "boolean" ? maximized : !auxPaneMaximized();
  auxPaneMaximized.set(next);
  if (next && !auxPaneOpen()) {
    auxPaneOpen.set(true);
  }
}

export function swapAuxPanes(): void {
  auxPaneSide.update(side => (side === "right" ? "left" : "right"));
}

/** Left NavPanel width & session tree grouping. */
export const NAV_MIN_WIDTH = layout.navMinWidth;
export const NAV_MAX_WIDTH = layout.navMaxWidth;
export const NAV_DEFAULT_WIDTH = layout.navDefaultWidth;
/** A sidebar dragged narrower than this collapses, as the desktop's does. */
export const NAV_COLLAPSE_WIDTH = 64;
export const navWidth = signal<number>(NAV_DEFAULT_WIDTH);
export const sessionGrouping = signal<SessionGrouping>("grouped");
/** Workspace rows the user folded in the sidebar, by workspace id. */
export const collapsedWorkspaces = signal<Record<string, boolean>>({});

export function setNavWidth(width: number): void {
  const clamped = Math.max(NAV_MIN_WIDTH, Math.min(NAV_MAX_WIDTH, Math.round(width)));
  navWidth.set(clamped);
}

/** Dual-session split pane state (left primary pane 0, right secondary pane 1). */
export const SESSION_SPLIT_MIN_RATIO = 0.28;
export const SESSION_SPLIT_MAX_RATIO = 0.72;
export const SESSION_SPLIT_DEFAULT_RATIO = 0.5;
export const SESSION_PANE_MIN_WIDTH = 260;
export const focusedPane = signal<0 | 1>(0);
export const sessionSplitRatio = signal(SESSION_SPLIT_DEFAULT_RATIO);

export function setSessionSplitRatio(ratio: number): void {
  if (!Number.isFinite(ratio)) return;
  const clamped = Math.max(SESSION_SPLIT_MIN_RATIO, Math.min(SESSION_SPLIT_MAX_RATIO, ratio));
  sessionSplitRatio.set(Math.round(clamped * 1000) / 1000);
}

export function focusPane(pane: 0 | 1): void {
  const next: 0 | 1 = splitPaneOpen() || sideQuestionOpen() ? pane : 0;
  if (focusedPane() !== next) focusedPane.set(next);
}

/**
 * The shell's own layout (sidebar open and width, aux pane width and side,
 * session grouping, folded workspaces), kept in this surface's storage. The
 * document is read tolerantly: a missing or malformed field keeps its default,
 * so an older or newer build's document never resets the others.
 */
export const SHELL_LAYOUT_STORAGE_KEY = "openbitfun.nsh.shell-layout.v1";
const PANE_DISPLAY_MODE_KEY = "openbitfun:sessionPaneDisplayMode";
const PANE_OVERLAY_WIDTH_KEY = "openbitfun:sessionOverlayWidth";
let shellLayoutLoaded = false;

export async function loadShellLayout(): Promise<void> {
  try {
    const [raw, mode, overlayWidth] = await Promise.all(
      [SHELL_LAYOUT_STORAGE_KEY, PANE_DISPLAY_MODE_KEY, PANE_OVERLAY_WIDTH_KEY]
        .map(key => Storage.getItem(key).catch(() => null)),
    );
    if (mode === "split" || mode === "overlay") auxPaneDisplayMode.set(mode);
    if (overlayWidth && Number(overlayWidth) > 0) setAuxPaneOverlayWidth(Number(overlayWidth));
    if (raw) {
      const doc = JSON.parse(raw) as Record<string, unknown>;
      if (typeof doc.drawerOpen === "boolean") drawerOpen.set(doc.drawerOpen);
      if (typeof doc.navWidth === "number" && Number.isFinite(doc.navWidth)) setNavWidth(doc.navWidth);
      if (typeof doc.auxPaneWidth === "number" && Number.isFinite(doc.auxPaneWidth)) {
        setAuxPaneWidth(doc.auxPaneWidth);
      }
      if (typeof doc.auxPaneHeight === "number" && Number.isFinite(doc.auxPaneHeight)) {
        setAuxPaneHeight(doc.auxPaneHeight);
      }
      if (doc.auxPaneSide === "left" || doc.auxPaneSide === "right" || doc.auxPaneSide === "bottom") {
        auxPaneSide.set(doc.auxPaneSide);
      }
      if (doc.sessionGrouping === "grouped" || doc.sessionGrouping === "flat") {
        sessionGrouping.set(doc.sessionGrouping);
      }
      if (doc.collapsedWorkspaces && typeof doc.collapsedWorkspaces === "object") {
        const folded: Record<string, boolean> = {};
        for (const [id, value] of Object.entries(doc.collapsedWorkspaces as Record<string, unknown>)) {
          if (value === true) folded[id] = true;
        }
        collapsedWorkspaces.set(folded);
      }
    }
  } catch {
    // An unreadable document keeps the defaults; it is overwritten on the next change.
  } finally {
    shellLayoutLoaded = true;
  }
}

/** How long the layout must hold still before it is written (a drag changes it every frame). */
export const SHELL_LAYOUT_PERSIST_DELAY_MS = 200;
/** The layout waiting to be written, or `null` when the stored one is current. */
let pendingShellLayout: {
  geometry: Record<string, unknown>;
  displayMode: AuxPaneDisplayMode;
  overlayWidth: number;
} | null = null;
let shellLayoutTimer: number | undefined;
/** The text last handed to storage, so an unchanged layout is not written again. */
const writtenShellLayout = new Map<string, string>();
let shellLayoutWrites = Promise.resolve();

/**
 * Notes the current layout and writes it once it has held still for
 * `SHELL_LAYOUT_PERSIST_DELAY_MS`; called from an effect in the shell, so it reads
 * every field it stores. `flushShellLayout` writes a pending layout at once.
 */
export function persistShellLayout(): void {
  const geometry = {
    drawerOpen: drawerOpen(),
    navWidth: navWidth(),
    auxPaneWidth: auxPaneWidth(),
    auxPaneHeight: auxPaneHeight(),
    auxPaneSide: auxPaneSide(),
    sessionGrouping: sessionGrouping(),
    collapsedWorkspaces: collapsedWorkspaces(),
  };
  const displayMode = auxPaneDisplayMode();
  const overlayWidth = auxPaneOverlayWidth();
  // Never write before the stored document was read, or launch defaults win.
  if (!shellLayoutLoaded) return;
  pendingShellLayout = { geometry, displayMode, overlayWidth };
  if (shellLayoutTimer !== undefined) clearTimeout(shellLayoutTimer);
  shellLayoutTimer = setTimeout(() => void flushShellLayout(), SHELL_LAYOUT_PERSIST_DELAY_MS);
}

/**
 * Writes the layout a debounced `persistShellLayout` still holds (window close, app
 * going inactive, quit); the promise settles once storage took it and never rejects.
 */
export function flushShellLayout(): Promise<void> {
  if (shellLayoutTimer !== undefined) {
    clearTimeout(shellLayoutTimer);
    shellLayoutTimer = undefined;
  }
  const doc = pendingShellLayout;
  pendingShellLayout = null;
  if (!doc) return shellLayoutWrites;
  const values = [
    [SHELL_LAYOUT_STORAGE_KEY, JSON.stringify(doc.geometry)],
    [PANE_DISPLAY_MODE_KEY, doc.displayMode],
    [PANE_OVERLAY_WIDTH_KEY, String(doc.overlayWidth)],
  ];
  shellLayoutWrites = shellLayoutWrites.then(async () => {
    await Promise.all(values.map(async ([key, text]) => {
      if (writtenShellLayout.get(key) === text) return;
      try {
        await Storage.setItem(key, text);
        writtenShellLayout.set(key, text);
      } catch {
        // The next layout edit retries any value storage refused.
      }
    }));
  });
  return shellLayoutWrites;
}

export const workspaces = signal<WorkspaceRecord[]>([]);
/**
 * The selected workspace anywhere on the account. Workspace ids are unique per
 * device only, so the device is part of the key. On a connection without the
 * fleet layer the device is always `""` (one backend, one device).
 */
export const activeWorkspaceKey = signal<WorkspaceKey | null>(null);
/** The selected workspace's id (read-only; select through `selectWorkspace`). */
export const activeWorkspaceId = computed<string | null>(() => activeWorkspaceKey()?.workspaceId ?? null);
/**
 * The device context: the device of the selected workspace, else the entry the
 * UI is connected through. Settings, models, files, git, terminals and every
 * command without an owner run there. `""` without the fleet layer.
 */
/** A device picked with no workspace of it selected yet (fleet only). */
const selectedDevice = signal<string | null>(null);
export const deviceContext = computed<string>(() => {
  if (!fleetActive()) return "";
  return activeWorkspaceKey()?.deviceId || selectedDevice() || entryDeviceId() || "";
});
/** Same as `deviceContext`; the device the selected workspace belongs to. */
export const activeDeviceId = deviceContext;
setFleetDeviceContextReader(() => deviceContext() || null);
export const sessions = signal<SessionSummary[]>([]);
/** `sessionKey` → the agent this surface bound, ahead of the host's next catalogue read. */
export const sessionAgentTypes = signal<Record<string, string>>({});

// Child identity follows the owner session across pane swaps and transcript pages.
const subagentSessions = signal<{ connection: ReturnType<typeof backendConnection>; keys: Set<string> } | null>(null);

export function rememberSubagentSession(key: string): void {
  const connection = backendConnection();
  subagentSessions.update(current => {
    const keys = current?.connection === connection ? current.keys : undefined;
    return keys?.has(key) ? current : { connection, keys: new Set(keys).add(key) };
  });
}

export function isSubagentSession(key: string | null): boolean {
  const current = subagentSessions();
  return !!key && current?.connection === backendConnection() && current.keys.has(key);
}

// Review children are opened by a direct host response. The workspace catalogue
// can omit internal sessions, so an open Review retains its own display facts.
const reviewSessionHeaders = signal<Record<string, SessionSummary>>({});

export function rememberReviewSession(header: SessionSummary): void {
  const key = `${header.deviceId ?? ""}/${header.sessionId}`;
  reviewSessionHeaders.update(current => {
    const retained = Object.entries(current).filter(([id]) => id !== key).slice(-15);
    return Object.fromEntries([...retained, [key, header]]);
  });
}

const workspaceSessionSummaryCaches = new WeakMap<
  ReturnType<typeof backendConnection>,
  Signal<Record<string, SessionSummary>>
>();

function workspaceSessionSummaryCacheFor(
  connection: ReturnType<typeof backendConnection>,
): Signal<Record<string, SessionSummary>> {
  let cache = workspaceSessionSummaryCaches.get(connection);
  if (!cache) {
    cache = signal<Record<string, SessionSummary>>({});
    workspaceSessionSummaryCaches.set(connection, cache);
  }
  return cache;
}

/**
 * Indexes session summaries loaded for non-active workspaces (e.g. sidebar tree pages)
 * so cross-workspace split panes and AuxPane scope labels show real titles instead of raw IDs.
 */
export function rememberWorkspaceSessionSummaries(
  deviceId: string,
  rows: SessionSummary[],
  connection: ReturnType<typeof backendConnection> = backendConnection(),
): void {
  if (rows.length === 0) return;
  const cache = workspaceSessionSummaryCacheFor(connection);
  cache.update(current => {
    let changed = false;
    const next = { ...current };
    for (const row of rows) {
      const dev = fleetActive() ? (row.deviceId ?? deviceId) : "";
      const reconciledName = reconcileLiveSessionTitle(dev, row.sessionId, row.sessionName, connection, row.workspaceId);
      const effectiveRow = reconciledName === row.sessionName ? row : { ...row, sessionName: reconciledName };
      const key = `${dev}/${effectiveRow.sessionId}`;
      const existing = next[key];
      if (!existing || existing.sessionName !== effectiveRow.sessionName || existing.agentType !== effectiveRow.agentType
        || existing.lastUpdated !== effectiveRow.lastUpdated || existing.workspaceId !== effectiveRow.workspaceId) {
        next[key] = effectiveRow;
        changed = true;
      }
    }
    return changed ? next : current;
  });
}

export function sessionSummaryOnDevice(sessionId: string | null, deviceId: string): SessionSummary | null {
  if (!sessionId) return null;
  const effectiveDevice = fleetActive() ? deviceId : "";
  const first = sessionRowsById().get(sessionId);
  const listed = first && fleetActive() && (first.deviceId ?? deviceContext()) !== deviceId
    ? sessions().find(row => row.sessionId === sessionId && (row.deviceId ?? deviceContext()) === deviceId)
    : first;
  const row = listed
    ?? reviewSessionHeaders()[`${deviceId}/${sessionId}`]
    ?? workspaceSessionSummaryCacheFor(backendConnection())()[`${effectiveDevice}/${sessionId}`]
    ?? null;
  const bound = sessionAgentTypes()[sessionKey(sessionId, effectiveDevice)];
  return row && bound && isAcpAgentType(bound) && bound !== row.agentType ? { ...row, agentType: bound } : row;
}
/** O(1) lookup of the listed rows by session id (the first row of an id wins, as `find` would). */
const sessionRowsById = computed<Map<string, SessionSummary>>(() => {
  const index = new Map<string, SessionSummary>();
  for (const row of sessions()) {
    if (!index.has(row.sessionId)) index.set(row.sessionId, row);
  }
  return index;
});
export const sessionTotal = signal(0);
export const secondaryWorkspaceId = signal<string | null>(null);

/** The key of a session anywhere on the account: `"<deviceId>/<sessionId>"`. */
export function sessionKey(sessionId: string, deviceId: string = deviceOfSession(sessionId)): string {
  return `${deviceId}/${sessionId}`;
}

/** The session id of a `sessionKey`. */
export function sessionIdOfKey(key: string): string {
  const slash = key.indexOf("/");
  return slash >= 0 ? key.slice(slash + 1) : key;
}

/** The device id of a `sessionKey` (`""` without the fleet layer). */
export function deviceIdOfKey(key: string): string {
  const slash = key.indexOf("/");
  return slash >= 0 ? key.slice(0, slash) : "";
}

/**
 * The device a session id belongs to, as far as this surface knows: the open
 * session's device, else the secondary split session's device, else the fleet
 * index's owner, else the device context.
 */
export function deviceOfSession(sessionId: string | null | undefined): string {
  if (!fleetActive()) return "";
  if (sessionId && sessionId === activeSessionId() && activeSessionDevice()) return activeSessionDevice();
  if (sessionId && sessionId === secondarySessionId() && secondarySessionDevice()) return secondarySessionDevice();
  return (sessionId ? fleetSessionOwner(sessionId) : null) ?? deviceContext();
}

function setActiveSession(sessionId: string | null, deviceId?: string): void {
  const device = sessionId ? (deviceId ?? deviceOfSession(sessionId)) : "";
  if (sessionId !== activeSessionId() || device !== activeSessionDevice()) primaryExternalHistory.clear();
  activeSessionDevice.set(device);
  activeSessionId.set(sessionId);
}

function setActiveWorkspaceKey(workspaceId: string | null, deviceId?: string): void {
  if (!workspaceId) {
    activeWorkspaceKey.set(null);
    return;
  }
  const device = fleetActive() ? (deviceId ?? deviceContext()) : "";
  const current = activeWorkspaceKey();
  if (current && current.workspaceId === workspaceId && current.deviceId === device) return;
  activeWorkspaceKey.set({ deviceId: device, workspaceId });
}
function resolvePrimaryWorkspaceId(sessionId: string, deviceId: string): string | null {
  const row = sessionSummaryOnDevice(sessionId, deviceId);
  if (row?.workspaceId) return row.workspaceId;
  if (fleetActive()) {
    const fleetRow = fleetSessionRow(deviceId, sessionId);
    if (fleetRow?.workspaceId) return fleetRow.workspaceId;
  }
  return untracked(activeWorkspaceId);
}

const primaryTranscriptWindow = createTranscriptWindow({
  getSessionKey: () => activeSessionKey(),
  getSessionId: () => activeSessionId(),
  getDeviceId: () => activeSessionDevice(),
  resolveWorkspaceId: resolvePrimaryWorkspaceId,
  hasActiveTurn: (sessionId, key) => {
    if (untracked(runningTurns)[key]) return true;
    if (untracked(activeSessionKey) === key && untracked(runningTurnId)) return true;
    const pending = untracked(pendingTurnState);
    return Boolean(pending && matchesPendingSession(pending, sessionId, key));
  },
  fetchView: ({ sessionId, workspaceId, deviceId, limit, cursor, beforeTurnIndex, refreshExternalHistory }) => {
    const matchedPrefetch =
      !cursor && beforeTurnIndex === undefined && (!limit || limit <= INITIAL_FAST_TURN_COUNT)
        ? matchingTranscript(deviceId, workspaceId, sessionId)
        : null;
    if (beforeTurnIndex === undefined) prefetchedTranscript = null;
    if (matchedPrefetch) return matchedPrefetch;
    return getSessionTranscriptView(sessionId, workspaceId, limit, cursor, beforeTurnIndex, {
      target: deviceId,
      refreshExternalHistory,
    });
  },
  runTailStep: (step, options) =>
    runStep(step, options?.silent ? { trackBusy: false, clearError: false } : undefined),
  isMissingTranscriptCommand: error => isMissingCommand(error, "get_session_transcript_view"),
  outdatedHostMessage: () => tr("sessions.transcriptHostOutdated"),
  onTurnsReceived: (turns, meta) => {
    noteTranscriptSource(turns, meta);
    if (!meta.isBeforePage) {
      reconcilePlanBuildTurns(sessionKey(meta.sessionId, meta.deviceId), turns);
    }
  },
  beginMetadataRead: beginTranscriptMetadataRead,
  onTailCommit: ({ sessionId, key, deviceId, view, turns, customOnCommit }) => {
    reconcileSteeringBubbles(key, turns);
    if (view.isSubagent) rememberSubagentSession(key);
    primaryExternalHistory.update(key, view.externalHistory);
    if (customOnCommit) {
      customOnCommit(turns);
    } else {
      reconcilePendingTurnWithPersisted(sessionId, turns, key);
    }
    hydratePromptSuggestionFromTranscript(
      sessionId,
      view.runningTurn?.activeTurnId ? null : view.promptSuggestion,
      turns[turns.length - 1],
      deviceId,
    );
  },
  afterTailCommit: ({ sessionId, key, view }) => {
    if (view.runningTurn?.activeTurnId) {
      notifyRunningTurn(sessionId, view.runningTurn);
    } else {
      // Reconcile stale local running state when the authoritative transcript
      // view reports no running turn (e.g. missed terminal event or after stop).
      const staleTurn = runningTurns()[key];
      const pending = pendingTurnState();
      const optimisticStart =
        pending &&
        matchesPendingSession(pending, sessionId, key) &&
        (!pending.turnId || pending.turnId === staleTurn);
      if (staleTurn && !optimisticStart) {
        runningTurns.update(current => {
          if (current[key] !== staleTurn) return current;
          const next = { ...current };
          delete next[key];
          return next;
        });
        if (activeSessionKey() === key && runningTurnId() === staleTurn) {
          runningTurnId.set(null);
        }
      }
    }
  },
  onTailSettled: () => {
    markInitialHydrationReady();
  },
});

/** The open session's turns, as the host's transcript view projects them. */
export const sessionTurns = primaryTranscriptWindow.turns;
/**
 * Why the transcript cannot be shown (the host predates the transcript view);
 * empty otherwise. There is no client-side projection to fall back to.
 */
export const transcriptNotice = primaryTranscriptWindow.notice;
/** True from selecting a session until its first transcript view answer lands. */
export const turnsLoading = primaryTranscriptWindow.loading;
/** True while an explicit upward history page read is in flight for Pane 0. */
export const loadingEarlierTurns = primaryTranscriptWindow.loadingEarlier;
export const busy = signal(false);
export const lastError = signal<string | null>(null);

export const activeWorkspace = computed(
  () => workspaces().find(item => item.id === activeWorkspaceId()) ?? null,
);

export const activeWorkspaceRoot = computed(() => activeWorkspace()?.rootPath ?? "");

export const activeSession = computed(
  () => sessionSummaryOnDevice(activeSessionId(), activeSessionDevice()),
);

function reportError(error: unknown): void {
  lastError.set(error instanceof Error ? error.message : String(error));
}

export function clearError(): void {
  lastError.set(null);
}

export { reportError };

const workspaceChangedHandlers = new Set<() => void>();

/**
 * Lets any store that depends on the active workspace drop its cache.
 * Supports multiple independent listeners and returns an unsubscribe handle.
 */
export function onWorkspaceChanged(handler: () => void): () => void {
  workspaceChangedHandlers.add(handler);
  return () => {
    workspaceChangedHandlers.delete(handler);
  };
}

function notifyWorkspaceChanged(): void {
  for (const handler of [...workspaceChangedHandlers]) {
    try {
      handler();
    } catch {
      // One store's cleanup must not block others.
    }
  }
}

const streamClearedHandlers = new Set<() => void>();
const secondaryStreamClearedHandlers = new Set<() => void>();

/** Lets `agentEvents` reset live round/tool state whenever streamed text is cleared. */
export function onStreamCleared(handler: () => void): () => void {
  streamClearedHandlers.add(handler);
  return () => {
    streamClearedHandlers.delete(handler);
  };
}

export function onSecondaryStreamCleared(handler: () => void): () => void {
  secondaryStreamClearedHandlers.add(handler);
  return () => {
    secondaryStreamClearedHandlers.delete(handler);
  };
}

export function clearSecondaryStreamedText(): void {
  for (const handler of [...secondaryStreamClearedHandlers]) {
    try {
      handler();
    } catch {
      // Never block stream cleanup.
    }
  }
}

const runningTurnHandlers = new Set<(sessionId: string, snapshot: RunningTurnSnapshot) => void>();

/**
 * Called when a transcript read reports a turn running in the open session, so
 * the live layer can put it on screen even though this surface did not see it
 * start (a client that connected, reopened the session, or lost events mid-turn).
 */
export function onRunningTurnSnapshot(
  handler: (sessionId: string, snapshot: RunningTurnSnapshot) => void,
): () => void {
  runningTurnHandlers.add(handler);
  return () => {
    runningTurnHandlers.delete(handler);
  };
}

function notifyRunningTurn(sessionId: string, snapshot: RunningTurnSnapshot): void {
  for (const handler of [...runningTurnHandlers]) {
    try {
      handler(sessionId, snapshot);
    } catch (error) {
      console.warn(`Failed to hydrate the running turn: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

export type SessionSwitchPhase = "leave" | "enter" | "reset";
const sessionSwitchHandlers = new Set<
  (phase: SessionSwitchPhase, sessionId: string | null, key: string | null) => void
>();

/**
 * Lets `agentEvents` keep a running turn per session: `leave` fires before the
 * open session's stream is cleared, `enter` after the next one is selected, and
 * `reset` when the machine being read changes.
 */
export function onSessionSwitch(
  handler: (phase: SessionSwitchPhase, sessionId: string | null, key: string | null) => void,
): () => void {
  sessionSwitchHandlers.add(handler);
  return () => {
    sessionSwitchHandlers.delete(handler);
  };
}

function notifySessionSwitch(phase: SessionSwitchPhase, sessionId: string | null, key: string | null = null): void {
  for (const handler of [...sessionSwitchHandlers]) {
    try {
      handler(phase, sessionId, key);
    } catch {
      // A failed restore must not block selecting the session.
    }
  }
}

export type SecondarySessionSwitchPhase = "leave" | "enter" | "close";
const secondarySessionSwitchHandlers = new Set<
  (phase: SecondarySessionSwitchPhase, sessionId: string | null, key: string | null) => void
>();

export function onSecondarySessionSwitch(
  handler: (phase: SecondarySessionSwitchPhase, sessionId: string | null, key: string | null) => void,
): () => void {
  secondarySessionSwitchHandlers.add(handler);
  return () => {
    secondarySessionSwitchHandlers.delete(handler);
  };
}

export function notifySecondarySessionSwitch(
  phase: SecondarySessionSwitchPhase,
  sessionId: string | null,
  key: string | null = null,
): void {
  for (const handler of [...secondarySessionSwitchHandlers]) {
    try {
      handler(phase, sessionId, key);
    } catch {
      // Never block secondary pane switching.
    }
  }
}

export type SplitPaneTransferKind = "swap" | "promote";

export interface SplitPaneTransferEvent {
  kind: SplitPaneTransferKind;
  previousPrimaryId: string | null;
  previousPrimaryKey: string | null;
  previousSecondaryId: string | null;
  previousSecondaryKey: string | null;
}

export interface PaneTranscriptSnapshot {
  sessionId: string | null;
  deviceId: string;
  workspaceId: string | null;
  turns: TranscriptTurnView[];
  turnsLoading: boolean;
  cursor: { sessionKey: string; cursor: string } | null;
  hasEarlier: boolean;
  transcriptNotice: string;
  turnError: string;
  sendNotice: string;
  pendingTurn: PendingTurnState | null;
}

const splitPaneTransferHandlers = new Set<(event: SplitPaneTransferEvent) => void>();
const splitPaneTransferSettledHandlers = new Set<(event: SplitPaneTransferEvent) => void>();

/**
 * Fires inside the atomic `batch()` right before pane identities swap or Pane 1
 * promotes into Pane 0, letting `agentEvents` and `SessionsScene` move live
 * slots, scroll offsets, and pane-prefixed UI state in place.
 */
export function onSplitPaneTransfer(handler: (event: SplitPaneTransferEvent) => void): () => void {
  splitPaneTransferHandlers.add(handler);
  return () => {
    splitPaneTransferHandlers.delete(handler);
  };
}

/**
 * Fires immediately after the pane transfer `batch()` commits so listeners can
 * resume any settling turn handoff on its new owning slot.
 */
export function onSplitPaneTransferSettled(handler: (event: SplitPaneTransferEvent) => void): () => void {
  splitPaneTransferSettledHandlers.add(handler);
  return () => {
    splitPaneTransferSettledHandlers.delete(handler);
  };
}

function notifySplitPaneTransfer(event: SplitPaneTransferEvent): void {
  for (const handler of [...splitPaneTransferHandlers]) {
    try {
      handler(event);
    } catch {
      // Never block split pane transfer.
    }
  }
}

function notifySplitPaneTransferSettled(event: SplitPaneTransferEvent): void {
  for (const handler of [...splitPaneTransferSettledHandlers]) {
    try {
      handler(event);
    } catch {
      // Never block post-transfer recovery.
    }
  }
}

const secondaryRunningTurnHandlers = new Set<
  (sessionId: string, deviceId: string, snapshot: RunningTurnSnapshot) => void
>();

export function onSecondaryRunningTurnSnapshot(
  handler: (sessionId: string, deviceId: string, snapshot: RunningTurnSnapshot) => void,
): () => void {
  secondaryRunningTurnHandlers.add(handler);
  return () => {
    secondaryRunningTurnHandlers.delete(handler);
  };
}

export function notifySecondaryRunningTurn(
  sessionId: string,
  deviceId: string,
  snapshot: RunningTurnSnapshot,
): void {
  for (const handler of [...secondaryRunningTurnHandlers]) {
    try {
      handler(sessionId, deviceId, snapshot);
    } catch (error) {
      console.warn(`Failed to hydrate secondary running turn: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

export interface SecondaryPaneBridge {
  selectSession: (id: string, device: string, workspaceId: string) => void;
  loadTurns: (
    sessionId: string,
    options?: { silent?: boolean; onCommit?: (loaded: TranscriptTurnView[]) => void },
  ) => Promise<TranscriptTurnView[] | null>;
  clearIfMatches: (predicate: { sessionId?: string; workspaceId?: string; deviceId?: string }) => void;
  getTurns: () => TranscriptTurnView[];
  getPendingTurn: () => PendingTurnState | null;
  setPendingTurn: (
    sessionId: string,
    userText: string,
    turnId?: string,
    images?: ImageAttachment[],
    referenceDraft?: SessionReferenceDraft,
    agentType?: string,
  ) => void;
  bindPendingTurnId: (
    sessionId: string,
    turnId: string,
    userText?: string,
    images?: ImageAttachment[],
  ) => void;
  clearPendingTurn: (sessionId?: string, key?: string, expectedTurnId?: string) => void;
  setTurnError: (message: string) => void;
}

let secondaryPaneBridge: SecondaryPaneBridge | null = null;

export function registerSecondaryPaneBridge(bridge: SecondaryPaneBridge): void {
  secondaryPaneBridge = bridge;
}

export function getSecondaryPaneBridge(): SecondaryPaneBridge | null {
  return secondaryPaneBridge;
}

/** True when a session metadata row is archived (supports both Rust `status` and fixture `persistedStatus`). */
export function isSessionArchived(meta: SessionSummary | null | undefined): boolean {
  if (!meta) return false;
  return meta.persistedStatus === "archived" || meta.status === "archived";
}

/** Most recent activity timestamp in ms (supports Rust `lastActiveAt` and fixture `lastUpdated`). */
export function sessionLastActivityMs(meta: SessionSummary | null | undefined): number | undefined {
  if (!meta) return undefined;
  if (typeof meta.lastActiveAt === "number" && Number.isFinite(meta.lastActiveAt)) return meta.lastActiveAt;
  if (typeof meta.lastUpdated === "number" && Number.isFinite(meta.lastUpdated)) return meta.lastUpdated;
  if (typeof meta.createdAt === "number" && Number.isFinite(meta.createdAt)) return meta.createdAt;
  return undefined;
}

const sessionTitlePatchedHandlers = new Set<
  (info: { sessionId: string; deviceId: string; workspaceId?: string; title: string }) => void
>();

export function onSessionTitlePatched(
  handler: (info: { sessionId: string; deviceId: string; workspaceId?: string; title: string }) => void,
): () => void {
  sessionTitlePatchedHandlers.add(handler);
  return () => sessionTitlePatchedHandlers.delete(handler);
}

function reconcileSessionSummaries(
  deviceId: string,
  rows: SessionSummary[],
  workspaceId?: string,
): SessionSummary[] {
  const effectiveDevice = fleetActive() ? deviceId : "";
  const connection = backendConnection();
  let changed = false;
  const updated = rows.map(row => {
    const dev = fleetActive() ? (row.deviceId ?? effectiveDevice) : "";
    const resolved = reconcileLiveSessionTitle(dev, row.sessionId, row.sessionName, connection, row.workspaceId || workspaceId);
    if (resolved === row.sessionName) return row;
    changed = true;
    return { ...row, sessionName: resolved };
  });
  return changed ? updated : rows;
}

/** Patches one session's display title in-place across live stores, sidebar, and open tabs. */
export function patchSessionTitle(
  sessionId: string,
  title: string,
  deviceId?: string,
  workspaceId?: string,
): void {
  const next = title.trim();
  if (!sessionId || !next) return;
  const connection = backendConnection();
  const effectiveDevice = fleetActive() ? (deviceId || deviceOfSession(sessionId)) : "";
  const key = `${effectiveDevice}/${sessionId}`;
  const cache = workspaceSessionSummaryCacheFor(connection);
  const fleetRow = fleetActive() ? fleetSessionRow(effectiveDevice, sessionId) : null;
  const cachedRow = untracked(cache)[key];
  const reviewRow = untracked(reviewSessionHeaders)[key];
  const matchesCurrentDevice = !fleetActive() || effectiveDevice === untracked(deviceContext);
  const listed = matchesCurrentDevice
    ? untracked(sessions).find(
      item => item.sessionId === sessionId && (!fleetActive() || !item.deviceId || item.deviceId === effectiveDevice),
    )
    : undefined;
  const rawMatchingTab = untracked(workbenchTabs).find(
    tab => tab.scene === "sessions" && tab.sessionId === sessionId && tab.deviceId === effectiveDevice,
  );
  const matchingTab = rawMatchingTab?.scene === "sessions" ? rawMatchingTab : undefined;
  const resolvedWorkspaceId =
    workspaceId ||
    listed?.workspaceId ||
    fleetRow?.workspaceId ||
    cachedRow?.workspaceId ||
    reviewRow?.workspaceId ||
    matchingTab?.workspaceId ||
    (matchesCurrentDevice && untracked(activeSessionId) === sessionId && untracked(activeSessionDevice) === effectiveDevice
      ? untracked(activeWorkspaceId) ?? undefined
      : undefined) ||
    (untracked(secondarySessionId) === sessionId && untracked(secondarySessionDevice) === effectiveDevice
      ? untracked(secondaryWorkspaceId) ?? undefined
      : undefined);

  const previousTitles: Array<string | null | undefined> = [
    fleetRow?.title,
    cachedRow?.sessionName,
    reviewRow?.sessionName,
    listed?.sessionName,
    matchingTab?.title,
  ];

  noteLiveSessionTitle(effectiveDevice, sessionId, next, previousTitles, connection, resolvedWorkspaceId);

  batch(() => {
    if (fleetActive()) {
      patchFleetSessionTitle(effectiveDevice, sessionId, next, resolvedWorkspaceId);
    }
    if (matchesCurrentDevice) {
      let matchedRow = false;
      sessions.update(current => {
        let changed = false;
        const updated = current.map(item => {
          if (item.sessionId !== sessionId) return item;
          if (fleetActive() && item.deviceId && item.deviceId !== effectiveDevice) return item;
          if (resolvedWorkspaceId && item.workspaceId && item.workspaceId !== resolvedWorkspaceId) return item;
          matchedRow = true;
          if (item.sessionName === next) return item;
          changed = true;
          return { ...item, sessionName: next };
        });
        return changed ? updated : current;
      });
      if (matchedRow || !fleetActive()) {
        catalogueGeneration++;
      }
    }
    cache.update(current => {
      const existing = current[key];
      if (!existing || existing.sessionName === next) return current;
      if (resolvedWorkspaceId && existing.workspaceId && existing.workspaceId !== resolvedWorkspaceId) return current;
      return { ...current, [key]: { ...existing, sessionName: next } };
    });
    reviewSessionHeaders.update(current => {
      const existing = current[key];
      if (!existing || existing.sessionName === next) return current;
      if (resolvedWorkspaceId && existing.workspaceId && existing.workspaceId !== resolvedWorkspaceId) return current;
      return { ...current, [key]: { ...existing, sessionName: next } };
    });
    patchSessionTabTitle(sessionId, effectiveDevice, next);
    for (const handler of sessionTitlePatchedHandlers) {
      handler({ sessionId, deviceId: effectiveDevice, workspaceId: resolvedWorkspaceId, title: next });
    }
  });
}

/** Upserts a session reported by `agentic://session-created` without reloading the catalog. */
export function upsertSessionFromEvent(
  summary: SessionSummary,
  options?: { fromSessionCreatedEvent?: boolean },
): void {
  if (!summary.sessionId) return;
  const raw = normalizeSessionSummary(summary);
  const effectiveDevice = fleetActive() ? (raw.deviceId ?? deviceContext()) : "";
  const reconciledName = reconcileLiveSessionTitle(
    effectiveDevice,
    raw.sessionId,
    raw.sessionName,
    backendConnection(),
    raw.workspaceId,
  );
  const normalized = reconciledName === raw.sessionName ? raw : { ...raw, sessionName: reconciledName };
  sessions.update(current => {
    const idx = current.findIndex(item => item.sessionId === normalized.sessionId);
    if (idx >= 0) {
      const next = [...current];
      const existing = next[idx]!;
      next[idx] = {
        ...existing,
        ...normalized,
        ...(options?.fromSessionCreatedEvent && existing.sessionName?.trim()
          ? { sessionName: existing.sessionName }
          : {}),
        ...(options?.fromSessionCreatedEvent && typeof existing.messageCount === "number" && existing.messageCount > 0
          ? { messageCount: existing.messageCount }
          : {}),
      };
      return next;
    }
    for (const changed of pendingCatalogueChanges) changed.set(normalized.sessionId, true);
    sessionTotal.update(total => total + 1);
    return [normalized, ...current];
  });
}

/** Removes a session reported by `agentic://session-deleted`. */
export function removeSessionFromEvent(sessionId: string, device: string): void {
  if (!sessionId) return;
  const owner = fleetActive() ? device : "";
  forgetLiveSessionTitle(owner, sessionId);
  const sameDevice = activeWorkspaceKey()?.deviceId === owner;
  if (sameDevice) {
    for (const changed of pendingCatalogueChanges) changed.set(sessionId, false);
  }
  if (sameDevice && sessions().some(item => item.sessionId === sessionId)) {
    sessions.update(current => current.filter(item => item.sessionId !== sessionId));
    sessionTotal.update(total => Math.max(0, total - 1));
  }
  const key = sessionKey(sessionId, owner);
  // A closed split can still have a BTW pane pointing at this cached parent.
  workspaceSessionSummaryCacheFor(backendConnection()).update(current => {
    if (!current[key]) return current;
    const next = { ...current };
    delete next[key];
    return next;
  });
  forgetRecentTails(key);
  if (activeSessionKey() === key) {
    setActiveSession(null);
    primaryTranscriptWindow.reset();
    clearPendingTurn(sessionId);
    clearStreamedText();
  }
  secondaryPaneBridge?.clearIfMatches({ sessionId, deviceId: owner });
  removeSessionTab(sessionId, owner);
}

let activeStepCount = 0;

/**
 * Runs an async step with a ref-counted busy flag and error surface so
 * concurrent or background IPCs never clobber `busy` or wipe active errors.
 */
export async function runStep(
  step: () => Promise<void>,
  options?: { trackBusy?: boolean; clearError?: boolean },
): Promise<void> {
  const trackBusy = options?.trackBusy !== false;
  if (trackBusy) {
    activeStepCount += 1;
    busy.set(true);
  }
  if (options?.clearError !== false && activeStepCount <= 1) {
    lastError.set(null);
  }
  try {
    await step();
  } catch (error) {
    reportError(error);
  } finally {
    if (trackBusy) {
      activeStepCount = Math.max(0, activeStepCount - 1);
      if (activeStepCount === 0) busy.set(false);
    }
  }
}

/**
 * Workspaces the host remembers but has not opened. They are listed apart and
 * reopened through `open_workspace`; `set_active_workspace` only switches between
 * opened ones, so a recent row must never be selected as if it were open.
 */
export const recentWorkspaces = signal<WorkspaceRecord[]>([]);
/** False until the first workspace read answered, so the sidebar can say "loading". */
export const workspacesLoaded = signal(false);

/**
 * Set when the host is older than `get_workspace_navigator`: the sidebar says
 * the host needs an update instead of merging opened and recent lists here.
 */
export const workspaceNavigatorOutdated = signal(false);

/**
 * Reads the host's workspace navigator. The host deduplicates the opened and
 * recent lists and decides the selection: this surface's own while it is still
 * opened, else the host's current workspace, else the first opened one (made
 * active on the host); with nothing opened, `autoOpenRecent` reopens the
 * workspace the host names.
 */
export async function loadWorkspaces(options?: { autoOpenRecent?: boolean }): Promise<void> {
  if (fleetHandshakePending()) await settleFleetHandshake();
  if (fleetActive()) {
    await loadFleetWorkspaces();
    return;
  }
  let reopen: WorkspaceRecord | null = null;
  await runStep(async () => {
    try {
      let view;
      try {
        view = await getWorkspaceNavigator(activeWorkspaceId());
      } catch (error) {
        if (!isMissingCommand(error, "get_workspace_navigator")) throw error;
        workspaceNavigatorOutdated.set(true);
        workspaces.set([]);
        recentWorkspaces.set([]);
        return;
      }
      workspaceNavigatorOutdated.set(false);
      const opened = Array.isArray(view?.opened) ? view.opened : [];
      const recent = Array.isArray(view?.recent) ? view.recent : [];
      workspaces.set(opened);
      recentWorkspaces.set(recent);
      clearUnavailableSecondaryWorkspace();
      const selectedId = view?.selectedId ?? null;
      switch (view?.selection) {
        case "kept":
          return;
        case "host_current":
          if (selectedId) selectWorkspace(selectedId, { syncHost: false });
          return;
        case "first_opened":
          if (selectedId) selectWorkspace(selectedId);
          return;
        default:
          if (activeWorkspaceId()) clearWorkspaceSelection();
          if (options?.autoOpenRecent && view?.reopenCandidateId) {
            reopen = recent.find(item => item.id === view.reopenCandidateId) ?? null;
          }
      }
    } finally {
      workspacesLoaded.set(true);
      if (!activeSessionId()) markInitialHydrationReady();
    }
  });
  if (reopen) await openRecentWorkspace(reopen);
}

function clearWorkspaceSelection(): void {
  forgetRecentTails();
  batch(() => {
    notifySessionSwitch("leave", activeSessionId(), activeSessionKey());
    setActiveWorkspaceKey(null);
    setActiveSession(null);
    primaryTranscriptWindow.reset();
    sessions.set([]);
    sessionCursor.set(null);
    sessionHasMore.set(false);
    sessionTotal.set(0);
    runningTurnId.set(null);
    clearPendingTurn();
    clearStreamedText();
    notifyWorkspaceChanged();
  });
}

function isAssistantWorkspaceRecord(record: Pick<WorkspaceRecord, "workspaceKind"> | null | undefined): boolean {
  return (record?.workspaceKind ?? "").toLowerCase().includes("assistant");
}

/**
 * Inserts a newly opened workspace into the local fallback list while keeping
 * assistant workspaces ahead of non-assistant workspaces (matching the backend).
 */
export function insertWorkspaceRecord(current: WorkspaceRecord[], record: WorkspaceRecord): WorkspaceRecord[] {
  if (current.some(item => item.id === record.id)) return current;
  if (isAssistantWorkspaceRecord(record)) {
    return [record, ...current];
  }
  const insertAt = current.findIndex(item => !isAssistantWorkspaceRecord(item));
  if (insertAt < 0) return [...current, record];
  return [...current.slice(0, insertAt), record, ...current.slice(insertAt)];
}

/**
 * Reopens a workspace from the recent list. The host makes it active as it opens
 * it, so the selection follows without a separate `set_active_workspace`.
 */
export async function openRecentWorkspace(record: WorkspaceRecord): Promise<void> {
  if (record.directoryUnavailable) return;
  await runStep(async () => {
    const opened = await openWorkspaceById(record);
    await loadWorkspaces();
    const id = opened?.id || record.id;
    if (opened?.id && !workspaces().some(item => item.id === opened.id)) {
      workspaces.update(current => insertWorkspaceRecord(current, opened));
    }
    recentWorkspaces.update(current => current.filter(item => item.id !== id));
    selectWorkspace(id, { syncHost: false });
  });
}

/** Drops a workspace from the host's recent list (not a delete of its files). */
export async function forgetRecentWorkspace(workspaceId: string): Promise<void> {
  await runStep(async () => {
    await removeRecentWorkspace(workspaceId);
    recentWorkspaces.update(current => current.filter(item => item.id !== workspaceId));
  });
}

/** Renames an opened workspace through the host and keeps the row in place. */
export async function renameWorkspace(workspaceId: string, name: string): Promise<void> {
  const next = name.trim();
  if (!workspaceId || !next) return;
  const deviceId = deviceContext();
  const connection = backendConnection();
  await runStep(async () => {
    const route = deviceId ? { target: deviceId, requireFleet: true } : undefined;
    const updated = await updateWorkspaceInfo(workspaceId, next, route);
    if (connection !== backendConnection() || deviceId !== deviceContext()) return;
    workspaces.update(current =>
      current.map(item =>
        item.id === workspaceId ? { ...item, ...(updated ?? {}), name: updated?.name ?? next } : item,
      ),
    );
  });
}

/** The directory status reported by the device that owns the workspace. */
export function workspaceDirectoryUnavailable(workspaceId: string, deviceId = deviceContext()): boolean {
  const record = fleetActive()
    ? fleetWorkspaceByKey({ deviceId, workspaceId })
    : workspaces().find(item => item.id === workspaceId);
  return record?.directoryUnavailable === true;
}

function clearUnavailableSecondaryWorkspace(): void {
  const workspaceId = secondaryWorkspaceId();
  const deviceId = secondarySessionDevice();
  if (workspaceId && workspaceDirectoryUnavailable(workspaceId, deviceId || deviceContext())) {
    secondaryPaneBridge?.clearIfMatches({ workspaceId, deviceId });
  }
}

export function selectWorkspace(
  workspaceId: string,
  options?: { syncHost?: boolean; deviceId?: string; loadSessions?: boolean },
): void {
  const device = fleetActive() ? (options?.deviceId ?? deviceContext()) : "";
  if (workspaceDirectoryUnavailable(workspaceId, device)) return;
  const current = activeWorkspaceKey();
  if (current && current.workspaceId === workspaceId && current.deviceId === device) return;
  // A recent workspace is not open on the host: reopen it instead of pretending.
  if (!fleetActive() && !workspaces().some(item => item.id === workspaceId)) {
    const recent = recentWorkspaces().find(item => item.id === workspaceId);
    if (recent) {
      void openRecentWorkspace(recent);
      return;
    }
  }
  batch(() => {
    notifySessionSwitch("leave", activeSessionId(), activeSessionKey());
    setActiveWorkspaceKey(workspaceId, device);
    setActiveSession(null);
    primaryTranscriptWindow.reset();
    sessions.set([]);
    sessionCursor.set(null);
    runningTurnId.set(null);
    clearPendingTurn();
    clearStreamedText();
    if (fleetActive()) {
      // Populate the selected device's workspace records before notifying listeners
      // so `activeWorkspace()` already points at the newly selected workspace.
      applyFleetWorkspaceRows();
    }
    notifyWorkspaceChanged();
  });
  if (fleetActive()) {
    if (options?.loadSessions !== false) {
      // The navigator already carries this workspace's ordered preview.
      if (fleetWorkspaceByKey({ deviceId: device, workspaceId })) {
        const first = sessions()[0];
        if (first) selectSession(first.sessionId, device, workspaceId);
      } else {
        void loadSessions();
      }
    }
    return;
  }
  if (options?.syncHost !== false) {
    // A refused switch leaves the host on another workspace; say so.
    void setActiveWorkspace(workspaceId).catch(reportError);
  }
  if (options?.loadSessions !== false) void loadSessions();
}

/** A new workspace may finish opening after the navigator moved to another device. */
export async function selectOpenedWorkspace(record: WorkspaceRecord, deviceId: string): Promise<void> {
  if (!record?.id) throw new Error(tr("workspace.directoryUnavailable"));
  await loadWorkspaces();
  if (deviceId && (!fleetActive() || !fleetDeviceById(deviceId))) throw new Error(tr("error.peerOffline"));
  const switchingDevice = deviceId !== deviceContext();
  if (switchingDevice) {
    selectWorkspace(record.id, { deviceId });
    if (deviceContext() !== deviceId) throw new Error(tr("workspace.directoryUnavailable"));
  }
  if (!workspaces().some(item => item.id === record.id)) {
    workspaces.update(current => insertWorkspaceRecord(current, record));
  }
  if (!switchingDevice) selectWorkspace(record.id, { deviceId });
}

export async function openPathWorkspace(rootPath: string, deviceId = deviceContext()): Promise<void> {
  const trimmed = rootPath.trim();
  if (!trimmed) return;
  const record = await openWorkspace(trimmed, deviceId ? { target: deviceId, requireFleet: true } : undefined);
  await selectOpenedWorkspace(record, deviceId);
}

export async function closeWorkspace(workspaceId: string, deviceId = deviceContext()): Promise<void> {
  if (!workspaceId) return;
  const connection = backendConnection();
  await runStep(async () => {
    const route = deviceId ? { target: deviceId, requireFleet: true } : undefined;
    await invokeCommand<unknown>("close_workspace", { workspaceId }, route);
    if (connection !== backendConnection()) return;
    secondaryPaneBridge?.clearIfMatches({ workspaceId, deviceId });
    if (deviceId) {
      await refreshFleetNavigator();
      // The sidebar can close a background workspace. Another device can
      // also have become active while the close or navigator read was in flight.
      if (connection !== backendConnection() || deviceId !== deviceContext()) return;
    }
    const closed = workspaces().find(item => item.id === workspaceId);
    const remaining = workspaces().filter(item => item.id !== workspaceId);
    if (closed) workspaces.set(remaining);
    // Only the single-host navigator has a separate recent list.
    if (!deviceId && closed && !recentWorkspaces().some(item => item.id === workspaceId)) {
      recentWorkspaces.update(current => [closed, ...current]);
    }
    if (activeWorkspaceId() === workspaceId) {
      const next = remaining.find(item => !item.directoryUnavailable);
      if (next) {
        selectWorkspace(next.id, { deviceId });
      } else {
        if (deviceId) selectedDevice.set(deviceId);
        clearWorkspaceSelection();
      }
    }
  });
}

export const sessionCursor = signal<string | null>(null);
export const sessionHasMore = signal(false);

let catalogueGeneration = 0;
// Only in-flight pages need to remember session events. Local rows and events may
// both precede the first page, including a deletion the UI has never displayed.
const pendingCatalogueChanges = new Set<Map<string, boolean>>();

async function applyCataloguePage(
  workspace: WorkspaceKey, limit: number, cursor: string | undefined,
  apply: (page: SessionPage) => void,
): Promise<void> {
  const generation = catalogueGeneration;
  const current = () => workspace === activeWorkspaceKey() && generation === catalogueGeneration;
  const changes = new Map<string, boolean>();
  pendingCatalogueChanges.add(changes);
  try {
    while (current()) {
      changes.clear();
      const page = await listSessions(workspace.workspaceId, limit, cursor, { target: workspace.deviceId });
      if (!current()) return;
      if (changes.size) {
        const ids = new Set((page.sessions ?? []).map(row => row.sessionId));
        if ([...changes].some(([id, present]) => ids.has(id) !== present)) continue;
      }
      apply(page);
      return;
    }
  } catch (error) {
    if (current()) throw error;
  } finally {
    pendingCatalogueChanges.delete(changes);
  }
}

export async function loadSessions(options?: { autoSelect?: boolean; background?: boolean }): Promise<void> {
  const workspace = activeWorkspaceKey();
  if (!workspace) return;
  const autoSelect = options?.autoSelect !== false;
  const stepOptions = options?.background ? { trackBusy: false, clearError: false } : undefined;
  if (fleetActive()) {
    await runStep(async () => {
      await refreshFleetNavigator();
      if (activeWorkspaceKey() !== workspace) return;
      applyFleetWorkspaceRows();
      const first = sessions()[0];
      if (autoSelect && !activeSessionId() && first) {
        selectSession(first.sessionId, deviceContext(), undefined, { autoSelected: true });
      }
    }, stepOptions);
    return;
  }
  await runStep(() => applyCataloguePage(workspace, 50, undefined, page => {
    const incoming = reconcileSessionSummaries(workspace.deviceId, page.sessions ?? [], workspace.workspaceId);
    sessions.set(incoming);
    reconcileSessionReadState(incoming);
    sessionTotal.set(page.totalTopLevelCount ?? incoming.length);
    sessionCursor.set(page.nextCursor ?? null);
    sessionHasMore.set(page.hasMore === true);
    if (autoSelect && !activeSessionId() && incoming.length) {
      selectSession(incoming[0].sessionId, undefined, undefined, { autoSelected: true });
    }
  }), stepOptions);
}

/** Reconcile the catalogue independently of opening the session returned by its owner. */
export function refreshCreatedSessionRow(workspaceId: string, device: string, sessionId?: string): void {
  if (fleetActive()) {
    if (!sessionId || !fleetSessionRow(device, sessionId)) void refreshFleetNavigator();
    else if (deviceContext() === device && activeWorkspaceId() === workspaceId) applyFleetWorkspaceRows();
  } else if (activeWorkspaceId() === workspaceId) {
    catalogueGeneration++;
    void loadSessions({ autoSelect: false, background: true });
  }
}

/**
 * Silently refreshes session metadata (titles, message counts, timestamps)
 * after turns settle without toggling global `busy` or clearing visible errors.
 */
export async function refreshSessionsSilently(): Promise<void> {
  const workspace = activeWorkspaceKey();
  if (!workspace) return;
  if (fleetActive()) {
    await refreshFleetNavigator();
    applyFleetWorkspaceRows();
    return;
  }
  try {
    const limit = Math.max(50, sessions().length);
    await applyCataloguePage(workspace, limit, undefined, page => {
      const incoming = reconcileSessionSummaries(workspace.deviceId, page.sessions ?? [], workspace.workspaceId);
      if (!incoming.length && sessions().length > 0 && page.totalTopLevelCount === undefined) return;
      sessions.set(incoming);
      reconcileSessionReadState(incoming);
      if (typeof page.totalTopLevelCount === "number") {
        sessionTotal.set(page.totalTopLevelCount);
      }
      sessionCursor.set(page.nextCursor ?? null);
      sessionHasMore.set(page.hasMore === true);
    });
  } catch {
    // Silent background metadata refresh never interrupts active chat.
  }
}

/**
 * Appends the next catalogue page; the cursor is the host's, not a row offset.
 * The fleet index holds a workspace's newest sessions only, so on a fleet
 * connection the first extra page is read from the owner without a cursor and
 * the rows already shown are skipped.
 */
export async function loadMoreSessions(): Promise<void> {
  const workspace = activeWorkspaceKey();
  const cursor = sessionCursor() ?? (fleetActive() && sessionHasMore() ? undefined : null);
  if (!workspace || cursor === null) return;
  await runStep(() => applyCataloguePage(workspace, 50, cursor, page => {
    const known = new Set(sessions().map(item => item.sessionId));
    const extra = reconcileSessionSummaries(
      workspace.deviceId,
      (page.sessions ?? []).filter(item => !known.has(item.sessionId)),
      workspace.workspaceId,
    );
    sessions.set([...sessions(), ...extra]);
    reconcileSessionReadState(extra);
    sessionCursor.set(page.nextCursor ?? null);
    sessionHasMore.set(page.hasMore === true);
    sessionTotal.set(page.totalTopLevelCount ?? sessions().length);
  }));
}

/** Currently visible session keys (active primary pane plus any open split pane). */
export const visibleSessionKeys = computed<string[]>(() => {
  const keys: string[] = [];
  const primary = activeSessionKey();
  if (primary) keys.push(primary);
  const secondary = secondarySessionKey();
  if (secondary && secondary !== primary) keys.push(secondary);
  return keys;
});

export function selectSession(
  sessionId: string,
  deviceId?: string,
  workspaceId?: string,
  options?: { freshlyCreated?: boolean; autoSelected?: boolean },
): void {
  const previous = activeSessionId();
  const previousKey = activeSessionKey();
  const device = fleetActive() ? (deviceId ?? deviceOfSession(sessionId)) : "";
  // A session belongs to one workspace on its device (a dispatch job's lives in
  // its own worktree workspace); its transcript and composer read that
  // workspace, so it is selected first when the session lives elsewhere.
  const owner = workspaceId || (fleetActive() ? fleetSessionRow(device, sessionId)?.workspaceId : undefined);
  const current = activeWorkspaceKey();
  const sessionWorkspace = owner || (current?.deviceId === device ? current.workspaceId : undefined);
  if (sessionWorkspace && workspaceDirectoryUnavailable(sessionWorkspace, device)) return;
  const key = `${device}/${sessionId}`;
  const freshlyCreated = options?.freshlyCreated === true;

  batch(() => {
    // Stash the leaving session's tail BEFORE `selectWorkspace` resets the window.
    const tail = previousKey !== key ? swapRecentTail(previousKey, key) : null;
    if (owner && (current?.workspaceId !== owner || current?.deviceId !== device)) {
      selectWorkspace(owner, { deviceId: device, loadSessions: false });
      if (!fleetActive()) void loadSessions({ autoSelect: false, background: true });
    }
    setActiveSession(sessionId, device);
    if (previousKey !== key) {
      notifySessionSwitch("leave", previous, previousKey);
      attachmentNotice.set("");
      primaryTranscriptWindow.reset({
        turns: freshlyCreated ? [] : (tail?.turns ?? []),
        hasEarlier: freshlyCreated ? false : (tail?.hasEarlier ?? false),
        loading: !freshlyCreated && (tail?.turns.length ?? 0) === 0,
        clearNotice: freshlyCreated,
      });
      clearPendingTurn();
      clearStreamedText();
      turnError.set("");
    }
    runningTurnId.set(runningTurns()[key] ?? null);
    if (previousKey !== key) notifySessionSwitch("enter", sessionId, key);
  });
  // A session just returned by `create_session` has zero turns, no unread
  // completion receipt, and no pending interaction mailbox to hydrate.
  if (freshlyCreated) return;
  // Opening a session is what makes it read; automatic workspace-load selection
  // only marks read when the user is actively viewing the Sessions scene in a
  // focused window (never while on mobile's list, another scene, or unfocused).
  const row = sessions().find(item => item.sessionId === sessionId);
  const fleetRow = fleetActive() ? fleetSessionRow(device, sessionId) : null;
  const resolvedWs = owner || row?.workspaceId || activeWorkspaceId() || undefined;
  const seenActivity = sessionLastActivityMs(row) ?? fleetRow?.lastActivityMs;
  if (options?.autoSelected) {
    markSessionSeenIfViewing(sessionId, seenActivity, device, resolvedWs);
  } else {
    markSessionSeen(sessionId, seenActivity, device, resolvedWs);
  }
  const accountId = controllerAccount()?.accountId;
  if (accountId && device && resolvedWs) rememberSessionHint(accountId, { deviceId: device, workspaceId: resolvedWs, sessionId });
  const currentCursor = primaryTranscriptWindow.getCursor();
  const sameSessionWithHistory =
    previousKey === key &&
    Boolean(currentCursor && currentCursor.sessionKey === key) &&
    untracked(sessionTurns).length > 0;
  const needsExternalRefresh =
    !sameSessionWithHistory ||
    primaryExternalHistory.history()?.kind === "source" ||
    row?.customMetadata?.externalHistoryMode === "follow" ||
    Boolean(fleetRow?.importedSource && primaryExternalHistory.history()?.kind !== "branch");
  void loadTurns(sessionId, {
    silent: true,
    ...(resolvedWs ? { workspaceId: resolvedWs } : {}),
    ...(needsExternalRefresh ? { refreshExternalHistory: true } : {}),
  });
  // A question asked before this surface looked at the session has no event left
  // to replay, so the host's mailbox is read on every open (deferred during initial
  // boot so it never contends with the active session's first transcript fetch).
  runAfterInitialHydration(() => {
    if (activeSessionId() === sessionId) void loadQuestionMailbox(sessionId);
  });
}

/** Dismisses the primary transcript while keeping the session and its composer draft. */
export function closeSessionView(): void {
  const sessionId = activeSessionId();
  const key = activeSessionKey();
  if (!sessionId || !key) return;
  batch(() => {
    setActiveSession(null);
    notifySessionSwitch("leave", sessionId, key);
    primaryTranscriptWindow.reset();
    attachmentNotice.set("");
    runningTurnId.set(null);
    clearPendingTurn();
    clearStreamedText();
    turnError.set("");
  });
}

/**
 * Clears the active primary session selection and transcript window cleanly
 * (used when dismissing a stale/absent session outside `closeSessionView`).
 */
export function clearActiveSessionSelection(): void {
  batch(() => {
    setActiveSession(null);
    primaryTranscriptWindow.reset();
    runningTurnId.set(null);
    clearPendingTurn();
    clearStreamedText();
    turnError.set("");
  });
}

/**
 * The tail of the sessions last left, for their first paint on return. Hidden
 * transcripts are otherwise released: what is kept is only as much as an open
 * asks the host for, of a few sessions, and never an oversized turn.
 */
const RECENT_TAIL_SESSIONS = 4;
const RECENT_TAIL_MAX_ITEMS = 160;
const recentTails = new Map<string, { turns: TranscriptTurnView[]; hasEarlier: boolean }>();

function stashRecentTail(
  leaving: string | null,
  turns: ReadonlyArray<TranscriptTurnView>,
  cursor: TranscriptWindowCursor | null,
  loading: boolean,
  leavingHasEarlier: boolean,
): void {
  if (!leaving || cursor?.sessionKey !== leaving || loading) return;
  const settled = settledTurnsOf(turns);
  const tail = settled.slice(-INITIAL_FAST_TURN_COUNT);
  recentTails.delete(leaving);
  if (tail.length > 0 && countTranscriptItems(tail) <= RECENT_TAIL_MAX_ITEMS) {
    recentTails.set(leaving, {
      turns: tail,
      hasEarlier: leavingHasEarlier || settled.length > tail.length,
    });
    if (recentTails.size > RECENT_TAIL_SESSIONS) {
      recentTails.delete(recentTails.keys().next().value!);
    }
  }
}

/**
 * Keeps the tail of the transcript being left and answers the one being entered,
 * so going back to a session does not pass through an empty view. It is a first
 * paint, not a truth: the read that follows is the full one and replaces it.
 */
function swapRecentTail(leaving: string | null, entering: string): { turns: TranscriptTurnView[]; hasEarlier: boolean } {
  const snap = primaryTranscriptWindow.snapshot();
  stashRecentTail(leaving, snap.turns, snap.cursor, snap.turnsLoading, snap.hasEarlier);
  return recentTails.get(entering) ?? { turns: [], hasEarlier: false };
}

/**
 * Transfers an already-live pane snapshot into Pane 0 in place (used by
 * `swapSplitPanes` and `closeSplitPane(0)` promotion) without wiping loaded
 * turns, flashing a loading spinner, or firing a redundant transcript fetch.
 */
export function replacePrimaryPaneFromTransfer(
  incoming: PaneTranscriptSnapshot,
  transfer: SplitPaneTransferEvent,
  options?: {
    applySecondary?: (previousPrimary: PaneTranscriptSnapshot) => void;
    stashLeavingPrimaryTail?: boolean;
  },
): {
  previousPrimary: PaneTranscriptSnapshot;
  workspaceChanged: boolean;
  targetWorkspaceId: string | null;
  targetDeviceId: string;
} {
  const prevId = untracked(activeSessionId);
  const prevDev = untracked(activeSessionDevice);
  const prevKey = untracked(activeSessionKey);
  const prevWs = untracked(activeSession)?.workspaceId || untracked(activeWorkspaceId) || null;
  const prevWindow = primaryTranscriptWindow.snapshot();

  const previousPrimary: PaneTranscriptSnapshot = {
    sessionId: prevId,
    deviceId: prevDev,
    workspaceId: prevWs,
    turns: prevWindow.turns,
    turnsLoading: prevWindow.turnsLoading,
    cursor: prevWindow.cursor,
    hasEarlier: prevWindow.hasEarlier,
    transcriptNotice: prevWindow.transcriptNotice,
    turnError: untracked(turnError),
    sendNotice: untracked(sendNotice),
    pendingTurn: untracked(pendingTurnState),
  };

  const nextDevice = fleetActive() ? incoming.deviceId : "";
  const currentWs = untracked(activeWorkspaceKey);
  const ownerWs =
    incoming.workspaceId ||
    (incoming.sessionId && fleetActive() ? fleetSessionRow(nextDevice, incoming.sessionId)?.workspaceId : undefined) ||
    (currentWs?.deviceId === nextDevice ? currentWs.workspaceId : null);
  const canSwitchLocalWorkspace =
    fleetActive() || !ownerWs || untracked(workspaces).some(item => item.id === ownerWs);
  const workspaceChanged = Boolean(
    ownerWs &&
    canSwitchLocalWorkspace &&
    (!currentWs || currentWs.workspaceId !== ownerWs || currentWs.deviceId !== nextDevice),
  );

  if (options?.stashLeavingPrimaryTail && prevKey) {
    stashRecentTail(
      prevKey,
      previousPrimary.turns,
      previousPrimary.cursor,
      previousPrimary.turnsLoading,
      previousPrimary.hasEarlier,
    );
  }

  batch(() => {
    notifySplitPaneTransfer(transfer);

    if (workspaceChanged && ownerWs) {
      setActiveWorkspaceKey(ownerWs, nextDevice);
      sessions.set([]);
      sessionCursor.set(null);
      sessionHasMore.set(false);
      sessionTotal.set(0);
    }

    activeSessionDevice.set(incoming.sessionId ? nextDevice : "");
    activeSessionId.set(incoming.sessionId);
    primaryTranscriptWindow.restore({
      turns: incoming.turns,
      turnsLoading: incoming.turnsLoading,
      cursor: incoming.cursor,
      hasEarlier: incoming.hasEarlier,
      transcriptNotice: incoming.transcriptNotice,
    });
    turnError.set(incoming.turnError);
    sendNotice.set(incoming.sendNotice);
    attachmentNotice.set("");
    pendingTurnState.set(incoming.pendingTurn);
    const nextKey = incoming.sessionId ? `${nextDevice}/${incoming.sessionId}` : null;
    runningTurnId.set(nextKey ? (runningTurns()[nextKey] ?? null) : null);

    options?.applySecondary?.(previousPrimary);

    if (workspaceChanged && ownerWs) {
      if (fleetActive()) applyFleetWorkspaceRows();
      notifyWorkspaceChanged();
    }
  });

  notifySplitPaneTransferSettled(transfer);

  if (workspaceChanged && ownerWs && !fleetActive()) {
    void setActiveWorkspace(ownerWs).catch(reportError);
    void loadSessions({ autoSelect: false, background: true });
  }

  if (incoming.sessionId) {
    if (incoming.turnsLoading) {
      void loadTurns(incoming.sessionId, { silent: true, refreshExternalHistory: true });
    } else {
      primaryTranscriptWindow.resumeAutoBackfillIfNeeded();
    }
  }

  return {
    previousPrimary,
    workspaceChanged,
    targetWorkspaceId: ownerWs,
    targetDeviceId: nextDevice,
  };
}

/** Forgets kept tails: one session's, or all when the machine being read changes. */
function forgetRecentTails(key?: string): void {
  if (key) recentTails.delete(key);
  else recentTails.clear();
}

export {
  BACKFILL_DELAY_MS,
  BACKFILL_TURN_BATCH,
  countTranscriptItems,
  earlierPageSizeFor,
  earliestTurnIndexOf,
  INITIAL_BACKFILL_MAX_ITEMS,
  INITIAL_BACKFILL_TARGET,
  INITIAL_FAST_TURN_COUNT,
  mergePrependedTurns,
  shouldAutoBackfillTurns,
  TAIL_REFRESH_MIN_LIMIT,
  TURN_WINDOW_STEP,
};

/** Registers a guard so idle backfill only runs while the viewport follows the bottom. */
export function registerTranscriptAutoBackfillGuard(guard: (() => boolean) | null): void {
  primaryTranscriptWindow.setAutoBackfillGuard(guard);
}

/** Resumes idle auto-backfill when the primary viewport returns to the bottom. */
export function resumePrimaryAutoBackfill(options?: { onlyIfPaused?: boolean }): void {
  primaryTranscriptWindow.resumeAutoBackfillIfNeeded(options);
}

/** Whether Pane 0 can start an upward history page right now (respecting error cooldown). */
export function canLoadEarlierTurnsNow(options?: { force?: boolean }): boolean {
  return primaryTranscriptWindow.canLoadEarlierNow(options);
}

/** Whether the host holds turns older than the currently loaded prefix. */
export const hasEarlierTurns = computed(() => primaryTranscriptWindow.hasEarlier());

/** Loads the next page of older turns strictly before the earliest held turn. */
export async function loadEarlierTurns(options?: { force?: boolean }): Promise<void> {
  await primaryTranscriptWindow.loadEarlier(options);
}

let prefetchedTranscript: {
  connection: ReturnType<typeof backendConnection>;
  hint: SessionHint;
  accountId: string;
  promise: Promise<SessionTranscriptView>;
} | null = null;

/**
 * Pipelines `get_session_transcript_view` for the browser's last opened session
 * in parallel with the initial `fleet_navigator` read. The result is only used
 * if the backend's navigator confirms the exact same `(deviceId, workspaceId, sessionId)`.
 */
async function prefetchLastSessionTranscript(): Promise<void> {
  const accountId = controllerAccount()?.accountId;
  if (!accountId) return;
  const connection = backendConnection();
  const hint = await readSessionHint(accountId);
  if (!hint || activeSessionId() || backendConnection() !== connection || controllerAccount()?.accountId !== accountId) return;
  if (hint.deviceId !== entryDeviceId() && !controllerDevices()?.some(d => d.deviceId === hint.deviceId && d.online)) return;
  if (matchingTranscript(hint.deviceId, hint.workspaceId, hint.sessionId)) return;
  const promise = getSessionTranscriptView(
    hint.sessionId,
    hint.workspaceId,
    INITIAL_FAST_TURN_COUNT,
    undefined,
    undefined,
    { target: hint.deviceId, refreshExternalHistory: true },
  );
  promise.catch(() => undefined);
  prefetchedTranscript = { connection, accountId, hint, promise };
}

function matchingTranscript(deviceId: string, workspaceId: string, sessionId: string): Promise<SessionTranscriptView> | null {
  const cached = prefetchedTranscript;
  if (!cached || cached.accountId !== controllerAccount()?.accountId || cached.connection !== backendConnection()) return null;
  const hint = cached.hint;
  return hint.deviceId === deviceId && hint.workspaceId === workspaceId && hint.sessionId === sessionId ? cached.promise : null;
}

/**
 * Re-reads the open session's transcript view via the unified transcript window.
 */
export async function loadTurns(
  sessionId: string,
  options?: { silent?: boolean; refreshExternalHistory?: boolean; workspaceId?: string; onCommit?: (loaded: TranscriptTurnView[]) => void },
): Promise<TranscriptTurnView[] | null> {
  return primaryTranscriptWindow.loadTail(sessionId, options);
}

let clientTurnSeq = 0;

/**
 * Mints a turn ID upfront for idle sends so the pending user bubble, the host's
 * `dialog-turn-started` event, and the settled transcript record share one
 * unchanging row identity with zero mid-flight key swap or remount.
 */
export function createClientTurnId(): string {
  const randomUuid =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${(++clientTurnSeq).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `turn_${randomUuid}`;
}

export interface PendingTurnState {
  sessionId: string;
  agentType?: string;
  /** Device-scoped session key (`"<deviceId>/<sessionId>"`) to prevent cross-device collisions. */
  sessionKey?: string;
  /** Stable per-submission identity preserved even if a legacy/ACP host rebinds `turnId`. */
  submissionId?: string;
  turnId?: string;
  userText: string;
  /** Image attachments sent with this turn so the live bubble renders them before history settles. */
  images?: ImageAttachment[];
  /** Session reference chips attached to this turn so they render immediately while live. */
  referenceDraft?: SessionReferenceDraft;
  createdAt: number;
}

/** Structured optimistic turn kept alive from send until persisted turns settle. */
export const pendingTurnState = signal<PendingTurnState | null>(null);
export const turnError = signal<string>("");

function matchesPendingSession(pending: PendingTurnState, sessionId: string, key?: string): boolean {
  const targetKey = key ?? sessionKey(sessionId);
  if (pending.sessionKey) return pending.sessionKey === targetKey;
  return pending.sessionId === sessionId;
}

export function setPendingTurn(
  sessionId: string,
  userText: string,
  turnId?: string,
  images?: ImageAttachment[],
  referenceDraft?: SessionReferenceDraft,
  agentType?: string,
): void {
  const trimmed = userText.trim();
  if (!sessionId || (!trimmed && !(images && images.length > 0) && !(referenceDraft && referenceDraft.references.length > 0))) {
    return;
  }
  const key = activeSessionId() === sessionId && activeSessionKey() ? activeSessionKey()! : sessionKey(sessionId);
  pendingTurnState.set({
    sessionId,
    ...(agentType ? { agentType } : {}),
    sessionKey: key,
    submissionId: turnId || createClientTurnId(),
    ...(turnId ? { turnId } : {}),
    userText: trimmed,
    ...(images && images.length > 0 ? { images: [...images] } : {}),
    ...(referenceDraft && referenceDraft.references.length > 0 ? { referenceDraft } : {}),
    createdAt: Date.now(),
  });
}

export function bindPendingTurnId(
  sessionId: string,
  turnId: string,
  userText?: string,
  images?: ImageAttachment[],
): void {
  const current = pendingTurnState();
  const key = activeSessionId() === sessionId && activeSessionKey() ? activeSessionKey()! : sessionKey(sessionId);
  const trimmedIncoming = userText?.trim() ?? "";
  if (current && matchesPendingSession(current, sessionId, key)) {
    const mergedImages =
      current.images && current.images.length > 0
        ? current.images
        : images && images.length > 0
          ? [...images]
          : undefined;
    // Never overwrite a non-empty optimistic user prompt with an empty value,
    // and prefer explicit text from `dialog-turn-started` when starting a fresh turn.
    const sameOrUnbound = !current.turnId || current.turnId === turnId;
    const nextUserText = sameOrUnbound
      ? current.userText || trimmedIncoming
      : trimmedIncoming || current.userText;
    pendingTurnState.set({
      ...current,
      sessionKey: current.sessionKey ?? key,
      turnId,
      userText: nextUserText,
      ...(mergedImages ? { images: mergedImages } : {}),
    });
    return;
  }
  if (trimmedIncoming || (images && images.length > 0)) {
    setPendingTurn(sessionId, trimmedIncoming, turnId, images);
  }
}

/**
 * Clears `pendingTurnState`. When `expectedTurnId` is given, only clears if the
 * current pending state actually belongs to that turn ID — preventing an earlier
 * turn's settlement or a failed stale request from wiping a newer turn's bubble.
 */
export function clearPendingTurn(sessionId?: string, key?: string, expectedTurnId?: string): void {
  const current = pendingTurnState();
  if (!current) return;
  if (sessionId && !matchesPendingSession(current, sessionId, key)) return;
  if (expectedTurnId !== undefined) {
    if (!current.turnId || current.turnId !== expectedTurnId) return;
  }
  pendingTurnState.set(null);
}

function reconcilePendingTurnWithPersisted(sessionId: string, turns: TranscriptTurnView[], key?: string): void {
  const pending = pendingTurnState();
  if (!pending || !matchesPendingSession(pending, sessionId, key)) return;
  // Only clear once the host reports THIS exact turn settled on disk. Never guess
  // by turn count, or an in-flight initial load / earlier turn can wipe a new prompt.
  if (!pending.turnId) return;
  const matched = turns.find(turn => turn.turnId === pending.turnId);
  if (matched && matched.settled !== false) {
    clearPendingTurn(sessionId, key, pending.turnId);
  }
}

/** Forgets what the running turn streamed; the persisted turns are the record after it. */
export function clearStreamedText(): void {
  for (const handler of [...streamClearedHandlers]) {
    try {
      handler();
    } catch {
      // Never block stream cleanup.
    }
  }
}
/** The turn the host reported as running, so the composer can stop it. */
export const runningTurnId = signal<string | null>(null);
/**
 * `sessionKey` → the turn running in it. The rows need this for every session,
 * not only the selected one, because a workspace (and every device) can run
 * several at a time.
 */
export const runningTurns = signal<Record<string, string>>({});

/** The turn running in a session, by id on its device. */
export function runningTurnOf(sessionId: string, deviceId?: string): string | null {
  return runningTurns()[sessionKey(sessionId, deviceId ?? deviceOfSession(sessionId))] ?? null;
}
/** The composer's current text. */
export const composerText = primaryComposerDraft.text;

/** Why the composer could not send mid-turn on this host, or empty. */
export const sendNotice = signal("");

export interface MiniAppSendInterceptorInput {
  sessionId: string;
  deviceId: string;
  workspaceId?: string;
  text: string;
  displayText: string;
  attachments: ImageAttachment[];
  imageContexts: Array<Record<string, unknown>>;
}

type MiniAppSendInterceptor = (input: MiniAppSendInterceptorInput) => Promise<boolean>;
let miniAppSendInterceptor: MiniAppSendInterceptor | null = null;

export function registerMiniAppSendInterceptor(interceptor: MiniAppSendInterceptor | null): void {
  miniAppSendInterceptor = interceptor;
}

/**
 * Sends the composer's message for the selected session through the host's
 * `submit_user_message`: the host applies `app.flow_chat.send_during_turn` and
 * answers whether the message started a turn, steered the running one or waits
 * in its queue. Mobile and IM bots go through the same host function, so a
 * message written during a turn does the same thing whichever client sent it.
 *
 * The message goes to the session's own workspace, never to whichever workspace
 * the UI happens to show. A host older than the command still starts a turn on
 * an idle session; during a turn it is told to update rather than this surface
 * guessing the policy.
 */
export interface QueuedTurnSubmission {
  sessionId: string;
  deviceId: string;
  turnId: string;
  content: string;
  attachmentCount: number;
  attachments: ImageAttachment[];
  referenceDraft?: SessionReferenceDraft;
}

const turnQueuedHandlers = new Set<(info: QueuedTurnSubmission) => void>();

export function onTurnQueued(handler: (info: QueuedTurnSubmission) => void): () => void {
  turnQueuedHandlers.add(handler);
  return () => turnQueuedHandlers.delete(handler);
}

export interface SendTurnOptions {
  /** Explicit attachments for retry / edit-and-rerun; when omitted, composer `imageAttachments()` are used. */
  attachments?: ImageAttachment[];
  /** Explicit file attachments; when omitted, composer `fileAttachments()` are used. */
  files?: FileAttachment[];
  references?: SessionReferenceCandidate[];
  externalCommand?: ExternalCommandSubmission;
  /** Only the visible composer can send a reviewed handoff, never a retry or MiniApp action. */
  useAcpHandoff?: boolean;
  /** Explicit user-visible message text when `text` wraps additional domain prompt/context. */
  displayText?: string;
  /** Skip MiniApp `onUserMessage` interception (used when a MiniApp itself submits via `app.chat.sendMessage`). */
  bypassMiniAppHook?: boolean;
  /** A feature can reserve the turn ID before sending to correlate its host events. */
  turnId?: string;
  onResult?: (result: SubmitUserMessageResult) => void;
  onQueued?: (info: QueuedTurnSubmission) => void;
}

export interface SessionTurnSlot {
  pane: 0 | 1;
  getSessionId: () => string | null;
  getSessionKey: () => string | null;
  getDeviceId: () => string;
  getWorkspaceId: (sessionId: string, device: string) => string | undefined;
  getFallbackWorkspaceId: () => string;
  getWorkspaceRecord: () => WorkspaceRecord | null;
  captureDraft: () => ComposerDraftTarget;
  getExternalHistory: () => ExternalTranscriptHistory | null;
  getTurnsLoading: () => boolean;
  getPendingTurn: () => PendingTurnState | null;
  setPendingTurn: (
    sessionId: string,
    userText: string,
    turnId?: string,
    images?: ImageAttachment[],
    referenceDraft?: SessionReferenceDraft,
    agentType?: string,
  ) => void;
  bindPendingTurnId: (sessionId: string, turnId: string, userText?: string, images?: ImageAttachment[]) => void;
  clearPendingTurn: (sessionId?: string, key?: string, expectedTurnId?: string) => void;
  getRunningTurnId: () => string | null;
  clearRunningTurnId?: (key: string, turnId: string | null) => void;
  setTurnError: (message: string) => void;
  setSendNotice: (message: string) => void;
  clearAttachmentNotice?: () => void;
  allowMiniAppIntercept?: boolean;
  selectSession: (sessionId: string, deviceId?: string, workspaceId?: string | null) => void;
  loadTurns: (sessionId: string, options?: { silent?: boolean }) => Promise<TranscriptTurnView[] | null>;
  clearStreamedText: () => void;
  stopping: Signal<boolean>;
}

/**
 * Single unified turn-submission engine shared by every session pane (Primary
 * and Split), guaranteeing identical draft staging, steering, host-queue
 * recording, ACP handoff, and external-history continuation.
 */
export async function submitSessionTurn(
  slot: SessionTurnSlot,
  text: string,
  /** The user's explicit "Steer" / "Queue" press; omitted, the host's setting applies. */
  sendDuringTurn?: "immediate" | "queue",
  options?: SendTurnOptions,
): Promise<SubmitUserMessageResult["outcome"] | null> {
  const sessionId = slot.getSessionId();
  const origin = slot.getSessionKey();
  const device = slot.getDeviceId();
  const route = fleetActive() && device ? { target: device } : undefined;
  const target = slot.captureDraft();
  const draft = target.read();
  const usesExplicitAttachments = options?.attachments !== undefined;
  const usesExplicitFiles = options?.files !== undefined;
  const outgoingImages = options?.attachments ?? draft.images;
  const outgoingFiles = options?.files ?? (usesExplicitAttachments || options?.references !== undefined ? [] : draft.files);
  const external = options?.externalCommand;
  const fromComposer =
    draft.text === (external?.invocation ?? text) &&
    !usesExplicitAttachments &&
    !usesExplicitFiles &&
    options?.references === undefined;
  if (external && !fromComposer) return null;
  const references = options?.references ?? (fromComposer ? draft.references : []);
  const { message, displayBody } = composerMessage(text, outgoingFiles, references, external?.invocation);
  const explicitDisplayText = options?.displayText?.trim() || "";
  const effectiveDisplayText = explicitDisplayText || message.displayText;
  if (!sessionId || !origin || (!message.text && outgoingImages.length === 0)) return null;
  const row = sessionSummaryOnDevice(sessionId, device);
  const workspaceId = slot.getWorkspaceId(sessionId, device);
  const fallbackWorkspaceId = workspaceId ?? slot.getFallbackWorkspaceId();
  const history = slot.getExternalHistory();
  const source = history?.kind === "source" ? history : null;
  const awaitingHistory = !history && (
    row?.customMetadata?.externalHistoryMode === "follow" || (row?.importedSource && slot.getTurnsLoading())
  );
  if (awaitingHistory || (source && (!source.viewedTurnId || external))) {
    slot.setTurnError(tr("sessions.externalHistoryOpenBeforeSend"));
    return null;
  }
  const owner = agentTypeOf(sessionId, device);
  const handoff = options?.useAcpHandoff ? draft.acpHandoff : undefined;
  if (handoff) {
    const reason = handoffBlockReason(handoff, sessionId, device, workspaceId, owner,
      Boolean(slot.getPendingTurn() || slot.getRunningTurnId() || source || external?.execution));
    if (reason) {
      slot.setSendNotice(reason);
      return null;
    }
  }
  const agentType = handoff ? "acp:" + handoff.toClientId : owner;
  const attachments = buildAttachmentContexts(outgoingImages, {
    deviceId: device,
    workspace: slot.getWorkspaceRecord(),
  });
  if (slot.allowMiniAppIntercept && !source && !handoff && !options?.bypassMiniAppHook && !external && miniAppSendInterceptor) {
    const restoreForIntercept = stageComposerChange(target, {
      ...(fromComposer ? { text: "", references: [] } : {}),
      ...(!usesExplicitAttachments && draft.images.length ? { images: [] } : {}),
      ...(!usesExplicitFiles && draft.files.length ? { files: [] } : {}),
    });
    try {
      const handled = await miniAppSendInterceptor({
        sessionId,
        deviceId: device,
        workspaceId,
        text: message.text,
        displayText: effectiveDisplayText,
        attachments: outgoingImages,
        imageContexts: attachments,
      });
      if (handled) return "started";
    } catch (error) {
      restoreForIntercept();
      slot.setTurnError(error instanceof Error ? error.message : String(error));
      return null;
    }
    restoreForIntercept();
  }
  const running = Boolean(slot.getRunningTurnId());
  if (external?.execution && (running || slot.getPendingTurn())) {
    slot.setSendNotice(tr("chat.externalSlash.freshBusy"));
    return null;
  }
  if (external?.execution && (outgoingFiles.length || outgoingImages.length || references.length)) {
    slot.setSendNotice(tr("chat.externalSlash.freshContext"));
    return null;
  }
  const continueFromTurnId = source?.viewedTurnId;
  const finishContinuation = continueFromTurnId ? beginExternalContinuation(origin) : undefined;
  if (finishContinuation === null) return null;
  const clientTurnId = continueFromTurnId
    ? externalSubmissionId(draft, continueFromTurnId, createClientTurnId)
    : !external?.execution
      ? (options?.turnId || createClientTurnId())
      : options?.turnId;
  const pendingRefDraft = message.userMessageMetadata && references.length
    ? { text: displayBody, references }
    : undefined;
  const followup = running && !source && !references.length && clientTurnId
    ? { sessionKey: origin, turnId: clientTurnId, text: effectiveDisplayText, images: outgoingImages, createdAt: Date.now() }
    : null;
  const previewSteering = followup && (sendDuringTurn ?? midTurnSendPolicy(device || undefined)) === "immediate";
  let restoreDraft = () => {};
  // Clear the text and attachments as one revision, even if the view switches
  // panes before the runtime accepts or refuses it.
  batch(() => {
    slot.setTurnError("");
    slot.setSendNotice("");
    clearPromptSuggestion(sessionId, device);
    restoreDraft = stageComposerChange(target, {
      ...(fromComposer ? { text: "", references: [] } : {}),
      ...(!usesExplicitAttachments && draft.images.length ? { images: [] } : {}),
      ...(!usesExplicitFiles && draft.files.length ? { files: [] } : {}),
    });
    if (!usesExplicitAttachments) slot.clearAttachmentNotice?.();
    if (previewSteering) showSteeringBubble(followup);
    if (!running && !source) {
      slot.setPendingTurn(sessionId, effectiveDisplayText, clientTurnId, outgoingImages, pendingRefDraft, agentType);
    }
  });
  let outcome: SubmitUserMessageResult["outcome"] | null = null;
  await runStep(async () => {
    try {
      if (external?.execution) {
        const result = await startDialogTurn({
          sessionId,
          userInput: message.text,
          originalUserInput: effectiveDisplayText,
          agentType,
          ...(workspaceId ? { workspaceId } : {}),
          execution: external.execution,
        }, route);
        if (!result.success) throw new Error(result.message);
        outcome = "started";
        return;
      }
      let metadata = await boardTurnMetadata()?.(slot.pane, origin, message.userMessageMetadata) ?? message.userMessageMetadata;
      if (handoff) metadata = await handoffMetadata(handoff, effectiveDisplayText, target, metadata);
      const result = await submitUserMessage({
        sessionId,
        ...((workspaceId || (source && fallbackWorkspaceId)) ? { workspaceId: workspaceId ?? fallbackWorkspaceId } : {}),
        ...(continueFromTurnId ? { continueFromTurnId } : {}),
        text: message.text,
        ...(clientTurnId ? { turnId: clientTurnId } : {}),
        ...(explicitDisplayText || external || metadata ? { displayText: effectiveDisplayText } : {}),
        ...(metadata ? { userMessageMetadata: metadata } : {}),
        agentType,
        ...(attachments.length ? { attachments } : {}),
        // The host materializes session transcripts at the start of a turn.
        ...(references.length ? { sendDuringTurn: "queue" } : sendDuringTurn ? { sendDuringTurn } : {}),
      }, route);
      options?.onResult?.(result);
      if (handoff && result.outcome === "started") {
        clearAcceptedHandoff(target, handoff);
        if (target.connection === backendConnection() && agentTypeOf(sessionId, device) === owner
          && (!runningTurns()[origin] || runningTurns()[origin] === result.turnId)) {
          bindAcpTurnAgent(sessionId, device, agentType);
        }
      }
      if (source) {
        if (!result.forkedSessionId) throw new Error(tr("sessions.externalHistoryUpdateHost"));
        if (result.outcome === "failed") restoreDraft();
        else outcome = result.outcome;
        if (target.isVisible()) {
          const forkedKey = `${device}/${result.forkedSessionId}`;
          if (result.outcome === "started" && result.turnId) {
            runningTurns.update(current => ({ ...current, [forkedKey]: result.turnId }));
          }
          slot.selectSession(result.forkedSessionId, device, workspaceId ?? fallbackWorkspaceId);
          if (result.outcome === "started" && result.turnId) {
            slot.setPendingTurn(result.forkedSessionId, effectiveDisplayText, result.turnId, outgoingImages, pendingRefDraft);
          }
          void refreshSessionsSilently();
          if (result.outcome === "failed") {
            transferComposerDraft(target, slot.captureDraft(), draft);
            slot.setTurnError(result.error || tr("sessions.externalHistorySendFailed"));
          }
        }
        return;
      }
      outcome = result.outcome;
      if (followup && applySteeringReceipt(followup, result, Boolean(previewSteering), runningTurns()[origin])) return;
      if (result.outcome === "failed") throw new Error(result.error || tr("genui.sendFailed"));
      if (result.outcome === "queued" && result.turnId) {
        const queuedInfo: QueuedTurnSubmission = {
          sessionId,
          deviceId: device,
          turnId: result.turnId,
          content: effectiveDisplayText,
          attachmentCount: attachments.length,
          attachments: outgoingImages,
          ...(pendingRefDraft ? { referenceDraft: pendingRefDraft } : {}),
        };
        if (options?.onQueued) options.onQueued(queuedInfo);
        else for (const handler of turnQueuedHandlers) handler(queuedInfo);
      }
      if (!target.isVisible()) return;
      if (result.outcome === "started") {
        slot.bindPendingTurnId(sessionId, result.turnId, effectiveDisplayText, outgoingImages);
      } else {
        // Steered into the running turn or waiting in the host queue: only drop
        // the optimistic pending bubble if it is still OUR pre-minted turn and
        // has not already been promoted to running by `dialog-turn-started`.
        if (!running && slot.getRunningTurnId() !== result.turnId) {
          slot.clearPendingTurn(sessionId, origin, clientTurnId);
        }
        if (result.outcome === "queued" && references.length && slot.getSessionKey() === origin) {
          slot.setSendNotice(tr("sessions.sessionReferenceQueues"));
        }
        if (result.outcome === "steered" && !result.queueItemId) void slot.loadTurns(sessionId, { silent: true });
      }
    } catch (error) {
      if (followup) dismissSteeringBubble(origin, followup.turnId);
      if (!running) slot.clearPendingTurn(sessionId, origin, clientTurnId);
      restoreDraft();
      if (target.isVisible()) {
        slot.setTurnError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      finishContinuation?.();
    }
  });
  return outcome;
}

/**
 * Stops the turn the host reported as running (`stop_dialog_turn` interrupts
 * when it can and cancels otherwise, so every client and pane stops identically).
 */
export const stoppingPrimaryTurn = signal<boolean>(false);

function isNoRunningTurnError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /no running turn to stop/i.test(message);
}

export async function stopSessionTurn(slot: SessionTurnSlot): Promise<void> {
  if (slot.stopping()) return;
  const sessionId = slot.getSessionId();
  if (!sessionId) return;
  const key = slot.getSessionKey() ?? sessionKey(sessionId, slot.getDeviceId());
  const device = slot.getDeviceId();
  const fleetRunning = fleetActive() && fleetSessionRow(device, sessionId)?.status === "running";
  const turnId = slot.getRunningTurnId() ?? runningTurns()[key] ?? null;
  if (!turnId && !fleetRunning) return;

  slot.stopping.set(true);
  try {
    await runStep(async () => {
      try {
        await stopDialogTurn(sessionId, turnId ?? undefined, fleetActive() && device ? { target: device } : undefined);
      } catch (error) {
        if (!isNoRunningTurnError(error)) throw error;
      }
      if (turnId && runningTurns()[key] && runningTurns()[key] !== turnId) return;
      slot.clearRunningTurnId?.(key, turnId);
      clearQuestionsForSession(sessionId, device);
      clearPermissionsForSession(sessionId, device);
      runningTurns.update(current => {
        if (turnId && current[key] !== turnId) return current;
        if (!(key in current)) return current;
        const next = { ...current };
        delete next[key];
        return next;
      });
      void refreshSessionsSilently();
      if (slot.getSessionKey() !== key) return;
      void slot.loadTurns(sessionId, { silent: true }).then(loaded => {
        if (!loaded || slot.getSessionKey() !== key || (slot.getRunningTurnId() && (!turnId || slot.getRunningTurnId() !== turnId))) {
          return;
        }
        const pending = slot.getPendingTurn();
        if (pending?.turnId && turnId && pending.turnId !== turnId &&
          (!pending.sessionKey ? pending.sessionId === sessionId : pending.sessionKey === key)) {
          return;
        }
        slot.clearStreamedText();
        slot.clearPendingTurn(sessionId, key, turnId ?? undefined);
      });
    });
  } finally {
    slot.stopping.set(false);
  }
}

const primaryTurnSlot: SessionTurnSlot = {
  pane: 0,
  getSessionId: activeSessionId,
  getSessionKey: activeSessionKey,
  getDeviceId: activeSessionDevice,
  getWorkspaceId: (sessionId, device) => {
    const row = sessionSummaryOnDevice(sessionId, device);
    return row
      ? row.workspaceId || activeWorkspaceId() || undefined
      : fleetActive()
        ? fleetSessionRow(device, sessionId)?.workspaceId
        : undefined;
  },
  getFallbackWorkspaceId: () => activeWorkspaceId() ?? "",
  getWorkspaceRecord: activeWorkspace,
  captureDraft: () => primaryComposerDraft.capture(),
  getExternalHistory: () => primaryExternalHistory.history(),
  getTurnsLoading: turnsLoading,
  getPendingTurn: pendingTurnState,
  setPendingTurn,
  bindPendingTurnId,
  clearPendingTurn,
  getRunningTurnId: runningTurnId,
  clearRunningTurnId: (key, turnId) => {
    if (activeSessionKey() === key && (!turnId || runningTurnId() === turnId)) {
      runningTurnId.set(null);
    }
  },
  setTurnError: message => turnError.set(message),
  setSendNotice: message => sendNotice.set(message),
  clearAttachmentNotice: () => attachmentNotice.set(""),
  allowMiniAppIntercept: true,
  selectSession: (sessionId, deviceId, workspaceId) => selectSession(sessionId, deviceId, workspaceId ?? undefined),
  loadTurns: (sessionId, options) => loadTurns(sessionId, options),
  clearStreamedText,
  stopping: stoppingPrimaryTurn,
};

export async function sendTurn(
  text: string,
  /** The user's explicit "Steer" / "Queue" press; omitted, the host's setting applies. */
  sendDuringTurn?: "immediate" | "queue",
  options?: SendTurnOptions,
): Promise<SubmitUserMessageResult["outcome"] | null> {
  return submitSessionTurn(primaryTurnSlot, text, sendDuringTurn, options);
}

export async function stopRunningTurn(): Promise<void> {
  return stopSessionTurn(primaryTurnSlot);
}

/** The agent a new session starts as when nothing else was chosen here. */
export const DEFAULT_AGENT_TYPE = "Standard";

/** The agent a session created from this surface starts as. */
export const chosenAgentType = signal<string>(DEFAULT_AGENT_TYPE);

/** Acknowledged by the host. A draft selection never changes this binding. */
export function bindAcpTurnAgent(sessionId: string, deviceId: string, agentType: string): void {
  if (!sessionId || !isAcpAgentType(agentType)) return;
  const key = sessionKey(sessionId, deviceId);
  if (untracked(sessionAgentTypes)[key] === agentType) return;
  const changed = untracked(() => agentTypeOf(sessionId, deviceId)) !== agentType;
  batch(() => {
    sessionAgentTypes.update(current => ({ ...current, [key]: agentType }));
    if (changed && untracked(contextUsage)[key]) {
      contextUsage.update(current => {
        const next = { ...current };
        delete next[key];
        return next;
      });
    }
  });
}

/** Shared by both panes. Older pages never enter this tail-only fence. */
export function beginTranscriptMetadataRead(key: string): (view: SessionTranscriptView) => boolean {
  const usage = untracked(contextUsage)[key];
  const bound = untracked(sessionAgentTypes)[key];
  const running = untracked(runningTurns)[key];
  return view => {
    if (view.sessionId !== sessionIdOfKey(key)) return false;
    const current = untracked(sessionAgentTypes)[key];
    const freshUsage = usage === untracked(contextUsage)[key];
    if (isAcpAgentType(current) || isAcpAgentType(view.agentType)) {
      if (current !== bound || running !== untracked(runningTurns)[key]) return false;
      if (view.agentType) bindAcpTurnAgent(view.sessionId, deviceIdOfKey(key), view.agentType);
    }
    if (freshUsage) restoreContextUsage(key, view.contextUsage, untracked(contextUsage)[key]);
    return true;
  };
}

/**
 * The agent a session runs as: what this surface bound, else the agent the host
 * recorded for it, else the one the composer is on. Reading the host's own record
 * is what keeps a session created on the desktop on the agent it ran as there.
 */
export function agentTypeOf(sessionId: string | null, deviceId?: string): string {
  if (!sessionId) return chosenAgentType();
  const device = deviceId ?? deviceOfSession(sessionId);
  const bound = sessionAgentTypes()[sessionKey(sessionId, device)];
  if (bound) return bound;
  const fleetRow = fleetSessionRow(device, sessionId);
  if (deviceId && fleetRow?.agentType?.trim()) return fleetRow.agentType.trim();
  const stored = sessionSummaryOnDevice(sessionId, device)?.agentType;
  if (stored && stored.trim()) return stored.trim();
  if (fleetRow?.agentType && fleetRow.agentType.trim()) return fleetRow.agentType.trim();
  if (sessionId !== activeSessionId()) return DEFAULT_AGENT_TYPE;
  return chosenAgentType();
}

/**
 * Whether a session already ran a turn, from the only proof the host gives: its
 * message count. A row without one counts as started, the same caution the desktop
 * applies to a metadata-only projection — an empty session is never assumed.
 */
export function sessionStarted(sessionId: string | null): boolean {
  if (!sessionId) return false;
  const row = sessionRowsById().get(sessionId);
  if (!row) return true;
  return row.messageCount === undefined || row.messageCount > 0;
}

interface SessionCreatedInfo extends WorkspaceKey {
  sessionId: string;
  modelId?: string;
}

const sessionCreatedHandlers = new Set<(info: SessionCreatedInfo) => void>();

export function onSessionCreated(handler: (info: SessionCreatedInfo) => void): () => void {
  sessionCreatedHandlers.add(handler);
  return () => sessionCreatedHandlers.delete(handler);
}

export function notifySessionCreated(info: SessionCreatedInfo): void {
  for (const handler of sessionCreatedHandlers) {
    handler(info);
  }
}

export async function createSessionInWorkspace(
  name: string,
  agentType: string = chosenAgentType(),
  reuseBlank?: BlankSessionPreference,
): Promise<string | null> {
  const workspaceId = activeWorkspaceId();
  if (!workspaceId) return null;
  const workspace = activeWorkspaceKey();
  const originalSession = activeSessionKey();
  const device = fleetActive() ? deviceContext() : "";
  let selected: string | null = null;
  await runStep(async () => {
    const created = await createSession({
      sessionName: name,
      ...(reuseBlank ? { reuseBlank } : {}),
      agentType,
      workspaceId,
      ...(activeWorkspaceRoot() ? { workspacePath: activeWorkspaceRoot() } : {}),
    }, { target: device });
    // The row the catalogue returns carries the binding too, but the composer has
    // to agree with the answer that created the session before that read lands.
    if (created?.sessionId && !created.reused) {
      const bound = created.agentType || agentType;
      sessionAgentTypes.update(current => ({ ...current, [sessionKey(created.sessionId, device)]: bound }));
      if (
        created.agentType &&
        activeWorkspaceKey() === workspace && activeSessionKey() === originalSession &&
        created.agentType.trim().toLowerCase() !== agentType.trim().toLowerCase()
      ) {
        chosenAgentType.set(created.agentType.trim());
      }
      const createdModel = (created.modelId ?? created.modelName ?? "").trim() || undefined;
      notifySessionCreated({ sessionId: created.sessionId, deviceId: device, workspaceId, modelId: createdModel });
    }
    refreshCreatedSessionRow(workspaceId, device, created?.sessionId);
    if (created?.sessionId) {
      if (activeWorkspaceKey() !== workspace || activeSessionKey() !== originalSession) return;
      selected = created.sessionId;
      if (created.reused) {
        selectSession(created.sessionId, device, workspaceId);
        return;
      }
      const existing = sessionRowsById().get(created.sessionId);
      if (!existing) {
        upsertSessionFromEvent({
          sessionId: created.sessionId,
          sessionName: created.sessionName || name,
          agentType: created.agentType || agentType,
          workspaceId,
          ...(device ? { deviceId: device } : {}),
          status: "active",
          persistedStatus: "active",
          createdAt: Date.now(),
          lastActiveAt: Date.now(),
          lastUpdated: Date.now(),
          messageCount: 0,
        });
      } else if (existing.messageCount === undefined) {
        sessions.update(current =>
          current.map(item => (item.sessionId === created.sessionId ? { ...item, messageCount: 0 } : item)),
        );
      }
      selectSession(created.sessionId, device, workspaceId, { freshlyCreated: true });
    }
  });
  return selected;
}

/** Keep the shared error notice, and let menus distinguish a confirmed write from a failure. */
async function runSessionMutation(mutate: () => Promise<void>): Promise<boolean> {
  let succeeded = false;
  await runStep(async () => {
    await mutate();
    succeeded = true;
  });
  return succeeded;
}

export async function renameSession(sessionId: string, name: string): Promise<boolean> {
  const workspaceId = activeWorkspaceId();
  const workspace = activeWorkspaceKey();
  if (!workspaceId) return false;
  return runSessionMutation(async () => {
    const row = sessions().find(item => item.sessionId === sessionId);
    await saveSessionName(
      sessionMetadataForSave(row as (SessionSummary & Record<string, unknown>) | undefined, {
        sessionId,
        sessionName: name,
        agentType: agentTypeOf(sessionId, workspace?.deviceId),
      }),
      workspaceId,
      { target: workspace?.deviceId },
    );
    if (activeWorkspaceKey() === workspace) {
      catalogueGeneration++;
      patchSessionTitle(sessionId, name, workspace?.deviceId, workspaceId);
    }
    if (fleetActive()) {
      void refreshFleetNavigator();
    }
  });
}

/** Apply an owner-confirmed archive or restore to any pane showing that session. */
export function applySessionArchive(sessionId: string, workspace: WorkspaceKey, archived: boolean): void {
  const device = fleetActive() ? workspace.deviceId : "";
  const current = activeWorkspaceKey();
  if (current?.workspaceId === workspace.workspaceId && current.deviceId === device) {
    catalogueGeneration++;
    // An archived session keeps its row so the archived list can restore it.
    const nextStatus = archived ? "archived" : "active";
    sessions.update(rows => rows.map(item => item.sessionId === sessionId
      ? { ...item, status: nextStatus, persistedStatus: nextStatus } : item));
  }
  if (!archived) return;
  if (activeSessionKey() === sessionKey(sessionId, device)) {
    setActiveSession(null);
    primaryTranscriptWindow.reset();
  }
  secondaryPaneBridge?.clearIfMatches({ sessionId, deviceId: device });
  removeSessionTab(sessionId, device);
}

export async function archiveSessionRow(sessionId: string, archived: boolean): Promise<boolean> {
  const workspace = activeWorkspaceKey();
  if (!workspace) return false;
  return runSessionMutation(async () => {
    const mutate = archived ? archiveSession : unarchiveSession;
    await mutate(sessionId, workspace.workspaceId, { target: workspace.deviceId });
    applySessionArchive(sessionId, workspace, archived);
  });
}

export async function deleteSessionRow(sessionId: string): Promise<boolean> {
  const workspaceId = activeWorkspaceId();
  if (!workspaceId) return false;
  const device = activeWorkspaceKey()?.deviceId ?? "";
  const key = sessionKey(sessionId, device);
  const connection = backendConnection();
  const followsSource = (activeSessionKey() === key && primaryExternalHistory.history()?.kind === "source") ||
    sessionSummaryOnDevice(sessionId, device)?.customMetadata?.externalHistoryMode === "follow";
  return runSessionMutation(async () => {
    await deletePersistedSession(sessionId, workspaceId, { target: device });
    if (followsSource) notifyExternalSessionPreferencesChanged(device);
    forgetComposerDraft(key, connection);
    clearQuestionsForSession(sessionId, device);
    clearPermissionsForSession(sessionId, device);
    clearPromptSuggestion(sessionId, device);
    clearPendingTurn(sessionId, key);
    removeSessionFromEvent(sessionId, device);
  });
}

function lineageSessionIdOf(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const id = (result as { sessionId?: unknown }).sessionId;
  return typeof id === "string" ? id : "";
}

function persistedTurnIdOf(turn: TranscriptTurnView | undefined): string {
  return turn?.turnId ?? "";
}

/**
 * Forks from the named turn (or the pane's last loaded turn) on its owning device.
 */
export async function forkActiveSession(atTurnId?: string, pane: 0 | 1 = 0): Promise<void> {
  const secondary = pane === 1;
  const readKey = secondary ? secondarySessionKey : activeSessionKey;
  const readWorkspace = secondary ? secondaryWorkspaceId : activeWorkspaceId;
  const workspaceId = readWorkspace();
  const source = readKey();
  if (!workspaceId || !source || isSubagentSession(source)) return;
  const sessionId = sessionIdOfKey(source);
  const device = deviceIdOfKey(source);
  const turns = secondary ? secondaryPaneBridge?.getTurns() ?? [] : sessionTurns();
  const turnId = atTurnId || persistedTurnIdOf(turns[turns.length - 1]);
  if (!turnId) {
    lastError.set(tr("sessions.forkNoTurn"));
    return;
  }
  await runStep(async () => {
    const forked = await forkSession(sessionId, turnId, workspaceId, { target: device });
    const forkedId = lineageSessionIdOf(forked);
    refreshCreatedSessionRow(workspaceId, device, forkedId);
    if (forkedId && readWorkspace() === workspaceId && readKey() === source) {
      if (secondary) secondaryPaneBridge?.selectSession(forkedId, device, workspaceId);
      else selectSession(forkedId, device, workspaceId);
    }
  });
}

/** Copies one session and its transcript on its owning device, then opens the copy in the caller's pane. */
export async function copySessionForPane(
  target: { sessionId: string; deviceId: string; workspaceId: string },
  options: { isStillViewing: () => boolean; onOpenCopy: (copiedId: string, deviceId: string, workspaceId: string) => void },
): Promise<void> {
  const { sessionId, deviceId, workspaceId } = target;
  if (!workspaceId || !sessionId) return;
  const route = fleetActive() && deviceId ? { target: deviceId } : undefined;
  await runStep(async () => {
    const copied = await copySession(sessionId, workspaceId, route);
    const copiedId = lineageSessionIdOf(copied);
    refreshCreatedSessionRow(workspaceId, deviceId, copiedId);
    if (copiedId && options.isStillViewing()) {
      options.onOpenCopy(copiedId, deviceId, workspaceId);
    }
  });
}

/** Copies the active session and its transcript, then selects the copy. */
export async function copyActiveSession(): Promise<void> {
  const workspaceId = activeWorkspaceId();
  const sessionId = activeSessionId();
  if (!workspaceId || !sessionId) return;
  const device = fleetActive() ? (activeSessionDevice() || deviceContext()) : "";
  const workspace = activeWorkspaceKey();
  const source = activeSessionKey();
  await copySessionForPane(
    { sessionId, deviceId: device, workspaceId },
    {
      isStillViewing: () => activeWorkspaceKey() === workspace && activeSessionKey() === source,
      onOpenCopy: (copiedId, dev, wsId) => selectSession(copiedId, dev, wsId),
    },
  );
}

/**
 * Switches to Sessions, ensures an active thread matching the requested agent,
 * populates the composer, and sends the turn when prompt text is non-empty.
 */
export async function startQuickPromptInSession(
  prompt: string,
  agentType?: string,
): Promise<void> {
  navigateScene("sessions");
  const requestedAgent = agentType?.trim() || undefined;
  if (requestedAgent) chosenAgentType.set(requestedAgent);

  const currentId = activeSessionId();
  const originalSession = activeSessionKey();
  const workspace = activeWorkspaceKey();
  const currentAgent = agentTypeOf(currentId);
  const agentDiffers = Boolean(
    requestedAgent && currentAgent.trim().toLowerCase() !== requestedAgent.toLowerCase(),
  );

  if (!currentId || (agentDiffers && sessionStarted(currentId))) {
    const created = await createSessionInWorkspace("New thread", requestedAgent ?? chosenAgentType());
    if (!created || created !== activeSessionId() || workspace !== activeWorkspaceKey()) return;
  } else if (agentDiffers && requestedAgent) {
    const workspaceId = activeWorkspaceId();
    const workspacePath = activeWorkspaceRoot();
    try {
      await updateSessionMode({
        sessionId: currentId,
        modeId: requestedAgent,
        ...(workspaceId ? { workspaceId } : {}),
        ...(workspacePath ? { workspacePath } : {}),
        includeInternal: false,
      }, { target: workspace?.deviceId });
      if (workspace !== activeWorkspaceKey() || originalSession !== activeSessionKey()) return;
      sessionAgentTypes.update(current => ({ ...current, [sessionKey(currentId)]: requestedAgent }));
      sessions.update(current =>
        current.map(row => (row.sessionId === currentId ? { ...row, agentType: requestedAgent } : row)),
      );
    } catch {
      if (workspace !== activeWorkspaceKey() || originalSession !== activeSessionKey()) return;
      const created = await createSessionInWorkspace("New thread", requestedAgent);
      if (!created || created !== activeSessionId() || workspace !== activeWorkspaceKey()) return;
    }
  }

  composerText.set(prompt);
  if (prompt.trim()) {
    await sendTurn(prompt);
  }
}

// ── Fleet lists ──────────────────────────────────────────────────────────────
//
// On a fleet connection the workspace and session lists of the device context
// are the fleet index's rows, in the backend's order; nothing is merged here.

function workspaceRecordOf(row: FleetWorkspace): WorkspaceRecord {
  return {
    id: row.workspaceId,
    deviceId: row.deviceId,
    name: row.name,
    rootPath: row.rootPath,
    workspaceKind: row.kind === "remote_ssh" ? "remote" : row.kind,
    directoryUnavailable: row.directoryUnavailable,
    ...(row.sshHost ? { sshHost: row.sshHost } : {}),
    ...(row.connectionId ? { connectionId: row.connectionId } : {}),
    ...(row.connectionName ? { connectionName: row.connectionName } : {}),
    ...(row.iconGlyph ? { iconGlyph: row.iconGlyph } : {}),
  };
}

function sessionSummaryOf(row: FleetSession): SessionSummary {
  return {
    sessionId: row.sessionId,
    sessionName: row.title,
    lastActiveAt: row.lastActivityMs,
    workspaceId: row.workspaceId,
    agentType: row.agentType,
    unread: row.unread,
    failed: Boolean(row.failed || row.status === "error"),
    deviceId: row.deviceId,
    ...(row.importedSource ? { importedSource: row.importedSource } : {}),
  };
}

/** The navigator view the lists were last filled from (`undefined` before the first fill). */
let appliedFleetNavigator: FleetNavigator | null | undefined;

/**
 * Puts the device context's index rows into the workspace and session lists.
 * A list whose rows did not change is not set again.
 */
function applyFleetWorkspaceRows(): void {
  if (!fleetActive()) return;
  appliedFleetNavigator = untracked(() => fleetNavigator());
  const device = fleetDeviceById(deviceContext());
  const currentWorkspaces = workspaces();
  const nextWorkspaces = reuseRows(currentWorkspaces, (device?.workspaces ?? []).map(workspaceRecordOf), row => row.id);
  if (nextWorkspaces !== currentWorkspaces) workspaces.set(nextWorkspaces);
  if (recentWorkspaces().length > 0) recentWorkspaces.set([]);
  workspaceNavigatorOutdated.set(false);
  const key = activeWorkspaceKey();
  const row = key ? fleetWorkspaceByKey(key) : null;
  if (!row || row.directoryUnavailable) {
    reconcileVisibleFleetReadState();
    return;
  }
  const rows = row.sessions.map(sessionSummaryOf);
  const known = new Set(rows.map(item => item.sessionId));
  const current = sessions();
  // Rows read from the owner beyond the index's newest stay below them.
  const extra = current.filter(item => !known.has(item.sessionId) && item.workspaceId === row.workspaceId);
  const next = reuseRows(current, [...rows, ...extra], item => item.sessionId);
  if (next !== current) sessions.set(next);
  reconcileSessionReadState(rows);
  reconcileVisibleFleetReadState();
  sessionTotal.set(row.sessionTotal);
  sessionHasMore.set(row.hasMore || sessionCursor() !== null);
}

let followingFleetRows = false;

function preferredFleetWorkspace(deviceId: string): FleetWorkspace | undefined {
  const available = fleetDeviceById(deviceId)?.workspaces.filter(row => !row.directoryUnavailable);
  return available?.find(row => row.isHostCurrent) ?? available?.[0];
}

function reconcileStaleFleetDevice(view: FleetNavigator | null): boolean {
  if (!view || view.devices.length === 0) return false;
  const picked = selectedDevice();
  if (picked && !fleetDeviceById(picked)) {
    selectedDevice.set(null);
  }
  const key = activeWorkspaceKey();
  if (!key || fleetDeviceById(key.deviceId)) return false;
  const entry = entryDeviceId();
  const targetDevice = (entry && fleetDeviceById(entry) ? entry : null) ?? view.devices[0]?.deviceId ?? "";
  if (targetDevice) {
    const matching = fleetWorkspaceByKey({ deviceId: targetDevice, workspaceId: key.workspaceId });
    if (matching && !matching.directoryUnavailable) {
      selectWorkspace(matching.workspaceId, { deviceId: targetDevice });
      return true;
    }
    const next = preferredFleetWorkspace(targetDevice);
    if (next) {
      selectWorkspace(next.workspaceId, { deviceId: targetDevice });
      return true;
    }
  }
  clearWorkspaceSelection();
  applyFleetWorkspaceRows();
  return true;
}

function followFleetRows(): void {
  if (followingFleetRows) return;
  followingFleetRows = true;
  effect(() => {
    const view = fleetNavigator();
    // A caller that awaited the read already filled the lists from this view.
    untracked(() => {
      if (!fleetActive()) return;
      if (!view) {
        appliedFleetNavigator = null;
        return;
      }
      if (view === appliedFleetNavigator) return;
      const previous = workspaces();
      const hadOnlyUnavailableWorkspaces = previous.length > 0 && previous.every(row => row.directoryUnavailable);
      if (reconcileStaleFleetDevice(view)) {
        clearUnavailableSecondaryWorkspace();
        return;
      }
      applyFleetWorkspaceRows();
      clearUnavailableSecondaryWorkspace();
      const key = activeWorkspaceKey();
      const selectionInvalidated = key && workspaceDirectoryUnavailable(key.workspaceId, key.deviceId);
      // The initial workspace selection belongs to `loadFleetWorkspaces`.
      if (!selectionInvalidated && (key || !hadOnlyUnavailableWorkspaces)) return;
      const deviceId = key?.deviceId ?? deviceContext();
      const next = preferredFleetWorkspace(deviceId);
      if (next) selectWorkspace(next.workspaceId, { deviceId });
      else if (key) clearWorkspaceSelection();
    });
  });
}

// Register at module scope so `fleetActive()` transitions never dispose this
// follower as a child of the activation effect below.
followFleetRows();

/**
 * The fleet path of `loadWorkspaces`: reads the index, keeps the selection while
 * its device still lists it, else selects the device context's current
 * workspace (the host's own `isHostCurrent`), else its first one.
 */
async function loadFleetWorkspaces(options?: { join?: boolean }): Promise<void> {
  followFleetRows();
  if (!activeSessionId()) void prefetchLastSessionTranscript();
  await runStep(async () => {
    try {
      await refreshFleetNavigator(options?.join ? { join: true } : undefined);
      if (reconcileStaleFleetDevice(fleetNavigator())) return;
      applyFleetWorkspaceRows();
      const key = activeWorkspaceKey();
      const selected = key ? fleetWorkspaceByKey(key) : null;
      if (selected && !selected.directoryUnavailable) return;
      const deviceId = deviceContext();
      const next = preferredFleetWorkspace(deviceId);
      if (next) selectWorkspace(next.workspaceId, { deviceId });
      else if (key) clearWorkspaceSelection();
    } finally {
      workspacesLoaded.set(true);
      if (!activeSessionId()) markInitialHydrationReady();
    }
  });
}

/**
 * Moves the device context to `deviceId` (fleet only): its current workspace is
 * selected, and every device-scoped store reloads through `onWorkspaceChanged`.
 * Nothing is reset; the other devices' sessions, turns and drafts stay keyed by
 * their device.
 */
export async function selectDeviceContext(deviceId: string): Promise<void> {
  if (!fleetActive() || !deviceId) return;
  selectedDevice.set(deviceId);
  if (activeWorkspaceKey()?.deviceId === deviceId) return;
  const next = preferredFleetWorkspace(deviceId);
  if (next) {
    selectWorkspace(next.workspaceId, { deviceId });
  } else {
    clearWorkspaceSelection();
    applyFleetWorkspaceRows();
  }
}

// The fleet answer arrives with the handshake (or the native ready info), so the
// first workspace read may have run before it: when the connection turns out to
// be a fleet entry (or a client moves to one), the lists are read from the index.
let fleetModeSeen = false;
effect(() => {
  const active = fleetActive();
  untracked(() => {
    if (active === fleetModeSeen) return;
    fleetModeSeen = active;
    if (!active) return;
    startFleetStore();
    void loadFleetWorkspaces({ join: true });
  });
});

// The entry streams another device's events only while someone follows it
// (`fleet_subscribe`): the device context in full (terminals, files, git, its
// sessions), and the open sessions of any other device. A new entry (failover)
// starts with no follows, so the set is sent again.
let lastFollow = "";
effect(() => {
  if (!fleetActive()) {
    lastFollow = "";
    return;
  }
  const entry = entryDeviceId() ?? "";
  const context = deviceContext();
  const follow: Record<string, { all?: boolean; sessions?: string[] }> = {};
  if (context) follow[context] = { all: true };
  for (const key of visibleSessionKeys()) {
    const device = deviceIdOfKey(key);
    if (!device || follow[device]?.all) continue;
    (follow[device] ??= { sessions: [] }).sessions!.push(sessionIdOfKey(key));
  }
  // The account's cloud node (OpenBitFun) streams its turns and job cards
  // (`superagent://…`) to this client only while followed; they are small.
  // wave23-E: not while the Super Agent UI is gated off (`productGates.ts`); nothing would draw them.
  const cloud = superAgentUi() ? fleetNavigator()?.devices.find(device => device.hostKind === "cloud")?.deviceId : undefined;
  if (cloud && !follow[cloud]) follow[cloud] = { all: true };
  const signature = `${entry}|${JSON.stringify(follow)}`;
  if (signature === lastFollow) return;
  lastFollow = signature;
  untracked(() => {
    void invokeCommand("fleet_subscribe", { follow }).catch(error =>
      console.warn(`Fleet follow update failed: ${error instanceof Error ? error.message : String(error)}`),
    );
  });
});

let localeSyncSubscribed = false;

/**
 * Boots the active UI locale from URL `?lang=`, local `Storage`
 * (`openbitfun.nsh.locale.v1`), or host `app.language`, and subscribes once to
 * `account://settings-applied` so cloud-synced language updates apply live.
 */
export async function initAppLocale(): Promise<AppLocale> {
  if (!localeSyncSubscribed) {
    localeSyncSubscribed = true;
    onAccountSettingsApplied(keys => {
      if (keys.length === 0 || keys.includes("app") || keys.includes("app.language")) {
        void loadAppLocale({ forceHost: true });
      }
    });
  }
  return loadAppLocale();
}

export { currentLocale, loadAppLocale, setAppLocale, syncLocaleFromHost, type AppLocale };

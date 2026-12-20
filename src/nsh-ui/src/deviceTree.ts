// The account's runtime devices → their workspaces → their sessions, as the
// sidebar (and, on a phone, the session list) draws them. Display only: rows,
// their order (each device's assistant workspace first, then active / most
// recently used workspaces; active sessions first, then newest inside each
// workspace), states and the action gates come from the backend — the fleet
// navigator on a fleet entry, the host's own catalogue without the fleet layer.
// The only local state is the extra session pages a workspace was asked to show
// ("Show more").

import { batch, computed, signal, type Signal } from "nsh";
import { getSessionModeCatalog, listSessions, type SessionPage, type SessionSummary } from "./api";
import { backendConnection, fleetActive } from "./bridge";
import { sessionsWithUnsavedBoards } from "./sessionWhiteboard";
import { sessionsWithDrafts } from "./composerDraftStore";
import { localDeviceId } from "./devicePrefsStore";
import { fleetDevices, reconcileLiveSessionTitle } from "./fleetStore";
import type { FleetDevice, FleetRouteKind } from "./fleetTypes";
import { tr } from "./i18n";
import { resolveDefaultAgentMode } from "./agentModeStore";
import { reuseRows, sameRecord } from "./rowReuse";
import { isSessionAcknowledged, statusOfSession } from "./sessionStatusStore";
import { createSecondarySession, secondaryPendingTurnState, selectSecondarySession } from "./splitSessionStore";
import { remoteWorkspaceAliasOf } from "./sshRemoteStore";
import {
  activeSessionDevice,
  activeSessionId,
  activeSessionKey,
  activeScene,
  activeWorkspaceId,
  activeWorkspaceKey,
  collapsedWorkspaces,
  createSessionInWorkspace,
  deviceContext,
  focusPane,
  pendingTurnState,
  focusedPane,
  isSessionArchived,
  navigateScene,
  onSessionCreated,
  onSessionTitlePatched,
  rememberWorkspaceSessionSummaries,
  secondarySessionDevice,
  secondarySessionId,
  secondarySessionKey,
  runStep,
  selectSession,
  selectWorkspace,
  sessionLastActivityMs,
  sessions,
  splitPaneOpen,
  workspaceDirectoryUnavailable,
  workspaces,
} from "./state";
import { deviceException, localSessionMarkState, rollupMarkState, sessionMarkState, type MarkState } from "./ui/fleet";
import type { SessionActionTarget } from "./ui/sessionActions";
import type { WorkspaceActionTarget } from "./ui/workspaceActions";

/** A session row of the device tree. */
export interface DeviceTreeSession {
  sessionId: string;
  agentType?: string;
  source?: string;
  followsSource?: boolean;
  title: string;
  mark: MarkState;
  ageMs?: number;
  importedSource?: string;
}

/** A workspace of the device tree, with the sessions it lists. */
export interface DeviceTreeWorkspace {
  workspaceId: string;
  deviceId?: string;
  name: string;
  rootPath: string;
  kind?: string;
  sshHost?: string;
  connectionId?: string;
  connectionName?: string;
  iconGlyph?: string;
  assistantAvatar?: string;
  directoryUnavailable?: boolean;
  sessions: DeviceTreeSession[];
  /** Sessions the workspace holds in all; more than `sessions` when the rest is a page away. */
  total: number;
}

export interface DeviceTreeNode {
  deviceId: string;
  name: string;
  kind: string;
  isClient: boolean;
  state: string;
  asOfMs?: number;
  version?: string;
  peerUpdate?: FleetDevice["peerUpdate"];
  // TEMPORARY (dev diagnostics): Link route kind & latency for the sidebar header tag; remove/comment out before release.
  routeKind?: FleetRouteKind;
  routeLatencyMs?: number;
  rollup: MarkState | null;
  expandedHint: boolean;
  workspaces: DeviceTreeWorkspace[];
}

const NON_RUNTIME_HOST_KINDS = new Set(["cloud", "mobile", "phone", "browser", "web"]);

/** Runtime devices (this desktop included); the cloud node and frontend-only phones and browsers are not. */
export function isRuntimeFleetDevice(device: FleetDevice): boolean {
  return !NON_RUNTIME_HOST_KINDS.has(device.hostKind.toLowerCase());
}

/**
 * Devices listed in the session tree (sidebar and phone Sessions tab): runtime
 * devices that are not offline/unreachable/stale, plus this client device.
 * Offline devices remain in `fleetDevices()` for Settings › Account › Devices
 * and open-session offline notices.
 */
export function isSidebarFleetDevice(device: FleetDevice): boolean {
  return isRuntimeFleetDevice(device) && (
    device.isClientDevice || device.peerUpdate?.phase === "restarting" || deviceException(device.state) !== "offline"
  );
}

/**
 * Displayable remote SSH alias (or host fallback) for a workspace: the
 * connection alias over the raw `sshHost`, nothing for assistant or local ones.
 */
export function remoteWorkspaceHost(workspace: {
  deviceId?: string;
  kind?: string;
  workspaceKind?: string;
  sshHost?: string;
  connectionId?: string;
  remoteConnectionId?: string;
  connectionName?: string;
}): string | undefined {
  return remoteWorkspaceAliasOf(workspace);
}

function workspaceLabel(workspace: { name?: string; rootPath?: string }): string {
  if (workspace.name) return workspace.name;
  const path = workspace.rootPath ?? "";
  // Remote roots are POSIX on every client; local roots may be Windows paths.
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

// ── Session pages beyond what the navigator lists ───────────────────────────

interface WorkspacePage {
  rows: SessionSummary[];
  total: number;
  count: number;
}

interface WorkspacePageLoad {
  count: number;
  requestKey: string;
  promise: Promise<SessionPage | null>;
}

/** Pages a workspace was asked for, by `deviceId/workspaceId`. */
const catalogues = new WeakMap<ReturnType<typeof backendConnection>, {
  pages: Signal<Record<string, WorkspacePage>>;
  inFlight: Map<string, WorkspacePageLoad>;
  publishing: Map<string, WorkspacePageLoad>;
}>();

function currentCatalogue() {
  const connection = backendConnection();
  let catalogue = catalogues.get(connection);
  if (!catalogue) {
    catalogue = { pages: signal({}), inFlight: new Map(), publishing: new Map() };
    catalogues.set(connection, catalogue);
  }
  return catalogue;
}

onSessionTitlePatched(({ sessionId, deviceId, workspaceId, title }) => {
  const catalogue = catalogues.get(backendConnection());
  if (!catalogue) return;
  const pageDevice = fleetActive() ? deviceId : (localDeviceId() ?? "");
  const exactKey = workspaceId ? pageKey(pageDevice, workspaceId) : null;
  const prefix = `${pageDevice}/`;
  catalogue.pages.update(all => {
    let changed = false;
    const next: Record<string, WorkspacePage> = { ...all };
    for (const [key, page] of Object.entries(all)) {
      if (exactKey ? key !== exactKey : !key.startsWith(prefix)) continue;
      let pageChanged = false;
      const rows = page.rows.map(row => {
        if (row.sessionId !== sessionId || row.sessionName === title) return row;
        pageChanged = true;
        return { ...row, sessionName: title };
      });
      if (pageChanged) {
        next[key] = { ...page, rows };
        changed = true;
      }
    }
    return changed ? next : all;
  });
});
/** Sessions a "Show more" asks the owning device for at a time. */
export const SESSION_PAGE = 20;

function pageKey(deviceId: string, workspaceId: string): string {
  return `${deviceId}/${workspaceId}`;
}

/**
 * Reads the workspace's newest `count` sessions from the device that owns it
 * (`list_persisted_sessions_page` is routed to the workspace's owner), so the
 * tree lists more than the navigator's preview without leaving the sidebar.
 */
export function loadWorkspaceSessions(
  deviceId: string,
  workspaceId: string,
  count: number,
  query?: { source?: string; refreshExternalDiscovery?: boolean },
): Promise<SessionPage | null> {
  const connection = backendConnection();
  const { pages, inFlight, publishing } = currentCatalogue();
  const key = pageKey(deviceId, workspaceId);
  const requestKey = JSON.stringify([key, query?.source, query?.refreshExternalDiscovery, count]);
  const running = inFlight.get(requestKey);
  if (running) return running.promise;
  // Discovery reads for the open local workspace only supply filter state.
  // Its live catalogue already owns the unfiltered rows, including deletions.
  const isLocalDiscoveryProbe = Boolean(query) && !fleetActive() && workspaceId === activeWorkspaceId();
  const canPublish = !isLocalDiscoveryProbe && !query?.source;
  const load = { count, requestKey, promise: Promise.resolve<SessionPage | null>(null) };
  inFlight.set(requestKey, load);
  if (canPublish) publishing.set(key, load);
  load.promise = (async () => {
    try {
      const target = fleetActive() && deviceId ? { target: deviceId } : undefined;
      const page = await listSessions(workspaceId, count, undefined, { ...target, ...query });
      if (publishing.get(key) === load && (!query?.refreshExternalDiscovery || page.discoveryRefreshed)) {
        const effectiveDevice = fleetActive() ? deviceId : "";
        const rows = (page.sessions ?? [])
          .filter(row => !isSessionArchived(row))
          .map(row => {
            const resolved = reconcileLiveSessionTitle(
              effectiveDevice,
              row.sessionId,
              row.sessionName,
              connection,
              row.workspaceId || workspaceId,
            );
            return resolved === row.sessionName ? row : { ...row, sessionName: resolved };
          });
        const total = Math.max(rows.length, page.totalTopLevelCount ?? 0);
        pages.update(all => ({ ...all, [key]: { rows, total, count } }));
        rememberWorkspaceSessionSummaries(effectiveDevice, rows, connection);
      }
      return page;
    } catch (error) {
      console.warn(`list sessions for ${workspaceId} failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    } finally {
      if (inFlight.get(requestKey) === load) inFlight.delete(requestKey);
      if (publishing.get(key) === load) publishing.delete(key);
    }
  })();
  return load.promise;
}

/** Refresh only a page the reader already opened, at the requested depth. */
export function refreshLoadedWorkspacePage(deviceId: string, workspaceId: string): void {
  const device = fleetActive() ? deviceId : localDeviceId() ?? "";
  const key = pageKey(device, workspaceId);
  const { pages, inFlight, publishing } = currentCatalogue();
  const pending = publishing.get(key);
  const count = pending?.count ?? pages()[key]?.count;
  if (count === undefined) return;
  if (pending) inFlight.delete(pending.requestKey);
  inFlight.delete(JSON.stringify([key, undefined, undefined, count]));
  void loadWorkspaceSessions(device, workspaceId, count);
}

// Once a local workspace loses focus, its cached page takes over from sessions().
onSessionCreated(({ deviceId, workspaceId }) => {
  if (!fleetActive()) refreshLoadedWorkspacePage(deviceId, workspaceId);
});

/** Without the fleet layer: a workspace other than the open one reads its own catalogue when unfolded. */
export function loadLocalWorkspace(workspaceId: string): Promise<SessionPage | null> {
  return loadWorkspaceSessions(localDeviceId() ?? "", workspaceId, SESSION_PAGE);
}

// ── The tree ─────────────────────────────────────────────────────────────────

function deviceUiHint(device: FleetDevice): { expanded?: boolean; rollup?: string } {
  const ui = (device as unknown as { ui?: { expanded?: boolean; rollup?: string } }).ui;
  return ui ?? {};
}

function pagedRow(
  row: SessionSummary,
  untitled: string,
  status: ReturnType<typeof statusOfSession>,
  deviceId: string,
): DeviceTreeSession {
  const activityMs = sessionLastActivityMs(row);
  const live = status(row.sessionId, activityMs, row.messageCount, deviceId);
  let mark = localSessionMarkState(live?.kind);
  if (mark === "idle" && !isSessionAcknowledged(row.sessionId, activityMs, deviceId)) {
    if (row.failed) mark = "failed";
    else if (row.unread) mark = "done";
  }
  return {
    sessionId: row.sessionId,
    ...(row.agentType ? { agentType: row.agentType } : {}),
    source: row.customMetadata?.importedFrom,
    followsSource: row.customMetadata?.externalHistoryMode === "follow",
    title: row.sessionName || untitled,
    mark,
    ageMs: activityMs,
    ...(row.importedSource ? { importedSource: row.importedSource } : {}),
  };
}

function fleetPreviewMark(
  row: FleetDevice["workspaces"][number]["sessions"][number],
  deviceId: string,
  status: ReturnType<typeof statusOfSession>,
): MarkState {
  const live = status(row.sessionId, row.lastActivityMs, undefined, deviceId);
  if (live?.kind === "approval") return "needs_you";
  if (row.status === "waiting" || (row.needsAttention && !row.failed && row.status !== "error")) {
    return "needs_you";
  }
  if (live?.kind === "running" || row.status === "running") return "working";
  if (live?.kind === "queued") return "queued";
  const acked = isSessionAcknowledged(row.sessionId, row.lastActivityMs, deviceId);
  if (acked) return "idle";
  if (live?.kind === "failed") return "failed";
  return sessionMarkState(row);
}

/**
 * The navigator's preview rows, then any further rows a page read: the preview
 * keeps its live states, the page only adds what the preview did not list.
 */
function withPage(
  preview: DeviceTreeSession[],
  page: WorkspacePage | undefined,
  untitled: string,
  status: ReturnType<typeof statusOfSession>,
  deviceId: string,
): DeviceTreeSession[] {
  if (!page) return preview;
  const listed = new Set(preview.map(row => row.sessionId));
  const metadata = new Map(page.rows.map(row => [row.sessionId, row.customMetadata]));
  const decorated = preview.map(row => {
    const source = metadata.get(row.sessionId);
    return source ? { ...row, source: source.importedFrom, followsSource: source.externalHistoryMode === "follow" } : row;
  });
  return page.rows.length <= preview.length ? decorated : [
    ...decorated,
    ...page.rows.filter(row => !listed.has(row.sessionId)).map(row => pagedRow(row, untitled, status, deviceId)),
  ];
}

export function projectWorkspaceSessionPage(page: SessionPage, deviceId: string): DeviceTreeSession[] {
  const status = statusOfSession();
  return (page.sessions ?? []).map(row => pagedRow(row, tr("allSessions.untitled"), status, deviceId));
}

function buildDeviceTree(): DeviceTreeNode[] {
  const untitled = tr("allSessions.untitled");
  const pages = currentCatalogue().pages();
  const status = statusOfSession();
  if (fleetActive()) {
    return fleetDevices()
      .filter(isSidebarFleetDevice)
      .map(device => {
        const hint = deviceUiHint(device);
        return {
          deviceId: device.deviceId,
          name: device.name,
          kind: device.hostKind,
          isClient: device.isClientDevice,
          state: device.state,
          asOfMs: device.asOfMs,
          version: device.version,
          peerUpdate: device.peerUpdate,
          // TEMPORARY (dev diagnostics): Link route kind & latency for the sidebar header tag.
          routeKind: device.route?.kind,
          routeLatencyMs: device.route?.latencyMs,
          rollup: rollupMarkState(hint.rollup),
          // Devices fold except this one and those the backend flags expanded.
          expandedHint: hint.expanded ?? device.isClientDevice,
          workspaces: device.workspaces.map(workspace => {
            const page = pages[pageKey(device.deviceId, workspace.workspaceId)];
            const preview = workspace.sessions.map(row => ({
              sessionId: row.sessionId,
              ...(row.agentType ? { agentType: row.agentType } : {}),
              title: row.title || untitled,
              mark: fleetPreviewMark(row, device.deviceId, status),
              ageMs: row.lastActivityMs,
              ...(row.importedSource ? { importedSource: row.importedSource } : {}),
            }));
            return {
              workspaceId: workspace.workspaceId,
              deviceId: device.deviceId,
              name: workspaceLabel(workspace),
              rootPath: workspace.rootPath,
              kind: workspace.kind,
              sshHost: workspace.sshHost,
              connectionId: workspace.connectionId,
              connectionName: workspace.connectionName,
              iconGlyph: workspace.iconGlyph,
              assistantAvatar: workspace.assistantAvatar,
              directoryUnavailable: workspace.directoryUnavailable,
              total: Math.max(workspace.sessionTotal, page?.total ?? 0),
              sessions: withPage(preview, page, untitled, status, device.deviceId),
            };
          }),
        };
      });
  }
  // One host, one device: this machine.
  const deviceId = localDeviceId() ?? "";
  return [
    {
      deviceId,
      name: tr("device.thisDevice"),
      kind: "laptop",
      isClient: false,
      state: "online",
      rollup: null,
      expandedHint: true,
      workspaces: workspaces().map(workspace => {
        const page = pages[pageKey(deviceId, workspace.id)];
        const open = workspace.id === activeWorkspaceId();
        const rows = open ? sessions().filter(row => !isSessionArchived(row)) : page?.rows ?? [];
        const preview = rows.map(row => pagedRow(row, untitled, status, ""));
        return {
          workspaceId: workspace.id,
          name: workspaceLabel(workspace),
          rootPath: workspace.rootPath,
          kind: workspace.workspaceKind,
          sshHost: workspace.sshHost,
          connectionId: workspace.connectionId ?? (workspace as { remoteConnectionId?: string }).remoteConnectionId,
          connectionName: workspace.connectionName,
          iconGlyph: workspace.iconGlyph,
          assistantAvatar: workspace.identity?.avatar ?? undefined,
          directoryUnavailable: workspace.directoryUnavailable,
          total: Math.max(rows.length, page?.total ?? 0),
          sessions: open ? withPage(preview, page, untitled, status, "") : preview,
        };
      }),
    },
  ];
}

function reuseTreeWorkspace(held: DeviceTreeWorkspace, fresh: DeviceTreeWorkspace): DeviceTreeWorkspace {
  const sessionRows = reuseRows(held.sessions, fresh.sessions, row => row.sessionId);
  const next = sessionRows === fresh.sessions ? fresh : { ...fresh, sessions: sessionRows };
  return sameRecord(held, next) ? held : next;
}

function reuseTreeNode(held: DeviceTreeNode, fresh: DeviceTreeNode): DeviceTreeNode {
  const workspaceRows = reuseRows(held.workspaces, fresh.workspaces, workspace => workspace.workspaceId, reuseTreeWorkspace);
  const next = workspaceRows === fresh.workspaces ? fresh : { ...fresh, workspaces: workspaceRows };
  return sameRecord(held, next) ? held : next;
}

/**
 * The device tree. Built once per change of what it reads; every device,
 * workspace and session row whose fields did not change stays the same object
 * (and so does the list), so a status change on one session rebuilds that row
 * and its parents only.
 */
export const deviceTree = computed<DeviceTreeNode[]>((previous: DeviceTreeNode[] | undefined) =>
  reuseRows(previous, buildDeviceTree(), node => node.deviceId, reuseTreeNode),
);

// ── Row actions ──────────────────────────────────────────────────────────────

/** Opens a session of the tree (in the focused pane while the split view is open). */
export function openSessionRow(sessionId: string, deviceId: string, workspaceId: string): void {
  if (workspaceDirectoryUnavailable(workspaceId, deviceId)) return;
  const effectiveDevice = fleetActive() ? deviceId : "";
  batch(() => {
    if ((splitPaneOpen() || activeScene() === "sessions") &&
        activeSessionId() === sessionId && activeSessionDevice() === effectiveDevice && activeWorkspaceId() === workspaceId) {
      focusPane(0);
      navigateScene("sessions");
      return;
    }
    if (splitPaneOpen()) {
      if (secondarySessionId() === sessionId && secondarySessionDevice() === effectiveDevice) {
        focusPane(1);
        navigateScene("sessions");
        return;
      }
      if (focusedPane() === 1) {
        selectSecondarySession(sessionId, effectiveDevice, workspaceId || undefined);
        navigateScene("sessions");
        return;
      }
    }
    selectSession(sessionId, effectiveDevice, workspaceId || undefined);
    navigateScene("sessions");
  });
}

/** Starts a session in a workspace of the tree (in the focused pane while the split view is open). */
export async function newSessionHere(
  workspaceId: string,
  deviceId: string,
  options?: { reuseBlank?: boolean },
): Promise<void> {
  if (workspaceDirectoryUnavailable(workspaceId, deviceId)) return;
  const branchDeviceId = fleetActive() ? deviceId : (deviceId || localDeviceId() || "");
  const branchKey = `${branchDeviceId}/${workspaceId}`;
  if (collapsedWorkspaces()[branchKey] === true) {
    collapsedWorkspaces.update(current => {
      const next = { ...current };
      delete next[branchKey];
      return next;
    });
  }
  const device = fleetActive() ? deviceId : "";
  const secondary = splitPaneOpen() && focusedPane() === 1;
  navigateScene("sessions");
  // Keep a draft or a just-submitted prompt, and the session in the opposite
  // pane, out of the host's candidates. Only send IDs belonging to this device.
  const preference = () => {
    if (!options?.reuseBlank) return undefined;
    const excluded = new Set([...sessionsWithDrafts(device), ...sessionsWithUnsavedBoards(device, workspaceId)]);
    const otherId = secondary ? activeSessionId() : secondarySessionId();
    const otherDevice = secondary ? activeSessionDevice() : secondarySessionDevice();
    if (splitPaneOpen() && otherId && otherDevice === device) excluded.add(otherId);
    for (const pending of [pendingTurnState(), secondaryPendingTurnState()]) {
      if (pending && pending.sessionKey === `${device}/${pending.sessionId}`) excluded.add(pending.sessionId);
    }
    const current = secondary ? secondarySessionId() : activeSessionId();
    const currentDevice = secondary ? secondarySessionDevice() : activeSessionDevice();
    return {
      ...(current && currentDevice === device ? { preferredSessionId: current } : {}),
      excludedSessionIds: [...excluded],
    };
  };
  if (secondary) {
    const original = secondarySessionKey();
    await runStep(async () => {
      const sameWorkspace = activeWorkspaceId() === workspaceId && (!fleetActive() || deviceContext() === device);
      const defaultMode = sameWorkspace
        ? await resolveDefaultAgentMode(workspaceId)
        : (await getSessionModeCatalog({ workspaceId }, device ? { target: device } : undefined)).defaultModeId;
      if (workspaceDirectoryUnavailable(workspaceId, device)) return;
      if (!splitPaneOpen() || focusedPane() !== 1 || secondarySessionKey() !== original || activeScene() !== "sessions") return;
      await createSecondarySession(workspaceId, device, defaultMode ?? undefined, preference());
    });
    return;
  }
  selectWorkspace(workspaceId, {
    ...(fleetActive() ? { deviceId } : {}),
    loadSessions: false,
  });
  // backend-owned: `create_session` requires an agent type, and the host's
  // default (`default_mode_strategy` / `last_mode_id`, or `Claw` for assistant
  // workspaces) arrives with its mode catalogue, so that is read first when
  // not already cached for the active workspace.
  const workspace = activeWorkspaceKey();
  const original = activeSessionKey();
  const defaultMode = await resolveDefaultAgentMode(workspaceId);
  if (workspaceDirectoryUnavailable(workspaceId, device)) return;
  if (activeWorkspaceKey() !== workspace || activeSessionKey() !== original || activeScene() !== "sessions") return;
  await createSessionInWorkspace(tr("nav.newSession"), defaultMode ?? undefined, preference());
}

/** The session ⋯ target of a row. */
export function sessionTarget(row: Pick<DeviceTreeSession, "sessionId" | "title" | "followsSource">, deviceId: string, workspaceId: string): SessionActionTarget {
  return { sessionId: row.sessionId, deviceId, workspaceId, title: row.title, archived: false, followsSource: row.followsSource };
}

/** The workspace ⋯ target of a row. */
export function workspaceTarget(node: DeviceTreeNode, workspace: DeviceTreeWorkspace): WorkspaceActionTarget {
  return {
    workspaceId: workspace.workspaceId,
    deviceId: node.deviceId,
    name: workspace.name,
    rootPath: workspace.rootPath,
    kind: workspace.kind,
    sshHost: workspace.sshHost,
    connectionId: workspace.connectionId,
    connectionName: workspace.connectionName,
    directoryUnavailable: workspace.directoryUnavailable,
  };
}

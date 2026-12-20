// The fleet index as the UI shows it: every account device, its workspaces and
// their newest sessions (`fleet_navigator`), and every pending prompt
// (`fleet_prompts`), read from the entry this UI is connected through.
//
// Display only. The backend orders the devices, workspaces and sessions,
// computes the totals and the action gates, and says which device is in which
// state; this store keeps the latest answer and refreshes it when the entry
// says the index or the prompts changed. A delta (`full: false`) replaces the
// changed devices by id; when it could change the backend's order (a new
// device, or a device whose state or name changed) the store reads the full
// view once more instead of placing rows itself. Nothing is merged, sorted or
// counted here.
//
// On a connection without the fleet layer (an older backend) nothing here
// runs: the navigator stays `null` and the UI keeps its single-device lists.

import { batch, computed, effect, signal, untracked } from "nsh";
import { runAfterInitialHydration } from "./startupScheduler";
import {
  backendConnection,
  entryDeviceId,
  fleetActive,
  fleetHello,
  invokeCommand,
  listenEvent,
  fleetDeviceContext,
  noteAdoptedEntryDevice,
  noteFleetEntryDevice,
  setFleetOwnerLookup,
  transportKind,
} from "./bridge";
import { errorMessageOf, type BackendConnection } from "./backendConnection";
import {
  FLEET_INDEX_CHANGED_EVENT,
  FLEET_PROMPTS_CHANGED_EVENT,
  type FleetDevice,
  type FleetNavigator,
  type FleetPrompt,
  type FleetPromptsResponse,
  type FleetSession,
  type FleetTotals,
  type FleetWorkspace,
  type WorkspaceKey,
} from "./fleetTypes";

/** The latest whole navigator view (backend order and totals), or `null` before the first read. */
export const fleetNavigator = signal<FleetNavigator | null>(null);
/** The latest prompt tray, or `null` before the first read. */
export const fleetPrompts = signal<FleetPromptsResponse | null>(null);
/** Why the last navigator or prompts read failed; `""` otherwise. */
export const fleetStoreError = signal("");

/** The devices in the backend's order. */
export const fleetDevices = computed<FleetDevice[]>(() => fleetNavigator()?.devices ?? []);
/** The fleet-wide totals as the backend counted them. */
export const fleetTotals = computed<FleetTotals | null>(() => fleetNavigator()?.totals ?? null);
/** The pending prompts in the backend's order. */
export const fleetPromptList = computed<FleetPrompt[]>(() => fleetPrompts()?.prompts ?? []);

/**
 * Why the fleet view is not available: `entry_without_fleet` when the connected
 * backend answered its handshake without the fleet layer (an older entry: the
 * UI shows that one device and may suggest updating it). `null` on a fleet entry.
 */
export const fleetUnavailable = computed<"entry_without_fleet" | null>(() =>
  fleetActive() ? null : "entry_without_fleet",
);

export function fleetDeviceById(deviceId: string | null | undefined): FleetDevice | null {
  if (!deviceId) return null;
  return fleetDevices().find(device => device.deviceId === deviceId) ?? null;
}

export function fleetWorkspaceByKey(key: WorkspaceKey | null | undefined): FleetWorkspace | null {
  if (!key) return null;
  return fleetDeviceById(key.deviceId)?.workspaces.find(item => item.workspaceId === key.workspaceId) ?? null;
}

/**
 * O(1) lookups over the navigator's session rows, rebuilt only when `fleetDevices()`
 * changes: the first device that lists a session id owns it (the backend's device
 * order), and every row is reachable by `"<deviceId>/<sessionId>"`.
 */
const fleetSessionIndex = computed<{ owners: Map<string, string>; rows: Map<string, FleetSession> }>(() => {
  const owners = new Map<string, string>();
  const rows = new Map<string, FleetSession>();
  for (const device of fleetDevices()) {
    for (const workspace of device.workspaces) {
      for (const session of workspace.sessions) {
        if (!owners.has(session.sessionId)) owners.set(session.sessionId, device.deviceId);
        const key = `${device.deviceId}/${session.sessionId}`;
        if (!rows.has(key)) rows.set(key, session);
      }
    }
  }
  return { owners, rows };
});

/** Session id → the first indexed device that lists it (the index behind `fleetSessionOwner`). */
export function fleetSessionOwners(): ReadonlyMap<string, string> {
  return fleetSessionIndex().owners;
}

/** The device whose index row holds `sessionId`, or `null` when no indexed device lists it. */
export function fleetSessionOwner(sessionId: string | null | undefined): string | null {
  if (!sessionId) return null;
  return fleetSessionIndex().owners.get(sessionId) ?? null;
}

/** The index row of one session on one device. */
export function fleetSessionRow(deviceId: string, sessionId: string): FleetSession | null {
  return fleetSessionIndex().rows.get(`${deviceId}/${sessionId}`) ?? null;
}

// ── Live session title guards ────────────────────────────────────────────────
//
// Live `session_title_generated` events and confirmed renames arrive before a
// coalesced `fleet_navigator` digest or in-flight session page read catches up.
// Keep the superseded title set per connection until an authoritative snapshot
// confirms the new title (or moves on to a different one) so stale snapshots
// never revert a generated title back to the initial placeholder ("New session").

interface LiveSessionTitleGuard {
  title: string;
  replacedTitles: Set<string>;
  workspaceId?: string;
}

const liveSessionTitlesByConnection = new WeakMap<BackendConnection, Map<string, LiveSessionTitleGuard>>();

function liveTitleMap(connection: BackendConnection): Map<string, LiveSessionTitleGuard> {
  let map = liveSessionTitlesByConnection.get(connection);
  if (!map) {
    map = new Map();
    liveSessionTitlesByConnection.set(connection, map);
  }
  return map;
}

function liveTitleKey(deviceId: string, sessionId: string): string {
  return `${deviceId}/${sessionId}`;
}

export function noteLiveSessionTitle(
  deviceId: string,
  sessionId: string,
  title: string,
  previousTitles: Iterable<string | null | undefined> = [],
  connection: BackendConnection = backendConnection(),
  workspaceId?: string,
): void {
  const next = title.trim();
  if (!sessionId || !next) return;
  const map = liveTitleMap(connection);
  const key = liveTitleKey(deviceId, sessionId);
  const existing = map.get(key);
  const sameWorkspace = !workspaceId || !existing?.workspaceId || existing.workspaceId === workspaceId;
  const replacedTitles = new Set<string>(sameWorkspace ? existing?.replacedTitles : undefined);
  if (sameWorkspace && existing && existing.title !== next) {
    replacedTitles.add(existing.title);
  }
  for (const prev of previousTitles) {
    const trimmed = typeof prev === "string" ? prev.trim() : "";
    if (trimmed && trimmed !== next) replacedTitles.add(trimmed);
  }
  replacedTitles.delete(next);
  map.set(key, {
    title: next,
    replacedTitles,
    workspaceId: workspaceId ?? (sameWorkspace ? existing?.workspaceId : undefined),
  });
}

export function reconcileLiveSessionTitle(
  deviceId: string,
  sessionId: string,
  incomingTitle: string,
  connection: BackendConnection = backendConnection(),
  workspaceId?: string,
): string {
  if (!sessionId) return incomingTitle;
  const map = liveSessionTitlesByConnection.get(connection);
  if (!map || map.size === 0) return incomingTitle;
  const key = liveTitleKey(deviceId, sessionId);
  const guard = map.get(key);
  if (!guard) return incomingTitle;
  if (guard.workspaceId && workspaceId && guard.workspaceId !== workspaceId) {
    return incomingTitle;
  }
  const trimmed = incomingTitle.trim();
  if (trimmed === guard.title) {
    map.delete(key);
    return incomingTitle;
  }
  if (!trimmed || guard.replacedTitles.has(trimmed)) {
    return guard.title;
  }
  map.delete(key);
  return incomingTitle;
}

export function forgetLiveSessionTitle(
  deviceId: string,
  sessionId: string,
  connection: BackendConnection = backendConnection(),
): void {
  if (!sessionId) return;
  liveSessionTitlesByConnection.get(connection)?.delete(liveTitleKey(deviceId, sessionId));
}

/**
 * Updates one session's title in-place inside `fleetNavigator` without changing
 * the backend's revision, row ordering, or counts.
 */
export function patchFleetSessionTitle(
  deviceId: string,
  sessionId: string,
  title: string,
  workspaceId?: string,
): boolean {
  const next = title.trim();
  if (!sessionId || !next) return false;
  const current = untracked(fleetNavigator);
  if (!current) return false;
  let changed = false;
  const devices = current.devices.map(device => {
    if (device.deviceId !== deviceId) return device;
    let deviceChanged = false;
    const workspaces = device.workspaces.map(workspace => {
      if (workspaceId && workspace.workspaceId !== workspaceId) return workspace;
      let workspaceChanged = false;
      const sessions = workspace.sessions.map(session => {
        if (session.sessionId !== sessionId || session.title === next) return session;
        workspaceChanged = true;
        return { ...session, title: next };
      });
      if (!workspaceChanged) return workspace;
      deviceChanged = true;
      return { ...workspace, sessions };
    });
    if (!deviceChanged) return device;
    changed = true;
    return { ...device, workspaces };
  });
  if (!changed) return false;
  fleetNavigator.set({ ...current, devices });
  return true;
}

function reconcileNavigatorDevices(
  devices: FleetDevice[],
  connection: BackendConnection,
): FleetDevice[] {
  const map = liveSessionTitlesByConnection.get(connection);
  if (!map || map.size === 0) return devices;
  let changed = false;
  const nextDevices = devices.map(device => {
    let deviceChanged = false;
    const workspaces = device.workspaces.map(workspace => {
      let workspaceChanged = false;
      const sessions = workspace.sessions.map(session => {
        const resolved = reconcileLiveSessionTitle(
          device.deviceId,
          session.sessionId,
          session.title,
          connection,
          workspace.workspaceId,
        );
        if (resolved === session.title) return session;
        workspaceChanged = true;
        return { ...session, title: resolved };
      });
      if (!workspaceChanged) return workspace;
      deviceChanged = true;
      return { ...workspace, sessions };
    });
    if (!deviceChanged) return device;
    changed = true;
    return { ...device, workspaces };
  });
  return changed ? nextDevices : devices;
}

/**
 * The device owning a workspace id: workspace ids are unique per device only,
 * so an id listed on more than one device has no single owner (`null`).
 */
export function fleetWorkspaceOwner(workspaceId: string | null | undefined): string | null {
  if (!workspaceId) return null;
  const owners = fleetDevices().filter(device => device.workspaces.some(item => item.workspaceId === workspaceId));
  return owners.length === 1 ? owners[0]!.deviceId : null;
}

// ── Reads ────────────────────────────────────────────────────────────────────

let navigatorInFlight: Promise<void> | null = null;
let navigatorReadIsFull = false;
let navigatorAgain = false;
let fullRequested = false;
let wantedRevision: number | null = null;

function needsFullRead(current: FleetNavigator, delta: FleetNavigator): boolean {
  const byId = new Map(current.devices.map(device => [device.deviceId, device]));
  return delta.devices.some(device => {
    const held = byId.get(device.deviceId);
    return !held || held.state !== device.state || held.name !== device.name || held.isClientDevice !== device.isClientDevice;
  });
}

function applyDelta(current: FleetNavigator, delta: FleetNavigator): FleetNavigator {
  const changed = new Map(delta.devices.map(device => [device.deviceId, device]));
  const removed = new Set(delta.removedDeviceIds ?? []);
  return {
    revision: delta.revision,
    full: true,
    devices: current.devices
      .filter(device => !removed.has(device.deviceId))
      .map(device => changed.get(device.deviceId) ?? device),
    removedDeviceIds: [],
    totals: delta.totals,
  };
}

function noteEntryFromNavigator(view: FleetNavigator): void {
  // The native desktop is the client's own machine; its row names the entry.
  const own = view.devices.find(device => device.isClientDevice);
  if (!own) return;
  if (fleetHello()?.deviceId) {
    if (transportKind() === "native") noteAdoptedEntryDevice(own.deviceId);
    return;
  }
  if (!entryDeviceId()) noteFleetEntryDevice(own.deviceId);
}

async function readNavigator(full: boolean): Promise<void> {
  const connection = backendConnection();
  const current = fleetNavigator();
  const since = !full && current ? current.revision : undefined;
  const reply = await invokeCommand<FleetNavigator>(
    "fleet_navigator",
    since === undefined ? {} : { sinceRevision: since },
  );
  if (connection !== backendConnection()) return;
  if (!reply || !Array.isArray(reply.devices)) throw new Error("fleet_navigator answered without devices");
  // Older entries can omit the capability list or send null in full and delta rows.
  const normalizedDevices = reply.devices.map(device =>
    device.hostCapabilities == null ? { ...device, hostCapabilities: [] } : device,
  );
  // Reconcile only the devices returned in this answer so unchanged devices
  // carried forward by `applyDelta` do not prematurely clear live title guards.
  const answer = {
    ...reply,
    devices: reconcileNavigatorDevices(normalizedDevices, connection),
  };
  const held = fleetNavigator();
  let nextView: FleetNavigator;
  if (answer.full !== false || !held) {
    nextView = { ...answer, removedDeviceIds: answer.removedDeviceIds ?? [] };
  } else if (needsFullRead(held, answer)) {
    await readNavigator(true);
    return;
  } else {
    nextView = applyDelta(held, answer);
  }
  batch(() => {
    noteEntryFromNavigator(nextView);
    fleetNavigator.set(nextView);
  });
  fleetStoreError.set("");
}

/**
 * Reads the navigator: a delta after the held revision, or the full view
 * (`full`, or nothing held yet). Concurrent calls share one read and run one
 * more after it, so the latest change is never lost.
 */
export async function refreshFleetNavigator(options?: { full?: boolean; minRevision?: number; join?: boolean }): Promise<void> {
  if (!fleetActive()) return;
  const minRevision = typeof options?.minRevision === "number" ? options.minRevision : null;
  if (minRevision !== null && !options?.full) {
    const held = fleetNavigator()?.revision;
    if (held !== undefined && held >= minRevision) return;
  }
  if (navigatorInFlight) {
    if (options?.join && (!options.full || navigatorReadIsFull)) {
      return navigatorInFlight;
    }
    if (options?.full) {
      fullRequested = true;
      navigatorAgain = true;
    } else if (minRevision !== null) {
      wantedRevision = wantedRevision === null ? minRevision : Math.max(wantedRevision, minRevision);
    } else {
      navigatorAgain = true;
    }
    return navigatorInFlight;
  }
  let full = options?.full === true;
  wantedRevision = minRevision;
  navigatorInFlight = (async () => {
    try {
      for (;;) {
        navigatorAgain = false;
        const revisionAtStart = wantedRevision;
        const wantFull = full || fullRequested;
        navigatorReadIsFull = wantFull || fleetNavigator() === null;
        fullRequested = false;
        full = false;
        try {
          await readNavigator(wantFull);
        } catch (error) {
          fleetStoreError.set(errorMessageOf(error));
          console.warn(`Fleet navigator read failed: ${errorMessageOf(error)}`);
          wantedRevision = null;
        }
        if (!fleetActive()) break;
        const held = fleetNavigator()?.revision;
        // Only a new hint received during this read can justify another pull.
        // A stale or foreign hint must not spin on an unchanged entry.
        const revisionPending = wantedRevision !== null && wantedRevision !== revisionAtStart &&
          (held === undefined || held < wantedRevision);
        if (!navigatorAgain && !fullRequested && !revisionPending) break;
        if (!revisionPending) wantedRevision = null;
      }
    } finally {
      wantedRevision = null;
      navigatorReadIsFull = false;
      navigatorInFlight = null;
    }
  })();
  return navigatorInFlight;
}

let promptsInFlight: Promise<void> | null = null;
let promptsAgain = false;

/** Reads the prompt tray (the entry answers it whole). */
export async function refreshFleetPrompts(): Promise<void> {
  if (!fleetActive()) return;
  if (promptsInFlight) {
    promptsAgain = true;
    return promptsInFlight;
  }
  promptsInFlight = (async () => {
    try {
      do {
        promptsAgain = false;
        try {
          const answer = await invokeCommand<FleetPromptsResponse>("fleet_prompts", {});
          fleetPrompts.set({ revision: answer?.revision ?? 0, prompts: Array.isArray(answer?.prompts) ? answer.prompts : [] });
          fleetStoreError.set("");
        } catch (error) {
          fleetStoreError.set(errorMessageOf(error));
          console.warn(`Fleet prompts read failed: ${errorMessageOf(error)}`);
        }
      } while (promptsAgain && fleetActive());
    } finally {
      promptsInFlight = null;
    }
  })();
  return promptsInFlight;
}

/** Drops the held views (the connection moved to an entry with another index, or lost fleet). */
export function resetFleetStore(): void {
  wantedRevision = null;
  liveSessionTitlesByConnection.get(backendConnection())?.clear();
  fleetNavigator.set(null);
  fleetPrompts.set(null);
  fleetStoreError.set("");
}

let started = false;

/**
 * Starts following the fleet index once per app: the first full reads, then a
 * delta read on every `fleet://index-changed` and a prompts read on every
 * `fleet://prompts-changed`. Safe to call on any connection; on one without the
 * fleet layer the reads are skipped.
 */
export function startFleetStore(): void {
  if (started) return;
  started = true;
  setFleetOwnerLookup("session", fleetSessionOwner);
  // Workspace ids repeat across devices: the device context wins when it lists the id.
  setFleetOwnerLookup("workspace", id => {
    const context = fleetDeviceContext();
    if (context && fleetDeviceById(context)?.workspaces.some(item => item.workspaceId === id)) return context;
    return fleetWorkspaceOwner(id);
  });
  listenEvent<{ revision?: number }>(FLEET_INDEX_CHANGED_EVENT, payload => {
    const rev = typeof payload?.revision === "number" ? payload.revision : undefined;
    const held = fleetNavigator()?.revision;
    if (rev !== undefined && held !== undefined && rev <= held) return;
    void refreshFleetNavigator(rev !== undefined ? { minRevision: rev } : undefined);
  });
  listenEvent<{ revision?: number }>(FLEET_PROMPTS_CHANGED_EVENT, payload => {
    const held = fleetPrompts()?.revision;
    if (typeof payload?.revision === "number" && held !== undefined && payload.revision <= held) return;
    void refreshFleetPrompts();
  });
  // The fleet answer arrives with the handshake (or the native ready info),
  // possibly after this runs, and changes when the client moves to another entry.
  let wasActive = false;
  effect(() => {
    const active = fleetActive();
    if (active === wasActive) return;
    wasActive = active;
    untracked(() => {
      if (active) {
        void refreshFleetNavigator({ full: true, join: true });
        runAfterInitialHydration(() => {
          if (fleetActive()) void refreshFleetPrompts();
        });
      } else {
        resetFleetStore();
      }
    });
  });
}

/** Re-reads both views from scratch (a new entry, or a gap in the index events). */
export async function rehydrateFleetStore(): Promise<void> {
  if (!fleetActive()) return;
  await Promise.allSettled([refreshFleetNavigator({ full: true }), refreshFleetPrompts()]);
}

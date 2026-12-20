// What each session row states about itself.
//
// The desktop list marks a row that is running, waiting for approval, holding a
// queued message, or has something the user has not read yet. Running, approval
// and queued come from live events and the host queue. Unread and failed are the
// host's: it records an unread receipt when a turn settles and every client reads
// it from the session page (`unread` / `failed`), so two clients mark the same
// rows. Opening a session acknowledges that receipt on the host
// (`mark_session_seen`); nothing about it is kept in this surface's storage.

import { tr } from "./i18n";
import { lifecycle, signal } from "nsh";
import { markSessionSeenOnHost, type SessionSummary } from "./api";
import { fleetActive, isWindowFocused } from "./bridge";
import { fleetSessionOwners, fleetSessionRow } from "./fleetStore";
import { pendingPermissions } from "./permissionStore";
import { questionPrompts } from "./userQuestionStore";
import {
  activeScene,
  activeSessionDevice,
  activeSessionId,
  activeWorkspaceId,
  auxPaneMaximized,
  deviceContext,
  runningTurns,
  secondarySessionDevice,
  secondarySessionId,
  secondaryWorkspaceId,
  sessionKey,
  sessions,
  splitPaneOpen,
} from "./state";

export type SessionStatusKind = "running" | "approval" | "queued" | "unread" | "failed";

export interface SessionPromptSummary {
  kind: "permission" | "question";
  detail?: string;
}

export interface SessionStatusMark {
  kind: SessionStatusKind;
  prompt?: SessionPromptSummary;
  label: string;
}

/**
 * `sessionKey` → when this surface acknowledged the session on the host. A row the
 * list still reports as unread is read once its newest activity is not newer than
 * this, which covers a list read that raced the acknowledgement and cross-host clock skew.
 */
export const acknowledgedAt = signal<Record<string, number>>({});
/** `sessionKey` → a failure a live turn event reported before the next list read. */
export const failedAt = signal<Record<string, number>>({});
/** Sessions the host queue reported rows for, keyed by `sessionKey` or bare session id, with their count. */
export const queuedCounts = signal<Record<string, number>>({});

/** In-flight `mark_session_seen` count per `sessionKey`, avoiding duplicate concurrent calls. */
const seenInFlight = new Map<string, number>();
/** Last activity stamp (`ms`) that the host confirmed cleared (`changed: true`). */
const hostClearedActivity = new Map<string, number>();
/** Last activity stamp (`ms`) for which we sent an acknowledgement after observing `unread`/`failed`. */
const unreadAckAttemptedActivity = new Map<string, number>();

/** O(1) index of fleet session id → owning device id (the fleet store's, rebuilt only when `fleetDevices()` changes). */
const fleetOwnerBySession = fleetSessionOwners;

function resolveDeviceOf(sessionId: string, deviceId?: string): string {
  if (!fleetActive()) return "";
  if (deviceId !== undefined) return deviceId;
  if (sessionId === activeSessionId() && activeSessionDevice()) return activeSessionDevice();
  if (splitPaneOpen() && sessionId === secondarySessionId() && secondarySessionDevice()) {
    return secondarySessionDevice();
  }
  return fleetOwnerBySession().get(sessionId) ?? deviceContext();
}

function statusKeyOf(sessionId: string, deviceId?: string): string {
  return `${resolveDeviceOf(sessionId, deviceId)}/${sessionId}`;
}

function resolveWorkspaceOf(sessionId: string, device: string, explicitWorkspaceId?: string): string | undefined {
  if (explicitWorkspaceId) return explicitWorkspaceId;
  const localRow = sessions().find(
    row => row.sessionId === sessionId && (!fleetActive() || !row.deviceId || row.deviceId === device),
  );
  if (localRow?.workspaceId) return localRow.workspaceId;
  if (fleetActive()) {
    const fleetRow = fleetSessionRow(device, sessionId);
    if (fleetRow?.workspaceId) return fleetRow.workspaceId;
  }
  if (sessionId === activeSessionId() && (!fleetActive() || !activeSessionDevice() || activeSessionDevice() === device)) {
    return activeWorkspaceId() ?? undefined;
  }
  if (
    splitPaneOpen() &&
    sessionId === secondarySessionId() &&
    (!fleetActive() || !secondarySessionDevice() || secondarySessionDevice() === device)
  ) {
    return secondaryWorkspaceId() ?? undefined;
  }
  return undefined;
}

function resolveActivityOf(sessionId: string, device: string, explicitActivityMs?: number): number {
  let activity = typeof explicitActivityMs === "number" && Number.isFinite(explicitActivityMs) ? explicitActivityMs : 0;
  const localRow = sessions().find(
    row => row.sessionId === sessionId && (!fleetActive() || !row.deviceId || row.deviceId === device),
  );
  const localMs = localRow?.lastActiveAt ?? localRow?.lastUpdated ?? 0;
  if (localMs > activity) activity = localMs;
  if (fleetActive()) {
    const fleetMs = fleetSessionRow(device, sessionId)?.lastActivityMs ?? 0;
    if (fleetMs > activity) activity = fleetMs;
  }
  return activity;
}

/**
 * Whether `sessionId` on `device` is currently visible in the active Sessions
 * scene (not hidden behind Settings, Files, Git, Terminal, Browser, Library,
 * mobile's `all-sessions` list, a maximized AuxPane, or a backgrounded app).
 */
export function isSessionActivelyViewed(sessionId: string, device?: string): boolean {
  if (lifecycle() !== "active") return false;
  if (activeScene() !== "sessions") return false;
  if (auxPaneMaximized()) return false;
  const resolved = resolveDeviceOf(sessionId, device);
  if (
    activeSessionId() === sessionId &&
    (!fleetActive() || !activeSessionDevice() || activeSessionDevice() === resolved)
  ) {
    return true;
  }
  if (
    splitPaneOpen() &&
    secondarySessionId() === sessionId &&
    (!fleetActive() || !secondarySessionDevice() || secondarySessionDevice() === resolved)
  ) {
    return true;
  }
  return false;
}

/**
 * Acknowledges a session ONLY when the user is actually looking at it in the
 * focused foreground window. Background/unfocused completions and off-scene
 * refreshes preserve the unread receipt on the host for every client.
 */
export function markSessionSeenIfViewing(
  sessionId: string,
  lastActivityMs?: number,
  deviceId?: string,
  workspaceId?: string,
  options?: { observedUnread?: boolean },
): void {
  const device = resolveDeviceOf(sessionId, deviceId);
  if (!isSessionActivelyViewed(sessionId, device)) return;
  void isWindowFocused()
    .then(focused => {
      if (!focused) return;
      if (!isSessionActivelyViewed(sessionId, device)) return;
      markSessionSeen(sessionId, lastActivityMs, device, workspaceId, options);
    })
    .catch(() => undefined);
}

function reconcileOneVisibleRow(
  sessionId: string,
  device: string,
  workspaceId: string | undefined,
  unread: boolean,
  failed: boolean,
  activityMs: number,
): void {
  const key = `${device}/${sessionId}`;
  if (!unread && !failed) {
    unreadAckAttemptedActivity.delete(key);
    hostClearedActivity.delete(key);
    return;
  }
  if (!isSessionActivelyViewed(sessionId, device)) return;
  if ((seenInFlight.get(key) ?? 0) > 0) return;
  if ((hostClearedActivity.get(key) ?? -1) >= activityMs && activityMs > 0) return;
  if (unreadAckAttemptedActivity.get(key) === activityMs) return;
  markSessionSeenIfViewing(sessionId, activityMs, device, workspaceId, { observedUnread: true });
}

/**
 * Reconciles read state for whichever session(s) are currently on screen once
 * the user returns focus to the window or navigates back to the Sessions scene.
 */
export function reconcileActiveSessionsOnFocus(): void {
  reconcileSessionReadState(sessions());
  reconcileVisibleFleetReadState();
}

/**
 * Called after every session list read: acknowledges any visible session
 * (primary or secondary split pane) whose result the host recorded as unread
 * while it was on screen.
 */
export function reconcileSessionReadState(rows: ReadonlyArray<SessionSummary>): void {
  const visible: Array<{ id: string; device: string }> = [];
  const open = activeSessionId();
  if (open) visible.push({ id: open, device: fleetActive() ? activeSessionDevice() : "" });
  if (splitPaneOpen()) {
    const sec = secondarySessionId();
    if (sec) visible.push({ id: sec, device: fleetActive() ? secondarySessionDevice() : "" });
  }
  for (const target of visible) {
    const row = rows.find(
      item => item.sessionId === target.id && (!fleetActive() || !item.deviceId || item.deviceId === target.device),
    );
    if (!row) continue;
    const device = resolveDeviceOf(row.sessionId, row.deviceId ?? target.device);
    const activityMs = row.lastActiveAt ?? row.lastUpdated ?? 0;
    reconcileOneVisibleRow(row.sessionId, device, row.workspaceId, Boolean(row.unread), Boolean(row.failed), activityMs);
  }
}

/**
 * Reconciles every visible session (both primary and secondary split panes,
 * regardless of which device or workspace is currently selected) against the
 * latest fleet navigator rows.
 */
export function reconcileVisibleFleetReadState(): void {
  if (!fleetActive()) return;
  const visible: Array<{ id: string; device: string }> = [];
  const open = activeSessionId();
  if (open) visible.push({ id: open, device: activeSessionDevice() });
  if (splitPaneOpen()) {
    const sec = secondarySessionId();
    if (sec) visible.push({ id: sec, device: secondarySessionDevice() });
  }
  for (const target of visible) {
    if (!target.device) continue;
    const row = fleetSessionRow(target.device, target.id);
    if (!row) continue;
    reconcileOneVisibleRow(
      row.sessionId,
      target.device,
      row.workspaceId,
      Boolean(row.unread),
      Boolean(row.failed || row.status === "error"),
      row.lastActivityMs ?? 0,
    );
  }
}

function isAcknowledgedByMap(
  sessionId: string,
  lastActivityMs: number,
  acknowledged: Record<string, number>,
  deviceId?: string,
): boolean {
  const key = statusKeyOf(sessionId, deviceId);
  const at = acknowledged[key] ?? (!fleetActive() ? acknowledged[sessionId] : undefined);
  if (at === undefined) return false;
  return lastActivityMs <= at;
}

function isAcknowledged(row: SessionSummary, acknowledged: Record<string, number>, deviceId?: string): boolean {
  return isAcknowledgedByMap(
    row.sessionId,
    row.lastActiveAt ?? row.lastUpdated ?? 0,
    acknowledged,
    deviceId ?? row.deviceId,
  );
}

/** Reactive helper: whether `sessionId` on `deviceId` was acknowledged through `lastActivityMs`. */
export function isSessionAcknowledged(
  sessionId: string,
  lastActivityMs?: number,
  deviceId?: string,
): boolean {
  return isAcknowledgedByMap(sessionId, lastActivityMs ?? 0, acknowledgedAt(), deviceId);
}

/**
 * Acknowledges a session on the host for every client. The row is drawn as read
 * right away; the next list read or fleet digest carries the host's own answer.
 */
export function markSessionSeen(
  sessionId: string,
  lastActivityMs?: number,
  deviceId?: string,
  workspaceId?: string,
  options?: { observedUnread?: boolean },
): void {
  const device = resolveDeviceOf(sessionId, deviceId);
  const key = `${device}/${sessionId}`;
  const resolvedWorkspaceId = resolveWorkspaceOf(sessionId, device, workspaceId);
  const rowActivity = resolveActivityOf(sessionId, device, lastActivityMs);
  // Prefer the host-reported activity timestamp so a client clock ahead of a
  // remote host never suppresses future completions from that host.
  const stamp = rowActivity > 0 ? rowActivity : Date.now();
  const fleetRow = fleetActive() ? fleetSessionRow(device, sessionId) : null;
  const localRow = sessions().find(
    row => row.sessionId === sessionId && (!fleetActive() || !row.deviceId || row.deviceId === device),
  );
  const currentlyUnread = Boolean(
    options?.observedUnread ||
      fleetRow?.unread ||
      fleetRow?.failed ||
      fleetRow?.status === "error" ||
      localRow?.unread ||
      localRow?.failed,
  );
  // Only mutate `acknowledgedAt` when the row is actually unread/failed or was
  // previously acknowledged — avoids triggering a full sidebar `deviceTree`
  // rebuild and unbounded map growth on every read-only historical session click.
  if (currentlyUnread || key in acknowledgedAt()) {
    acknowledgedAt.update(current => {
      const held = current[key] ?? 0;
      if (held >= stamp) return current;
      const keys = Object.keys(current);
      if (keys.length >= 256 && !(key in current)) {
        const trimmed = Object.fromEntries(keys.slice(keys.length - 255).map(k => [k, current[k]!]));
        return { ...trimmed, [key]: stamp };
      }
      return { ...current, [key]: stamp };
    });
  }
  failedAt.update(current => {
    if (!(key in current) && !(sessionId in current)) return current;
    const next = { ...current };
    delete next[key];
    if (!fleetActive()) delete next[sessionId];
    return next;
  });

  if (currentlyUnread) {
    if (unreadAckAttemptedActivity.size >= 256 && !unreadAckAttemptedActivity.has(key)) {
      const oldest = unreadAckAttemptedActivity.keys().next().value;
      if (oldest !== undefined) unreadAckAttemptedActivity.delete(oldest);
    }
    unreadAckAttemptedActivity.set(key, rowActivity);
  }

  const target = fleetActive() && device ? { target: device } : undefined;
  seenInFlight.set(key, (seenInFlight.get(key) ?? 0) + 1);
  void markSessionSeenOnHost(
    {
      sessionId,
      ...(resolvedWorkspaceId ? { workspaceId: resolvedWorkspaceId } : {}),
      ...(rowActivity > 0 ? { seenThroughMs: rowActivity } : {}),
    },
    target,
  )
    .then(result => {
      if (result?.changed) {
        if (hostClearedActivity.size >= 256 && !hostClearedActivity.has(key)) {
          const oldest = hostClearedActivity.keys().next().value;
          if (oldest !== undefined) hostClearedActivity.delete(oldest);
        }
        hostClearedActivity.set(key, Math.max(hostClearedActivity.get(key) ?? 0, rowActivity));
      }
    })
    .catch(() => undefined)
    .finally(() => {
      const next = (seenInFlight.get(key) ?? 1) - 1;
      if (next <= 0) seenInFlight.delete(key);
      else seenInFlight.set(key, next);
    });
}

/** A failure a live turn event reported, shown until the next list read says so too. */
export function markSessionFailed(sessionId: string, deviceId?: string): void {
  const key = statusKeyOf(sessionId, deviceId);
  failedAt.update(current => ({ ...current, [key]: Date.now() }));
}

/** Clears a stale client-side failure mark when a subsequent turn starts or succeeds. */
export function clearSessionFailed(sessionId: string, deviceId?: string): void {
  const key = statusKeyOf(sessionId, deviceId);
  failedAt.update(current => {
    if (!(key in current) && !(sessionId in current)) return current;
    const next = { ...current };
    delete next[key];
    if (!fleetActive()) delete next[sessionId];
    return next;
  });
}

/** Removes per-session status caches when a session is deleted. */
export function forgetSessionStatus(sessionId: string, deviceId?: string): void {
  const key = statusKeyOf(sessionId, deviceId);
  seenInFlight.delete(key);
  hostClearedActivity.delete(key);
  unreadAckAttemptedActivity.delete(key);
  acknowledgedAt.update(current => {
    if (!(key in current) && !(sessionId in current)) return current;
    const next = { ...current };
    delete next[key];
    delete next[sessionId];
    return next;
  });
  failedAt.update(current => {
    if (!(key in current) && !(sessionId in current)) return current;
    const next = { ...current };
    delete next[key];
    delete next[sessionId];
    return next;
  });
  queuedCounts.update(current => {
    if (!(key in current) && !(sessionId in current)) return current;
    const next = { ...current };
    delete next[key];
    delete next[sessionId];
    return next;
  });
}

/** O(1) index of sessions waiting for approval or user question (`"<deviceId>/<sessionId>"`), cached by array identity to avoid a module-init cycle with `state.ts` / `userQuestionStore.ts`. */
let cachedApprovalPermsRef: ReturnType<typeof pendingPermissions> | null = null;
let cachedApprovalQuestionsRef: ReturnType<typeof questionPrompts> | null = null;
let cachedApprovalActive = false;
let cachedSessionPrompts = new Map<string, SessionPromptSummary>();

function getSessionPrompts(
  perms: ReturnType<typeof pendingPermissions>,
  questions: ReturnType<typeof questionPrompts>,
  active: boolean,
): ReadonlyMap<string, SessionPromptSummary> {
  if (
    perms === cachedApprovalPermsRef &&
    questions === cachedApprovalQuestionsRef &&
    active === cachedApprovalActive
  ) {
    return cachedSessionPrompts;
  }
  const prompts = new Map<string, SessionPromptSummary>();
  for (const request of perms) {
    if (!request.sessionId) continue;
    const key = sessionKey(request.sessionId, active ? request.deviceId : "");
    if (!prompts.has(key)) prompts.set(key, { kind: "permission", detail: request.action });
  }
  for (const prompt of questions) {
    if (!prompt.sessionId) continue;
    const key = sessionKey(prompt.sessionId, active ? prompt.deviceId : "");
    const first = prompt.questions[0];
    if (!prompts.has(key)) prompts.set(key, { kind: "question", detail: first?.question || first?.header });
  }
  cachedApprovalPermsRef = perms;
  cachedApprovalQuestionsRef = questions;
  cachedApprovalActive = active;
  cachedSessionPrompts = prompts;
  return prompts;
}

/** O(1) index of the active workspace's session rows by `"<deviceId>/<sessionId>"`, cached by array identity to avoid a module-init cycle with `state.ts`. */
let cachedRowsRef: ReadonlyArray<SessionSummary> | null = null;
let cachedRowsCtx = "";
let cachedRowsActive = false;
let cachedRowsMap = new Map<string, SessionSummary>();

function getSessionRowsByKey(
  rows: ReadonlyArray<SessionSummary>,
  active: boolean,
  ctx: string,
): Map<string, SessionSummary> {
  if (rows === cachedRowsRef && active === cachedRowsActive && ctx === cachedRowsCtx) {
    return cachedRowsMap;
  }
  const map = new Map<string, SessionSummary>();
  for (const row of rows) {
    const device = active ? (row.deviceId ?? ctx) : "";
    map.set(`${device}/${row.sessionId}`, row);
  }
  cachedRowsRef = rows;
  cachedRowsActive = active;
  cachedRowsCtx = ctx;
  cachedRowsMap = map;
  return map;
}

type StatusOfSessionFn = (
  sessionId: string,
  lastActivityMs?: number,
  messageCount?: number,
  deviceId?: string,
) => SessionStatusMark | null;

/**
 * The mark one row shows, matching backend fleet roll-up priority:
 * approval (`needs_you`) ranks above `running`, then queued, failed, unread.
 *
 * Reads the underlying signals directly (rather than caching a lazily-created
 * `computed` that would bind to and be disposed with the first mounted scene,
 * or creating a top-level `computed` that would hit a module-init cycle with
 * `state.ts`). Heavy indexes (`getSessionPrompts`, `fleetOwnerBySession`,
 * `getSessionRowsByKey`) are already memoized in O(1).
 */
export function statusOfSession(): StatusOfSessionFn {
  // Reading these subscribes the caller's reactive scope to any status change.
  const running = runningTurns();
  const active = fleetActive();
  const prompts = getSessionPrompts(pendingPermissions(), questionPrompts(), active);
  const queued = queuedCounts();
  const failed = failedAt();
  const acknowledged = acknowledgedAt();
  const owners = fleetOwnerBySession();
  const ctx = active ? deviceContext() : "";
  const rowsByKey = getSessionRowsByKey(sessions(), active, ctx);
  const openId = activeSessionId();
  const openDevice = activeSessionDevice();

  return (sessionId, _lastActivityMs, _messageCount, deviceId) => {
    const device = !active
      ? ""
      : deviceId !== undefined
        ? deviceId
        : sessionId === openId && openDevice
          ? openDevice
          : (owners.get(sessionId) ?? ctx);
    const key = `${device}/${sessionId}`;

    const prompt = prompts.get(key);
    if (prompt) return { kind: "approval", label: tr("chat.status.approval"), prompt };
    if (running[key] || (!active && running[sessionKey(sessionId, "")])) {
      return { kind: "running", label: tr("chat.status.running") };
    }
    const queuedCount = queued[key] ?? (!active || device === ctx ? queued[sessionId] : 0) ?? 0;
    if (queuedCount > 0) return { kind: "queued", label: tr("chat.status.queued") };
    if (failed[key] || (!active && failed[sessionId])) return { kind: "failed", label: tr("chat.status.failed") };
    const row = rowsByKey.get(key);
    if (!row || isAcknowledged(row, acknowledged, device)) return null;
    if (row.failed) return { kind: "failed", label: tr("chat.status.failed") };
    if (row.unread) return { kind: "unread", label: tr("chat.status.unread") };
    return null;
  };
}

// Messages waiting for a running turn, as the host queues them.
//
// The queue belongs to the host: `manage_dialog_queue` reports what it holds
// (`list`), drains it when the running turn settles, and lets any client cancel,
// promote or reorder a row, so a queued message survives a reload of this
// surface and keeps its place next to whatever another surface (mobile, a bot,
// another desktop) queued. Whether a message is queued at all is decided by the
// host too (`submit_user_message`), not here.
//
// Every state slot and mutation is keyed by `(deviceId, sessionId)` so any
// number of open session panes (single, split, cross-device) operate
// independently without clobbering one another.

import { computed, signal } from "nsh";
import type { ImageAttachment } from "./attachmentStore";
import { backendConnection, invokeCommand } from "./bridge";
import { tr } from "./i18n";
import { sessionReferenceDraft, type SessionReferenceDraft } from "./sessionReferences";
import { queuedCounts } from "./sessionStatusStore";
import { activeSessionDevice, activeSessionId, deviceOfSession, onTurnQueued, runningTurnId, runningTurns } from "./state";
import { dismissSteeringBubble } from "./steeringBubbles";

export interface QueuedMessage {
  id: string;
  content: string;
  /** `queued`, `blocked` or `steering_pending`, as the host reports the row. */
  status: string;
  /** Why the host is holding the row back (`blocked` and friends). */
  reason: string;
  source: "host";
  ownerDevice?: string;
  referenceDraft?: SessionReferenceDraft;
  /** How many images the host holds with the message. */
  attachmentCount?: number;
  /** Client-cached image attachments so re-editing or starting a queued message preserves images. */
  attachments?: ImageAttachment[];
}

export interface QueueSessionTarget {
  sessionId: string | null;
  deviceId?: string;
  activeTurnId?: string | null;
}

interface HostQueueItem {
  turnId?: string;
  displayContent?: string;
  status?: string;
  reason?: string | null;
  previewTruncated?: boolean;
  attachmentCount?: number;
  composerPresentation?: unknown;
}

interface HostQueueSnapshot {
  sessionId?: string;
  queueEpoch?: string;
  revision?: number;
  activeTurnId?: string | null;
  items?: HostQueueItem[];
  /** Absent on hosts that predate reorder; support is never inferred from a version. */
  supportsReorder?: boolean;
  capacity?: number;
  used?: number;
  ownerDevice?: string;
}

export const queuedMessages = signal<QueuedMessage[]>([]);
const queueActionNoticeByKey = signal<Record<string, { operationId: string; message: string }>>({});
const queueFallbackReasonByKey = signal<Record<string, string>>({});
const hostQueueAvailableByKey = signal<Record<string, boolean>>({});
const hostQueueReorderSupportedByKey = signal<Record<string, boolean | null>>({});

let nextId = 1;
let trackedConnection = backendConnection();

/** Sessions whose queue has been loaded at least once on the current connection. */
const loadedQueueKeys = new Set<string>();
/** Per-session monotonic request sequence so an older in-flight `list` cannot overwrite newer state. */
const listSeqByKey = new Map<string, number>();
/** Queue scope and revision from the last accepted snapshot for each session. */
const queueVersionByKey = new Map<string, {
  ownerDevice: string;
  epoch?: string;
  revision?: number;
}>();
/** Turn IDs already observed in `dialog-turn-started`, so stale snapshots never resurrect them. */
const startedTurnsByKey = new Map<string, Set<string>>();
/** Per-row image attachments cached client-side (keyed by `attachmentCacheKey(ownerDevice, sessionId, turnId)`). */
const queuedAttachmentsById = new Map<string, ImageAttachment[]>();

const MAX_TRACKED_QUEUE_SESSIONS = 128;

function ensureCurrentConnection(): void {
  const current = backendConnection();
  if (current === trackedConnection) return;
  trackedConnection = current;
  loadedQueueKeys.clear();
  listSeqByKey.clear();
  queueVersionByKey.clear();
  startedTurnsByKey.clear();
  queuedAttachmentsById.clear();
  queuedMessages.set([]);
  queueActionNoticeByKey.set({});
  queueFallbackReasonByKey.set({});
  hostQueueAvailableByKey.set({});
  hostQueueReorderSupportedByKey.set({});
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, max = MAX_TRACKED_QUEUE_SESSIONS): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function setBoundedRecord<V>(
  current: Record<string, V>,
  key: string,
  value: V,
  max = MAX_TRACKED_QUEUE_SESSIONS,
): Record<string, V> {
  if (current[key] === value) return current;
  const keys = Object.keys(current);
  if (keys.length >= max && !(key in current)) {
    const trimmed = Object.fromEntries(keys.slice(keys.length - max + 1).map(k => [k, current[k]!]));
    return { ...trimmed, [key]: value };
  }
  return { ...current, [key]: value };
}

function deleteRecordKey<V>(current: Record<string, V>, key: string): Record<string, V> {
  if (!(key in current)) return current;
  const next = { ...current };
  delete next[key];
  return next;
}

function resolveOwnerDevice(sessionId: string, deviceId?: string): string {
  return deviceId !== undefined ? deviceId : deviceOfSession(sessionId);
}

function scopeKey(sessionId: string, ownerDevice: string): string {
  return `${ownerDevice}/${sessionId}`;
}

function idFor(sessionId: string, turnId: string): string {
  return `${sessionId}\u0000${turnId}`;
}

function attachmentCacheKey(ownerDevice: string, sessionId: string, turnId: string): string {
  return `${ownerDevice}\u0000${sessionId}\u0000${turnId}`;
}

function matchesSessionRow(item: QueuedMessage, sessionId: string, ownerDevice: string): boolean {
  return item.id.startsWith(`${sessionId}\u0000`) && (item.ownerDevice ?? "") === ownerDevice;
}

function resolveTarget(target?: QueueSessionTarget): {
  sessionId: string;
  ownerDevice: string;
  key: string;
  activeTurnId: string | null;
} | null {
  const sessionId = target ? target.sessionId : activeSessionId();
  if (!sessionId) return null;
  const ownerDevice = target?.deviceId !== undefined
    ? target.deviceId
    : target
      ? deviceOfSession(sessionId)
      : (activeSessionDevice() || deviceOfSession(sessionId));
  const key = scopeKey(sessionId, ownerDevice);
  const activeTurnId = target?.activeTurnId !== undefined
    ? target.activeTurnId
    : (runningTurns()[key] ?? (sessionId === activeSessionId() && ownerDevice === activeSessionDevice() ? runningTurnId() : null));
  return { sessionId, ownerDevice, key, activeTurnId };
}

function setQueuedCount(sessionId: string, ownerDevice: string, count: number): void {
  const key = scopeKey(sessionId, ownerDevice);
  queuedCounts.update(current => {
    if (count <= 0) {
      if (!(key in current) && !(sessionId in current)) return current;
      const next = { ...current };
      delete next[key];
      if (!ownerDevice) delete next[sessionId];
      return next;
    }
    if (current[key] === count) return current;
    return { ...current, [key]: count };
  });
}

function bumpSessionSeq(key: string): number {
  const next = (listSeqByKey.get(key) ?? 0) + 1;
  setBoundedMap(listSeqByKey, key, next);
  return next;
}

export function queueNoticeFor(sessionId: string | null, deviceId?: string): string {
  ensureCurrentConnection();
  if (!sessionId) return "";
  const ownerDevice = resolveOwnerDevice(sessionId, deviceId);
  return queueActionNoticeByKey()[scopeKey(sessionId, ownerDevice)]?.message ?? "";
}

export function queueNotice(): string {
  return queueNoticeFor(activeSessionId(), activeSessionDevice());
}

/** Why there is no queue for this session (the host or peer needs an update); empty otherwise. */
export function queueFallbackReasonFor(sessionId: string | null, deviceId?: string): string {
  ensureCurrentConnection();
  if (!sessionId) return "";
  const ownerDevice = resolveOwnerDevice(sessionId, deviceId);
  return queueFallbackReasonByKey()[scopeKey(sessionId, ownerDevice)] ?? "";
}

export const queueFallbackReason = computed(() =>
  queueFallbackReasonFor(activeSessionId(), activeSessionDevice()),
);

/** `null` until the host has been asked; `false` means it has no queue. */
export function hostQueueAvailableFor(sessionId: string | null, deviceId?: string): boolean | null {
  ensureCurrentConnection();
  if (!sessionId) return null;
  const ownerDevice = resolveOwnerDevice(sessionId, deviceId);
  const value = hostQueueAvailableByKey()[scopeKey(sessionId, ownerDevice)];
  return value === undefined ? null : value;
}

export const hostQueueAvailable = computed(() =>
  hostQueueAvailableFor(activeSessionId(), activeSessionDevice()),
);

/**
 * Whether the host can move a row inside its own queue. `null` means the last
 * snapshot did not say, which is what a host predating reorder answers.
 */
export function hostQueueReorderSupportedFor(sessionId: string | null, deviceId?: string): boolean | null {
  ensureCurrentConnection();
  if (!sessionId) return null;
  const ownerDevice = resolveOwnerDevice(sessionId, deviceId);
  const value = hostQueueReorderSupportedByKey()[scopeKey(sessionId, ownerDevice)];
  return value === undefined ? null : value;
}

export const hostQueueReorderSupported = computed(() =>
  hostQueueReorderSupportedFor(activeSessionId(), activeSessionDevice()),
);

export function forgetQueueForSession(sessionId: string, deviceId?: string): void {
  ensureCurrentConnection();
  const hasDevice = deviceId !== undefined;
  const targetDevice = hasDevice ? deviceId : "";
  const matchingKeys = hasDevice
    ? [scopeKey(sessionId, targetDevice)]
    : [
        scopeKey(sessionId, deviceOfSession(sessionId)),
        ...[...loadedQueueKeys].filter(key => key.endsWith(`/${sessionId}`)),
      ];
  for (const key of new Set(matchingKeys)) {
    loadedQueueKeys.delete(key);
    listSeqByKey.delete(key);
    queueVersionByKey.delete(key);
    startedTurnsByKey.delete(key);
    queueActionNoticeByKey.update(current => deleteRecordKey(current, key));
    queueFallbackReasonByKey.update(current => deleteRecordKey(current, key));
    hostQueueAvailableByKey.update(current => deleteRecordKey(current, key));
    hostQueueReorderSupportedByKey.update(current => deleteRecordKey(current, key));
  }
  for (const cacheKey of [...queuedAttachmentsById.keys()]) {
    if (hasDevice
      ? cacheKey.startsWith(`${targetDevice}\u0000${sessionId}\u0000`)
      : cacheKey.includes(`\u0000${sessionId}\u0000`)) {
      queuedAttachmentsById.delete(cacheKey);
    }
  }
  queuedMessages.update(current => {
    const filtered = current.filter(item =>
      hasDevice
        ? !matchesSessionRow(item, sessionId, targetDevice)
        : !item.id.startsWith(`${sessionId}\u0000`),
    );
    return filtered.length === current.length ? current : filtered;
  });
  if (hasDevice) {
    setQueuedCount(sessionId, targetDevice, 0);
  } else {
    queuedCounts.update(current => {
      let changed = false;
      const next = { ...current };
      for (const key of Object.keys(next)) {
        if (key === sessionId || key.endsWith(`/${sessionId}`)) {
          delete next[key];
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }
}

/** The queue for one session, oldest first. */
export function queueForSession(sessionId: string | null, deviceId?: string): QueuedMessage[] {
  ensureCurrentConnection();
  if (!sessionId) return [];
  const device = resolveOwnerDevice(sessionId, deviceId);
  return queuedMessages()
    .filter(item => matchesSessionRow(item, sessionId, device))
    .map(item => ({ ...item, id: item.id.slice(sessionId.length + 1) }));
}

export function hasPendingSteeringForSession(sessionId: string | null, deviceId?: string): boolean {
  return queueForSession(sessionId, deviceId).some(item => item.status === "steering_pending");
}

/**
 * Drops a queued row the instant its turn starts running (`dialog-turn-started`),
 * invalidating any older in-flight `list` snapshot that was captured before the
 * host dequeued it, and returns any cached image attachments so the live user
 * bubble can render them immediately.
 */
export function markQueuedTurnStarted(
  sessionId: string | null,
  turnId: string | null,
  deviceId?: string,
): ImageAttachment[] {
  ensureCurrentConnection();
  if (!sessionId || !turnId) return [];
  const ownerDevice = resolveOwnerDevice(sessionId, deviceId);
  const key = scopeKey(sessionId, ownerDevice);
  let started = startedTurnsByKey.get(key);
  if (!started) {
    started = new Set<string>();
    setBoundedMap(startedTurnsByKey, key, started);
  }
  if (started.size >= 64) {
    const oldest = started.values().next().value;
    if (oldest !== undefined) started.delete(oldest);
  }
  started.add(turnId);
  bumpSessionSeq(key);
  const targetId = idFor(sessionId, turnId);
  const cacheKey = attachmentCacheKey(ownerDevice, sessionId, turnId);
  const cachedAttachments = queuedAttachmentsById.get(cacheKey) ?? [];
  queuedAttachmentsById.delete(cacheKey);
  const current = queuedMessages();
  if (!current.some(item => item.id === targetId && (item.ownerDevice ?? "") === ownerDevice)) {
    return cachedAttachments;
  }
  const next = current.filter(item => !(item.id === targetId && (item.ownerDevice ?? "") === ownerDevice));
  queuedMessages.set(next);
  const remaining = next.filter(item => matchesSessionRow(item, sessionId, ownerDevice)).length;
  setQueuedCount(sessionId, ownerDevice, remaining);
  return cachedAttachments;
}

/**
 * Inserts a newly queued row immediately when `submit_user_message` returns
 * `{ outcome: "queued", turnId }`, avoiding an extra `list` round-trip delay
 * before the row appears in the queue tray.
 */
export function recordQueuedFromSubmit(
  sessionId: string | null,
  turnId: string | null,
  content: string,
  attachmentCount = 0,
  attachments: ImageAttachment[] = [],
  referenceDraft?: SessionReferenceDraft,
  deviceId?: string,
): void {
  ensureCurrentConnection();
  if (!sessionId || !turnId) return;
  const ownerDevice = resolveOwnerDevice(sessionId, deviceId);
  const key = scopeKey(sessionId, ownerDevice);
  if (startedTurnsByKey.get(key)?.has(turnId)) return;
  const targetId = idFor(sessionId, turnId);
  const cacheKey = attachmentCacheKey(ownerDevice, sessionId, turnId);
  const cloned = attachments.length > 0 ? [...attachments] : [];
  if (cloned.length > 0) {
    queuedAttachmentsById.set(cacheKey, cloned);
  }
  const effectiveCount = Math.max(attachmentCount, cloned.length);
  const current = queuedMessages();
  if (current.some(item => item.id === targetId && (item.ownerDevice ?? "") === ownerDevice)) {
    if (cloned.length > 0 || referenceDraft) {
      queuedMessages.set(
        current.map(item =>
          item.id === targetId && (item.ownerDevice ?? "") === ownerDevice
            ? {
                ...item,
                ...(cloned.length ? { attachmentCount: effectiveCount, attachments: cloned } : {}),
                ...(referenceDraft ? { referenceDraft } : {}),
              }
            : item,
        ),
      );
    }
    return;
  }
  const next: QueuedMessage[] = [
    ...current,
    {
      id: targetId,
      content,
      status: "queued",
      reason: "",
      source: "host",
      ownerDevice,
      ...(referenceDraft ? { referenceDraft } : {}),
      ...(effectiveCount > 0 ? { attachmentCount: effectiveCount } : {}),
      ...(cloned.length > 0 ? { attachments: cloned } : {}),
    },
  ];
  queuedMessages.set(next);
  const count = next.filter(item => matchesSessionRow(item, sessionId, ownerDevice)).length;
  setQueuedCount(sessionId, ownerDevice, count);
}

function queueRowFor(sessionId: string, ownerDevice: string, id: string): QueuedMessage | undefined {
  const rowId = id.startsWith(`${sessionId}\u0000`) ? id : idFor(sessionId, id);
  return queuedMessages().find(item => item.id === rowId && (item.ownerDevice ?? "") === ownerDevice);
}

function beginQueueAction(key: string, action: "cancel" | "promote" | "reorder"): string {
  const operationId = `${action}-${nextId++}`;
  queueActionNoticeByKey.update(current => setBoundedRecord(current, key, { operationId, message: "" }));
  return operationId;
}

function showQueueActionNotice(key: string, operationId: string, message: string): void {
  queueActionNoticeByKey.update(current => {
    const entry = current[key];
    if (!entry || entry.operationId !== operationId) return current;
    return setBoundedRecord(current, key, { ...entry, message });
  });
}

async function callQueue(
  sessionId: string,
  ownerDevice: string,
  request: Record<string, unknown>,
): Promise<HostQueueSnapshot> {
  const key = scopeKey(sessionId, ownerDevice);
  const version = queueVersionByKey.get(key);
  const snapshot = await invokeCommand<HostQueueSnapshot>("manage_dialog_queue", {
    sessionId,
    ...(version?.ownerDevice === ownerDevice && version.epoch ? { queueEpoch: version.epoch } : {}),
    ...request,
  }, ownerDevice ? { target: ownerDevice } : undefined);
  return { ...snapshot, ownerDevice };
}

/** Rows the host still holds for the next turn; a started one has left the queue. */
const HELD_STATUSES = ["queued", "blocked", "steering_pending"];

function adoptSnapshot(
  sessionId: string,
  ownerDevice: string,
  snapshot: HostQueueSnapshot,
  options?: { fromListSeq?: number; connection?: ReturnType<typeof backendConnection> },
): void {
  if (options?.connection && options.connection !== backendConnection()) return;
  ensureCurrentConnection();
  const key = scopeKey(sessionId, ownerDevice);
  if (options?.fromListSeq !== undefined && options.fromListSeq < (listSeqByKey.get(key) ?? 0)) {
    return;
  }
  const previous = queueVersionByKey.get(key);
  const epoch = snapshot.queueEpoch ?? previous?.epoch;
  if (
    options?.fromListSeq !== undefined &&
    epoch &&
    previous?.epoch === epoch &&
    typeof previous.revision === "number" &&
    typeof snapshot.revision === "number" &&
    snapshot.revision < previous.revision
  ) {
    return;
  }
  setBoundedMap(queueVersionByKey, key, { ownerDevice, epoch, revision: snapshot.revision });
  loadedQueueKeys.add(key);
  hostQueueAvailableByKey.update(current => setBoundedRecord(current, key, true));
  queueFallbackReasonByKey.update(current => deleteRecordKey(current, key));
  hostQueueReorderSupportedByKey.update(current => setBoundedRecord(current, key, snapshot.supportsReorder ?? null));
  const activeId = typeof snapshot.activeTurnId === "string" && snapshot.activeTurnId ? snapshot.activeTurnId : null;
  const started = startedTurnsByKey.get(key);
  const snapshotTurnIds = new Set<string>();
  const current = queuedMessages();
  const others = current.filter(item => !matchesSessionRow(item, sessionId, ownerDevice));
  const rows: QueuedMessage[] = [];
  for (const item of snapshot.items ?? []) {
    const turnId = item.turnId;
    if (!turnId) continue;
    snapshotTurnIds.add(turnId);
    if (item.status === "blocked" || item.status === "cancelled") {
      dismissSteeringBubble(`${ownerDevice}/${sessionId}`, turnId);
    }
    if (!HELD_STATUSES.includes(item.status ?? "queued")) continue;
    if (activeId === turnId || started?.has(turnId)) continue;
    const rowId = idFor(sessionId, turnId);
    const cacheKey = attachmentCacheKey(ownerDevice, sessionId, turnId);
    const cachedAttachments = queuedAttachmentsById.get(cacheKey);
    const referenceDraft = sessionReferenceDraft(item.composerPresentation) ??
      current.find(row => row.id === rowId && (row.ownerDevice ?? "") === ownerDevice)?.referenceDraft;
    const attachmentCount = Math.max(item.attachmentCount ?? 0, cachedAttachments?.length ?? 0);
    rows.push({
      id: rowId,
      content: item.displayContent ?? "",
      status: item.status ?? "queued",
      reason: item.reason ?? "",
      source: "host",
      ownerDevice,
      ...(referenceDraft ? { referenceDraft } : {}),
      ...(attachmentCount > 0 ? { attachmentCount } : {}),
      ...(cachedAttachments && cachedAttachments.length > 0 ? { attachments: cachedAttachments } : {}),
    });
  }
  const cachePrefix = `${ownerDevice}\u0000${sessionId}\u0000`;
  for (const cachedKey of [...queuedAttachmentsById.keys()]) {
    if (cachedKey.startsWith(cachePrefix)) {
      const turnId = cachedKey.slice(cachePrefix.length);
      if (!snapshotTurnIds.has(turnId)) {
        queuedAttachmentsById.delete(cachedKey);
      }
    }
  }
  if (started) {
    for (const id of started) {
      if (!snapshotTurnIds.has(id) && id !== activeId) started.delete(id);
    }
    if (started.size === 0) startedTurnsByKey.delete(key);
  }
  queuedMessages.set([...others, ...rows]);
  setQueuedCount(sessionId, ownerDevice, rows.length);
}

function markQueueUnavailable(sessionId: string, ownerDevice: string): void {
  const key = scopeKey(sessionId, ownerDevice);
  loadedQueueKeys.add(key);
  hostQueueAvailableByKey.update(current => setBoundedRecord(current, key, false));
  queuedMessages.update(current => current.filter(item => !matchesSessionRow(item, sessionId, ownerDevice)));
  setQueuedCount(sessionId, ownerDevice, 0);
  queueFallbackReasonByKey.update(current =>
    setBoundedRecord(current, key, tr("chat.queue.hostUpdateRequired")),
  );
}

/**
 * Asks the host what it holds for a session. `force` re-reads a session already
 * known, which is how the rows follow a drain or a message another client queued.
 */
export async function loadQueueForSession(
  sessionId: string | null,
  force = false,
  deviceId?: string,
): Promise<void> {
  ensureCurrentConnection();
  if (!sessionId) return;
  const ownerDevice = resolveOwnerDevice(sessionId, deviceId);
  const key = scopeKey(sessionId, ownerDevice);
  if (!force && loadedQueueKeys.has(key)) return;
  const connection = backendConnection();
  const seq = bumpSessionSeq(key);
  try {
    const snapshot = await callQueue(sessionId, ownerDevice, { action: "list" });
    adoptSnapshot(sessionId, ownerDevice, snapshot, { fromListSeq: seq, connection });
  } catch {
    if (connection === backendConnection() && seq === (listSeqByKey.get(key) ?? 0)) {
      markQueueUnavailable(sessionId, ownerDevice);
    }
  }
}

export async function removeQueued(id: string, target?: QueueSessionTarget): Promise<void> {
  ensureCurrentConnection();
  const resolved = resolveTarget(target);
  if (!resolved) return;
  const { sessionId, ownerDevice, key } = resolved;
  const row = queueRowFor(sessionId, ownerDevice, id);
  if (!row) return;
  const operationId = beginQueueAction(key, "cancel");
  const turnId = row.id.slice(row.id.indexOf("\u0000") + 1);
  const previous = queuedMessages();
  const next = previous.filter(item => item !== row);
  const connection = backendConnection();
  const seq = bumpSessionSeq(key);
  queuedMessages.set(next);
  setQueuedCount(sessionId, ownerDevice, next.filter(item => matchesSessionRow(item, sessionId, ownerDevice)).length);
  try {
    const snapshot = await callQueue(sessionId, ownerDevice, {
      action: "cancel",
      turnId,
      operationId,
    });
    adoptSnapshot(sessionId, ownerDevice, snapshot, { connection });
  } catch {
    // The host kept it; restore the row rather than lying about it.
    if (connection === backendConnection() && seq === (listSeqByKey.get(key) ?? 0)) {
      queuedMessages.set(previous);
      setQueuedCount(sessionId, ownerDevice, previous.filter(item => matchesSessionRow(item, sessionId, ownerDevice)).length);
    }
    showQueueActionNotice(key, operationId, tr("chat.queue.cancelRefused"));
  }
}

/** Cancels every currently queued message for one session through the host queue. */
export async function clearQueuedForSession(target: QueueSessionTarget): Promise<void> {
  ensureCurrentConnection();
  const resolved = resolveTarget(target);
  if (!resolved) return;
  const rows = queueForSession(resolved.sessionId, resolved.ownerDevice);
  for (const row of rows) {
    await removeQueued(row.id, resolved);
  }
}

/** Cancels every currently queued message for the active session through the host queue. */
export async function clearQueuedForActive(): Promise<void> {
  await clearQueuedForSession({ sessionId: activeSessionId(), deviceId: activeSessionDevice() });
}

/** Hands a queued message (and its cached attachments) back to the composer and drops it from the queue. */
export async function takeQueuedEntry(
  id: string,
  target?: QueueSessionTarget,
): Promise<{
  content: string; attachments: ImageAttachment[]; referenceDraft?: SessionReferenceDraft;
} | null> {
  ensureCurrentConnection();
  const resolved = resolveTarget(target);
  if (!resolved) return null;
  const { sessionId, ownerDevice } = resolved;
  const row = queueRowFor(sessionId, ownerDevice, id);
  if (!row) return null;
  const turnId = row.id.slice(row.id.indexOf("\u0000") + 1);
  const cacheKey = attachmentCacheKey(ownerDevice, sessionId, turnId);
  const cachedAttachments = [...(row.attachments ?? queuedAttachmentsById.get(cacheKey) ?? [])];
  await removeQueued(row.id, resolved);
  // Only a row the host actually let go of goes back to the composer.
  if (queuedMessages().some(item => item.id === row.id && (item.ownerDevice ?? "") === ownerDevice)) {
    return null;
  }
  queuedAttachmentsById.delete(cacheKey);
  return { content: row.content, attachments: cachedAttachments, referenceDraft: row.referenceDraft };
}

/** Hands a queued message back to the composer and drops it from the queue. */
export async function takeQueued(id: string, target?: QueueSessionTarget): Promise<string> {
  const entry = await takeQueuedEntry(id, target);
  return entry?.content ?? "";
}

/** Sends one queued message now: the host promotes it, steering a running turn. */
export async function sendQueuedNow(id: string, target?: QueueSessionTarget): Promise<void> {
  ensureCurrentConnection();
  const resolved = resolveTarget(target);
  if (!resolved) return;
  const { sessionId, ownerDevice, key, activeTurnId } = resolved;
  const row = queueRowFor(sessionId, ownerDevice, id);
  if (!row || row.status === "steering_pending") return;
  const operationId = beginQueueAction(key, "promote");
  const turnId = row.id.slice(row.id.indexOf("\u0000") + 1);
  const previous = queuedMessages();
  const next = previous.filter(item => item !== row);
  const connection = backendConnection();
  const seq = bumpSessionSeq(key);
  queuedMessages.set(next);
  setQueuedCount(sessionId, ownerDevice, next.filter(item => matchesSessionRow(item, sessionId, ownerDevice)).length);
  try {
    const snapshot = await callQueue(sessionId, ownerDevice, {
      action: "promote",
      turnId,
      operationId,
      expectedActiveTurnId: activeTurnId,
    });
    adoptSnapshot(sessionId, ownerDevice, snapshot, { connection });
  } catch {
    if (connection === backendConnection() && seq === (listSeqByKey.get(key) ?? 0)) {
      queuedMessages.set(previous);
      setQueuedCount(sessionId, ownerDevice, previous.filter(item => matchesSessionRow(item, sessionId, ownerDevice)).length);
    }
    showQueueActionNotice(key, operationId, tr("chat.queue.promoteRefused"));
  }
}

/**
 * Moves one queued message up or down the queue (`direction` of -1 or 1).
 *
 * The snapshot is read again first — support is negotiated from a fresh reply,
 * never remembered from an older one — and the reorder names the revision that
 * read was issued at, so a queue another surface changed in between is refused
 * instead of being overwritten.
 */
export async function moveQueued(id: string, direction: -1 | 1, target?: QueueSessionTarget): Promise<void> {
  ensureCurrentConnection();
  const resolved = resolveTarget(target);
  if (!resolved) return;
  const { sessionId, ownerDevice, key } = resolved;
  const row = queueRowFor(sessionId, ownerDevice, id);
  if (!row) return;
  const operationId = beginQueueAction(key, "reorder");
  const turnId = row.id.slice(row.id.indexOf("\u0000") + 1);
  const previous = queuedMessages();
  const connection = backendConnection();
  // Optimistically swap the two session rows immediately so reordering feels instant.
  const sessionIndices: number[] = [];
  previous.forEach((item, idx) => {
    if (matchesSessionRow(item, sessionId, ownerDevice)) sessionIndices.push(idx);
  });
  const localPos = sessionIndices.findIndex(idx => previous[idx]?.id === row.id);
  const targetPos = localPos + direction;
  if (localPos >= 0 && targetPos >= 0 && targetPos < sessionIndices.length) {
    const swapped = [...previous];
    const a = sessionIndices[localPos]!;
    const b = sessionIndices[targetPos]!;
    [swapped[a], swapped[b]] = [swapped[b]!, swapped[a]!];
    queuedMessages.set(swapped);
  }
  const seq = bumpSessionSeq(key);
  let snapshot: HostQueueSnapshot;
  try {
    snapshot = await callQueue(sessionId, ownerDevice, { action: "list" });
  } catch {
    if (connection === backendConnection() && seq === (listSeqByKey.get(key) ?? 0)) queuedMessages.set(previous);
    showQueueActionNotice(key, operationId, tr("chat.queue.listRefused"));
    return;
  }
  adoptSnapshot(sessionId, ownerDevice, snapshot, { fromListSeq: seq, connection });
  if (snapshot.supportsReorder !== true || typeof snapshot.revision !== "number") {
    showQueueActionNotice(key, operationId, tr("chat.queue.reorderUnsupported"));
    return;
  }
  const turnIds = queueForSession(sessionId, ownerDevice).map(item => item.id);
  const index = turnIds.indexOf(turnId);
  const dest = index + direction;
  // A row that left the queue, or an end already reached, has nothing to move.
  if (index < 0 || dest < 0 || dest >= turnIds.length) return;
  // "Move before" the row on the far side of the destination, so the moved row
  // lands where the press asked for; the end of the list is `null`.
  const beforeTurnId = direction < 0 ? turnIds[index - 1] : (turnIds[index + 2] ?? null);
  const reorderSeq = bumpSessionSeq(key);
  try {
    const updated = await callQueue(sessionId, ownerDevice, {
      action: "reorder",
      turnId,
      beforeTurnId,
      operationId,
      expectedRevision: snapshot.revision,
    });
    adoptSnapshot(sessionId, ownerDevice, updated, { connection });
  } catch {
    if (connection === backendConnection() && reorderSeq === (listSeqByKey.get(key) ?? 0)) {
      adoptSnapshot(sessionId, ownerDevice, snapshot, { connection });
    }
    showQueueActionNotice(key, operationId, tr("chat.queue.reorderRefused"));
  }
}

// Keep every pane's host queue synchronized whenever any caller submits a queued turn.
onTurnQueued(info => {
  recordQueuedFromSubmit(
    info.sessionId,
    info.turnId,
    info.content,
    info.attachmentCount,
    info.attachments,
    info.referenceDraft,
    info.deviceId,
  );
  void loadQueueForSession(info.sessionId, true, info.deviceId);
});

// Reactive subagent linkage and child-session runtime status store.
// Bridges live `agentic://subagent-session-linked` events, live child turn
// events (`runningTurns`, permissions, questions, terminal outcomes), and
// persisted `get_session_lineage` snapshots so SubagentCard always renders real
// backend state across desktop, remote workspaces, fleet peers, browser, and mobile.

import { batch, signal, untracked } from "nsh";
import { getSessionLineage, type SessionLineageEntry } from "./api";
import { fleetActive } from "./bridge";
import { pendingPermissions } from "./permissionStore";
import { failedAt } from "./sessionStatusStore";
import { runningTurns, sessionKey } from "./state";
import { questionPrompts } from "./userQuestionStore";

export interface LinkedSubagentRecord {
  childSessionId: string;
  deviceId: string;
  parentSessionId: string;
  parentSessionKey: string;
  parentToolCallId: string;
  agentType?: string;
  modelId?: string;
  focusedReviewDisplayLabel?: string;
  linkedAt: number;
}

export interface SubagentChildRuntime {
  status: "running" | "completed" | "failed" | "cancelled";
  startedAt?: number;
  finishedAt?: number;
  durationMs?: number;
}

/** `${parentSessionKey}|${parentToolCallId}` -> live linked subagent record. */
const linksByParentTool = signal<Record<string, LinkedSubagentRecord>>({});
/** `${childSessionKey}` -> `${parentSessionKey}|${parentToolCallId}` reverse lookup. */
const parentToolByChild = new Map<string, string>();
/** `${childSessionKey}` -> observed live turn lifecycle for child sessions. */
const childRuntimeByKey = signal<Record<string, SubagentChildRuntime>>({});
/** `${parentSessionKey}` -> hydrated lineage entries keyed by `parentToolCallId` and `sessionId`. */
const lineageByParentKey = signal<
  Record<
    string,
    {
      byToolCallId: Record<string, SessionLineageEntry>;
      bySessionId: Record<string, SessionLineageEntry>;
      byAgentId: Map<string, SessionLineageEntry>;
      loadedAt: number;
    }
  >
>({});

const lineageInFlight = new Set<string>();
const lineageLoadedKeys = new Set<string>();

function parentToolKey(parentSessionKey: string, parentToolCallId: string): string {
  return `${parentSessionKey}|${parentToolCallId}`;
}

function normalizedDevice(deviceId?: string): string {
  return fleetActive() ? (deviceId ?? "") : "";
}

/** Records a live `agentic://subagent-session-linked` backend event. */
export function linkSubagentSession(payload: {
  sessionId: string;
  parentSessionId: string;
  parentToolCallId: string;
  deviceId?: string;
  agentType?: string;
  modelId?: string;
  focusedReviewDisplayLabel?: string;
}): void {
  const childSessionId = payload.sessionId.trim();
  const parentSessionId = payload.parentSessionId.trim();
  const parentToolCallId = payload.parentToolCallId.trim();
  if (!childSessionId || !parentSessionId || !parentToolCallId) return;

  const device = normalizedDevice(payload.deviceId);
  const parentKey = sessionKey(parentSessionId, device);
  const childKey = sessionKey(childSessionId, device);
  const linkKey = parentToolKey(parentKey, parentToolCallId);
  const now = Date.now();

  batch(() => {
    parentToolByChild.set(childKey, linkKey);
    linksByParentTool.update(current => ({
      ...current,
      [linkKey]: {
        childSessionId,
        deviceId: device,
        parentSessionId,
        parentSessionKey: parentKey,
        parentToolCallId,
        ...(payload.agentType ? { agentType: payload.agentType } : {}),
        ...(payload.modelId ? { modelId: payload.modelId } : {}),
        ...(payload.focusedReviewDisplayLabel ? { focusedReviewDisplayLabel: payload.focusedReviewDisplayLabel } : {}),
        linkedAt: now,
      },
    }));
    // Mark child running immediately upon linkage until its first terminal turn event arrives.
    childRuntimeByKey.update(current => {
      const existing = current[childKey];
      if (existing?.status === "running") return current;
      return {
        ...current,
        [childKey]: {
          status: "running",
          startedAt: existing?.startedAt ?? now,
        },
      };
    });
  });
}

/** Records a live `dialog-turn-started` event for any session (tracks child subagent start time). */
export function recordSubagentTurnStarted(childSessionKey: string): void {
  if (!childSessionKey) return;
  const now = Date.now();
  childRuntimeByKey.update(current => {
    const existing = current[childSessionKey];
    if (existing?.status === "running" && existing.startedAt) return current;
    return {
      ...current,
      [childSessionKey]: {
        status: "running",
        startedAt: existing?.startedAt ?? now,
      },
    };
  });
}

/** Records a live terminal turn event (`completed` / `failed` / `cancelled` / `interrupted`) for a child session. */
export function recordSubagentTurnEnded(
  childSessionKey: string,
  kind: "completed" | "failed" | "cancelled" | "interrupted",
): void {
  if (!childSessionKey) return;
  const now = Date.now();
  const status = kind === "completed" ? "completed" : kind === "failed" ? "failed" : "cancelled";
  childRuntimeByKey.update(current => {
    const existing = current[childSessionKey];
    const startedAt = existing?.startedAt;
    const durationMs = typeof startedAt === "number" && startedAt > 0 ? Math.max(0, now - startedAt) : existing?.durationMs;
    return {
      ...current,
      [childSessionKey]: {
        status,
        ...(startedAt ? { startedAt } : {}),
        finishedAt: now,
        ...(durationMs !== undefined ? { durationMs } : {}),
      },
    };
  });
  const parentLinkKey = parentToolByChild.get(childSessionKey);
  if (parentLinkKey) {
    const parentKey = parentLinkKey.split("|")[0];
    if (parentKey) lineageLoadedKeys.delete(parentKey);
  }
}

/** Clears cached state when a session is deleted. */
export function forgetSubagentSession(targetSessionKey: string): void {
  if (!targetSessionKey) return;
  lineageLoadedKeys.delete(targetSessionKey);
  parentToolByChild.delete(targetSessionKey);
  batch(() => {
    childRuntimeByKey.update(current => {
      if (!(targetSessionKey in current)) return current;
      const next = { ...current };
      delete next[targetSessionKey];
      return next;
    });
    lineageByParentKey.update(current => {
      if (!(targetSessionKey in current)) return current;
      const next = { ...current };
      delete next[targetSessionKey];
      return next;
    });
  });
}

/** Invalidates the cached lineage snapshot for a parent session so the next check refreshes from the host. */
export function invalidateSessionLineage(parentSessionKey: string): void {
  if (!parentSessionKey) return;
  lineageLoadedKeys.delete(parentSessionKey);
}

/**
 * Hydrates `get_session_lineage` once per parent session when subagent calls
 * are displayed. Gracefully no-ops if the host does not support lineage or
 * fails, keeping cards responsive on older backends and headless test fixtures.
 */
export function ensureSessionLineageLoaded(
  parentSessionKey: string | null,
  parentSessionId: string | null,
  deviceId?: string,
  workspaceId?: string | null,
): void {
  if (!parentSessionKey || !parentSessionId) return;
  if (lineageLoadedKeys.has(parentSessionKey) || lineageInFlight.has(parentSessionKey)) return;
  lineageInFlight.add(parentSessionKey);
  const device = normalizedDevice(deviceId);
  void getSessionLineage(parentSessionId, workspaceId, device ? { target: device } : undefined)
    .then(snapshot => {
      lineageLoadedKeys.add(parentSessionKey);
      const list = snapshot?.entries ?? snapshot?.sessions;
      if (!Array.isArray(list)) return;
      const byToolCallId: Record<string, SessionLineageEntry> = {};
      const bySessionId: Record<string, SessionLineageEntry> = {};
      const byAgentId = new Map<string, SessionLineageEntry>();
      for (const entry of list) {
        if (!entry || typeof entry.sessionId !== "string" || !entry.sessionId.trim()) continue;
        bySessionId[entry.sessionId] = entry;
        if (entry.parentSessionId === parentSessionId && entry.agentId) {
          byAgentId.set(entry.agentId, entry);
        }
        if (typeof entry.parentToolCallId === "string" && entry.parentToolCallId.trim()) {
          byToolCallId[entry.parentToolCallId.trim()] = entry;
        }
      }
      lineageByParentKey.update(current => ({
        ...current,
        [parentSessionKey]: { byToolCallId, bySessionId, byAgentId, loadedAt: Date.now() },
      }));
    })
    .catch(() => {
      // Older hosts or minimal fixtures may not answer get_session_lineage;
      // mark loaded so we never hammer an unsupported command.
      lineageLoadedKeys.add(parentSessionKey);
    })
    .finally(() => {
      lineageInFlight.delete(parentSessionKey);
    });
}

/** Reactive read of the linked subagent record for a parent tool call. */
export function linkedSubagentForTool(
  parentSessionKey: string | null,
  parentToolCallId?: string,
): LinkedSubagentRecord | null {
  if (!parentSessionKey || !parentToolCallId) return null;
  return linksByParentTool()[parentToolKey(parentSessionKey, parentToolCallId)] ?? null;
}

/** Resolve a child by its tool or session link, or by its parent-scoped agent id for follow-ups. */
export function lineageEntryForSubagent(
  parentSessionKey: string | null,
  parentToolCallId?: string,
  childSessionId?: string,
  agentId?: string,
): SessionLineageEntry | null {
  if (!parentSessionKey) return null;
  const bucket = lineageByParentKey()[parentSessionKey];
  if (!bucket) return null;
  if (parentToolCallId && bucket.byToolCallId[parentToolCallId]) {
    return bucket.byToolCallId[parentToolCallId]!;
  }
  if (childSessionId && bucket.bySessionId[childSessionId]) {
    return bucket.bySessionId[childSessionId]!;
  }
  return !childSessionId && agentId ? bucket.byAgentId.get(agentId) ?? null : null;
}

/** Reactive read of live child session runtime status (running / waiting / completed / failed / cancelled). */
export function childSubagentRuntimeState(
  childSessionId: string,
  deviceId?: string,
): {
  status: "running" | "waiting" | "completed" | "failed" | "cancelled" | null;
  startedAt?: number;
  durationMs?: number;
} {
  if (!childSessionId) return { status: null };
  const device = normalizedDevice(deviceId);
  const childKey = sessionKey(childSessionId, device);

  const hasPermission = pendingPermissions().some(
    entry => entry.sessionId === childSessionId && (!fleetActive() || (entry.deviceId ?? "") === device),
  );
  const hasQuestion = questionPrompts().some(
    entry => entry.sessionId === childSessionId && (!fleetActive() || (entry.deviceId ?? "") === device),
  );
  const tracked = childRuntimeByKey()[childKey];
  if (hasPermission || hasQuestion) {
    return { status: "waiting", startedAt: tracked?.startedAt, durationMs: tracked?.durationMs };
  }
  if (runningTurns()[childKey]) {
    return { status: "running", startedAt: tracked?.startedAt, durationMs: tracked?.durationMs };
  }
  if (tracked) {
    return { status: tracked.status, startedAt: tracked.startedAt, durationMs: tracked.durationMs };
  }
  if (failedAt()[childKey]) {
    return { status: "failed" };
  }
  return { status: null };
}

/** Test helper: resets all subagent link & lineage caches cleanly between test runs. */
export function resetSubagentLinkStore(): void {
  lineageInFlight.clear();
  lineageLoadedKeys.clear();
  parentToolByChild.clear();
  batch(() => {
    if (Object.keys(untracked(linksByParentTool)).length) linksByParentTool.set({});
    if (Object.keys(untracked(childRuntimeByKey)).length) childRuntimeByKey.set({});
    if (Object.keys(untracked(lineageByParentKey)).length) lineageByParentKey.set({});
  });
}

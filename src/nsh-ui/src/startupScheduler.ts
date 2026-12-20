// Coordinates deferred post-hydration startup work so non-critical host RPCs
// (settings reconciliation, quick actions, model/mode catalogs, saved SSH
// profiles, prompt/attention trays) never contend with the first screen's
// critical path (`fleet_navigator` -> active `get_session_transcript_view`).

import { signal } from "nsh";
import { backendConnection } from "./bridge";
import type { BackendConnection } from "./backendConnection";

const DEFAULT_FALLBACK_MS = 2000;

let trackedConnection: BackendConnection | null = null;
const initialHydrationReady = signal(false);
let pendingTasks: Array<() => void> = [];
let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function syncConnectionEpoch(): BackendConnection {
  const current = backendConnection();
  if (trackedConnection !== current) {
    trackedConnection = current;
    initialHydrationReady.set(false);
    pendingTasks = [];
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  }
  return current;
}

function flushPending(): void {
  if (fallbackTimer !== null) {
    clearTimeout(fallbackTimer);
    fallbackTimer = null;
  }
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  const tasks = pendingTasks;
  pendingTasks = [];
  for (const task of tasks) {
    try {
      task();
    } catch (error) {
      console.warn("Deferred startup task failed:", error);
    }
  }
}

/** Whether the first workspace/transcript view for the active connection has settled. */
export function isInitialHydrationReady(): boolean {
  syncConnectionEpoch();
  return initialHydrationReady();
}

/** Marks the active connection's initial screen ready and flushes all deferred startup tasks. */
export function markInitialHydrationReady(connection: BackendConnection = backendConnection()): void {
  const current = syncConnectionEpoch();
  if (connection !== current || initialHydrationReady()) return;
  initialHydrationReady.set(true);
  if (fallbackTimer !== null) {
    clearTimeout(fallbackTimer);
    fallbackTimer = null;
  }
  if (pendingTasks.length === 0 || flushTimer !== null) return;
  // Yield one frame so the hydrated transcript paints before Tier-2 RPCs run.
  flushTimer = setTimeout(() => {
    flushTimer = null;
    if (backendConnection() === connection) flushPending();
  }, 16);
}

/**
 * Runs `task` immediately once the active connection's initial screen has
 * hydrated, or after `fallbackMs` (whichever comes first). Returns a cancel
 * callback suitable for `cleanup(...)`.
 */
export function runAfterInitialHydration(task: () => void, fallbackMs = DEFAULT_FALLBACK_MS): () => void {
  const connection = syncConnectionEpoch();
  if (initialHydrationReady()) {
    task();
    return () => undefined;
  }
  let cancelled = false;
  const wrapped = () => {
    if (cancelled || backendConnection() !== connection) return;
    task();
  };
  pendingTasks.push(wrapped);
  if (fallbackTimer === null) {
    fallbackTimer = setTimeout(() => {
      fallbackTimer = null;
      markInitialHydrationReady(connection);
    }, fallbackMs);
  }
  return () => {
    cancelled = true;
    const idx = pendingTasks.indexOf(wrapped);
    if (idx >= 0) pendingTasks.splice(idx, 1);
  };
}

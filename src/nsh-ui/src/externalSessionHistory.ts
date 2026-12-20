import { batch, computed, signal, untracked } from "nsh";
import type { ExternalTranscriptHistory } from "./api";
import type { ComposerDraft } from "./composerDraftStore";
import { backendConnection } from "./bridge";
import { activeSessionKey, secondarySessionKey } from "./sessionIdentity";

export const EXTERNAL_SESSION_NAMES: Readonly<Record<string, string>> = {
  codex: "Codex",
  cursor: "Cursor",
  zcode: "Zcode",
  "claude-code": "Claude Code",
  opencode: "OpenCode",
  pi: "Pi",
  "deepseek-harness": "DeepSeek Harness",
};

type HistoryEntry = {
  key: string;
  connection: ReturnType<typeof backendConnection>;
  history: ExternalTranscriptHistory;
} | null;

// A continuation belongs to its source session even when that session moves panes.
type Connection = ReturnType<typeof backendConnection>;
const continuing = signal<ReadonlyMap<Connection, ReadonlySet<string>>>(new Map());

export function beginExternalContinuation(key: string): (() => void) | null {
  const connection = backendConnection();
  const current = untracked(continuing);
  const keys = current.get(connection);
  if (keys?.has(key)) return null;
  continuing.set(new Map(current).set(connection, new Set(keys).add(key)));
  return () => continuing.update(active => {
    const next = new Map(active);
    const remaining = new Set(active.get(connection));
    remaining.delete(key);
    if (remaining.size) next.set(connection, remaining);
    else next.delete(connection);
    return next;
  });
}

function historyFor(sessionKey: () => string | null) {
  const entry = signal<HistoryEntry>(null);
  const creating = computed(() => {
    const key = sessionKey();
    return key && continuing().get(backendConnection())?.has(key) ? key : null;
  });
  const history = computed(() => {
    const current = entry();
    return current && current.key === sessionKey() && current.connection === backendConnection()
      ? current.history
      : null;
  });
  return {
    entry,
    publicApi: {
      history,
      creating,
      update: (key: string, data?: ExternalTranscriptHistory) =>
        entry.set(data ? { key, connection: backendConnection(), history: data } : null),
      clear: () => entry.set(null),
    },
  };
}

const primaryHistorySlot = historyFor(activeSessionKey);
const secondaryHistorySlot = historyFor(secondarySessionKey);

export const primaryExternalHistory = primaryHistorySlot.publicApi;
export const secondaryExternalHistory = secondaryHistorySlot.publicApi;

/** Exchanges primary and secondary external-history banners in place on split swap. */
export function swapExternalHistory(): void {
  batch(() => {
    const pEntry = untracked(primaryHistorySlot.entry);
    const sEntry = untracked(secondaryHistorySlot.entry);
    primaryHistorySlot.entry.set(sEntry);
    secondaryHistorySlot.entry.set(pEntry);
  });
}

/** Moves the secondary pane's external-history banner into the primary pane on Pane 0 close. */
export function promoteSecondaryExternalHistory(): void {
  batch(() => {
    const sEntry = untracked(secondaryHistorySlot.entry);
    primaryHistorySlot.entry.set(sEntry);
    secondaryHistorySlot.entry.set(null);
  });
}

// An RPC can fail after the owner creates the branch. Keep the submission ID
// for the same recovered draft and viewed turn so Retry reuses that branch.
const attempts = new WeakMap<ComposerDraft, { turn: string; id: string }>();

export function externalSubmissionId(draft: ComposerDraft, turn: string, createId: () => string): string {
  const previous = attempts.get(draft);
  if (previous?.turn === turn) return previous.id;
  const id = createId();
  attempts.set(draft, { turn, id });
  return id;
}

export const externalSessionPreferencesChanged = signal<{ deviceId: string; revision: number } | null>(null);
export function notifyExternalSessionPreferencesChanged(deviceId: string | null): void {
  externalSessionPreferencesChanged.update(previous => ({ deviceId: deviceId ?? "", revision: (previous?.revision ?? 0) + 1 }));
}

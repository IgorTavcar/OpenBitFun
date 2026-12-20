import { computed, signal, untracked, type Signal } from "nsh";
import type { ImageAttachment, FileAttachment } from "./attachmentStore";
import type { BackendConnection } from "./backendConnection";
import { backendConnection } from "./bridge";
import { activeSessionKey, secondarySessionKey } from "./sessionIdentity";
import type { SessionReferenceCandidate } from "./sessionReferences";
import type { AcpHandoffDraft } from "./acpHandoff";

export interface ComposerDraft {
  text: string;
  acpHandoff?: AcpHandoffDraft;
  images: ImageAttachment[];
  files: FileAttachment[];
  references: SessionReferenceCandidate[];
}

interface DraftEntry {
  value: Signal<ComposerDraft>;
  retired: boolean;
}

interface ConnectionDraftStore {
  entries: Map<string | symbol, DraftEntry>;
  version: Signal<number>;
}

export interface ComposerDraftTarget {
  connection: BackendConnection;
  read: () => ComposerDraft;
  update: (update: (draft: ComposerDraft) => ComposerDraft) => ComposerDraft;
  isVisible: () => boolean;
}

const MAX_CONNECTION_DRAFTS = 64;
const EMPTY_DRAFT: ComposerDraft = Object.freeze({ text: "", images: [], files: [], references: [] });

// The controller's failover transport stays installed across entry changes.
// A separately installed connection gets its own drafts, including legacy
// session ids that carry no device id. Drafts live in memory as in main.
const connections = new WeakMap<BackendConnection, ConnectionDraftStore>();

function storeFor(connection: BackendConnection): ConnectionDraftStore {
  let store = connections.get(connection);
  if (!store) {
    store = { entries: new Map(), version: signal(0) };
    connections.set(connection, store);
  }
  return store;
}

function isDraftEmpty(draft: ComposerDraft): boolean {
  return !draft.acpHandoff && !draft.text && draft.images.length === 0 && draft.files.length === 0 && draft.references.length === 0;
}

function evictExcessDrafts(store: ConnectionDraftStore, keepKey: string | symbol): void {
  if (store.entries.size <= MAX_CONNECTION_DRAFTS) return;
  const active = untracked(activeSessionKey);
  const secondary = untracked(secondarySessionKey);
  for (const [key, entry] of store.entries) {
    if (store.entries.size <= MAX_CONNECTION_DRAFTS) break;
    if (key === keepKey || key === active || key === secondary) continue;
    entry.retired = true;
    store.entries.delete(key);
    entry.value.set(emptyDraft());
  }
}

/** Only the controller can protect text and attachments it has not submitted yet. */
export function sessionsWithDrafts(deviceId: string): string[] {
  const prefix = `${deviceId}/`;
  const ids: string[] = [];
  const store = storeFor(backendConnection());
  store.version();
  for (const [key, entry] of store.entries) {
    if (typeof key !== "string" || !key.startsWith(prefix)) continue;
    const draft = entry.value();
    if (!isDraftEmpty(draft)) {
      ids.push(key.slice(prefix.length));
    }
  }
  return ids;
}

function emptyDraft(): ComposerDraft {
  return { text: "", images: [], files: [], references: [] };
}

function ensureDraftEntry(connection: BackendConnection, key: string | symbol): DraftEntry {
  const store = storeFor(connection);
  let entry = store.entries.get(key);
  if (!entry) {
    entry = { value: signal(emptyDraft()), retired: false };
    store.entries.set(key, entry);
    evictExcessDrafts(store, key);
    store.version.update(n => n + 1);
  }
  return entry;
}

function captureDraft(session: string | symbol, visible: () => boolean): ComposerDraftTarget {
  const connection = backendConnection();
  const store = storeFor(connection);
  const read = (): ComposerDraft => {
    const entry = store.entries.get(session);
    if (!entry) {
      store.version();
      return EMPTY_DRAFT;
    }
    return entry.value();
  };
  return {
    connection,
    read,
    update: change => untracked(() => {
      const existing = store.entries.get(session);
      if (existing?.retired) return existing.value();
      const current = existing ? existing.value() : EMPTY_DRAFT;
      const next = change(current);
      if (next === current) return current;
      if (isDraftEmpty(next)) {
        if (existing) {
          store.entries.delete(session);
          existing.value.set(EMPTY_DRAFT);
          store.version.update(n => n + 1);
        }
        return EMPTY_DRAFT;
      }
      const entry = existing ?? ensureDraftEntry(connection, session);
      entry.value.set(next);
      return next;
    }),
    isVisible: () => {
      const entry = store.entries.get(session);
      return (!entry || !entry.retired) && backendConnection() === connection && visible();
    },
  };
}

export function captureSessionDraft(session: string): ComposerDraftTarget {
  return captureDraft(session, () => activeSessionKey() === session || secondarySessionKey() === session);
}

function composerFor(readSession: () => string | null) {
  const unbound = Symbol();
  const key = () => readSession() ?? unbound;
  const capture = () => {
    const session = key();
    return captureDraft(session, () => key() === session);
  };
  function field<K extends keyof ComposerDraft>(name: K): Signal<ComposerDraft[K]> {
    const read = computed(() => {
      const store = storeFor(backendConnection());
      const entry = store.entries.get(key());
      if (!entry) {
        store.version();
        return EMPTY_DRAFT[name];
      }
      return entry.value()[name];
    });
    const update = (change: (value: ComposerDraft[K]) => ComposerDraft[K]) => {
      capture().update(draft => {
        const next = change(draft[name]);
        return next === draft[name] ? draft : { ...draft, [name]: next };
      });
    };
    return Object.assign(read, { set: (value: ComposerDraft[K]) => update(() => value), update });
  }
  return { text: field("text"), images: field("images"), files: field("files"), references: field("references"),
    acpHandoff: field("acpHandoff"), capture };
}

export const primaryComposerDraft = composerFor(activeSessionKey);
export const secondaryComposerDraft = composerFor(secondarySessionKey);

/** Apply an optimistic draft change. A later edit invalidates its recovery snapshot. */
export function stageComposerChange(target: ComposerDraftTarget, patch: Partial<ComposerDraft>): () => void {
  if (Object.keys(patch).length === 0) return () => undefined;
  const before = target.read();
  const cleared = target.update(draft => ({ ...draft, ...patch }));
  return () => target.update(draft => draft === cleared ? before : draft);
}

/** Preserve a failed first submission in the branch when the UI opens it. */
export function transferComposerDraft(
  source: ComposerDraftTarget,
  destination: ComposerDraftTarget,
  draft: ComposerDraft,
): void {
  if (source.read() !== draft || source.connection !== destination.connection || !destination.isVisible()) return;
  const next = destination.update(current =>
    !isDraftEmpty(current) ? current : draft,
  );
  if (next === draft) source.update(current => current === draft ? emptyDraft() : current);
}

export function forgetComposerDraft(sessionKey: string, connection = backendConnection()): void {
  const store = storeFor(connection);
  const entry = store.entries.get(sessionKey);
  if (!entry) return;
  entry.retired = true;
  store.entries.delete(sessionKey);
  entry.value.set(emptyDraft());
  store.version.update(n => n + 1);
}

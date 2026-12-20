// Unified per-pane transcript window state machine shared by Primary (Pane 0)
// and Secondary Split (Pane 1).
//
// Invariants:
// 1. Session transitions, resets, and pane transfers bump `sessionEpoch` once
//    through one choke point — never via ad-hoc `turns.set([])` mutations.
// 2. Tail sync (`loadTail`) and backward history pagination (`loadEarlier` /
//    idle backfill) operate on disjoint ends of the same session window:
//    - `loadTail` is fenced by `(sessionEpoch, tailSeq)` and NEVER cancels or
//      invalidates an in-flight `loadEarlier` page for the same session.
//    - `loadEarlier` is fenced by `(sessionEpoch, earlierSeq)` and NEVER
//      cancels a tail sync.
// 3. Both operations re-read the live `turns()` signal AFTER awaiting IPC so
//    concurrent tail updates and prepended history pages never overwrite each
//    other with stale pre-await snapshots.
// 4. A same-session `mode: "full"` tail read reconciles its boundary against
//    already-loaded earlier turns when the session was not rewritten, avoiding
//    silent truncation back to a small tail window.
// 5. Unsettled in-progress turns never starve initial settled history or skew
//    backfill item budgets.

import { batch, signal, untracked, type Signal } from "nsh";
import type { SessionTranscriptView, TranscriptTurnView } from "../api";

/**
 * Progressive transcript loading constants:
 * 1. Open on the newest `INITIAL_FAST_TURN_COUNT` turns for instant first paint.
 * 2. Smoothly backfill small `BACKFILL_TURN_BATCH` chunks up to
 *    `INITIAL_BACKFILL_TARGET` while idle at the bottom.
 * 3. Load `TURN_WINDOW_STEP` earlier turns per page on scroll-up / "Load earlier".
 */
export const INITIAL_FAST_TURN_COUNT = 2;
export const BACKFILL_TURN_BATCH = 4;
export const INITIAL_BACKFILL_TARGET = 10;
/** Stop automatic idle backfill once the loaded settled tail already holds enough items to fill several screens. */
export const INITIAL_BACKFILL_MAX_ITEMS = 120;
export const BACKFILL_DELAY_MS = 160;
export const TURN_WINDOW_STEP = 10;
export const TAIL_REFRESH_MIN_LIMIT = 6;
/** Average items per turn above which manual "Load earlier" uses a smaller turn page. */
const HEAVY_TURN_AVG_ITEMS = 40;
/** Minimum cooldown (ms) after a failed scroll-driven earlier read before automatic retry. */
const EARLIER_ERROR_COOLDOWN_MS = 1500;
/** Ceiling for full same-session refreshes when no cursor is usable. */
const FULL_REFRESH_MAX_LIMIT = 30;

export interface TranscriptWindowCursor {
  sessionKey: string;
  cursor: string;
}

export interface TranscriptWindowSnapshot {
  turns: TranscriptTurnView[];
  turnsLoading: boolean;
  cursor: TranscriptWindowCursor | null;
  hasEarlier: boolean;
  transcriptNotice: string;
}

export interface TailReconcileResult {
  turns: TranscriptTurnView[];
  hasEarlier: boolean;
  unchanged: boolean;
  missingAnchor: boolean;
  preservedPrefix: boolean;
}

/** Counts total display items across a list of turns (1 user bubble + assistant items per turn). */
export function countTranscriptItems(turns: ReadonlyArray<TranscriptTurnView>): number {
  let total = 0;
  for (const turn of turns) {
    total += 1 + (Array.isArray(turn.items) ? turn.items.length : 0);
  }
  return total;
}

/** Returns settled turns (`settled !== false`), excluding in-progress shells. */
export function settledTurnsOf(turns: ReadonlyArray<TranscriptTurnView>): TranscriptTurnView[] {
  return turns.filter(turn => turn.settled !== false);
}

/** Counts settled turns (`settled !== false`) without allocating a filtered copy. */
function countSettledTurns(turns: ReadonlyArray<TranscriptTurnView>): number {
  let count = 0;
  for (let i = 0; i < turns.length; i += 1) {
    if (turns[i]!.settled !== false) count += 1;
  }
  return count;
}

/**
 * Whether idle auto-backfill should fetch another small page of earlier turns.
 * Single-pass, zero-allocation evaluation over settled history so an active
 * streaming turn neither counts as loaded history nor inflates the item budget.
 */
export function shouldAutoBackfillTurns(turns: ReadonlyArray<TranscriptTurnView>): boolean {
  if (turns.length === 0) return false;
  let settledCount = 0;
  let settledItems = 0;
  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i]!;
    if (turn.settled === false) continue;
    settledCount += 1;
    if (settledCount >= INITIAL_BACKFILL_TARGET) return false;
    settledItems += 1 + (Array.isArray(turn.items) ? turn.items.length : 0);
    if (settledItems >= INITIAL_BACKFILL_MAX_ITEMS) return false;
  }
  return true;
}

/** Picks an adaptive page size for upward history loads so dense agent turns don't pull 10 multi-MB files at once. */
export function earlierPageSizeFor(turns: ReadonlyArray<TranscriptTurnView>): number {
  if (turns.length === 0) return TURN_WINDOW_STEP;
  let settledCount = 0;
  let settledItems = 0;
  let totalItems = 0;
  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i]!;
    const items = 1 + (Array.isArray(turn.items) ? turn.items.length : 0);
    totalItems += items;
    if (turn.settled !== false) {
      settledCount += 1;
      settledItems += items;
    }
  }
  const avg = settledCount > 0 ? settledItems / settledCount : totalItems / turns.length;
  return avg >= HEAVY_TURN_AVG_ITEMS ? BACKFILL_TURN_BATCH : TURN_WINDOW_STEP;
}

export function earliestTurnIndexOf(turns: ReadonlyArray<TranscriptTurnView>): number | undefined {
  let min: number | undefined;
  for (const turn of turns) {
    if (typeof turn.turnIndex === "number" && Number.isFinite(turn.turnIndex)) {
      min = min === undefined ? turn.turnIndex : Math.min(min, turn.turnIndex);
    }
  }
  return min;
}

/** Prepends an older page onto `existing` without duplicating or reordering turns. */
export function mergePrependedTurns(
  older: ReadonlyArray<TranscriptTurnView>,
  existing: ReadonlyArray<TranscriptTurnView>,
): TranscriptTurnView[] {
  if (older.length === 0) return [...existing];
  const seenIndices = new Set<number>();
  const seenIds = new Set<string>();
  for (const turn of existing) {
    if (typeof turn.turnIndex === "number" && Number.isFinite(turn.turnIndex)) {
      seenIndices.add(turn.turnIndex);
    }
    if (turn.turnId) seenIds.add(turn.turnId);
  }
  const uniqueOlder: TranscriptTurnView[] = [];
  for (const turn of older) {
    if (typeof turn.turnIndex === "number" && Number.isFinite(turn.turnIndex) && seenIndices.has(turn.turnIndex)) {
      continue;
    }
    if (turn.turnId && seenIds.has(turn.turnId)) continue;
    if (typeof turn.turnIndex === "number" && Number.isFinite(turn.turnIndex)) {
      seenIndices.add(turn.turnIndex);
    }
    if (turn.turnId) seenIds.add(turn.turnId);
    uniqueOlder.push(turn);
  }
  if (uniqueOlder.length === 0) return [...existing];
  const combined = [...uniqueOlder, ...existing];
  for (let i = 1; i < combined.length; i += 1) {
    if (combined[i]!.turnIndex < combined[i - 1]!.turnIndex) {
      combined.sort((a, b) => a.turnIndex - b.turnIndex);
      break;
    }
  }
  return combined;
}

/**
 * Reconciles a tail transcript view (`mode: "after"` or `mode: "full"`) against
 * the window's latest loaded turns (always read AFTER awaiting IPC).
 */
export function reconcileTailView(
  current: ReadonlyArray<TranscriptTurnView>,
  currentHasEarlier: boolean,
  view: SessionTranscriptView,
  options?: { allowPrefixPreserve?: boolean },
): TailReconcileResult {
  const incoming = Array.isArray(view.turns) ? view.turns : [];

  if (view.mode === "after") {
    const keptThrough = view.keptThroughIndex ?? -1;
    if (!current.some(turn => turn.turnIndex === keptThrough)) {
      return {
        turns: [...current],
        hasEarlier: currentHasEarlier,
        unchanged: false,
        missingAnchor: true,
        preservedPrefix: false,
      };
    }
    const unchanged =
      incoming.length === 0 &&
      current.length > 0 &&
      current.every(turn => turn.turnIndex <= keptThrough);
    if (unchanged) {
      return {
        turns: [...current],
        hasEarlier: currentHasEarlier,
        unchanged: true,
        missingAnchor: false,
        preservedPrefix: true,
      };
    }
    const kept = current.filter(turn => turn.turnIndex <= keptThrough);
    const merged = mergePrependedTurns(kept, incoming);
    return {
      turns: merged,
      hasEarlier: currentHasEarlier,
      unchanged: false,
      missingAnchor: false,
      preservedPrefix: true,
    };
  }

  // `mode === "full"` (or unknown fallback mode treated as full).
  if (incoming.length === 0) {
    return {
      turns: [],
      hasEarlier: false,
      unchanged: current.length === 0,
      missingAnchor: false,
      preservedPrefix: false,
    };
  }

  if (!view.hasEarlier) {
    return {
      turns: incoming,
      hasEarlier: false,
      unchanged: false,
      missingAnchor: false,
      preservedPrefix: false,
    };
  }

  // When a bounded full tail read returns a suffix of the same session (e.g.
  // after cursor fallback or concurrent upward pagination), preserve already-
  // loaded earlier turns if the boundary proves history before it is intact.
  if (options?.allowPrefixPreserve && current.length > 0) {
    const firstIncoming = incoming[0]!;
    const firstIndex = firstIncoming.turnIndex;
    const olderPrefix = current.filter(turn => turn.turnIndex < firstIndex);
    if (olderPrefix.length > 0) {
      const boundaryMatch = current.some(
        turn =>
          turn.turnIndex === firstIndex &&
          Boolean(turn.turnId) &&
          turn.turnId === firstIncoming.turnId,
      );
      const lastOlder = olderPrefix[olderPrefix.length - 1]!;
      const contiguousAppend =
        !current.some(turn => turn.turnIndex >= firstIndex) &&
        lastOlder.settled !== false &&
        lastOlder.turnIndex + 1 === firstIndex;

      if (boundaryMatch || contiguousAppend) {
        return {
          turns: mergePrependedTurns(olderPrefix, incoming),
          hasEarlier: currentHasEarlier,
          unchanged: false,
          missingAnchor: false,
          preservedPrefix: true,
        };
      }
    }
  }

  return {
    turns: incoming,
    hasEarlier: Boolean(view.hasEarlier),
    unchanged: false,
    missingAnchor: false,
    preservedPrefix: false,
  };
}

export interface TranscriptWindowConfig {
  getSessionKey: () => string | null;
  getSessionId: () => string | null;
  getDeviceId: () => string;
  isActive?: () => boolean;
  resolveWorkspaceId: (sessionId: string, deviceId: string) => string | null;
  hasActiveTurn: (sessionId: string, key: string) => boolean;
  fetchView: (params: {
    sessionId: string;
    workspaceId: string;
    deviceId: string;
    limit?: number;
    cursor?: string;
    beforeTurnIndex?: number;
    refreshExternalHistory?: boolean;
  }) => Promise<SessionTranscriptView>;
  runTailStep: (step: () => Promise<void>, options?: { silent?: boolean }) => Promise<void>;
  isMissingTranscriptCommand: (error: unknown) => boolean;
  outdatedHostMessage: () => string;
  onTurnsReceived?: (
    turns: TranscriptTurnView[],
    meta: { sessionId: string; workspaceId: string; deviceId: string; isBeforePage: boolean },
  ) => void;
  /** Start a read fence. A newer live turn can supersede metadata and replay,
   * while the historical rows in this response are still useful. */
  beginMetadataRead?: (key: string) => (view: SessionTranscriptView) => boolean;
  onTailCommit?: (context: {
    sessionId: string;
    key: string;
    deviceId: string;
    workspaceId: string;
    view: SessionTranscriptView;
    turns: TranscriptTurnView[];
    customOnCommit?: (loaded: TranscriptTurnView[]) => void;
  }) => void;
  afterTailCommit?: (context: {
    sessionId: string;
    key: string;
    deviceId: string;
    view: SessionTranscriptView;
    turns: TranscriptTurnView[];
  }) => void;
  onTailSettled?: () => void;
  now?: () => number;
  backfillDelayMs?: number;
}

export interface TranscriptWindow {
  readonly turns: Signal<TranscriptTurnView[]>;
  readonly loading: Signal<boolean>;
  readonly hasEarlierRaw: Signal<boolean>;
  readonly loadingEarlier: Signal<boolean>;
  readonly notice: Signal<string>;
  hasEarlier(): boolean;
  getCursor(): TranscriptWindowCursor | null;
  setAutoBackfillGuard(guard: (() => boolean) | null): void;
  reset(options?: {
    turns?: TranscriptTurnView[];
    hasEarlier?: boolean;
    loading?: boolean;
    clearNotice?: boolean;
  }): void;
  snapshot(): TranscriptWindowSnapshot;
  restore(snapshot: TranscriptWindowSnapshot): void;
  resumeAutoBackfillIfNeeded(options?: { onlyIfPaused?: boolean }): void;
  canLoadEarlierNow(options?: { force?: boolean }): boolean;
  loadTail(
    sessionId: string,
    options?: {
      silent?: boolean;
      refreshExternalHistory?: boolean;
      workspaceId?: string;
      onCommit?: (loaded: TranscriptTurnView[]) => void;
    },
  ): Promise<TranscriptTurnView[] | null>;
  loadEarlier(options?: { force?: boolean }): Promise<void>;
  dispose(): void;
}

export function createTranscriptWindow(config: TranscriptWindowConfig): TranscriptWindow {
  const turns = signal<TranscriptTurnView[]>([]);
  const loading = signal<boolean>(false);
  const hasEarlierRaw = signal<boolean>(false);
  const loadingEarlier = signal<boolean>(false);
  const notice = signal<string>("");

  const now = config.now ?? (() => Date.now());
  const backfillDelayMs = config.backfillDelayMs ?? BACKFILL_DELAY_MS;
  const isActive = config.isActive ?? (() => true);

  let sessionEpoch = 0;
  let tailSeq = 0;
  let earlierSeq = 0;
  let cursor: TranscriptWindowCursor | null = null;
  let earlierInFlight = false;
  let earlierInFlightEpoch = -1;
  let inFlightEarlierPromise: Promise<void> | null = null;
  let inFlightPromotedToManual = false;
  let backfillTimer: ReturnType<typeof setTimeout> | null = null;
  let backfillPausedByGuard = false;
  let autoBackfillGuard: (() => boolean) | null = null;
  let lastEarlierErrorAt = Number.NEGATIVE_INFINITY;

  const cancelBackfill = () => {
    if (backfillTimer !== null) {
      clearTimeout(backfillTimer);
      backfillTimer = null;
    }
  };

  const bumpEpoch = () => {
    cancelBackfill();
    sessionEpoch += 1;
    tailSeq += 1;
    earlierSeq += 1;
    earlierInFlight = false;
    earlierInFlightEpoch = -1;
    inFlightEarlierPromise = null;
    inFlightPromotedToManual = false;
    backfillPausedByGuard = false;
    lastEarlierErrorAt = Number.NEGATIVE_INFINITY;
  };

  const reset = (options?: {
    turns?: TranscriptTurnView[];
    hasEarlier?: boolean;
    loading?: boolean;
    clearNotice?: boolean;
  }) => {
    bumpEpoch();
    cursor = null;
    batch(() => {
      hasEarlierRaw.set(options?.hasEarlier ?? false);
      loadingEarlier.set(false);
      turns.set(options?.turns ?? []);
      loading.set(options?.loading ?? false);
      if (options?.clearNotice !== false) notice.set("");
    });
  };

  const snapshot = (): TranscriptWindowSnapshot => ({
    turns: untracked(turns),
    turnsLoading: untracked(loading),
    cursor,
    hasEarlier: untracked(hasEarlierRaw),
    transcriptNotice: untracked(notice),
  });

  const restore = (incoming: TranscriptWindowSnapshot) => {
    bumpEpoch();
    cursor = incoming.cursor;
    batch(() => {
      hasEarlierRaw.set(incoming.hasEarlier);
      loadingEarlier.set(false);
      turns.set(incoming.turns);
      loading.set(incoming.turnsLoading);
      notice.set(incoming.transcriptNotice);
    });
  };

  const scheduleBackfill = (
    sessionId: string,
    key: string,
    epoch: number,
    options?: { immediate?: boolean; ignoreFollowGuard?: boolean },
  ) => {
    cancelBackfill();
    if (!isActive() || epoch !== sessionEpoch || config.getSessionKey() !== key) return;
    if (!untracked(hasEarlierRaw)) return;
    if (!shouldAutoBackfillTurns(untracked(turns))) return;
    const delay = options?.immediate ? 0 : backfillDelayMs;
    const run = () => {
      backfillTimer = null;
      if (!isActive() || epoch !== sessionEpoch || config.getSessionKey() !== key) return;
      if (earlierInFlight || !untracked(hasEarlierRaw)) return;
      const currentTurns = untracked(turns);
      if (!shouldAutoBackfillTurns(currentTurns)) return;
      const needsImmediateHistory = countSettledTurns(currentTurns) === 0;
      if (!options?.ignoreFollowGuard && !needsImmediateHistory && autoBackfillGuard && !autoBackfillGuard()) {
        backfillPausedByGuard = true;
        return;
      }
      backfillPausedByGuard = false;
      void fetchEarlierPage(sessionId, key, BACKFILL_TURN_BATCH, {
        isAutoBackfill: true,
        expectedEpoch: epoch,
      });
    };
    backfillTimer = setTimeout(run, delay);
  };

  const fetchEarlierPage = (
    sessionId: string,
    key: string,
    pageSize: number,
    options: { isAutoBackfill: boolean; expectedEpoch?: number; workspaceId?: string },
  ): Promise<void> => {
    const epoch = options.expectedEpoch ?? sessionEpoch;
    if (!isActive() || epoch !== sessionEpoch || config.getSessionKey() !== key) {
      return Promise.resolve();
    }

    if (earlierInFlight && earlierInFlightEpoch === epoch && inFlightEarlierPromise) {
      if (!options.isAutoBackfill) {
        inFlightPromotedToManual = true;
        loadingEarlier.set(true);
        return inFlightEarlierPromise.finally(() => {
          if (epoch === sessionEpoch && !earlierInFlight) {
            loadingEarlier.set(false);
          }
        });
      }
      return inFlightEarlierPromise;
    }

    const deviceId = config.getDeviceId();
    const workspaceId = options.workspaceId || config.resolveWorkspaceId(sessionId, deviceId);
    if (!workspaceId) return Promise.resolve();

    const currentTurns = untracked(turns);
    const earliest = earliestTurnIndexOf(currentTurns);
    if (earliest === undefined || earliest === 0) {
      if (earliest === 0) hasEarlierRaw.set(false);
      return Promise.resolve();
    }

    const reqSeq = ++earlierSeq;
    const isCurrent = () =>
      isActive() &&
      epoch === sessionEpoch &&
      reqSeq === earlierSeq &&
      config.getSessionKey() === key;

    earlierInFlight = true;
    earlierInFlightEpoch = epoch;
    inFlightPromotedToManual = !options.isAutoBackfill;
    if (!options.isAutoBackfill) {
      loadingEarlier.set(true);
    }

    const run = (async () => {
      try {
        const view = await config.fetchView({
          sessionId,
          workspaceId,
          deviceId,
          limit: pageSize,
          beforeTurnIndex: earliest,
        });
        if (!isCurrent()) return;
        const older = Array.isArray(view.turns) ? view.turns : [];
        config.onTurnsReceived?.(older, { sessionId, workspaceId, deviceId, isBeforePage: true });
        if (view.mode !== "before") return;
        const more = Boolean(view.hasEarlier) && older.length > 0;
        lastEarlierErrorAt = Number.NEGATIVE_INFINITY;
        batch(() => {
          if (older.length > 0) {
            turns.set(mergePrependedTurns(older, untracked(turns)));
          }
          hasEarlierRaw.set(more);
        });
        if (
          options.isAutoBackfill &&
          !inFlightPromotedToManual &&
          more &&
          older.length > 0 &&
          shouldAutoBackfillTurns(untracked(turns))
        ) {
          scheduleBackfill(sessionId, key, epoch);
        }
      } catch (error) {
        if (isCurrent()) {
          lastEarlierErrorAt = now();
          if (inFlightPromotedToManual) throw error;
        }
      } finally {
        if (epoch === sessionEpoch && reqSeq === earlierSeq) {
          earlierInFlight = false;
          earlierInFlightEpoch = -1;
          inFlightEarlierPromise = null;
          inFlightPromotedToManual = false;
          loadingEarlier.set(false);
        }
      }
    })();

    inFlightEarlierPromise = run;
    return run;
  };

  const resumeAutoBackfillIfNeeded = (options?: { onlyIfPaused?: boolean }) => {
    if (options?.onlyIfPaused && !backfillPausedByGuard) return;
    if (!isActive()) return;
    const sessionId = untracked(config.getSessionId);
    const key = untracked(config.getSessionKey);
    if (!sessionId || !key) return;
    backfillPausedByGuard = false;
    if (earlierInFlight || backfillTimer !== null) return;
    if (!untracked(hasEarlierRaw)) return;
    if (!shouldAutoBackfillTurns(untracked(turns))) return;
    scheduleBackfill(sessionId, key, sessionEpoch);
  };

  const canLoadEarlierNow = (options?: { force?: boolean }): boolean => {
    if (!isActive()) return false;
    const sessionId = untracked(config.getSessionId);
    const key = untracked(config.getSessionKey);
    if (!sessionId || !key || !untracked(hasEarlierRaw)) return false;
    if (!options?.force && now() - lastEarlierErrorAt < EARLIER_ERROR_COOLDOWN_MS) {
      return false;
    }
    return true;
  };

  const loadEarlier = async (options?: { force?: boolean }): Promise<void> => {
    if (!canLoadEarlierNow(options)) return;
    const sessionId = untracked(config.getSessionId)!;
    const key = untracked(config.getSessionKey)!;
    backfillPausedByGuard = false;
    cancelBackfill();
    await fetchEarlierPage(sessionId, key, earlierPageSizeFor(untracked(turns)), {
      isAutoBackfill: false,
      expectedEpoch: sessionEpoch,
    });
  };

  const loadTail = async (
    sessionId: string,
    options?: {
      silent?: boolean;
      refreshExternalHistory?: boolean;
      workspaceId?: string;
      onCommit?: (loaded: TranscriptTurnView[]) => void;
    },
  ): Promise<TranscriptTurnView[] | null> => {
    if (!isActive()) return null;
    const currentKey = untracked(config.getSessionKey);
    const currentId = untracked(config.getSessionId);
    if (!currentKey || currentId !== sessionId) return null;

    const deviceId = config.getDeviceId();
    const workspaceId = options?.workspaceId || config.resolveWorkspaceId(sessionId, deviceId);
    if (!workspaceId) {
      if (config.getSessionKey() === currentKey) loading.set(false);
      return null;
    }

    const epoch = sessionEpoch;
    const seq = ++tailSeq;
    const commitMetadata = config.beginMetadataRead?.(currentKey);
    const isCurrent = () =>
      isActive() &&
      epoch === sessionEpoch &&
      seq === tailSeq &&
      config.getSessionKey() === currentKey;

    let loaded: TranscriptTurnView[] | null = null;
    await config.runTailStep(
      async () => {
        const heldAtStart = untracked(turns);
        const hasSameSessionCursor =
          Boolean(cursor && cursor.sessionKey === currentKey) &&
          heldAtStart.length > 0;
        const useCursor = !options?.refreshExternalHistory && hasSameSessionCursor;
        const requestCursor = useCursor ? cursor!.cursor : undefined;
        const initialFloor = config.hasActiveTurn(sessionId, currentKey)
          ? INITIAL_FAST_TURN_COUNT + 1
          : INITIAL_FAST_TURN_COUNT;
        const limit = useCursor
          ? Math.max(TAIL_REFRESH_MIN_LIMIT, initialFloor)
          : hasSameSessionCursor
            ? Math.min(Math.max(heldAtStart.length, initialFloor), FULL_REFRESH_MAX_LIMIT)
            : initialFloor;

        let view: SessionTranscriptView | null = null;
        try {
          view = await config.fetchView({
            sessionId,
            workspaceId,
            deviceId,
            limit,
            cursor: requestCursor,
            refreshExternalHistory: options?.refreshExternalHistory,
          });
          if (!isCurrent()) return;

          if (view.mode === "after") {
            const latestNow = untracked(turns);
            const anchorOk = latestNow.some(turn => turn.turnIndex === view!.keptThroughIndex);
            if (!anchorOk) {
              const fallbackLimit = Math.min(
                Math.max(latestNow.length, initialFloor),
                FULL_REFRESH_MAX_LIMIT,
              );
              view = await config.fetchView({
                sessionId,
                workspaceId,
                deviceId,
                limit: fallbackLimit,
              });
            }
          }
        } catch (error) {
          if (!isCurrent()) return;
          if (config.isMissingTranscriptCommand(error)) {
            cursor = null;
            batch(() => {
              hasEarlierRaw.set(false);
              notice.set(config.outdatedHostMessage());
              turns.set([]);
            });
            loaded = [];
            return;
          }
          throw error;
        } finally {
          if (isCurrent()) loading.set(false);
        }

        if (!isCurrent() || !view) return;

        // Re-read the live window AFTER awaiting IPC so any earlier turns
        // prepended concurrently are preserved.
        const latestTurns = untracked(turns);
        const latestHasEarlier = untracked(hasEarlierRaw);
        const allowPrefixPreserve =
          !(options?.refreshExternalHistory && view.externalHistory?.kind === "source");
        const reconciled = reconcileTailView(latestTurns, latestHasEarlier, view, {
          allowPrefixPreserve,
        });

        config.onTurnsReceived?.(view.turns, {
          sessionId,
          workspaceId,
          deviceId,
          isBeforePage: false,
        });
        cursor = view.cursor
          ? { sessionKey: currentKey, cursor: view.cursor }
          : reconciled.preservedPrefix && cursor?.sessionKey === currentKey
            ? cursor
            : null;

        let currentMetadata = true;
        batch(() => {
          notice.set("");
          loading.set(false);
          hasEarlierRaw.set(reconciled.hasEarlier);
          if (!reconciled.unchanged) {
            turns.set(reconciled.turns);
          }
          currentMetadata = commitMetadata?.(view!) ?? true;
          config.onTailCommit?.({
            sessionId,
            key: currentKey,
            deviceId,
            workspaceId,
            view: view!,
            turns: reconciled.turns,
            customOnCommit: options?.onCommit,
          });
        });

        if (currentMetadata) config.afterTailCommit?.({
          sessionId,
          key: currentKey,
          deviceId,
          view,
          turns: reconciled.turns,
        });

        if (!earlierInFlight && reconciled.hasEarlier && shouldAutoBackfillTurns(reconciled.turns)) {
          const zeroSettledHistory = countSettledTurns(reconciled.turns) === 0;
          scheduleBackfill(sessionId, currentKey, epoch, {
            immediate: zeroSettledHistory,
            ignoreFollowGuard: zeroSettledHistory,
          });
        }

        loaded = reconciled.turns;
      },
      options?.silent ? { silent: true } : undefined,
    );

    config.onTailSettled?.();
    return loaded;
  };

  return {
    turns,
    loading,
    hasEarlierRaw,
    loadingEarlier,
    notice,
    hasEarlier: () => Boolean(config.getSessionId()) && hasEarlierRaw(),
    getCursor: () => cursor,
    setAutoBackfillGuard: guard => {
      autoBackfillGuard = guard;
    },
    reset,
    snapshot,
    restore,
    resumeAutoBackfillIfNeeded,
    canLoadEarlierNow,
    loadTail,
    loadEarlier,
    dispose: () => {
      bumpEpoch();
      autoBackfillGuard = null;
    },
  };
}

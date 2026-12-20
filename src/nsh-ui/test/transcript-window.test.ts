// Verifies the unified TranscriptWindowStore invariants:
// - Concurrent tail sync (`loadTail`) and backward pagination (`loadEarlier`) never
//   cancel or overwrite each other on the same session.
// - Same-session `mode: "full"` fallback reconciles its boundary instead of truncating
//   already-loaded earlier turns, while true rewrites/rollbacks replace cleanly.
// - Active/unsettled turns never starve initial settled history or skew backfill budgets.
// - Session switches (`reset`) cleanly fence in-flight reads from the previous session.

import { expect, test } from "nsh/test";
import type { SessionTranscriptView, TranscriptTurnView } from "../src/api";
import {
  createTranscriptWindow,
  INITIAL_FAST_TURN_COUNT,
  reconcileTailView,
  shouldAutoBackfillTurns,
} from "../src/transcript/windowStore";

function makeTurn(
  turnIndex: number,
  options?: { turnId?: string; settled?: boolean; itemCount?: number },
): TranscriptTurnView {
  const turnId = options?.turnId ?? `turn-${turnIndex}`;
  const itemCount = options?.itemCount ?? 1;
  const items: TranscriptTurnView["items"] = Array.from({ length: itemCount }, (_, i) => ({
    kind: "text",
    id: `${turnId}-item-${i}`,
    roundIndex: 0,
    text: `Reply ${turnIndex} part ${i}`,
  }));
  return {
    turnId,
    turnIndex,
    kind: "user_dialog",
    status: options?.settled === false ? "active" : "done",
    settled: options?.settled !== false,
    user: { id: `u-${turnIndex}`, text: `Prompt ${turnIndex}`, timestampMs: 1_763_100_000_000 + turnIndex * 1000 },
    items,
    startTimeMs: 1_763_100_000_000 + turnIndex * 1000,
    assistantTimestampMs: 1_763_100_000_500 + turnIndex * 1000,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("shouldAutoBackfillTurns evaluates settled history and ignores unsettled live turns", () => {
  expect(shouldAutoBackfillTurns([])).toBe(false);
  // Only an unsettled live turn with 200 items: still 0 settled turns -> must backfill!
  expect(shouldAutoBackfillTurns([makeTurn(5, { settled: false, itemCount: 200 })])).toBe(true);
  // 1 light settled turn + 1 heavy unsettled live turn -> settled items < 120 -> backfill!
  expect(
    shouldAutoBackfillTurns([
      makeTurn(4, { settled: true, itemCount: 5 }),
      makeTurn(5, { settled: false, itemCount: 200 }),
    ]),
  ).toBe(true);
  // 2 heavy settled turns (160 items >= 120) -> halts idle auto-backfill.
  expect(
    shouldAutoBackfillTurns([
      makeTurn(4, { settled: true, itemCount: 80 }),
      makeTurn(5, { settled: true, itemCount: 80 }),
    ]),
  ).toBe(false);
});

test("reconcileTailView preserves loaded earlier prefix on same-session full fallback and replaces on rewrite", () => {
  const loaded = Array.from({ length: 12 }, (_, i) => makeTurn(i));
  // Cursor fallback returns only turns 8..12 with hasEarlier=true and matching turn 8 ID.
  const fallbackFull: SessionTranscriptView = {
    sessionId: "s1",
    mode: "full",
    turns: [makeTurn(8), makeTurn(9), makeTurn(10), makeTurn(11), makeTurn(12)],
    cursor: "tv1:12:fp:turn-12",
    hasEarlier: true,
  };
  const preserved = reconcileTailView(loaded, false, fallbackFull, { allowPrefixPreserve: true });
  expect(preserved.turns.map(t => t.turnIndex)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  expect(preserved.hasEarlier).toBe(false);

  // Genuine rollback/rewrite where turn 8's turnId changed replaces cleanly.
  const rewrittenFull: SessionTranscriptView = {
    sessionId: "s1",
    mode: "full",
    turns: [makeTurn(8, { turnId: "rewritten-8" }), makeTurn(9, { turnId: "rewritten-9" })],
    cursor: "tv1:9:fp:rewritten-9",
    hasEarlier: true,
  };
  const replaced = reconcileTailView(loaded, false, rewrittenFull, { allowPrefixPreserve: true });
  expect(replaced.turns.map(t => t.turnId)).toEqual(["rewritten-8", "rewritten-9"]);
  expect(replaced.hasEarlier).toBe(true);

  // External source refresh (`allowPrefixPreserve: false`) replaces cleanly.
  const sourceReplaced = reconcileTailView(loaded, false, fallbackFull, { allowPrefixPreserve: false });
  expect(sourceReplaced.turns.map(t => t.turnIndex)).toEqual([8, 9, 10, 11, 12]);
  expect(sourceReplaced.hasEarlier).toBe(true);
});

test("concurrent loadEarlier and loadTail never cancel or overwrite each other", async () => {
  let activeId: string | null = "s1";
  let clockMs = 10_000;
  const tailDeferred = deferred<SessionTranscriptView>();
  const earlierDeferred = deferred<SessionTranscriptView>();
  let callIndex = 0;

  const win = createTranscriptWindow({
    getSessionKey: () => (activeId ? `/${activeId}` : null),
    getSessionId: () => activeId,
    getDeviceId: () => "",
    resolveWorkspaceId: () => "ws1",
    hasActiveTurn: () => true,
    fetchView: async params => {
      callIndex += 1;
      if (callIndex === 1) {
        // Initial tail read while turn 10 is running -> limit should be INITIAL_FAST_TURN_COUNT + 1 (3).
        expect(params.limit).toBe(INITIAL_FAST_TURN_COUNT + 1);
        return {
          sessionId: "s1",
          mode: "full",
          turns: [makeTurn(8), makeTurn(9), makeTurn(10, { settled: false })],
          cursor: "tv1:9:fp:turn-9",
          hasEarlier: true,
        };
      }
      if (params.beforeTurnIndex !== undefined) {
        return earlierDeferred.promise;
      }
      return tailDeferred.promise;
    },
    runTailStep: async step => {
      await step();
    },
    isMissingTranscriptCommand: () => false,
    outdatedHostMessage: () => "outdated",
    now: () => clockMs,
    backfillDelayMs: 60_000,
  });

  await win.loadTail("s1", { silent: true });
  expect(win.turns().map(t => t.turnIndex)).toEqual([8, 9, 10]);

  // Start BOTH a backward page read AND a concurrent tail sync (`mode: "after"`).
  const earlierPromise = win.loadEarlier();
  const tailPromise = win.loadTail("s1", { silent: true });

  // Scenario A: earlier page finishes FIRST (reaches turn 0, setting hasEarlier=false),
  // then tail sync finishes with settled turn 10.
  earlierDeferred.resolve({
    sessionId: "s1",
    mode: "before",
    turns: [makeTurn(0), makeTurn(1), makeTurn(2), makeTurn(3), makeTurn(4), makeTurn(5), makeTurn(6), makeTurn(7)],
    hasEarlier: false,
  });
  await earlierPromise;
  expect(win.turns().map(t => t.turnIndex)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  expect(win.hasEarlier()).toBe(false);

  tailDeferred.resolve({
    sessionId: "s1",
    mode: "after",
    keptThroughIndex: 9,
    turns: [makeTurn(10, { settled: true })],
    cursor: "tv1:10:fp:turn-10",
    hasEarlier: true,
  });
  await tailPromise;

  // Tail sync MUST preserve prepended turns 0..7 AND keep hasEarlier=false!
  expect(win.turns().map(t => t.turnIndex)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  expect(win.turns()[10]?.settled).toBe(true);
  expect(win.hasEarlier()).toBe(false);
  win.dispose();
});

test("in-flight loadEarlier is NOT cancelled when a concurrent loadTail resolves first", async () => {
  const earlierDeferred = deferred<SessionTranscriptView>();
  const tailDeferred = deferred<SessionTranscriptView>();
  let phase = 0;

  const win = createTranscriptWindow({
    getSessionKey: () => "/s2",
    getSessionId: () => "s2",
    getDeviceId: () => "",
    resolveWorkspaceId: () => "ws1",
    hasActiveTurn: () => false,
    fetchView: async params => {
      phase += 1;
      if (phase === 1) {
        return {
          sessionId: "s2",
          mode: "full",
          turns: [makeTurn(8), makeTurn(9)],
          cursor: "tv1:9:fp:turn-9",
          hasEarlier: true,
        };
      }
      if (params.beforeTurnIndex !== undefined) return earlierDeferred.promise;
      return tailDeferred.promise;
    },
    runTailStep: async step => {
      await step();
    },
    isMissingTranscriptCommand: () => false,
    outdatedHostMessage: () => "outdated",
    backfillDelayMs: 60_000,
  });

  await win.loadTail("s2", { silent: true });

  const earlierPromise = win.loadEarlier();
  const tailPromise = win.loadTail("s2", { silent: true });

  // Tail sync finishes FIRST (adding turn 10).
  tailDeferred.resolve({
    sessionId: "s2",
    mode: "after",
    keptThroughIndex: 9,
    turns: [makeTurn(10, { settled: false })],
    cursor: "tv1:9:fp:turn-9",
    hasEarlier: true,
  });
  await tailPromise;
  expect(win.turns().map(t => t.turnIndex)).toEqual([8, 9, 10]);

  // Earlier page finishes SECOND — must NOT be discarded by tailSeq!
  earlierDeferred.resolve({
    sessionId: "s2",
    mode: "before",
    turns: [makeTurn(4), makeTurn(5), makeTurn(6), makeTurn(7)],
    hasEarlier: true,
  });
  await earlierPromise;

  expect(win.turns().map(t => t.turnIndex)).toEqual([4, 5, 6, 7, 8, 9, 10]);
  expect(win.hasEarlier()).toBe(true);
  expect(win.loadingEarlier()).toBe(false);
  win.dispose();
});

test("session switch fences stale earlier page and immediately allows new session to paginate", async () => {
  let activeId = "sA";
  const staleEarlier = deferred<SessionTranscriptView>();

  const win = createTranscriptWindow({
    getSessionKey: () => `/${activeId}`,
    getSessionId: () => activeId,
    getDeviceId: () => "",
    resolveWorkspaceId: () => "ws1",
    hasActiveTurn: () => false,
    fetchView: async params => {
      if (params.sessionId === "sA" && params.beforeTurnIndex !== undefined) {
        return staleEarlier.promise;
      }
      if (params.beforeTurnIndex !== undefined) {
        return {
          sessionId: params.sessionId,
          mode: "before",
          turns: [makeTurn(0, { turnId: "b-0" }), makeTurn(1, { turnId: "b-1" })],
          hasEarlier: false,
        };
      }
      return {
        sessionId: params.sessionId,
        mode: "full",
        turns: [
          makeTurn(2, { turnId: `${params.sessionId}-2` }),
          makeTurn(3, { turnId: `${params.sessionId}-3` }),
        ],
        cursor: `tv1:3:fp:${params.sessionId}-3`,
        hasEarlier: true,
      };
    },
    runTailStep: async step => {
      await step();
    },
    isMissingTranscriptCommand: () => false,
    outdatedHostMessage: () => "outdated",
    backfillDelayMs: 60_000,
  });

  await win.loadTail("sA", { silent: true });
  const stalePromise = win.loadEarlier();

  // Switch to sB while sA's earlier read is still in flight.
  activeId = "sB";
  win.reset({ loading: true });
  await win.loadTail("sB", { silent: true });
  await win.loadEarlier();

  expect(win.turns().map(t => t.turnId)).toEqual(["b-0", "b-1", "sB-2", "sB-3"]);
  expect(win.hasEarlier()).toBe(false);

  // Now sA's stale earlier response resolves — must NOT touch sB's window or flags.
  staleEarlier.resolve({
    sessionId: "sA",
    mode: "before",
    turns: [makeTurn(0, { turnId: "a-0" })],
    hasEarlier: true,
  });
  await stalePromise;
  expect(win.turns().map(t => t.turnId)).toEqual(["b-0", "b-1", "sB-2", "sB-3"]);
  expect(win.hasEarlier()).toBe(false);
  win.dispose();
});

test("zero settled history behind an unsettled live turn immediately auto-backfills regardless of follow guard", async () => {
  const beforeCalls: number[] = [];
  const win = createTranscriptWindow({
    getSessionKey: () => "/s-live",
    getSessionId: () => "s-live",
    getDeviceId: () => "",
    resolveWorkspaceId: () => "ws1",
    hasActiveTurn: () => true,
    fetchView: async params => {
      if (params.beforeTurnIndex !== undefined) {
        beforeCalls.push(params.beforeTurnIndex);
        return {
          sessionId: "s-live",
          mode: "before",
          turns: [makeTurn(1), makeTurn(2), makeTurn(3), makeTurn(4)],
          hasEarlier: true,
        };
      }
      return {
        sessionId: "s-live",
        mode: "full",
        turns: [makeTurn(5, { settled: false })],
        hasEarlier: true,
      };
    },
    runTailStep: async step => {
      await step();
    },
    isMissingTranscriptCommand: () => false,
    outdatedHostMessage: () => "outdated",
    backfillDelayMs: 60_000,
  });

  // Even when the viewport is already detached (`guard => false`), having 0 settled
  // historical turns with `hasEarlier: true` triggers immediate history hydration.
  win.setAutoBackfillGuard(() => false);
  await win.loadTail("s-live", { silent: true });
  await new Promise(resolve => setTimeout(resolve, 20));

  expect(beforeCalls).toEqual([5]);
  expect(win.turns().map(t => t.turnIndex)).toEqual([1, 2, 3, 4, 5]);
  win.dispose();
});

test("cursor is preserved across an unsettled contiguous full-mode append and manual loadEarlier promotes auto-backfill", async () => {
  const backfillDeferred = deferred<SessionTranscriptView>();
  let beforeCount = 0;
  let tailCount = 0;

  const win = createTranscriptWindow({
    getSessionKey: () => "/s-cursor",
    getSessionId: () => "s-cursor",
    getDeviceId: () => "",
    resolveWorkspaceId: () => "ws1",
    hasActiveTurn: () => false,
    fetchView: async params => {
      if (params.beforeTurnIndex !== undefined) {
        beforeCount += 1;
        return backfillDeferred.promise;
      }
      tailCount += 1;
      if (tailCount === 1) {
        return {
          sessionId: "s-cursor",
          mode: "full",
          turns: [makeTurn(8), makeTurn(9)],
          cursor: "tv1:9:fp:turn-9",
          hasEarlier: true,
        };
      }
      // Second tail read returns an unsettled contiguous turn 10 with no cursor:
      // window must preserve [8, 9] AND retain cursor "tv1:9:fp:turn-9".
      return {
        sessionId: "s-cursor",
        mode: "full",
        turns: [makeTurn(10, { settled: false })],
        hasEarlier: true,
      };
    },
    runTailStep: async step => {
      await step();
    },
    isMissingTranscriptCommand: () => false,
    outdatedHostMessage: () => "outdated",
    backfillDelayMs: 5,
  });

  await win.loadTail("s-cursor", { silent: true });
  expect(win.getCursor()?.cursor).toBe("tv1:9:fp:turn-9");

  // Wait for auto-backfill to start (`beforeCount === 1`), then promote via manual loadEarlier().
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(beforeCount).toBe(1);
  expect(win.loadingEarlier()).toBe(false);

  const manualJoin = win.loadEarlier();
  expect(win.loadingEarlier()).toBe(true);

  // Concurrent full-mode unsettled append preserves cursor & earlier turns.
  await win.loadTail("s-cursor", { silent: true });
  expect(win.turns().map(t => t.turnIndex)).toEqual([8, 9, 10]);
  expect(win.getCursor()?.cursor).toBe("tv1:9:fp:turn-9");

  // Completing the promoted backfill commits turns 4..7 and does NOT chain another idle backfill.
  backfillDeferred.resolve({
    sessionId: "s-cursor",
    mode: "before",
    turns: [makeTurn(4), makeTurn(5), makeTurn(6), makeTurn(7)],
    hasEarlier: true,
  });
  await manualJoin;
  expect(win.loadingEarlier()).toBe(false);
  expect(win.turns().map(t => t.turnIndex)).toEqual([4, 5, 6, 7, 8, 9, 10]);

  await new Promise(resolve => setTimeout(resolve, 30));
  expect(beforeCount).toBe(1);
  win.dispose();
});

test("resumeAutoBackfillIfNeeded({ onlyIfPaused: true }) resumes only after guard pause", async () => {
  let guardAllows = false;
  let beforeCount = 0;

  const win = createTranscriptWindow({
    getSessionKey: () => "/s-pause",
    getSessionId: () => "s-pause",
    getDeviceId: () => "",
    resolveWorkspaceId: () => "ws1",
    hasActiveTurn: () => false,
    fetchView: async params => {
      if (params.beforeTurnIndex !== undefined) {
        beforeCount += 1;
        return {
          sessionId: "s-pause",
          mode: "before",
          turns: [makeTurn(4), makeTurn(5), makeTurn(6), makeTurn(7)],
          hasEarlier: false,
        };
      }
      return {
        sessionId: "s-pause",
        mode: "full",
        turns: [makeTurn(8), makeTurn(9)],
        cursor: "tv1:9:fp:turn-9",
        hasEarlier: true,
      };
    },
    runTailStep: async step => {
      await step();
    },
    isMissingTranscriptCommand: () => false,
    outdatedHostMessage: () => "outdated",
    backfillDelayMs: 10,
  });

  win.setAutoBackfillGuard(() => guardAllows);
  await win.loadTail("s-pause", { silent: true });
  // Wait for timer to hit guard=false and pause.
  await new Promise(resolve => setTimeout(resolve, 25));
  expect(beforeCount).toBe(0);

  // Returning to bottom re-enables guard and resumes paused backfill.
  guardAllows = true;
  win.resumeAutoBackfillIfNeeded({ onlyIfPaused: true });
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(beforeCount).toBe(1);
  expect(win.turns().map(t => t.turnIndex)).toEqual([4, 5, 6, 7, 8, 9]);
  win.dispose();
});

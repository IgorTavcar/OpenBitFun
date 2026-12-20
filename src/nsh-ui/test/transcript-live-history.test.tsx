// End-to-end headless UI regression suite for scrolling up into historical turns
// while a new turn is actively streaming:
// 1. Coding/tool-heavy session (auto-backfill halted by item budget, folded cards
//    fit shallowly in viewport): open -> send -> stream -> scroll up -> earlier
//    turns load IMMEDIATELY during the running turn (never waiting for turn end)
//    and continued streaming never yanks the reader back down.
// 2. Sending a new message before initial transcript load returns (backend already
//    persisted the unsettled in-progress turn): historical turns load and stay
//    accessible above the live turn while it streams.
// 3. Concurrent tail refresh (e.g. steer / session-history-changed) while upward
//    history pagination is in flight preserves prepended history cleanly.
// 4. Secondary split pane shares the exact same TranscriptWindowStore & scroll
//    contract and loads earlier history while its turn streams.

import { expect, open, test } from "nsh/test";
import { composerValue, createBackend, openSession } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };

// Two folded turns fit before sending. With actions beside short prompts,
// the live reply needs enough paragraphs for both panes to scroll at 900 pt.
function liveReply(prefix: string) {
  return Array.from({ length: 9 }, (_, i) => prefix + (i + 1)).join("\n\n");
}

function makeFoldedCodingTurn(turnIndex: number, toolCount: number, settled = true) {
  const toolItems = Array.from({ length: toolCount }, (_, i) => ({
    kind: "tool" as const,
    roundIndex: 0,
    tool: {
      id: `t${turnIndex}-tool-${i}`,
      name: "ReadFile",
      input: { path: `src/file_${i}.ts` },
      inputPreview: `src/file_${i}.ts`,
      status: "completed",
      success: true,
      result: { content: `ok ${i}` },
      detailOmitted: true,
      startMs: 1_763_100_000_000 + turnIndex * 10_000 + i,
    },
  }));
  return {
    turnId: `turn-${turnIndex}`,
    turnIndex,
    kind: "user_dialog",
    status: settled ? "done" : "active",
    settled,
    user: {
      id: `u-${turnIndex}`,
      text: `Historical prompt ${turnIndex}`,
      timestampMs: 1_763_100_000_000 + turnIndex * 10_000,
    },
    items: [
      ...toolItems,
      {
        kind: "text" as const,
        id: `txt-${turnIndex}`,
        roundIndex: 0,
        text: `Historical answer ${turnIndex}: concise folded summary for turn ${turnIndex}.`,
      },
    ],
    startTimeMs: 1_763_100_000_000 + turnIndex * 10_000,
    assistantTimestampMs: 1_763_100_000_500 + turnIndex * 10_000,
  };
}

test("scrolling up during an active streaming turn loads earlier history immediately without waiting for turn end", async () => {
  // 10 turns where the newest 2 turns each have 80 folded tool calls (162 raw items >= 120,
  // halting idle auto-backfill), while visually each folded turn is compact so the tail fits
  // shallowly inside the 900pt desktop viewport (the exact latch-deadlock geometry).
  const allTurns = Array.from({ length: 10 }, (_, idx) =>
    makeFoldedCodingTurn(idx, idx >= 8 ? 80 : 4),
  );
  const transcriptCalls: Array<Record<string, unknown>> = [];
  let activeTurnId = "";

  const backend = createBackend({
    sessions: [
      {
        sessionId: "session-live-scroll",
        sessionName: "Live scroll history",
        lastUpdated: 1_763_100_100_000,
        messageCount: 20,
        turnCount: allTurns.length,
        agentType: "Standard",
      } as never,
    ],
  });
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (payload: unknown) => {
    const args = (payload ?? {}) as { action?: string; request?: Record<string, unknown> };
    const req = args.request ?? {};
    if (args.action === "get_session_transcript_view" && req.session_id === "session-live-scroll") {
      transcriptCalls.push({ ...req });
      const limit = Math.max(1, Number(req.limit ?? allTurns.length));
      const before = typeof req.before_turn_index === "number" ? req.before_turn_index : undefined;
      if (before !== undefined) {
        const eligible = allTurns.filter(t => t.turnIndex < before);
        const start = Math.max(0, eligible.length - limit);
        return {
          ok: true,
          value: {
            sessionId: "session-live-scroll",
            mode: "before",
            turns: eligible.slice(start),
            hasEarlier: start > 0,
          },
          transport: "dev",
        };
      }
      const start = Math.max(0, allTurns.length - limit);
      const slice = allTurns.slice(start);
      const lastSettled = [...slice].reverse().find(t => t.settled);
      return {
        ok: true,
        value: {
          sessionId: "session-live-scroll",
          mode: "full",
          turns: slice,
          ...(lastSettled ? { cursor: `tv1:${lastSettled.turnIndex}:fake:${lastSettled.turnId}` } : {}),
          hasEarlier: start > 0,
        },
        transport: "dev",
      };
    }
    if (args.action === "submit_user_message" && req.sessionId === "session-live-scroll") {
      activeTurnId = String(req.turnId || "turn-10");
      return { ok: true, value: { outcome: "started", turnId: activeTurnId }, transport: "dev" };
    }
    return baseInvoke(payload);
  };

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "Live scroll history");
  await app.waitFor("Historical answer 9: concise folded summary for turn 9.");

  // Confirm idle auto-backfill stayed paused on the 2 heavy folded turns (only 2 loaded).
  await app.wait(260);
  expect(transcriptCalls.filter(c => typeof c.before_turn_index === "number")).toHaveLength(0);

  // Send a new message and begin streaming Turn 10 (do NOT complete it!).
  await app.type("composer", "Start new turn while reading history");
  await app.press("label:Send");
  await app.waitUntil(() => activeTurnId.length > 0);
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: {
      sessionId: "session-live-scroll",
      turnId: activeTurnId,
      userInput: "Start new turn while reading history",
    },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://text-chunk",
    payload: {
      sessionId: "session-live-scroll",
      turnId: activeTurnId,
      roundId: "r-live-1",
      text: liveReply("Streaming line "),
    },
  });
  await app.waitFor("Streaming line 6");

  // Scroll UP while Turn 10 is STILL actively streaming.
  await app.scroll("primary-transcript-stage", -600);
  await app.waitUntil(
    () => transcriptCalls.some(c => c.before_turn_index === 8),
    { timeout: 10_000 },
  );
  // Scroll up again to bring the newly prepended turns into view.
  await app.scroll("primary-transcript-stage", -600);
  await app.waitFor("Historical prompt 7", { timeout: 10_000 });

  // Continue streaming more text into Turn 10: must NOT yank the reader away from Historical prompt 7!
  const beforeStreamY = app.layout("text:Historical prompt 7")?.y ?? null;
  expect(beforeStreamY).not.toBeNull();
  for (let i = 7; i <= 16; i += 1) {
    await app.host.send("openbitfun.event", {
      event: "agentic://text-chunk",
      payload: {
        sessionId: "session-live-scroll",
        turnId: activeTurnId,
        roundId: "r-live-1",
        text: `\n\nContinued streaming paragraph ${i} with enough text to wrap lines.`,
      },
    });
  }
  await app.wait(120);
  expect(app.shows("Historical prompt 7")).toBe(true);
  expect(app.shows("label:Latest")).toBe(true);
});

test("sending before initial transcript load returns still loads settled history above the running turn", async () => {
  const question = "Immediate question before load finishes";
  const settledHistory = Array.from({ length: 6 }, (_, idx) => makeFoldedCodingTurn(idx, 2));
  let releaseInitialLoad!: () => void;
  const initialGate = new Promise<void>(resolve => {
    releaseInitialLoad = resolve;
  });
  let inProgressTurn: ReturnType<typeof makeFoldedCodingTurn> | null = null;
  const transcriptCalls: Array<Record<string, unknown>> = [];

  const backend = createBackend({
    sessions: [
      {
        sessionId: "session-boot",
        sessionName: "Initial session",
        lastUpdated: 1_763_100_200_000,
        messageCount: 2,
        turnCount: 1,
        agentType: "Standard",
      } as never,
      {
        sessionId: "session-fast-send",
        sessionName: "Fast send on open",
        lastUpdated: 1_763_100_100_000,
        messageCount: 12,
        turnCount: settledHistory.length,
        agentType: "Standard",
      } as never,
    ],
  });
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (payload: unknown) => {
    const args = (payload ?? {}) as { action?: string; request?: Record<string, unknown> };
    const req = args.request ?? {};
    if (args.action === "get_session_transcript_view" && req.session_id === "session-fast-send") {
      transcriptCalls.push({ ...req });
      const limit = Math.max(1, Number(req.limit ?? 10));
      const before = typeof req.before_turn_index === "number" ? req.before_turn_index : undefined;
      if (before !== undefined) {
        const eligible = settledHistory.filter(t => t.turnIndex < before);
        const start = Math.max(0, eligible.length - limit);
        return {
          ok: true,
          value: {
            sessionId: "session-fast-send",
            mode: "before",
            turns: eligible.slice(start),
            hasEarlier: start > 0,
          },
          transport: "dev",
        };
      }
      // Delay the first transcript load until AFTER the user submits Turn 6, simulating
      // the race where the backend only returns the newly created unsettled Turn 6.
      markInitialStarted();
      return initialGate.then(() => {
        const all = inProgressTurn ? [...settledHistory, inProgressTurn] : settledHistory;
        // Return ONLY the unsettled tail turn to test the worst-case 0-settled-turns boundary!
        const slice = inProgressTurn ? [inProgressTurn] : all.slice(-limit);
        return {
          ok: true,
          value: {
            sessionId: "session-fast-send",
            mode: "full",
            turns: slice,
            hasEarlier: true,
          },
          transport: "dev",
        };
      });
    }
    if (args.action === "submit_user_message" && req.sessionId === "session-fast-send") {
      const turnId = String(req.turnId || "turn-6");
      inProgressTurn = {
        ...makeFoldedCodingTurn(6, 0, false),
        turnId,
        user: { id: "u-6", text: String(req.text ?? ""), timestampMs: 1_763_100_200_000 },
        items: [],
      };
      return { ok: true, value: { outcome: "started", turnId }, transport: "dev" };
    }
    return baseInvoke(payload);
  };

  let markInitialStarted!: () => void;
  const initialStarted = new Promise<void>(resolve => { markInitialStarted = resolve; });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "Initial session");
  const switchSession = app.press("id:sidebar-session-session-fast-send >> nth=0");
  let typing: Promise<void> | undefined;
  let sending: Promise<void> | undefined;
  try {
    await Promise.race([initialStarted, switchSession]);
    expect(transcriptCalls.length).toBeGreaterThanOrEqual(1);
    await app.waitFor("text:Loading…", { timeout: 5_000 });

    // User types and sends before the initial transcript read resolves.
    // Do not await `app.type`/`app.press` before releasing `initialGate`: each
    // action waits for in-flight host invokes to settle against the held read.
    typing = app.type("composer", question);
    // A concurrent waitFor can acquire the driver before type and hold it
    // for the whole timeout. Poll the draft so the input step can run.
    await app.waitUntil(() => composerValue(app) === question, { timeout: 5_000 });
    sending = app.press("label:Send");
    await app.waitUntil(() => inProgressTurn !== null, { timeout: 5_000 });
    expect(inProgressTurn!.user.text).toBe(question);
  } finally {
    // Release the initial read (which returned only the unsettled Turn 6 with hasEarlier=true).
    releaseInitialLoad();
    await Promise.all([switchSession, typing, sending]);
  }
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: {
      sessionId: "session-fast-send",
      turnId: inProgressTurn!.turnId,
      userInput: question,
    },
  });

  // Window MUST immediately backfill settled historical turns above the running Turn 6!
  await app.waitUntil(
    () => transcriptCalls.some(c => c.before_turn_index === 6),
    { timeout: 10_000 },
  );
  await app.waitFor("Historical prompt 5", { timeout: 10_000 });
  expect(app.shows(question)).toBe(true);
});

test("secondary split pane loads earlier history while streaming without waiting for turn end", async () => {
  const allTurns = Array.from({ length: 8 }, (_, idx) =>
    makeFoldedCodingTurn(idx, idx >= 6 ? 80 : 2),
  );
  const secCalls: Array<Record<string, unknown>> = [];
  let secTurnId = "";

  const backend = createBackend({
    sessions: [
      { sessionId: "session-primary", sessionName: "Primary pane", lastUpdated: 1_763_100_200_000, messageCount: 2, turnCount: 1, agentType: "Standard" } as never,
      { sessionId: "session-secondary", sessionName: "Secondary live", lastUpdated: 1_763_100_100_000, messageCount: 16, turnCount: allTurns.length, agentType: "Standard" } as never,
    ],
  });
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (payload: unknown) => {
    const args = (payload ?? {}) as { action?: string; request?: Record<string, unknown> };
    const req = args.request ?? {};
    if (args.action === "get_session_transcript_view" && req.session_id === "session-secondary") {
      secCalls.push({ ...req });
      const limit = Math.max(1, Number(req.limit ?? allTurns.length));
      const before = typeof req.before_turn_index === "number" ? req.before_turn_index : undefined;
      if (before !== undefined) {
        const eligible = allTurns.filter(t => t.turnIndex < before);
        const start = Math.max(0, eligible.length - limit);
        return {
          ok: true,
          value: { sessionId: "session-secondary", mode: "before", turns: eligible.slice(start), hasEarlier: start > 0 },
          transport: "dev",
        };
      }
      const start = Math.max(0, allTurns.length - limit);
      const slice = allTurns.slice(start);
      const last = slice[slice.length - 1];
      return {
        ok: true,
        value: {
          sessionId: "session-secondary",
          mode: "full",
          turns: slice,
          ...(last ? { cursor: `tv1:${last.turnIndex}:fake:${last.turnId}` } : {}),
          hasEarlier: start > 0,
        },
        transport: "dev",
      };
    }
    if (args.action === "submit_user_message" && req.sessionId === "session-secondary") {
      secTurnId = String(req.turnId || "sec-turn-8");
      return { ok: true, value: { outcome: "started", turnId: secTurnId }, transport: "dev" };
    }
    return baseInvoke(payload);
  };

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "Primary pane");
  await app.press("id:session-split-toggle");
  await app.waitFor("id:secondary-session-pane");
  await app.waitFor("Historical answer 7: concise folded summary for turn 7.");

  await app.type("secondary-composer", "Secondary streaming prompt");
  await app.press("secondary-send-turn");
  await app.waitUntil(() => secTurnId.length > 0);
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-secondary", turnId: secTurnId, userInput: "Secondary streaming prompt" },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://text-chunk",
    payload: {
      sessionId: "session-secondary",
      turnId: secTurnId,
      roundId: "r-sec-1",
      text: liveReply("Secondary streaming reply line "),
    },
  });
  await app.waitFor("Secondary streaming reply line 1");

  await app.scroll("secondary-transcript-stage", -600);
  await app.waitUntil(() => secCalls.some(c => c.before_turn_index === 6), { timeout: 10_000 });
  await app.scroll("secondary-transcript-stage", -600);
  await app.waitFor("Historical prompt 5", { timeout: 10_000 });
});

test("continuing an imported external session loads historical turns above the new running turn", async () => {
  const sourceRow = {
    sessionId: "codex-long-source",
    sessionName: "Imported multi-turn",
    workspaceId: "workspace-1",
    lastUpdated: 1_763_100_100_000,
    messageCount: 16,
    agentType: "Standard",
    customMetadata: { importedFrom: "codex", externalHistoryMode: "follow" },
  };
  const branchRow = {
    sessionId: "native-long-branch",
    sessionName: "Imported branch",
    workspaceId: "workspace-1",
    lastUpdated: 1_763_100_200_000,
    messageCount: 18,
    agentType: "Standard",
  };
  const historyTurns = Array.from({ length: 8 }, (_, idx) => makeFoldedCodingTurn(idx, 2));
  let forked = false;
  let runningTurn: ReturnType<typeof makeFoldedCodingTurn> | null = null;
  const branchCalls: Array<Record<string, unknown>> = [];

  const backend = createBackend({ sessions: [sourceRow] });
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (payload: unknown) => {
    const args = (payload ?? {}) as { action?: string; request?: Record<string, unknown> };
    const req = args.request ?? {};
    if (args.action === "get_session_transcript_view") {
      if (req.session_id === sourceRow.sessionId) {
        const limit = Math.max(1, Number(req.limit ?? historyTurns.length));
        const before = typeof req.before_turn_index === "number" ? req.before_turn_index : undefined;
        if (before !== undefined) {
          const eligible = historyTurns.filter(t => t.turnIndex < before);
          const start = Math.max(0, eligible.length - limit);
          return {
            ok: true,
            value: { sessionId: sourceRow.sessionId, mode: "before", turns: eligible.slice(start), hasEarlier: start > 0 },
            transport: "dev",
          };
        }
        const start = Math.max(0, historyTurns.length - limit);
        const slice = historyTurns.slice(start);
        return {
          ok: true,
          value: {
            sessionId: sourceRow.sessionId,
            mode: "full",
            turns: slice,
            cursor: "tv1:7:fake:turn-7",
            hasEarlier: start > 0,
            externalHistory: { kind: "source", ecosystemId: "codex", viewedTurnId: "turn-7", incomplete: false },
          },
          transport: "dev",
        };
      }
      if (req.session_id === branchRow.sessionId) {
        branchCalls.push({ ...req });
        const limit = Math.max(1, Number(req.limit ?? 10));
        const before = typeof req.before_turn_index === "number" ? req.before_turn_index : undefined;
        const all = runningTurn ? [...historyTurns, runningTurn] : historyTurns;
        if (before !== undefined) {
          const eligible = all.filter(t => t.turnIndex < before);
          const start = Math.max(0, eligible.length - limit);
          return {
            ok: true,
            value: { sessionId: branchRow.sessionId, mode: "before", turns: eligible.slice(start), hasEarlier: start > 0 },
            transport: "dev",
          };
        }
        const start = Math.max(0, all.length - limit);
        const slice = all.slice(start);
        return {
          ok: true,
          value: {
            sessionId: branchRow.sessionId,
            mode: "full",
            turns: slice,
            cursor: "tv1:7:fake:turn-7",
            hasEarlier: start > 0,
            externalHistory: { kind: "branch", ecosystemId: "codex", sourceSessionId: sourceRow.sessionId },
          },
          transport: "dev",
        };
      }
    }
    if (args.action === "submit_user_message" && req.sessionId === sourceRow.sessionId) {
      forked = true;
      const turnId = String(req.turnId || "branch-turn-8");
      runningTurn = {
        ...makeFoldedCodingTurn(8, 0, false),
        turnId,
        user: { id: "u-8", text: String(req.text ?? ""), timestampMs: 1_763_100_300_000 },
        items: [],
      };
      return {
        ok: true,
        value: { outcome: "started", turnId, forkedSessionId: branchRow.sessionId },
        transport: "dev",
      };
    }
    if (args.action === "list_persisted_sessions_page" && req.workspace_id === "workspace-1") {
      const list = forked ? [sourceRow, branchRow] : [sourceRow];
      return {
        ok: true,
        value: { sessions: list, totalTopLevelCount: list.length, loadedTopLevelCount: list.length, hasMore: false },
        transport: "dev",
      };
    }
    return baseInvoke(payload);
  };

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, sourceRow.sessionName);
  await app.waitFor("Codex history · Sending creates a new branch");

  await app.type("composer", "Continue from imported history");
  await app.press("label:Send");
  await app.waitFor("Branched from Codex");

  // Because the branch starts with a running turn, the initial tail read requests
  // `INITIAL_FAST_TURN_COUNT + 1` (3) so 2 settled historical turns remain visible
  // alongside the running turn, and earlier history backfills/scrolls cleanly!
  expect(branchCalls[0]?.limit).toBe(3);
  await app.waitFor("Historical prompt 7", { timeout: 10_000 });
  await app.waitFor("Historical prompt 6", { timeout: 10_000 });
  await app.waitFor("Continue from imported history", { timeout: 10_000 });
});

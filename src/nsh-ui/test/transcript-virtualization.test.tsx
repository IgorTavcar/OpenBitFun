// Long, tool-heavy sessions: an open step group is laid out one row per step,
// so the virtualized transcript mounts only the steps near the viewport and a
// jump into such a turn never has to build the whole group at once.
import { expect, open, test } from "nsh/test";
import { BACKFILL_DELAY_MS } from "../src/transcript/windowStore";
import { createBackend, openSession } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };
const TURNS = 6;
const TOOLS_PER_TURN = 120;

function longTurns() {
  return Array.from({ length: TURNS }, (_, t) => {
    const n = t + 1;
    const toolItems = Array.from({ length: TOOLS_PER_TURN }, (_, k) => ({
      id: `t${n}-tool-${k}`,
      toolName: "ExecCommand",
      orderIndex: k * 2 + 2,
      toolCall: { id: `t${n}-tool-${k}`, input: { cmd: `grep -rn "title" src/scenes | head -${k + 1}` } },
      toolResult: { success: true, result: { output: `match ${k}`, exit_code: 0 } },
    }));
    const thinkingItems = Array.from({ length: 10 }, (_, k) => ({
      id: `t${n}-think-${k}`,
      content: `Step ${k} of turn ${n}.`,
      orderIndex: k * 24 + 1,
    }));
    return {
      turnId: `long-${n}`,
      userMessage: { id: `u-${n}`, content: `Question ${n}` },
      status: "completed",
      modelRounds: [
        { id: `round-${n}`, thinkingItems, textItems: [{ id: `t${n}-text`, content: `Answer ${n}`, orderIndex: 999 }], toolItems },
      ],
    };
  });
}

test("an open group of 120 steps mounts only the rows near the viewport, also after a jump", async () => {
  const backend = createBackend({
    sessions: [
      { sessionId: "session-long", sessionName: "Tool heavy", lastUpdated: 1763100000000, messageCount: 12, turnCount: TURNS, agentType: "Standard" } as never,
    ],
  });
  const turns = longTurns();
  const base = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
    if (args.action === "load_session_turns" && args.request?.session_id === "session-long") {
      return { ok: true, value: turns, transport: "dev" };
    }
    return base(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "Tool heavy");
  await app.waitFor("Answer 6", { timeout: 20_000 });
  await app.waitFor(`turn-jump-${TURNS}`, { timeout: 20_000 });

  await app.press("turn-jump-2");
  await app.waitFor("Question 2");
  await app.press("label:explore-group-explore:tool:t2-tool-0");
  const step = (k: number) => `text:grep -rn "title" src/scenes | head -${k}`;
  await app.waitFor(step(1));
  const mountedSteps = () => {
    let count = 0;
    while (count < TOOLS_PER_TURN && app.shows(`label:tool-card-ExecCommand >> nth=${count}`)) count += 1;
    return count;
  };
  // NSH 0.8.0 shifts unused above-start overscan below the viewport near the
  // start of the list so the cell pool stays ~3 viewports (~71 compact rows),
  // well below the full 120-step group.
  const MAX_MOUNTED_STEPS = Math.round(TOOLS_PER_TURN * 0.75);
  expect(mountedSteps()).toBeGreaterThan(0);
  expect(mountedSteps()).toBeLessThan(MAX_MOUNTED_STEPS);
  // The steps past the viewport are not mounted until scrolled to.
  expect(app.shows(step(TOOLS_PER_TURN))).toBe(false);

  await app.press("turn-jump-5");
  await app.waitFor("Question 5");
  await app.press("turn-jump-2");
  await app.waitFor("Question 2");
  await app.waitFor(step(1));
  expect(mountedSteps()).toBeLessThan(MAX_MOUNTED_STEPS);

  await app.waitFor("label:Latest");
  const latestBox = app.layout("label:Latest");
  expect(latestBox).not.toBeNull();
  expect(latestBox!.width).toBe(latestBox!.height);
  expect(app.shows("label:Latest >> text:Latest")).toBe(false);
  await app.press("Latest");
  await app.waitFor("Answer 6");
});

test("expanding and collapsing a folded group at the bottom keeps its header and upper text anchored", async () => {
  const turns = Array.from({ length: 12 }, (_, idx) => {
    const n = idx + 1;
    const isTarget = n === 11;
    return {
      turnId: `anchor-${n}`,
      userMessage: { id: `anchor-u-${n}`, content: `Prompt line ${n} with enough text to fill the transcript vertically.` },
      status: "completed",
      modelRounds: [
        {
          id: `anchor-r-${n}`,
          thinkingItems: isTarget
            ? [{ id: "anchor-think-11", content: "Detailed reasoning ".repeat(24), orderIndex: 1 }]
            : [],
          toolItems: isTarget
            ? [
                {
                  id: "anchor-tool-11",
                  toolName: "ExecCommand",
                  orderIndex: 2,
                  toolCall: { id: "anchor-tool-11", input: { cmd: "du -sh target" } },
                  toolResult: { success: true, result: { output: "46G target", exit_code: 0 } },
                },
              ]
            : [],
          textItems: [
            {
              id: `anchor-text-${n}`,
              content: `Reply ${n}: summary paragraph for scroll anchoring verification.

Second paragraph for turn ${n}.`,
              orderIndex: 10,
            },
          ],
        },
      ],
    };
  });
  const backend = createBackend({
    sessions: [
      { sessionId: "session-anchor", sessionName: "Anchor check", lastUpdated: 1763100000000, messageCount: 24, turnCount: turns.length, agentType: "Standard" } as never,
    ],
  });
  const base = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
    if (args.action === "load_session_turns" && args.request?.session_id === "session-anchor") {
      return { ok: true, value: turns, transport: "dev" };
    }
    return base(data);
  };

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "Anchor check");
  await app.waitFor("Reply 12: summary paragraph for scroll anchoring verification.");
  const groupSel = "label:explore-group-explore:tool:anchor-tool-11";
  await app.waitFor(groupSel);

  const beforeGroup = app.layout(groupSel);
  const beforeAbove = app.layout("text:Prompt line 11 with enough text to fill the transcript vertically.");
  expect(beforeGroup).not.toBeNull();
  expect(beforeAbove).not.toBeNull();

  await app.press(groupSel);
  await app.waitFor("du -sh target");
  const afterExpandGroup = app.layout(groupSel);
  const afterExpandAbove = app.layout("text:Prompt line 11 with enough text to fill the transcript vertically.");
  expect(afterExpandGroup).not.toBeNull();
  expect(afterExpandAbove).not.toBeNull();
  expect(Math.abs(afterExpandGroup!.y - beforeGroup!.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(afterExpandAbove!.y - beforeAbove!.y)).toBeLessThanOrEqual(1);

  // Expanding a nested ThinkingBlock inside the opened group also keeps the group header anchored.
  await app.waitFor("Thinking");
  await app.press("Thinking");
  await app.waitUntil(() => app.texts().some(text => text.includes("Detailed reasoning")));
  const afterExpandThinking = app.layout(groupSel);
  expect(afterExpandThinking).not.toBeNull();
  expect(Math.abs(afterExpandThinking!.y - beforeGroup!.y)).toBeLessThanOrEqual(1);

  await app.press(groupSel);
  await app.waitUntil(() => !app.shows("du -sh target"));
  const afterCollapseGroup = app.layout(groupSel);
  const afterCollapseAbove = app.layout("text:Prompt line 11 with enough text to fill the transcript vertically.");
  expect(afterCollapseGroup).not.toBeNull();
  expect(afterCollapseAbove).not.toBeNull();
  expect(Math.abs(afterCollapseGroup!.y - beforeGroup!.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(afterCollapseAbove!.y - beforeAbove!.y)).toBeLessThanOrEqual(1);
});

test("auto-backfill prepend keeps visible transcript rows anchored and reopening from Library preserves loaded turns", async () => {
  const allTurns = Array.from({ length: 10 }, (_, idx) => {
    const n = idx + 1;
    // Size turns 9 and 10 so turn 9's opening user bubble crosses the top edge of
    // the 900px viewport on initial tail paint (the exact geometry where mutating
    // topGap 0 -> 16 previously bounced the transcript down 16pt then snapped back).
    const body = Array.from(
      { length: n >= 9 ? 10 : 4 },
      (_, line) => `Turn ${n} paragraph ${line + 1}: steady diagnostic metrics and summary line.`,
    ).join("\n\n");
    return {
      turnId: `stable-${n}`,
      turnIndex: idx,
      kind: "user_dialog",
      status: "completed",
      settled: true,
      user: { id: `stable-u-${n}`, text: `Prompt ${n} check cluster status`, timestampMs: 1_763_100_000_000 + idx * 1000 },
      items: [{ kind: "text", id: `stable-t-${n}`, roundIndex: 0, text: body }],
      startTimeMs: 1_763_100_000_000 + idx * 1000,
      assistantTimestampMs: 1_763_100_000_500 + idx * 1000,
    };
  });

  const backend = createBackend({
    sessions: [
      { sessionId: "session-other", sessionName: "Initial session", lastUpdated: 1763100001000, messageCount: 2, turnCount: 1, agentType: "Standard" } as never,
      { sessionId: "session-stable", sessionName: "Stable open", lastUpdated: 1763100000000, messageCount: 20, turnCount: allTurns.length, agentType: "Standard" } as never,
    ],
  });
  const transcriptCalls: Array<Record<string, unknown>> = [];
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (payload: unknown) => {
    const args = (payload ?? {}) as { action?: string; request?: Record<string, unknown> };
    if (args.action === "get_session_transcript_view" && args.request?.session_id === "session-stable") {
      const req = args.request ?? {};
      transcriptCalls.push({ ...req });
      const limit = typeof req.limit === "number" && req.limit > 0 ? req.limit : allTurns.length;
      const before = typeof req.before_turn_index === "number" ? req.before_turn_index : undefined;
      if (before !== undefined) {
        const eligible = allTurns.filter(t => t.turnIndex < before);
        const start = Math.max(0, eligible.length - limit);
        return {
          ok: true,
          value: {
            sessionId: "session-stable",
            mode: "before",
            turns: eligible.slice(start),
            hasEarlier: start > 0,
          },
          transport: "dev",
        };
      }
      const cursor = typeof req.cursor === "string" ? req.cursor : undefined;
      const latest = allTurns[allTurns.length - 1]!;
      const latestCursor = `tv1:${latest.turnIndex}:fake:${latest.turnId}`;
      if (cursor === latestCursor) {
        return {
          ok: true,
          value: {
            sessionId: "session-stable",
            mode: "after",
            keptThroughIndex: latest.turnIndex,
            turns: [],
            cursor: latestCursor,
            hasEarlier: true,
          },
          transport: "dev",
        };
      }
      const start = Math.max(0, allTurns.length - limit);
      const slice = allTurns.slice(start);
      return {
        ok: true,
        value: {
          sessionId: "session-stable",
          mode: "full",
          turns: slice,
          cursor: latestCursor,
          hasEarlier: start > 0,
        },
        transport: "dev",
      };
    }
    return baseInvoke(payload);
  };

  // Advance the backfill timer once per measurement. A pending host
  // reply can otherwise block the very press that must finish before we measure.
  const app = await open("../App.tsx", { ...DESKTOP, clock: {}, host: { handlers: backend.handlers } });
  const clock = app.clock!;
  clock.pause();
  await openSession(app, "Stable open");
  await app.waitFor("Prompt 10 check cluster status");
  expect(transcriptCalls).toHaveLength(1);
  expect(transcriptCalls[0]).toMatchObject({ session_id: "session-stable", limit: 2 });

  const beforeTurn9Prompt = app.layout("text:Prompt 9 check cluster status");
  const beforeTurn10Prompt = app.layout("text:Prompt 10 check cluster status");
  expect(beforeTurn10Prompt).not.toBeNull();

  // Wait for auto-backfill batches to prepend turns 1..8 above turns 9..10.
  await clock.runFor(BACKFILL_DELAY_MS);
  await app.waitFor("turn-jump-6");
  expect(transcriptCalls.map(call => call.before_turn_index)).toEqual([undefined, 8]);
  const afterFirstBackfill = app.layout("text:Prompt 10 check cluster status");
  expect(afterFirstBackfill).not.toBeNull();
  expect(Math.abs(afterFirstBackfill!.y - beforeTurn10Prompt!.y)).toBeLessThanOrEqual(1);

  await clock.runFor(BACKFILL_DELAY_MS);
  await app.waitFor("turn-jump-10");
  expect(transcriptCalls.map(call => call.before_turn_index)).toEqual([undefined, 8, 4]);
  const afterAllBackfill = app.layout("text:Prompt 10 check cluster status");
  expect(afterAllBackfill).not.toBeNull();
  expect(Math.abs(afterAllBackfill!.y - beforeTurn10Prompt!.y)).toBeLessThanOrEqual(1);
  if (beforeTurn9Prompt) {
    const afterTurn9Prompt = app.layout("text:Prompt 9 check cluster status");
    expect(afterTurn9Prompt).not.toBeNull();
    expect(Math.abs(afterTurn9Prompt!.y - beforeTurn9Prompt.y)).toBeLessThanOrEqual(1);
  }

  // Navigate to Library, then reopen the exact same session from the sidebar.
  clock.resume();
  const callsBeforeLibrary = transcriptCalls.length;
  await app.press("nav-library");
  await app.waitFor("Library");
  await openSession(app, "Stable open");
  await app.waitFor("Prompt 10 check cluster status");
  await app.waitUntil(() => transcriptCalls.length > callsBeforeLibrary);

  // Reopening an already-loaded native session reuses its cursor instead of truncating to 2 turns.
  const reopenCalls = transcriptCalls.slice(callsBeforeLibrary);
  expect(reopenCalls[0]?.cursor).toBe("tv1:9:fake:stable-10");
  expect(reopenCalls[0]?.refresh_external_history).toBeUndefined();
  expect(reopenCalls.some(call => typeof call.before_turn_index === "number")).toBe(false);
  expect(app.shows("turn-jump-10")).toBe(true);
});

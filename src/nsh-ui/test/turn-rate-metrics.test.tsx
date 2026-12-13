// Per-turn rate metrics (issue #4167): the settled footer reports the host's
// recorded TTFT and average output rate, the live footer shows a locally
// estimated streaming rate while text streams, and a turn without usable
// timing hides both fields instead of fabricating a zero.
import { expect, open, test } from "nsh/test";
import { createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow, openSession } from "./support";
import { formatRate, formatTtft, turnModelTimeMs, turnOutputRate, turnTtftMs } from "../src/format";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };
const PHONE = { width: 375, height: 812, platform: "ios" as const };
const ENTRY = { protocol: 1, cursorState: {}, deviceId: "dev-a" };

test("settled rate metrics read the host timing and never fabricate a zero", () => {
  const timed = {
    turnId: "t1",
    user: { id: "u1", text: "hi" },
    items: [{ kind: "text", text: "Answer." }],
    timing: { ttftMs: 1090, modelTimeMs: 2000 },
    tokenUsage: { inputTokens: 100, outputTokens: 164, totalTokens: 264 },
  };
  expect(turnTtftMs(timed)).toBe(1090);
  expect(turnModelTimeMs(timed)).toBe(2000);
  expect(turnOutputRate(timed)).toBe(82); // 164 tokens over exactly 2s.
  expect(formatTtft(1090)).toBe("1.09s");
  expect(formatTtft(850)).toBe("850ms");
  expect(formatRate(82)).toBe("82");
  expect(formatRate(82.44)).toBe("82.4");

  // A legacy record or older host carried no timing at all: every reader hides.
  const legacy = { ...timed, timing: undefined };
  expect(turnTtftMs(legacy)).toBe(null);
  expect(turnOutputRate(legacy)).toBe(null);

  // Timing without output tokens leaves the rate nothing to divide.
  const noTokens = { ...timed, tokenUsage: undefined };
  expect(turnTtftMs(noTokens)).toBe(1090);
  expect(turnOutputRate(noTokens)).toBe(null);

  // A recorded zero reads as "not measured", and a zero rate never paints.
  const zeroed = { ...timed, timing: { ttftMs: 0, modelTimeMs: 0 } };
  expect(turnTtftMs(zeroed)).toBe(null);
  expect(turnOutputRate(zeroed)).toBe(null);
  expect(formatRate(0)).toBe("");
  expect(formatRate(null)).toBe("");
  expect(formatTtft(0)).toBe("");
  expect(formatTtft(null)).toBe("");
});

test("a settled turn's footer reports the host's TTFT and average rate", async () => {
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
    if (args.action === "load_session_turns" && args.request?.session_id === "session-1") {
      return {
        ok: true,
        value: [
          {
            turnId: "turn-1",
            turnIndex: 0,
            status: "completed",
            modelName: "DeepSeek-Flash",
            durationMs: 5000,
            tokenUsage: { inputTokens: 100, outputTokens: 164, totalTokens: 264 },
            timing: { ttftMs: 1090, modelTimeMs: 2000 },
            userMessage: { content: "Question" },
            modelRounds: [{ assistantMessage: { content: "Answer." } }],
          },
          {
            // A legacy record with no timing and no usage: metrics stay hidden.
            turnId: "turn-2",
            turnIndex: 1,
            status: "completed",
            userMessage: { content: "Follow-up" },
            modelRounds: [{ assistantMessage: { content: "Second reply." } }],
          },
        ],
        transport: "dev",
      };
    }
    return baseInvoke(data);
  };
  const entry = fleetObpHost(backend, {
    fleet: ENTRY,
    navigator: {
      revision: 2,
      full: true,
      removedDeviceIds: [],
      totals: { running: 0, waiting: 2, unread: 0 },
      devices: [
        fleetDeviceRow("dev-a", "MacBook", [
          {
            workspaceId: "workspace-1",
            name: "openbitfun",
            rootPath: "/repo",
            isHostCurrent: true,
            sessions: [fleetSessionRow("dev-a", "workspace-1", "session-1", "NSH skeleton")],
          },
        ], { isClientDevice: true }),
      ],
    },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...PHONE, host: { handlers: entry.handlers } });
  await app.waitFor("label:NSH skeleton");
  await app.press("label:NSH skeleton");
  await app.waitFor("turn-footer-turn-1");
  // 164 output tokens over 2s of model time: "TTFT 1.09s · 82 t/s" joins the meta line.
  expect(
    app.shows("label:turn-footer-turn-1 >> text:DeepSeek-Flash · 5s · 100 in · 164 out · TTFT 1.09s · 82 t/s"),
  ).toBe(true);
  // The legacy turn shows neither metric, and nothing paints a fake zero.
  expect(app.shows("label:turn-footer-turn-2")).toBe(true);
  expect(app.texts().filter(text => text.includes("TTFT"))).toHaveLength(1);
  expect(app.texts().filter(text => text.includes("t/s"))).toHaveLength(1);
  expect(app.texts().join("\n")).not.toContain("0 t/s");
});

test("a live turn shows the estimated streaming rate and clears it on settle", async () => {
  const sessionId = "session-rate";
  const turnId = "turn-rate";
  const backend = createBackend({
    sessions: [{ sessionId, sessionName: "Rate test", lastUpdated: 1763150000000, messageCount: 0, agentType: "Standard" }],
  });
  const app = await open("../App.tsx", { ...DESKTOP, clock: {}, host: { handlers: backend.handlers } });
  await openSession(app, "Rate test");
  const send = (event: string, payload: Record<string, unknown> = {}) =>
    app.host.send("openbitfun.event", { event, payload: { sessionId, turnId, ...payload } });

  backend.setRunningTurn(sessionId, turnId);
  await send("agentic://dialog-turn-started", { userInput: "Stream something long" });
  await app.waitFor("label:turn-waiting-indicator");

  // The first chunk starts the measurement window; no rate paints from zero elapsed time.
  await send("agentic://text-chunk", { roundId: "r1", text: "Starting the answer with a first segment of text." });
  expect(app.texts().join("\n")).not.toContain(" t/s");

  await app.clock!.fastForward(600);
  await send("agentic://text-chunk", { roundId: "r1", text: " and continuing to stream the rest of the answer body." });
  await app.waitUntil(() => app.texts().some(text => /\d+(?:\.\d+)? t\/s/.test(text)));

  // Settling clears the local estimate; the settled footer takes over.
  await send("agentic://dialog-turn-completed", {});
  await app.waitUntil(() => !app.texts().some(text => /\d+(?:\.\d+)? t\/s/.test(text)));
});
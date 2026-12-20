// Only settled turns with usable host data show TTFT and average output rate.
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

function backendWithTimedTurn() {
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
  return backend;
}

test("a settled turn follows the synced footer preferences for its device", async () => {
  const backend = backendWithTimedTurn();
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
  const footer = "label:turn-footer-turn-1 >> text:";
  await app.waitFor(footer + "DeepSeek-Flash · 5s · 100 in · 164 out");
  expect(app.texts().join("\n")).not.toContain("TTFT");
  expect(app.texts().join("\n")).not.toContain(" t/s");

  let seq = 0;
  const sync = async (key: string, value: boolean) => {
    const path = "app.flow_chat.turn_footer." + key;
    backend.handlers["openbitfun.invoke"]({ action: "set_config", request: { path, value } });
    await app.host.send("openbitfun.obpFrames", [JSON.stringify({
      jsonrpc: "2.0", method: "event", params: {
        seq: ++seq, origin: "dev-a", event: "account://settings-applied", payload: { keys: [path] },
      },
    })]);
  };
  await sync("ttft", true);
  await app.waitFor(footer + "DeepSeek-Flash · 5s · 100 in · 164 out · TTFT 1.09s");
  await sync("output_rate", true);
  await app.waitFor(footer + "DeepSeek-Flash · 5s · 100 in · 164 out · TTFT 1.09s · 82 t/s");
  // The legacy turn shows neither metric, and nothing paints a fake zero.
  expect(app.shows("label:turn-footer-turn-2")).toBe(true);
  expect(app.texts().filter(text => text.includes("TTFT"))).toHaveLength(1);
  expect(app.texts().filter(text => text.includes("t/s"))).toHaveLength(1);
  expect(app.texts().join("\n")).not.toContain("0 t/s");

  await sync("token_usage", false);
  await app.waitFor(footer + "DeepSeek-Flash · 5s · TTFT 1.09s · 82 t/s");
  await sync("model", false);
  await sync("duration", false);
  await sync("ttft", false);
  await app.waitFor(footer + "82 t/s");
  await sync("output_rate", false);
  await app.waitFor(footer + "82 t/s", { state: "gone" });
  expect(app.shows("label:copy-answer-turn-1")).toBe(true);
});

test("General saves each turn footer switch independently", async () => {
  const backend = backendWithTimedTurn();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("label:turn-footer-turn-1 >> text:DeepSeek-Flash · 5s · 100 in · 164 out");
  await app.press("Settings");
  await app.press("nav-settings-page-general");
  await app.waitFor("Turn footer details");
  await app.waitUntil(() => app.enabled("id:turn-footer-model"));
  for (const id of ["model", "duration", "token-usage", "ttft", "output-rate"]) {
    await app.press("id:turn-footer-" + id);
  }
  expect(backend.settingsWrites.filter(entry => entry.path.startsWith("app.flow_chat"))).toEqual([
    { path: "app.flow_chat.turn_footer.model", value: false },
    { path: "app.flow_chat.turn_footer.duration", value: false },
    { path: "app.flow_chat.turn_footer.token_usage", value: false },
    { path: "app.flow_chat.turn_footer.ttft", value: true },
    { path: "app.flow_chat.turn_footer.output_rate", value: true },
  ]);
  await app.press("Settings");
  await openSession(app, "NSH skeleton");
  await app.waitFor("label:turn-footer-turn-1 >> text:TTFT 1.09s · 82 t/s");
});

test("a host without footer settings keeps the original metadata", async () => {
  const backend = backendWithTimedTurn();
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action?: string; request?: { path?: string } };
    if (action === "get_config" && request?.path === "app.flow_chat.turn_footer") {
      return { ok: false, error: "Config path 'app.flow_chat.turn_footer' not found" };
    }
    return invoke(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("label:turn-footer-turn-1 >> text:DeepSeek-Flash · 5s · 100 in · 164 out");
  expect(app.texts().join("\n")).not.toContain("TTFT");
  expect(app.texts().join("\n")).not.toContain(" t/s");
});

test("a streaming turn keeps the footer free of rate metrics", async () => {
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

  await send("agentic://text-chunk", { roundId: "r1", text: "Starting the answer" });
  await app.clock!.fastForward(600);
  await send("agentic://text-chunk", { roundId: "r1", text: " and still streaming." });
  await app.waitFor("Starting the answer and still streaming.");
  expect(app.texts().join("\n")).not.toContain(" t/s");
  expect(app.texts().join("\n")).not.toContain("TTFT");
});

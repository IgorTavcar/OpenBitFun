// Unified SessionPane architecture parity tests: single-pane, left split,
// right split, cross-device fleet split, and /btw all share one full-featured
// SessionPane implementation (message queue, background tasks, search, rename,
// quick actions, prompt suggestion, and unstarted agent binding).

import { expect, open, test } from "nsh/test";
import { composerValue, createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow, openSession } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };
const PRIMARY = "id:primary-session-pane";
const SECONDARY = "id:secondary-session-pane";

type QueueRequest = {
  sessionId: string;
  action: string;
  queueEpoch?: string;
  expectedActiveTurnId?: string | null;
  turnId?: string;
  orderedTurnIds?: string[];
};

function dualQueueBackend() {
  const backend = createBackend({ hostQueue: true });
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  const activeTurns = new Map<string, string>();
  const queueRequests: QueueRequest[] = [];

  backend.handlers["openbitfun.invoke"] = args => {
    const call = args as { action?: string; request?: QueueRequest };
    if (call.action !== "manage_dialog_queue" || !call.request) return baseInvoke(args);
    const { request } = call;
    queueRequests.push(request);
    const { sessionId } = request;
    const queueEpoch = `epoch-${sessionId}`;
    const activeTurnId = activeTurns.get(sessionId) ?? null;
    if (request.action === "list") {
      const response = baseInvoke(args) as { ok: true; value: Record<string, unknown> };
      return { ...response, value: { ...response.value, queueEpoch, activeTurnId } };
    }
    if (request.action === "promote") {
      const listRes = baseInvoke({
        ...call,
        request: { ...request, action: "list" },
      }) as { ok: true; value: { items: Array<{ turnId: string; status: string }> } };
      if (request.expectedActiveTurnId !== activeTurnId || request.queueEpoch !== queueEpoch) {
        return { ok: false, error: "queue_conflict: active turn changed" };
      }
      return {
        ...listRes,
        value: {
          ...listRes.value,
          queueEpoch,
          activeTurnId,
          items: listRes.value.items.map(item =>
            item.turnId === request.turnId ? { ...item, status: "steering_pending" } : item,
          ),
        },
      };
    }
    const response = baseInvoke(args) as { ok: true; value: Record<string, unknown> };
    return { ...response, value: { ...response.value, queueEpoch, activeTurnId } };
  };

  return {
    backend,
    queueRequests,
    startRunning(sessionId: string, turnId: string) {
      backend.setRunningTurn(sessionId, turnId);
      activeTurns.set(sessionId, turnId);
    },
  };
}

test("right split pane displays and operates its own message queue independently of the left pane", async () => {
  const { backend, queueRequests, startRunning } = dualQueueBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await openSession(app, "NSH skeleton");
  await app.waitFor(`${PRIMARY} >> text:Port the session list.`);
  await app.press("id:session-split-toggle");
  await app.waitFor(`${SECONDARY} >> text:Port the terminal.`);

  // Both panes have live running turns concurrently.
  startRunning("session-1", "turn-left-run");
  startRunning("session-2", "turn-right-run");
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-1", turnId: "turn-left-run" },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-2", turnId: "turn-right-run" },
  });

  // Queue one message in Pane 0 and three messages in Pane 1.
  await app.type("composer", "Left queued 1");
  await app.press("Send");
  await app.waitFor("label:queued-panel >> text:Left queued 1");

  await app.type("secondary-composer", "Right queued 1");
  await app.press("secondary-send-turn");
  await app.waitFor("label:secondary-queued-panel >> text:Right queued 1");

  await app.type("secondary-composer", "Right queued 2");
  await app.press("secondary-send-turn");
  await app.waitFor("label:secondary-queued-panel >> text:Right queued 2");

  await app.type("secondary-composer", "Right queued 3");
  await app.press("secondary-send-turn");
  await app.waitFor("label:secondary-queued-panel >> text:Right queued 3");

  // Both queue trays render simultaneously with their own counts.
  expect(app.shows("label:queued-panel >> text:Queued 1")).toBe(true);
  expect(app.shows("label:secondary-queued-panel >> text:Queued 3")).toBe(true);

  // Reordering in Pane 1 targets session-2 only.
  await app.press("label:secondary-queued-panel >> label:Down >> nth=0");
  await app.waitUntil(() => queueRequests.some(req => req.sessionId === "session-2" && req.action === "reorder"));

  // Send now in Pane 1 forwards Pane 1's own expectedActiveTurnId and queueEpoch.
  await app.press("label:secondary-queued-panel >> label:Send now >> nth=0");
  await app.waitUntil(() => queueRequests.some(req => req.sessionId === "session-2" && req.action === "promote"));
  const promote = queueRequests.find(req => req.sessionId === "session-2" && req.action === "promote");
  expect(promote?.expectedActiveTurnId).toBe("turn-right-run");
  expect(promote?.queueEpoch).toBe("epoch-session-2");
  await app.waitFor("label:secondary-queued-panel >> text:Steering");

  // Edit in Pane 1 moves the queued item into secondary-composer without disturbing Pane 0.
  await app.type("composer", "Left draft stays");
  await app.press("label:secondary-queued-panel >> label:Edit >> nth=1");
  await app.waitUntil(() => (composerValue(app, "secondary-composer") ?? "").length > 0);
  expect(composerValue(app, "composer")).toBe("Left draft stays");

  // Clear in Pane 1 clears session-2's queue while Pane 0's queue stays intact.
  await app.press("secondary-queued-panel-clear");
  await app.waitFor("secondary-queued-panel", { state: "gone" });
  expect(app.shows("label:queued-panel >> text:Left queued 1")).toBe(true);
});

test("swapping split panes keeps queued message trays visible on both left and right panes", async () => {
  const { backend, startRunning } = dualQueueBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await openSession(app, "NSH skeleton");
  await app.press("id:session-split-toggle");
  await app.waitFor(`${SECONDARY} >> text:Port the terminal.`);

  startRunning("session-1", "run-1");
  startRunning("session-2", "run-2");
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-1", turnId: "run-1" },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-2", turnId: "run-2" },
  });

  await app.type("composer", "Alpha queued");
  await app.press("Send");
  await app.waitFor("label:queued-panel >> text:Alpha queued");

  await app.type("secondary-composer", "Beta queued 1");
  await app.press("secondary-send-turn");
  await app.waitFor("label:secondary-queued-panel >> text:Beta queued 1");
  await app.type("secondary-composer", "Beta queued 2");
  await app.press("secondary-send-turn");
  await app.waitFor("label:secondary-queued-panel >> text:Beta queued 2");

  // Swap left <-> right: both queued panels stay visible and follow their sessions.
  await app.hover("id:split-divider-proximity-left");
  await app.press("split-divider-swap");

  await app.waitFor("label:queued-panel >> text:Beta queued 1");
  await app.waitFor("label:queued-panel >> text:Beta queued 2");
  await app.waitFor("label:secondary-queued-panel >> text:Alpha queued");
  expect(app.shows("label:queued-panel >> text:Queued 2")).toBe(true);
  expect(app.shows("label:secondary-queued-panel >> text:Queued 1")).toBe(true);
});

test("cross-device fleet split isolates queued messages and background task badges per device and pane", async () => {
  const backend = createBackend({ hostQueue: true });
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  const queuesByDeviceSession: Record<string, Array<{ turnId: string; displayContent: string; status: string; createdAt: number }>> = {
    "s-a1": [{ turnId: "qa-1", displayContent: "Device A queued", status: "queued", createdAt: 100 }],
    "s-b1": [
      { turnId: "qb-1", displayContent: "Device B queued 1", status: "queued", createdAt: 200 },
      { turnId: "qb-2", displayContent: "Device B queued 2", status: "queued", createdAt: 201 },
    ],
  };
  const bgBySession: Record<string, Array<Record<string, unknown>>> = {
    "s-a1": [
      {
        agentSessionId: "s-a1",
        execSessionId: 101,
        command: "sleep 100",
        workdir: "/ws-a",
        remote: false,
        tty: true,
        status: "running",
        exitCode: null,
        startedAt: 1763000000,
        endedAt: null,
        retainedBytes: 0,
        retainedLimitBytes: 1000,
        truncatedFromStart: false,
      },
    ],
    "s-b1": [
      {
        agentSessionId: "s-b1",
        execSessionId: 201,
        command: "sleep 300",
        workdir: "/ws-b",
        remote: false,
        tty: true,
        status: "running",
        exitCode: null,
        startedAt: 1763000001,
        endedAt: null,
        retainedBytes: 0,
        retainedLimitBytes: 1000,
        truncatedFromStart: false,
      },
      {
        agentSessionId: "s-b1",
        execSessionId: 202,
        command: "tail -f app.log",
        workdir: "/ws-b",
        remote: false,
        tty: true,
        status: "running",
        exitCode: null,
        startedAt: 1763000002,
        endedAt: null,
        retainedBytes: 0,
        retainedLimitBytes: 1000,
        truncatedFromStart: false,
      },
    ],
  };

  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
    if (action === "manage_dialog_queue") {
      const sid = String(request?.sessionId ?? "");
      const op = String(request?.action ?? "list");
      const list = queuesByDeviceSession[sid] ?? [];
      if (op === "cancel") {
        queuesByDeviceSession[sid] = list.filter(item => item.turnId !== String(request?.turnId ?? ""));
      }
      return {
        ok: true,
        transport: "dev",
        value: {
          sessionId: sid,
          items: queuesByDeviceSession[sid] ?? [],
          supportsReorder: true,
          queueEpoch: `epoch-${sid}`,
        },
      };
    }
    if (action === "list_background_command_activities") {
      const sid = String(request?.agentSessionId ?? "");
      return { ok: true, transport: "dev", value: { activities: bgBySession[sid] ?? [] } };
    }
    return baseInvoke(data);
  };

  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: {
      revision: 1,
      full: true,
      removedDeviceIds: [],
      devices: [
        fleetDeviceRow(
          "dev-a",
          "MacBook",
          [{ workspaceId: "ws-a", name: "Repo A", rootPath: "/ws-a", sessions: [fleetSessionRow("dev-a", "ws-a", "s-a1", "Session A")] }],
          { isClientDevice: true },
        ),
        fleetDeviceRow(
          "dev-b",
          "ECS-SG",
          [{ workspaceId: "ws-b", name: "Repo B", rootPath: "/ws-b", sessions: [fleetSessionRow("dev-b", "ws-b", "s-b1", "Session B")] }],
        ),
      ],
    },
  });

  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, platform: "web", host: { handlers: host.handlers } });
  await app.press("id:sidebar-session-s-a1");
  await app.waitFor("label:queued-panel >> text:Device A queued");
  await app.waitFor("id:session-header >> id:background-commands-button");

  await app.press("id:session-split-toggle");
  await app.waitFor(SECONDARY);
  await app.press("id:sidebar-session-s-b1");

  // Right split pane renders its own queued panel and its own background task count badge.
  await app.waitFor("label:secondary-queued-panel >> text:Device B queued 1");
  await app.waitFor("label:secondary-queued-panel >> text:Device B queued 2");
  await app.waitFor("id:secondary-session-header >> id:background-commands-button");
  expect(app.shows("id:session-header >> label:1 background task running")).toBe(true);
  expect(app.shows("id:secondary-session-header >> label:2 background tasks running")).toBe(true);

  // Clicking the right pane's background tasks button opens dev-b's commands, not dev-a's.
  await app.press("id:secondary-session-header >> id:background-commands-button");
  await app.waitFor("background-command-201");
  expect(app.shows("background-command-202")).toBe(true);
  expect(app.shows("background-command-101")).toBe(false);
  await app.keyboard.press("escape");
  await app.waitFor("background-command-201", { state: "gone" });

  // Deleting a queued item in the right pane routes fleet_call to dev-b.
  await app.press("label:secondary-queued-panel >> label:Delete >> nth=0");
  await app.waitUntil(() =>
    host.fleetCalls.some(c => {
      const req = (c.args.request ?? c.args) as { action?: string } | undefined;
      return c.target === "dev-b" && c.command === "manage_dialog_queue" && req?.action === "cancel";
    }),
  );
  await app.waitFor("label:secondary-queued-panel >> text:Device B queued 1", { state: "gone" });
  expect(app.shows("label:secondary-queued-panel >> text:Device B queued 2")).toBe(true);
  expect(app.shows("label:queued-panel >> text:Device A queued")).toBe(true);
});

test("right split pane supports search, inline rename, quick actions, prompt suggestion, and unstarted agent selection", async () => {
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  const modeUpdates: Array<{ sessionId?: string; modeId?: string }> = [];

  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
    if (action === "get_session_transcript_view" && request?.session_id === "session-2") {
      const res = baseInvoke(data) as { ok: true; value: Record<string, unknown> };
      const turns = (res.value.turns as Array<{ turnId?: string }>) ?? [];
      const lastTurnId = turns.at(-1)?.turnId ?? "turn-2";
      return {
        ...res,
        value: {
          ...res.value,
          promptSuggestion: {
            sourceTurnId: lastTurnId,
            suggestion: "Run terminal smoke checks",
          },
        },
      };
    }
    if (action === "update_session_mode") {
      modeUpdates.push({
        sessionId: String(request?.session_id ?? request?.sessionId ?? ""),
        modeId: String(request?.mode_id ?? request?.modeId ?? ""),
      });
    }
    return baseInvoke(data);
  };

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("id:session-split-toggle");
  await app.waitFor(`${SECONDARY} >> text:Port the terminal.`);

  // Prompt suggestion hydrates and accepts independently in Pane 1.
  await app.waitFor("secondary-accept-prompt-suggestion");
  await app.press("secondary-accept-prompt-suggestion");
  await app.waitUntil(() => composerValue(app, "secondary-composer") === "Run terminal smoke checks");
  expect(composerValue(app, "composer")).toBe("");
  await app.clear("secondary-composer");

  // In-conversation search works independently in Pane 1 via thread menu without opening Pane 0's search bar.
  await app.press("secondary-thread-actions-trigger");
  await app.waitFor("secondary-transcript-search-toggle");
  await app.press("secondary-transcript-search-toggle");
  await app.waitFor("secondary-transcript-search-input");
  expect(app.shows("transcript-search-input")).toBe(false);
  await app.type("secondary-transcript-search-input", "terminal");
  await app.submit("secondary-transcript-search-input");
  await app.waitFor(`${SECONDARY} >> text:1/3`);
  await app.press("secondary-close-transcript-search");
  await app.waitFor("secondary-transcript-search-input", { state: "gone" });

  // Inline rename works identically in Pane 1.
  await app.press("secondary-thread-actions-trigger");
  await app.waitFor("text:Rename");
  await app.press("text:Rename");
  await app.waitFor("secondary-session-rename");
  await app.clear("secondary-session-rename");
  await app.type("secondary-session-rename", "Terminal split renamed");
  await app.submit("secondary-session-rename");
  await app.waitFor("id:secondary-session-header >> text:Terminal split renamed");

  // Quick actions exist in Pane 1's + menu.
  await app.press("secondary-composer-plus");
  await app.waitFor("secondary-actions");
  await app.keyboard.press("escape");

  // Creating a fresh empty session in Pane 1 unlocks its agent picker so Pane 1 can switch modes cleanly.
  await app.press("secondary-composer-plus");
  await app.waitFor("secondary-composer-plus-new-session");
  await app.press("secondary-composer-plus-new-session");
  await app.waitFor("id:secondary-session-welcome");
  await app.press("secondary-agent-picker");
  await app.waitFor("agent-option-Ultimate");
  expect(app.enabled("agent-option-Ultimate")).toBe(true);
  await app.press("agent-option-Ultimate");
  await app.waitUntil(() => modeUpdates.some(u => u.modeId === "Ultimate"));
  await app.waitFor("label:secondary-agent-picker >> text:Ultimate");
  // Pane 0 keeps its own mode untouched.
  expect(app.shows("label:agent-picker >> text:Standard")).toBe(true);
});

test("BTW shares unified SessionPane search and transcript actions while keeping parent queue isolated", async () => {
  const { backend, startRunning } = dualQueueBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  const btwRequests: Array<Record<string, unknown>> = [];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
    if (action === "btw_ask_stream" && request) {
      btwRequests.push(request);
      return { ok: true, transport: "dev", value: { ok: true } };
    }
    if (action === "get_session_transcript_view" && String(request?.session_id ?? "").startsWith("btw_session_")) {
      return { ok: true, transport: "dev", value: { sessionId: request?.session_id, mode: "full", turns: [], hasEarlier: false } };
    }
    return baseInvoke(data);
  };

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  startRunning("session-1", "parent-run-1");
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-1", turnId: "parent-run-1" },
  });
  await app.type("composer", "Parent queued item");
  await app.press("Send");
  await app.waitFor("label:queued-panel >> text:Parent queued item");

  // Open /btw while parent has a queued item: BTW stays clean without inheriting parent's queue.
  await app.type("composer", "/btw");
  await app.submit("composer");
  await app.waitFor("id:side-question-pane");
  expect(app.shows("btw-queued-panel")).toBe(false);
  expect(app.shows("label:queued-panel >> text:Parent queued item")).toBe(true);

  // Ask a BTW question and settle it: BTW's unified header menu exposes Search & Copy transcript.
  await app.type("side-question-input", "Where is the router?");
  await app.submit("side-question-input");
  await app.waitUntil(() => btwRequests.length === 1);
  const req = btwRequests[0]!;
  const childSessionId = String(req.childSessionId);
  const turnId = `btw-turn-${req.requestId}`;
  await app.host.send("openbitfun.event", {
    event: "agentic://text-chunk",
    payload: { sessionId: childSessionId, turnId, roundId: "r-1", text: "Router lives in src/router.ts." },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-completed",
    payload: { sessionId: childSessionId, turnId },
  });
  await app.waitFor("id:side-question-pane >> text:Router lives in src/router.ts.");

  await app.press("btw-thread-actions-trigger");
  await app.waitFor("btw-transcript-search-toggle");
  expect(app.shows("btw-copy-transcript")).toBe(true);
  await app.press("btw-transcript-search-toggle");
  await app.waitFor("btw-transcript-search-input");
  await app.type("btw-transcript-search-input", "router");
  await app.submit("btw-transcript-search-input");
  await app.waitFor("id:side-question-pane >> text:1/3");
});

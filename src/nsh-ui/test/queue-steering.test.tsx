import { expect, open, test } from "nsh/test";
import { composerValue, createBackend, openSession } from "./support";

const desktop = { width: 1440, height: 900, platform: "macos" as const };
const queueCommand = "manage_dialog_queue";
const firstSession = "session-1";
const secondSession = "session-2";
const failureNotice = "This device did not promote that message";

type Request = {
  sessionId: string;
  action: string;
  queueEpoch?: string;
  expectedActiveTurnId?: string | null;
  turnId?: string;
};

function steeringBackend() {
  const backend = createBackend({ hostQueue: true });
  const invoke = backend.handlers["openbitfun.invoke"];
  const active = new Map<string, string>();
  const replies: { request: Request; error?: string }[] = [];
  backend.handlers["openbitfun.invoke"] = async args => {
    const call = args as { action?: string; request?: Request };
    if (call.action !== queueCommand || !call.request) return invoke(args);
    const { request } = call;
    const { sessionId } = request;
    const queueEpoch = `epoch-for-${sessionId}`;
    const activeTurnId = active.get(sessionId) ?? null;
    const list = { ...call, request: { ...request, action: "list" } };
    const response = await invoke(list) as {
      ok: true;
      value: { items: { turnId: string; status: string }[] };
    };
    const reply = { request, error: undefined as string | undefined };
    replies.push(reply);
    const snapshot = { ...response.value, queueEpoch, activeTurnId };
    if (request.action === "list") return { ...response, value: snapshot };
    if (request.action !== "promote") return invoke(args);
    if (request.queueEpoch !== queueEpoch) {
      reply.error = "queue_scope_expired: refresh the host queue; do not automatically resend";
    } else if (request.expectedActiveTurnId !== activeTurnId) {
      reply.error = "queue_conflict: active turn changed";
    }
    if (reply.error) return { ok: false, error: reply.error };
    return { ...response, value: { ...snapshot, items: snapshot.items.map(item =>
      item.turnId === request.turnId ? { ...item, status: "steering_pending" } : item,
    ) } };
  };
  return {
    backend,
    replies,
    run(sessionId: string, turnId: string) {
      backend.setRunningTurn(sessionId, turnId);
      active.set(sessionId, turnId);
    },
  };
}

type TestApp = Awaited<ReturnType<typeof open>>;

async function showRunning(app: TestApp, sessionId: string, turnId: string) {
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId, turnId },
  });
}

async function queueMessage(app: TestApp, content: string) {
  await app.waitFor("Queue follow-up…");
  await app.type("composer", content);
  await app.press("Send");
  await app.waitFor(content);
}

test("Send now keeps the active session's epoch after a background queue refresh", async () => {
  const { backend, replies, run } = steeringBackend();
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });

  await openSession(app, "Terminal migration");
  run(secondSession, "b-running");
  await showRunning(app, secondSession, "b-running");
  await queueMessage(app, "B queued message");

  await openSession(app, "NSH skeleton");
  run(firstSession, "a-running");
  await showRunning(app, firstSession, "a-running");
  await queueMessage(app, "A queued message");
  await app.waitUntil(() => replies.at(-1)?.request.sessionId === firstSession &&
    replies.filter(reply => reply.request.sessionId === firstSession).length >= 2);

  run(secondSession, "b-next");
  await showRunning(app, secondSession, "b-next");
  await app.waitUntil(() => replies.at(-1)?.request.sessionId === secondSession);
  await app.press("label:queued-panel >> label:Send now");
  const promotion = replies.find(reply => reply.request.action === "promote");
  expect(promotion?.request.expectedActiveTurnId).toBe("a-running");
  expect(promotion?.request.queueEpoch).toBe("epoch-for-session-1");
  expect(promotion?.error).toBeUndefined();
  await app.waitFor("Steering");
  expect(app.shows(failureNotice)).toBe(false);
});

test("a successful Send now retry clears the earlier refusal", async () => {
  const { backend, replies, run } = steeringBackend();
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  run(firstSession, "a-running");
  await showRunning(app, firstSession, "a-running");
  await queueMessage(app, "A queued message");
  await app.waitUntil(() => replies.filter(reply => reply.request.sessionId === firstSession).length >= 2);
  run(firstSession, "a-next");
  await app.press("label:queued-panel >> label:Send now");
  await app.waitFor(failureNotice);
  await app.waitFor("A queued message");
  expect(replies.at(-1)).toMatchObject({
    request: { queueEpoch: "epoch-for-session-1", expectedActiveTurnId: "a-running" },
    error: "queue_conflict: active turn changed",
  });
  expect(app.shows("Steering")).toBe(false);

  await showRunning(app, firstSession, "a-next");
  await app.waitUntil(() => replies.at(-1)?.request.action === "list");
  await app.press("label:queued-panel >> label:Send now");
  await app.waitFor("Steering");
  expect(app.shows(failureNotice)).toBe(false);
  expect(app.enabled("label:queued-panel >> label:Send now")).toBe(false);
});

test("an immediate follow-up shows before its receipt and keeps its place through handoff and history", async () => {
  const backend = createBackend({ configs: { "app.flow_chat.send_during_turn": "immediate" } });
  const invoke = backend.handlers["openbitfun.invoke"];
  let accept!: (reply: unknown) => void;
  let nextId = "";
  let markSubmitted!: () => void;
  const submitted = new Promise<void>(resolve => { markSubmitted = resolve; });
  const settled: Record<string, unknown>[] = [];
  backend.handlers["openbitfun.invoke"] = data => {
    const call = data as { action?: string; request?: Request };
    if (call.action === "submit_user_message") {
      nextId = call.request?.turnId ?? "";
      return new Promise(resolve => {
        accept = resolve;
        markSubmitted();
      });
    }
    if (call.action === "get_session_transcript_view" && settled.length) {
      return { ok: true, value: { sessionId: firstSession, mode: "full", turns: settled, hasEarlier: false } };
    }
    return invoke(data);
  };
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  const send = (event: string, turnId: string, extra: Record<string, unknown> = {}) =>
    app.host.send("openbitfun.event", { event, payload: { sessionId: firstSession, turnId, ...extra } });
  const old = "sleep-turn";
  const first = "Run sleep 20";
  const followup = "Test steering";
  backend.setRunningTurn(firstSession, old);
  await send("agentic://dialog-turn-started", old, { userInput: first });
  await send("agentic://tool-event", old, { roundId: "r1", toolEvent: {
    event_type: "Started", tool_id: "sleep", tool_name: "ExecCommand", params: { cmd: "sleep 20" },
  } });
  await app.waitFor("Steer this session");
  await app.type("composer", followup);
  const sending = app.press("Send");
  await Promise.race([submitted, sending]);
  await app.waitUntil(() => app.texts().includes(followup));
  await app.waitUntil(() => Boolean(nextId) && app.shows(`id:user-message-surface-pending-${nextId}`));
  expect(composerValue(app)).toBe("");
  expect(app.layout(followup)!.y > app.layout("label:explore-group-explore:tool:sleep")!.y).toBe(true);
  accept({ ok: true, value: { outcome: "steered", turnId: old, queueItemId: nextId, steeringId: "s1" } });
  await sending;
  expect(app.shows(followup)).toBe(true);

  function saveTurn(turnId: string, text: string, reply: string) {
    settled.push({
      turnId, turnIndex: settled.length, kind: "user_dialog", settled: true, status: "done",
      user: { id: turnId, text, timestampMs: 2000, images: [] },
      items: [{ kind: "text", id: turnId + "-reply", text: reply, roundIndex: 0 }],
      publishedFigures: [], startTimeMs: 2000, assistantTimestampMs: 2100,
    });
  }
  saveTurn(old, first, "Started sleep.");
  backend.setRunningTurn(firstSession, null);
  await send("agentic://dialog-turn-completed", old, { success: true });
  await app.waitFor("Started sleep.");
  expect(app.shows(followup)).toBe(true);

  backend.setRunningTurn(firstSession, nextId);
  await send("agentic://dialog-turn-started", nextId, { userInput: followup });
  await send("agentic://text-chunk", nextId, { roundId: "r2", text: "Polling now." });
  await app.waitFor("Polling now.");
  await send("agentic://tool-event", nextId, { roundId: "r2", toolEvent: {
    event_type: "Started", tool_id: "poll", tool_name: "WriteStdin", params: { session_id: 1, chars: "" },
  } });
  await app.waitFor("label:explore-group-explore:tool:poll");
  expect(app.layout("label:explore-group-explore:tool:poll")!.y > app.layout(followup)!.y).toBe(true);
  const assertOrder = () => {
    expect(app.texts().filter(text => text === followup)).toHaveLength(1);
    expect(app.layout(followup)!.y > app.layout("Started sleep.")!.y).toBe(true);
    expect(app.layout("Polling now.")!.y > app.layout(followup)!.y).toBe(true);
  };
  assertOrder();
  saveTurn(nextId, followup, "Polling now.");
  backend.setRunningTurn(firstSession, null);
  await send("agentic://dialog-turn-completed", nextId, { success: true });
  await app.waitFor(`label:turn-footer-${nextId}`);
  assertOrder();
});

test("refusing a second steering message restores its draft and keeps the accepted bubble", async () => {
  const backend = createBackend({ configs: { "app.flow_chat.send_during_turn": "immediate" } });
  const invoke = backend.handlers["openbitfun.invoke"];
  let submission = 0;
  let refusedTurnId = "";
  let refuse!: (reply: unknown) => void;
  backend.handlers["openbitfun.invoke"] = data => {
    const call = data as { action?: string; request?: Request };
    if (call.action !== "submit_user_message") return invoke(data);
    if (++submission === 1) return {
      ok: true, value: { outcome: "steered", turnId: "active", queueItemId: call.request?.turnId, steeringId: "a" },
    };
    refusedTurnId = call.request?.turnId ?? "";
    return new Promise(resolve => {
      refuse = resolve;
      markSecondSubmitted();
    });
  };
  let markSecondSubmitted!: () => void;
  const secondSubmitted = new Promise<void>(resolve => { markSecondSubmitted = resolve; });
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  backend.setRunningTurn(firstSession, "active");
  await showRunning(app, firstSession, "active");
  await app.waitFor("Steer this session");
  await app.type("composer", "First follow-up");
  await app.press("Send");
  await app.waitFor("First follow-up");
  await app.type("composer", "Second follow-up");
  const sending = app.press("Send");
  await Promise.race([secondSubmitted, sending]);
  await app.waitUntil(() => typeof refuse === "function" && app.texts().includes("Second follow-up"));
  expect(app.layout("First follow-up")!.y < app.layout("Second follow-up")!.y).toBe(true);
  refuse({ ok: false, error: "Host refused the second message" });
  await sending;
  await app.waitFor("Host refused the second message");
  expect(app.shows("First follow-up")).toBe(true);
  expect(composerValue(app)).toBe("Second follow-up");
  expect(app.shows(`id:user-message-surface-pending-${refusedTurnId}`)).toBe(false);
});

test("queued items align their leading index and text with the queue header", async () => {
  const { backend, run } = steeringBackend();
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  run(firstSession, "active-turn");
  await showRunning(app, firstSession, "active-turn");
  await queueMessage(app, "Aligned follow-up");

  await app.waitFor("id:queued-panel-leading-icon");
  await app.waitFor("id:queued-item-index-1");
  const headerIcon = app.layout("id:queued-panel-leading-icon")!;
  const itemBadge = app.layout("id:queued-item-index-1")!;
  const headerTitle = app.layout("label:queued-panel >> text:Queued 1")!;
  const itemMessage = app.layout("label:queued-panel >> text:Aligned follow-up")!;

  expect(Math.abs((headerIcon.x + headerIcon.width / 2) - (itemBadge.x + itemBadge.width / 2))).toBeLessThanOrEqual(0.5);
  expect(Math.abs(headerTitle.x - itemMessage.x)).toBeLessThanOrEqual(0.5);
});

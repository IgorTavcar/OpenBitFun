import { expect, open, test } from "nsh/test";
import { createBackend, openSession } from "./support";

const sessionId = "acp-thread";
const sessionName = "Multi-agent work";
const desktop = { width: 1280, height: 980, platform: "macos" as const };

function turn(index: number, agentType?: string) {
  return {
    turnId: `turn-${index}`, turnIndex: index, agentType,
    kind: "user_dialog", settled: true, status: "done",
    user: { id: `user-${index}`, text: `Prompt ${index}`, timestampMs: 1000 + index },
    items: [{ kind: "text", id: `text-${index}`, roundIndex: 0, text: `Answer ${index}` }],
    startTimeMs: 1000 + index, assistantTimestampMs: 2000 + index,
  };
}

function host(view: (request: Record<string, unknown>) => unknown) {
  const agents = [["claude-code", "Claude Code"], ["agy", "Antigravity CLI"], ["codex", "Codex"]];
  const backend = createBackend({
    agentModes: agents.map(([clientId, name]) => ({
      id: "acp:" + clientId, clientId, name, runtimeKind: "acp", availability: "ready",
    })) as never,
    sessions: [{ sessionId, sessionName, workspaceId: "workspace-1", agentType: "acp:claude-code", messageCount: 6 }],
  });
  const invoke = backend.handlers["openbitfun.invoke"]!;
  backend.handlers["openbitfun.invoke"] = payload => {
    const args = (payload ?? {}) as { action?: string; request?: Record<string, unknown> };
    const req = args.request ?? {};
    if (args.action === "get_session_transcript_view") {
      const value = view(req);
      return Promise.resolve(value).then(value => ({ ok: true, transport: "dev", value }));
    }
    if (args.action === "get_acp_session_options") {
      return { ok: true, transport: "dev", value: {
        currentModelId: "model", availableModels: [{ id: "model", name: `Model for ${req.clientId}` }],
        availableCommands: [], configOptions: [],
      } };
    }
    return invoke(payload);
  };
  return backend;
}

test("ACP transcript restores the active client and keeps per-turn attribution across backfill", async () => {
  const backend = host(request => request.before_turn_index !== undefined
    ? { sessionId, mode: "before", hasEarlier: false, turns: [turn(0), turn(1, "acp:claude-code")] }
    : { sessionId, mode: "full", agentType: "acp:codex", hasEarlier: true, turns: [turn(2, "acp:agy"), turn(3, "acp:codex")] });
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, sessionName);
  await app.waitFor("Answer 0");
  expect(app.shows("id:turn-acp-agent-turn-0")).toBe(false);
  expect(app.shows("id:turn-acp-agent-turn-1 >> text:Claude Code")).toBe(true);
  expect(app.shows("id:turn-acp-agent-turn-2 >> text:Antigravity CLI")).toBe(true);
  expect(app.shows("id:turn-acp-agent-turn-3 >> text:Codex")).toBe(true);
  await app.waitFor("Model for codex");
  expect(app.shows(`id:sidebar-session-${sessionId} >> text:Codex`)).toBe(true);
});

test("a live ACP handoff supersedes late transcript, start, usage and permission events", async () => {
  let resolveView!: (value: unknown) => void;
  const pending = new Promise(resolve => { resolveView = resolve; });
  let onRead: (() => void) | undefined;
  const backend = host(() => {
    if (!onRead) return { sessionId, mode: "full", hasEarlier: false, agentType: "acp:claude-code", turns: [] };
    onRead();
    return pending;
  });
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, sessionName);
  await app.waitFor("Model for claude-code");
  const send = (event: string, payload: Record<string, unknown>) =>
    app.host.send("openbitfun.event", { event, payload: { sessionId, ...payload } });
  // A concurrent app.waitUntil can take the held read and block on resolveView below.
  const requested = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Transcript read did not start within 5 s")), 5_000);
    onRead = () => { clearTimeout(timer); resolve(); };
  });
  const reading = send("agentic://session-history-changed", { settledTurnId: "turn-1" });
  await requested;
  await send("agentic://dialog-turn-started", { turnId: "turn-2", agentType: "acp:agy", userInput: "Plan" });
  await send("agentic://dialog-turn-started", {
    turnId: "turn-3", agentType: "acp:codex", userInput: "Implement",
    __openbitfunRuntimeStreamId: "host", __openbitfunRuntimeEventCursor: 42,
  });
  resolveView({
    sessionId, mode: "full", hasEarlier: false, agentType: "acp:claude-code", turns: [turn(1, "acp:claude-code")],
    contextUsage: { used: 500, max: 1000 },
  });
  await reading;
  await app.waitFor("Answer 1");
  await send("agentic://dialog-turn-started", { turnId: "turn-2", agentType: "acp:agy", userInput: "Late plan" });
  await send("agentic://dialog-turn-started", {
    turnId: "turn-0", agentType: "acp:claude-code", userInput: "Late design",
    __openbitfunRuntimeStreamId: "host", __openbitfunRuntimeEventCursor: 12,
  });
  await send("agentic://acp-context-usage-updated", { turnId: "turn-2", clientId: "agy", used: 999, size: 1000 });
  await app.waitFor("Model for codex");
  expect(app.shows("id:turn-acp-agent-turn-3 >> text:Codex")).toBe(true);
  expect(app.shows(`id:sidebar-session-${sessionId} >> text:Codex`)).toBe(true);
  expect(app.shows("Late plan")).toBe(false);
  expect(app.shows("Late design")).toBe(false);
  expect(app.shows("label:context-usage")).toBe(false);
  await send("agentic://acp-context-usage-updated", { turnId: "turn-3", clientId: "codex", used: 21, size: 1000 });
  await app.waitFor("label:context-usage");
  for (const [turnId, agentId] of [["turn-2", "acp:agy"], ["turn-3", "acp:codex"]]) {
    await send("permission://event", { event: "asked", request: {
      sessionId, agentId, requestId: "approval-" + turnId, action: "Read", resources: ["README.md"],
      displayMetadata: { acpTurnId: turnId },
    } });
  }
  await app.waitFor("allow-once-approval-turn-3");
  expect(app.shows("allow-once-approval-turn-2")).toBe(false);
});

test("running snapshots attribute the live answer to the runtime-owned ACP client", async () => {
  const backend = host(() => ({
    sessionId, mode: "full", hasEarlier: false, turns: [],
    runningTurn: {
      sessionId, streamId: "stream", cursor: 1, activeTurnId: "running",
      events: [{ eventName: "agentic://dialog-turn-started", payload: {
        sessionId, turnId: "running", originalUserInput: "Verify plan",
        userMessageMetadata: { acpRuntimeOwnsHistory: true, acpClientId: "agy" },
      } }],
    },
  }));
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, sessionName);
  await app.waitFor("Verify plan");
  await app.waitFor("id:turn-acp-agent-running >> text:Antigravity CLI");
  await app.waitFor("Model for agy");
});

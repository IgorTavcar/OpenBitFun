import { expect, open, test } from "nsh/test";
import type { SessionTranscriptView, TranscriptTurnView } from "../src/api";
import { composerValue, createBackend, openSession } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };

function btwBackend(options: { hostQueue?: boolean } = {}) {
  const backend = createBackend(options);
  const requests: Record<string, unknown>[] = [];
  const reads: Record<string, unknown>[] = [];
  let view: Partial<SessionTranscriptView> = {};
  const base = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = data as { action?: string; request?: Record<string, unknown> };
    if (args.action === "btw_ask_stream") {
      requests.push(args.request!);
      return { ok: true, value: { ok: true }, transport: "dev" };
    }
    if (args.action === "btw_cancel") return { ok: true, value: null, transport: "dev" };
    if (args.action === "get_session_transcript_view" && String(args.request?.session_id).startsWith("btw_session_")) {
      reads.push(args.request!);
      return { ok: true, value: { sessionId: args.request?.session_id, mode: "full", turns: [], hasEarlier: false, ...view }, transport: "dev" };
    }
    return base(data);
  };
  return { backend, requests, reads, setView: (value: Partial<SessionTranscriptView>) => { view = value; } };
}

function settledTurn(request: Record<string, unknown>): TranscriptTurnView {
  return {
    turnId: `btw-turn-${request.requestId}`, turnIndex: 0, kind: "user_dialog", status: "done", settled: true,
    user: { id: "btw-user", text: String(request.question), timestampMs: 1000 },
    items: [
      { kind: "thinking", id: "thought", roundIndex: 0, text: "I should inspect the router." },
      { kind: "text", id: "intro", roundIndex: 0, text: "Before tool." },
      { kind: "tool", roundIndex: 0, tool: { id: "command", name: "Bash", status: "completed", input: { command: "pwd" }, result: "/repo", success: true } },
      { kind: "text", id: "answer", roundIndex: 0, text: "Final answer." },
    ],
    effectiveModel: "Side model", durationMs: 2500, startTimeMs: 1000, assistantTimestampMs: 3500,
    tokenUsage: { inputTokens: 120, outputTokens: 24, totalTokens: 144 },
  };
}

test("BTW shares thinking, tools, streamed answers and hover footer without persistent message actions", async () => {
  const fixture = btwBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: fixture.backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "/btw Inspect the router");
  await app.press("Send");
  await app.waitUntil(() => fixture.requests.length === 1);
  const request = fixture.requests[0]!;
  const turnId = `btw-turn-${request.requestId}`;
  const send = (event: string, body: Record<string, unknown>) => app.host.send("openbitfun.event", {
    event: `agentic://${event}`, payload: { sessionId: request.childSessionId, turnId, roundId: "r1", ...body },
  });
  await send("text-chunk", { contentType: "thinking", text: "I should inspect the router." });
  const thinking = `thinking-btw-${request.requestId}-live-thinking`;
  await app.waitFor(thinking);
  await app.press(thinking);
  await app.waitFor("I should inspect the router.");
  await send("text-chunk", { text: "Before tool." });
  await app.waitFor("Before tool.");
  await send("tool-event", { toolEvent: { event_type: "Started", tool_id: "command", tool_name: "Bash", params: { command: "pwd" } } });
  const liveGroup = `label:explore-group-btw-${request.requestId}-explore:tool:command`;
  await app.waitFor(liveGroup);
  await app.press(liveGroup);
  await app.waitFor("tool-card-Bash");
  await app.press("tool-card-Bash");
  await send("tool-event", { toolEvent: { event_type: "Completed", tool_id: "command", tool_name: "Bash", result: "/repo", duration_ms: 10 } });
  await send("text-chunk", { text: "Final answer." });
  await app.waitFor("Final answer.");
  expect(app.shows(`copy-answer-${turnId}`)).toBe(false);
  expect(app.shows(`id:btw-insert-${turnId}`)).toBe(false);
  await send("dialog-turn-completed", {});
  await app.waitFor(`copy-answer-${turnId}`);
  await app.waitUntil(() => fixture.reads.length > 0);
  // Low-latency completion can arrive before the canonical memory record.
  fixture.setView({ turns: [settledTurn(request)] });
  await send("session-history-changed", { settledTurnId: turnId });
  await app.waitUntil(() => app.texts().join("\n").includes("Side model"));
  const meta = app.texts().join("\n");
  expect(meta).toContain("Side model · 3s");
  expect(meta).toContain("120");
  expect(meta).toContain("24");
  expect(app.viewStyle(`turn-footer-${turnId}`)?.opacity).toBe(0);
  await app.hover(`btw-turn-${request.requestId}`);
  await app.waitUntil(() => app.viewStyle(`turn-footer-${turnId}`)?.opacity === 1);
  expect(app.shows(`fork-turn-${turnId}`)).toBe(false);
  expect(app.shows(`id:message-actions-${turnId}`)).toBe(false);
  await app.press(`copy-answer-${turnId}`);
  expect(app.clipboard()).toBe("Before tool.\n\nFinal answer.");
  expect(fixture.reads[0]).toMatchObject({ session_id: request.childSessionId, workspace_id: "workspace-1" });
  await app.type("side-question-input", "And the tests?");
  await app.press("side-question-ask");
  await app.waitUntil(() => fixture.requests.length === 2);
  expect(fixture.requests[1]?.childSessionId).toBe(request.childSessionId);
  await send("text-chunk", { text: "Late old answer" });
  expect(app.texts().join("\n")).not.toContain("Late old answer");
  // Quoting an earlier answer includes its own question while the next question runs.
  await app.hover(`btw-turn-${request.requestId}`);
  await app.press(`id:btw-insert-${turnId}`);
  expect(composerValue(app)).toBe(
    "> **Side conversation transcript**\n> \n> **Question**\n> \n> Inspect the router\n> \n> **Answer**\n> \n> Before tool.\n> \n> Final answer.\n\n",
  );
  expect(app.shows("side-question-stop")).toBe(true);
  await app.press("side-question-close");
  await app.press("side-question-close-confirm");
  await app.waitFor("id:side-question-pane", { state: "gone" });
});

test("BTW appends a quote once, preserves both drafts and keeps a running parent in control", async () => {
  const fixture = btwBackend({ hostQueue: true });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: fixture.backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "/btw Show code");
  await app.press("Send");
  await app.waitUntil(() => fixture.requests.length === 1);
  const req = fixture.requests[0]!;
  const turnId = `btw-turn-${req.requestId}`;
  const insert = `id:btw-insert-${turnId}`;
  const payload = { sessionId: req.childSessionId, turnId, roundId: "r1" };
  fixture.backend.setRunningTurn(String(req.sessionId), "parent-running");
  await app.host.send("openbitfun.event", { event: "agentic://dialog-turn-started",
    payload: { sessionId: req.sessionId, turnId: "parent-running" } });
  await app.waitFor("label:Stop");
  await app.type("composer", "Original");
  await app.paste("composer", { uris: ["file:///tmp/first.png", "file:///tmp/first.txt"] });
  await app.waitFor("file-attachment-first.txt");
  await app.type("side-question-input", "Follow up");
  await app.host.send("openbitfun.event", { event: "agentic://text-chunk",
    payload: { ...payload, text: "    let a = 1;\n    use(a);" } });
  await app.host.send("openbitfun.event", { event: "agentic://dialog-turn-completed", payload });
  await app.waitFor(insert);
  await app.hover(`btw-turn-${req.requestId}`);
  await app.press(insert);
  const quoted = "Original\n\n> **Side conversation transcript**\n> \n> **Question**\n> \n> Show code\n> \n> **Answer**\n> \n>     let a = 1;\n>     use(a);\n\n";
  expect(composerValue(app)).toBe(quoted);
  expect(app.accessibility(insert)?.label).toBe("Added to the main draft");
  expect(app.accessibility("primary-pane-focus")?.selected).toBe(true);
  await app.keyboard.press("x");
  expect(composerValue(app)).toBe(quoted + "x");
  await app.press(insert);
  expect(composerValue(app)).toBe(quoted + "x");
  expect(composerValue(app, "side-question-input")).toBe("Follow up");
  expect(app.shows("file-attachment-first.txt")).toBe(true);
  expect(app.shows("attachment-preview-attachment-drop-1")).toBe(true);
  expect(fixture.backend.actions()).not.toContain("stop_dialog_turn");
  expect(fixture.backend.actions()).not.toContain("submit_user_message");
  await app.press("label:Send");
  expect(fixture.backend.userMessages[0]).toMatchObject({ sessionId: req.sessionId, outcome: "queued" });
  await app.waitFor("label:Stop");
});

async function openAnsweredBtw() {
  const fixture = btwBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: fixture.backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "/btw Check");
  await app.press("Send");
  await app.waitUntil(() => fixture.requests.length === 1);
  const req = fixture.requests[0]!;
  const turnId = `btw-turn-${req.requestId}`;
  const payload = { sessionId: req.childSessionId, turnId, roundId: "r1" };
  await app.host.send("openbitfun.event", { event: "agentic://text-chunk", payload: { ...payload, text: "Answer" } });
  await app.host.send("openbitfun.event", { event: "agentic://dialog-turn-completed", payload });
  await app.waitFor(`id:btw-insert-${turnId}`);
  return { app, req, turnId };
}

test("BTW on a narrow screen keeps the sheet open and the quote in the parent draft", async () => {
  const { app, turnId } = await openAnsweredBtw();
  await app.setViewport(390, 844);
  await app.waitFor("side-question-compact-sheet");
  await app.press(`id:btw-insert-${turnId}`);
  expect(app.shows("side-question-compact-sheet")).toBe(true);
  await app.setViewport(DESKTOP.width, DESKTOP.height);
  await app.waitFor("id:primary-session-pane");
  expect(composerValue(app)).toBe("> **Side conversation transcript**\n> \n> **Question**\n> \n> Check\n> \n> **Answer**\n> \n> Answer\n\n");
});

test("BTW never falls back to another session when its parent is deleted", async () => {
  const { app, req, turnId } = await openAnsweredBtw();
  await app.press("primary-pane-focus");
  await openSession(app, "Terminal migration");
  await app.type("composer", "Other draft");
  await app.host.send("openbitfun.event", { event: "agentic://session-deleted", payload: { sessionId: req.sessionId } });
  await app.hover(`btw-turn-${req.requestId}`);
  await app.press(`id:btw-insert-${turnId}`);
  await app.waitFor("The original conversation is unavailable. Copy the answer instead.");
  expect(composerValue(app)).toBe("Other draft");
});

test("BTW hides insertion for failed, cancelled and empty replies", async () => {
  const fixture = btwBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: fixture.backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "/btw");
  await app.press("Send");
  for (const status of ["failed", "cancelled", "completed"]) {
    const index = fixture.requests.length;
    await app.type("side-question-input", "Question " + status);
    await app.press("side-question-ask");
    await app.waitUntil(() => fixture.requests.length === index + 1);
    const req = fixture.requests[index]!;
    const turnId = `btw-turn-${req.requestId}`;
    const payload = { sessionId: req.childSessionId, turnId, roundId: "r1" };
    if (status !== "completed") await app.host.send("openbitfun.event", { event: "agentic://text-chunk",
      payload: { ...payload, text: "Partial answer" } });
    await app.host.send("openbitfun.event", { event: `agentic://dialog-turn-${status}`, payload });
    await app.waitFor(`turn-footer-${turnId}`);
    expect(app.shows(`id:btw-insert-${turnId}`)).toBe(false);
  }
});

test("saving a BTW conversation opens the persisted session in the same pane with its draft", async () => {
  const fixture = btwBackend();
  const base = fixture.backend.handlers["openbitfun.invoke"];
  const copies: Array<Record<string, unknown>> = [];
  fixture.backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const { action, request } = data as { action: string; request: Record<string, unknown> };
    if (action === "copy_session") {
      copies.push(request);
      if (copies.length === 1) return { ok: false, error: "Save unavailable", transport: "dev" };
    }
    if (action === "get_session_transcript_view" && request.session_id === "session-copy") {
      return { ok: true, transport: "dev", value: { sessionId: "session-copy", mode: "full", hasEarlier: false,
        turns: fixture.requests.map((req, turnIndex) => ({ ...settledTurn(req), turnIndex })) } };
    }
    return base(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: fixture.backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "/btw First side question");
  await app.press("Send");
  const save = "id:side-question-save";
  for (let i = 0; i < 2; i++) {
    await app.waitUntil(() => fixture.requests.length === i + 1);
    const req = fixture.requests[i]!;
    expect(app.enabled(save)).toBe(false);
    await app.host.send("openbitfun.event", { event: "agentic://dialog-turn-completed",
      payload: { sessionId: req.childSessionId, turnId: `btw-turn-${req.requestId}` } });
    if (i === 0) {
      await app.type("side-question-input", "Second side question");
      await app.press("side-question-ask");
    }
  }
  await app.type("side-question-input", "Next question draft");
  await app.press(save);
  await app.waitUntil(() => app.texts().join(" ").includes("Save unavailable"));
  expect(app.value("side-question-input")).toBe("Next question draft");
  await app.press(save);
  await app.waitFor("id:side-question-pane", { state: "gone" });
  await app.waitFor("id:secondary-session-pane >> text:First side question");
  await app.waitFor("id:secondary-session-pane >> text:Second side question");
  await app.waitFor("id:primary-session-pane >> text:Port the session list.");
  await app.waitFor("id:sidebar-session-session-copy >> nth=0");
  expect(app.value("secondary-composer")).toBe("Next question draft");
  expect(copies).toHaveLength(2);
  expect(copies[1]).toMatchObject({ source_session_id: fixture.requests[0]!.childSessionId, workspace_id: "workspace-1" });
});

test("BTW recovers missing reasoning, tool work and text from a journal after dropped events without repeating replayed chunks", async () => {
  const fixture = btwBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: fixture.backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "/btw Recover this stream");
  await app.press("Send");
  await app.waitUntil(() => fixture.requests.length === 1);
  const request = fixture.requests[0]!;
  const turnId = `btw-turn-${request.requestId}`;
  const payload = { sessionId: request.childSessionId, turnId, roundId: "r1" };
  fixture.setView({ runningTurn: { sessionId: String(request.childSessionId), streamId: "btw-stream", cursor: 4, activeTurnId: turnId, events: [
    { eventName: "agentic://text-chunk", payload: { ...payload, contentType: "thinking", text: "Recovered reasoning" } },
    { eventName: "agentic://text-chunk", payload: { ...payload, text: "Recovered answer" } },
    { eventName: "agentic://tool-event", payload: { ...payload, toolEvent: { event_type: "Started", tool_id: "recovered", tool_name: "Bash", params: { command: "pwd" } } } },
  ] } });
  await app.host.send("openbitfun.event", { event: "backend://events-dropped", payload: {} });
  await app.waitFor("Recovered answer");
  const recoveredGroup = `label:explore-group-btw-${request.requestId}-explore:tool:recovered`;
  await app.waitFor(recoveredGroup);
  await app.press(recoveredGroup);
  await app.waitFor("tool-card-Bash");
  await app.press(`thinking-btw-${request.requestId}-live-thinking`);
  await app.waitFor("Recovered reasoning");
  await app.host.send("openbitfun.event", { event: "agentic://text-chunk", payload: {
    ...payload, text: "Recovered answer", __openbitfunRuntimeStreamId: "btw-stream", __openbitfunRuntimeEventCursor: 4,
  } });
  await app.host.send("openbitfun.event", { event: "agentic://text-chunk", payload: {
    ...payload, text: " continues", __openbitfunRuntimeStreamId: "btw-stream", __openbitfunRuntimeEventCursor: 5,
  } });
  await app.waitFor(" continues");
  expect(app.texts().join("\n")).not.toContain("Recovered answerRecovered answer");
  await app.press("side-question-stop");
  await app.waitFor("Stopped.");
});

test("BTW shares model config side panel, composer controls, and aligned pane focus with normal sessions", async () => {
  const fixture = btwBackend();
  const modelWrites: Record<string, unknown>[] = [];
  const permissionWrites: Record<string, unknown>[] = [];
  const base = fixture.backend.handlers["openbitfun.invoke"];
  fixture.backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = data as { action?: string; request?: Record<string, unknown> };
    if (args.action === "update_session_model") {
      modelWrites.push(args.request ?? {});
      return base(data);
    }
    if (args.action === "update_session_permission_mode") {
      permissionWrites.push(args.request ?? {});
      return base(data);
    }
    return base(data);
  };

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: fixture.backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "/btw");
  await app.press("Send");
  await app.waitFor("id:side-question-pane");

  // Equal split widths, aligned headers, and selected state on the focused pane.
  const primaryBox = app.layout("id:primary-session-pane")!;
  const btwBox = app.layout("id:side-question-pane")!;
  expect(Math.abs(primaryBox.width - btwBox.width)).toBeLessThanOrEqual(2);
  const primaryHeader = app.layout("id:session-header")!;
  const btwHeader = app.layout("id:side-question-header")!;
  expect(Math.abs((btwHeader.y + btwHeader.height) - (primaryHeader.y + primaryHeader.height))).toBeLessThanOrEqual(1);
  await app.waitUntil(() => app.accessibility("btw-pane-focus")?.selected === true);
  expect(app.accessibility("primary-pane-focus")?.selected).toBe(false);
  await app.press("primary-pane-focus");
  await app.waitUntil(() => app.accessibility("primary-pane-focus")?.selected === true);
  expect(app.accessibility("btw-pane-focus")?.selected).toBe(false);
  await app.press("btw-pane-focus");
  await app.waitUntil(() => app.accessibility("btw-pane-focus")?.selected === true);

  // Unified composer controls: agent badge, model capsule, permission shield, and + menu parity.
  expect(app.shows("btw-agent-picker")).toBe(true);
  expect(app.shows("btw-bot-capsule-trigger")).toBe(true);
  expect(app.shows("btw-permission-mode-pill")).toBe(true);
  await app.press("btw-composer-plus");
  await app.waitFor("btw-reference");
  expect(app.shows("btw-composer-acp")).toBe(true);
  expect(app.shows("btw-attach-image-file")).toBe(true);
  await app.keyboard.press("escape");

  // Changing BTW permission before turn 1 does not mutate the parent session.
  await app.press("btw-permission-mode-pill");
  await app.waitFor("permission-mode-auto");
  await app.press("permission-mode-auto");
  expect(permissionWrites).toHaveLength(0);

  // Opening BTW model picker renders the identical config side panel (reasoning + context length)
  // without mutating the parent session, updates the capsule badge, and forwards initialModelSelection.
  await app.press("btw-bot-capsule-trigger");
  await app.waitFor("model-option-cfg-fast");
  await app.press("model-option-cfg-fast");
  await app.waitFor("id:model-config-side-panel");
  const sidePanel = app.layout("id:model-config-side-panel")!;
  expect(sidePanel.x).toBeGreaterThanOrEqual(0);
  expect(sidePanel.x + sidePanel.width).toBeLessThanOrEqual(DESKTOP.width);
  await app.waitFor("reasoning-option-low");
  expect(app.shows("context-option-256000")).toBe(true);
  await app.press("reasoning-option-low");
  await app.press("context-option-256000");
  await app.hover("model-option-cfg-primary");
  await app.waitFor("id:model-config-side-panel >> text:Primary model");
  expect(app.accessibility("context-option-256000")?.selected).toBe(false);
  await app.hover("model-option-cfg-fast");
  await app.waitFor("id:model-config-side-panel >> text:Fast model");
  expect(app.accessibility("context-option-256000")?.selected).toBe(true);
  await app.keyboard.press("escape");
  await app.waitFor("id:model-config-side-panel", { state: "gone" });
  expect(modelWrites).toHaveLength(0);
  expect(app.shows("label:btw-bot-capsule-trigger >> text:Low")).toBe(true);
  expect(app.shows("label:btw-bot-capsule-trigger >> text:256K")).toBe(false);

  await app.type("side-question-input", "Check the config panel");
  await app.press("side-question-ask");
  await app.waitUntil(() => fixture.requests.length === 1);
  expect(fixture.requests[0]).toMatchObject({
    sessionId: "session-1",
    modelId: "cfg-fast",
    initialModelSelection: {
      modelId: "cfg-fast",
      reasoningPreset: "low",
      contextWindowOverride: 256_000,
    },
  });
  await app.waitUntil(() => permissionWrites.length === 1);
  expect(permissionWrites[0]).toMatchObject({
    sessionId: fixture.requests[0]?.childSessionId,
    mode: "auto",
  });
});

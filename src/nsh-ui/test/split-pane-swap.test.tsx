// Split-pane swap and Pane 0 close/promotion must transfer already-loaded
// transcripts, live streaming slots, and UI states in place with zero redundant
// transcript reloads, while still finishing any in-flight initial load or
// turn settlement on its new pane.

import { expect, open, test } from "nsh/test";
import { resolveSubagentAvatarId, resolveSubagentName } from "../src/subagentIdentity";
import { createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow, openSession } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };
const PRIMARY = "id:primary-session-pane";
const SECONDARY = "id:secondary-session-pane";

test("swapping loaded split panes performs zero transcript or mailbox reloads and flips pane focus", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await openSession(app, "NSH skeleton");
  await app.waitFor(`${PRIMARY} >> text:Port the session list.`);
  await app.press("id:session-split-toggle");
  await app.waitFor(`${SECONDARY} >> text:Port the terminal.`);
  await app.waitUntil(() => app.accessibility("secondary-pane-focus")?.selected === true);

  const transcriptCallsBefore = backend.calls.filter(c => c.action === "get_session_transcript_view").length;
  const mailboxCallsBefore = backend.calls.filter(c => c.action === "get_session_interaction_mailbox").length;

  await app.hover("id:split-divider-proximity-left");
  await app.press("split-divider-swap");

  await app.waitFor(`${PRIMARY} >> text:Port the terminal.`);
  await app.waitFor(`${SECONDARY} >> text:Port the session list.`);
  await app.waitUntil(() => app.accessibility("primary-pane-focus")?.selected === true);
  expect(app.accessibility("secondary-pane-focus")?.selected).toBe(false);
  expect(backend.calls.filter(c => c.action === "get_session_transcript_view").length).toBe(transcriptCallsBefore);
  expect(backend.calls.filter(c => c.action === "get_session_interaction_mailbox").length).toBe(mailboxCallsBefore);

  // Swapping back again also stays completely local with zero reloads.
  await app.hover("id:split-divider-proximity-left");
  await app.press("split-divider-swap");
  await app.waitFor(`${PRIMARY} >> text:Port the session list.`);
  await app.waitFor(`${SECONDARY} >> text:Port the terminal.`);
  await app.waitUntil(() => app.accessibility("secondary-pane-focus")?.selected === true);
  expect(backend.calls.filter(c => c.action === "get_session_transcript_view").length).toBe(transcriptCallsBefore);
  expect(backend.calls.filter(c => c.action === "get_session_interaction_mailbox").length).toBe(mailboxCallsBefore);
});

test("closing the left split pane promotes the right pane in place without reloading", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await openSession(app, "NSH skeleton");
  await app.waitFor(`${PRIMARY} >> text:Port the session list.`);
  await app.press("id:session-split-toggle");
  await app.waitFor(`${SECONDARY} >> text:Port the terminal.`);

  const transcriptCallsBefore = backend.calls.filter(c => c.action === "get_session_transcript_view").length;

  await app.press("session-pane-close-0");
  await app.waitFor(SECONDARY, { state: "gone" });
  await app.waitFor(`${PRIMARY} >> text:Port the terminal.`);
  expect(backend.calls.filter(c => c.action === "get_session_transcript_view").length).toBe(transcriptCallsBefore);
});

function withTurns(backend: ReturnType<typeof createBackend>, turnsBySession: Record<string, unknown[]>): void {
  const base = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
    const sessionId = String(args.request?.session_id ?? args.request?.sessionId ?? "");
    if (args.action === "load_session_turns" && Object.prototype.hasOwnProperty.call(turnsBySession, sessionId)) {
      return { ok: true, value: turnsBySession[sessionId], transport: "dev" };
    }
    return base(data);
  };
}

test("cross-device fleet swap preserves both loaded transcripts and keeps live streaming uninterrupted", async () => {
  const backend = createBackend();
  const turnsBySession: Record<string, unknown[]> = {
    "s-a1": [
      {
        turnId: "turn-a1",
        userMessage: { id: "ua1", content: "Entry history prompt" },
        modelRounds: [{ textItems: [{ id: "ta1", content: "Entry history reply." }] }],
      },
    ],
    "s-b1": [
      {
        turnId: "turn-b1",
        userMessage: { id: "ub1", content: "Owner history prompt" },
        modelRounds: [{ textItems: [{ id: "tb1", content: "Owner history reply." }] }],
      },
    ],
  };
  withTurns(backend, turnsBySession);
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: {
      revision: 1,
      full: true,
      removedDeviceIds: [],
      devices: [
        fleetDeviceRow(
          "dev-a",
          "Device A",
          [{ workspaceId: "ws-a", name: "Workspace A", rootPath: "/ws-a", sessions: [fleetSessionRow("dev-a", "ws-a", "s-a1", "Session A")] }],
          { isClientDevice: true },
        ),
        fleetDeviceRow(
          "dev-b",
          "Device B",
          [{ workspaceId: "ws-b", name: "Workspace B", rootPath: "/ws-b", sessions: [fleetSessionRow("dev-b", "ws-b", "s-b1", "Session B")] }],
        ),
      ],
    },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, platform: "web", host: { handlers: host.handlers } });

  await app.press("id:sidebar-session-s-a1");
  await app.waitFor(`${PRIMARY} >> text:Entry history reply.`);
  await app.press("id:session-split-toggle");
  await app.waitFor(SECONDARY);
  await app.press("id:sidebar-session-s-b1");
  await app.waitFor(`${SECONDARY} >> text:Owner history reply.`);

  let seq = 1;
  const emit = (origin: string, event: string, payload: Record<string, unknown>) =>
    app.host.send("openbitfun.obpFrames", [
      JSON.stringify({ jsonrpc: "2.0", method: "event", params: { seq: seq++, origin, event, payload } }),
    ]);

  // Start a live streaming turn on Device B (currently in Pane 1).
  await emit("dev-b", "agentic://dialog-turn-started", {
    sessionId: "s-b1",
    turnId: "turn-b2",
    userInput: "Stream across swap",
  });
  await emit("dev-b", "agentic://text-chunk", {
    sessionId: "s-b1",
    turnId: "turn-b2",
    roundId: "r-b2",
    contentType: "text",
    text: "First streaming half ",
  });
  await app.waitFor(`${SECONDARY} >> text:First streaming half`);

  const transcriptCallsBefore = host.fleetCalls.filter(c => c.command === "get_session_transcript_view").length;

  // Swap cross-device panes mid-stream.
  await app.hover("id:split-divider-proximity-left");
  await app.press("split-divider-swap");

  // Both panes swap immediately with zero transcript reloads and full streaming text preserved.
  await app.waitFor(`${PRIMARY} >> text:Owner history reply.`);
  await app.waitFor(`${PRIMARY} >> text:First streaming half`);
  await app.waitFor(`${SECONDARY} >> text:Entry history reply.`);
  expect(host.fleetCalls.filter(c => c.command === "get_session_transcript_view").length).toBe(transcriptCallsBefore);

  // Subsequent chunks continue routing to Pane 0 (now hosting Device B's session).
  await emit("dev-b", "agentic://text-chunk", {
    sessionId: "s-b1",
    turnId: "turn-b2",
    roundId: "r-b2",
    contentType: "text",
    text: "and second streaming half.",
  });
  await app.waitFor(`${PRIMARY} >> text:First streaming half and second streaming half.`);
  expect(host.fleetCalls.filter(c => c.command === "get_session_transcript_view").length).toBe(transcriptCallsBefore);

  // When the turn completes and persists on disk, it settles cleanly on its new pane (Pane 0).
  turnsBySession["s-b1"] = [
    ...turnsBySession["s-b1"]!,
    {
      turnId: "turn-b2",
      userMessage: { id: "ub2", content: "Stream across swap" },
      modelRounds: [{ textItems: [{ id: "tb2", content: "Settled persisted reply on new pane." }] }],
    },
  ];
  await emit("dev-b", "agentic://dialog-turn-completed", { sessionId: "s-b1", turnId: "turn-b2" });
  await emit("dev-b", "agentic://session-history-changed", { sessionId: "s-b1", settledTurnId: "turn-b2" });
  await app.waitFor(`${PRIMARY} >> text:Settled persisted reply on new pane.`);
});

test("swapping while the right pane is still loading finishes loading on the left without reloading the already-loaded pane", async () => {
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  let releaseStaleLoad!: () => void;
  let onLoad!: () => void;
  const loadStarted = new Promise<void>(resolve => { onLoad = resolve; });
  let holdNextSession2 = true;
  backend.handlers["openbitfun.invoke"] = data => {
    const payload = data as { action?: string; request?: { session_id?: string } };
    if (payload.action === "get_session_transcript_view" && payload.request?.session_id === "session-2" && holdNextSession2) {
      holdNextSession2 = false;
      const result = baseInvoke(data);
      return new Promise(resolve => {
        releaseStaleLoad = () => resolve(result);
        onLoad();
      });
    }
    return baseInvoke(data);
  };
  // The read stays pending across the swap. Avoid waiting for host idle on each gesture.
  const app = await open("../App.tsx", { ...DESKTOP, clock: {}, host: { handlers: backend.handlers } });

  await openSession(app, "NSH skeleton");
  await app.waitFor(`${PRIMARY} >> text:Port the session list.`);
  const session1ReadsBefore = backend.calls.filter(
    c => c.action === "get_session_transcript_view" && (c.request as { session_id?: string })?.session_id === "session-1",
  ).length;

  const openSplit = app.press("id:session-split-toggle");
  // A concurrent app.waitUntil can take the host call and block on our own release.
  await Promise.race([loadStarted, openSplit]);
  expect(holdNextSession2).toBe(false);

  // Swap while session-2 is still loading.
  await app.hover("id:split-divider-proximity-left");
  await app.press("split-divider-swap");

  // session-1 moved to Pane 1 immediately without reloading; session-2 finishes loading on Pane 0.
  await app.waitFor(`${SECONDARY} >> text:Port the session list.`);
  await app.waitFor(`${PRIMARY} >> text:Port the terminal.`);
  const session1ReadsAfter = backend.calls.filter(
    c => c.action === "get_session_transcript_view" && (c.request as { session_id?: string })?.session_id === "session-1",
  ).length;
  expect(session1ReadsAfter).toBe(session1ReadsBefore);

  // Resolving the stale pre-swap request must not overwrite Pane 1.
  releaseStaleLoad();
  await openSplit;
  await app.waitFor(`${SECONDARY} >> text:Port the session list.`);
});

test("swapping while a completed turn is settling completes the handoff on its new pane", async () => {
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  let holdSettleRead = false;
  let releaseStaleSettle!: () => void;
  let onSettleRead!: () => void;
  const settleStarted = new Promise<void>(resolve => { onSettleRead = resolve; });
  let turnPersisted = false;
  backend.handlers["openbitfun.invoke"] = data => {
    const args = (data ?? {}) as { action?: string; request?: { session_id?: string } };
    if (args.action === "load_session_turns" && args.request?.session_id === "session-2" && turnPersisted) {
      const base = baseInvoke(data) as { ok: boolean; value?: unknown[] };
      return {
        ...base,
        value: [
          ...(Array.isArray(base.value) ? base.value : []),
          {
            turnId: "turn-settle-2",
            userMessage: { id: "u-settle-2", content: "Finish settling after swap" },
            modelRounds: [{ textItems: [{ id: "t-settle-2", content: "Persisted after swap." }] }],
          },
        ],
      };
    }
    if (args.action === "get_session_transcript_view" && args.request?.session_id === "session-2" && holdSettleRead) {
      holdSettleRead = false;
      const result = baseInvoke(data);
      return new Promise(resolve => {
        releaseStaleSettle = () => resolve(result);
        onSettleRead();
      });
    }
    return baseInvoke(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, clock: {}, host: { handlers: backend.handlers } });

  await openSession(app, "NSH skeleton");
  await app.waitFor(`${PRIMARY} >> text:Port the session list.`);
  await app.press("id:session-split-toggle");
  await app.waitFor(`${SECONDARY} >> text:Port the terminal.`);

  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-2", turnId: "turn-settle-2", userInput: "Finish settling after swap" },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://text-chunk",
    payload: { sessionId: "session-2", turnId: "turn-settle-2", roundId: "r-settle-2", contentType: "text", text: "Streaming before settle." },
  });
  await app.waitFor(`${SECONDARY} >> text:Streaming before settle.`);

  // Mark persisted and trigger completion, holding Pane 1's settle read in flight.
  turnPersisted = true;
  holdSettleRead = true;
  const completeEvent = app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-completed",
    payload: { sessionId: "session-2", turnId: "turn-settle-2" },
  });
  // Let host.send receive the held read before driving any further app steps.
  await Promise.race([settleStarted, completeEvent]);
  expect(holdSettleRead).toBe(false);

  // Swap before Pane 1's settle read returns: Pane 0 resumes settlement and commits persisted turn.
  await app.hover("id:split-divider-proximity-left");
  await app.press("split-divider-swap");
  await app.waitFor(`${PRIMARY} >> text:Persisted after swap.`);
  await app.waitFor(`${SECONDARY} >> text:Port the session list.`);

  releaseStaleSettle();
  await completeEvent;
  expect(app.shows(`${PRIMARY} >> text:Persisted after swap.`)).toBe(true);
});

test("a directly opened subagent hides history actions while its neighboring session can fork", async () => {
  const backend = createBackend();
  const base = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action: string; request?: { session_id?: string } };
    const result = base(data);
    if (action === "get_session_transcript_view" && request?.session_id === "session-1") {
      const response = result as { ok: boolean; value: Record<string, unknown> };
      return { ...response, value: { ...response.value, isSubagent: true } };
    }
    return result;
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor(`${PRIMARY} >> label:copy-answer-turn-2`);
  expect(app.shows(`${PRIMARY} >> id:message-actions-turn-2`)).toBe(false);
  expect(app.shows(`${PRIMARY} >> label:fork-turn-turn-2`)).toBe(false);

  await app.press("id:session-split-toggle");
  await app.waitFor(`${SECONDARY} >> id:message-actions-turn-2`);
  await app.press(`${SECONDARY} >> label:fork-turn-turn-2`);
  expect(backend.calls.find(call => call.action === "fork_session")?.request).toMatchObject({
    source_session_id: "session-2", source_turn_id: "turn-2", workspace_id: "workspace-1",
  });
  await app.waitFor(`${SECONDARY} >> text:Fork of turn-2`);
  expect(app.shows(`${PRIMARY} >> label:copy-answer-turn-2`)).toBe(true);
});

test("agent tool cards open their child in the right pane on the parent's device", async () => {
  const backend = createBackend();
  const childTurn = (text: string) => [{
    turnId: "child-turn", userMessage: { content: text },
    modelRounds: [{ textItems: [{ id: "reply", content: "Child reply" }] }],
  }];
  withTurns(backend, {
    parent: [{
      turnId: "delegation", userMessage: { content: "Delegate the checks" },
      modelRounds: [{
        toolItems: [
          { id: "spawn", toolName: "AgentSpawn", subagentSessionId: "child-one" },
          { id: "fork", toolName: "AgentFork" },
          { id: "followup", toolName: "AgentSendInput", toolCall: { input: { agent_id: "worker", prompt: "Continue" } } },
          { id: "missing", toolName: "AgentSendInput", toolCall: { input: { agent_id: "missing" } } },
        ],
      }],
    }],
    "child-one": childTurn("Spawned child transcript"),
    "child-two": childTurn("Forked child transcript"),
  });
  const base = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const { action, request } = data as { action: string; request: { session_id?: string; sessionId?: string; includeInternal?: boolean } };
    if (action === "get_session_permission_mode" && request.sessionId === "child-two") {
      return { ok: false, error: "Session not found: child-two" };
    }
    if (action.endsWith("_permission_mode") && request.sessionId === "child-one" && !request.includeInternal) {
      return { ok: false, error: "Session not found: child-one" };
    }
    if (action === "load_persisted_session_metadata" && request.session_id === "child-one") {
      return { ok: true, transport: "dev", value: {
        sessionId: "child-one", sessionName: "Worker", agentType: "GeneralPurpose",
      } };
    }
    if (action === "load_persisted_session_metadata" && request.session_id === "child-two") {
      return { ok: true, transport: "dev", value: {
        sessionId: "child-two", sessionName: "Explorer", agentType: "Explore",
      } };
    }
    if (action !== "get_session_lineage") return base(data);
    return { ok: true, transport: "dev", value: { sessions: [
      { parentSessionId: "another-parent", agentId: "worker", sessionId: "unrelated-child" },
      { parentSessionId: "parent", agentId: "worker", sessionId: "child-one", agentType: "GeneralPurpose", sessionName: "Worker" },
      { parentSessionId: "parent", parentToolCallId: "fork", sessionId: "child-two", agentType: "Explore", sessionName: "Explorer" },
    ] } };
  };
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "entry" },
    navigator: { revision: 1, full: true, removedDeviceIds: [], devices: [
      fleetDeviceRow("entry", "Entry", [], { isClientDevice: true }),
      fleetDeviceRow("owner", "Owner", [{ workspaceId: "ws", name: "Project", rootPath: "/project",
        sessions: [fleetSessionRow("owner", "ws", "parent", "Parent session")] }]),
    ] },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, platform: "web", host: { handlers: host.handlers } });
  await app.press("id:sidebar-session-parent");
  await app.waitFor(`${PRIMARY} >> text:Delegate the checks`);
  await app.waitFor("permission-mode-pill");
  await app.press("label:subagent-card-spawn");
  await app.waitFor(`${SECONDARY} >> text:Spawned child transcript`);
  await app.waitFor("label:secondary-agent-picker >> text:GeneralPurpose");
  expect(host.fleetCalls.find(c => c.command === "load_persisted_session_metadata")).toMatchObject({
    target: "owner", args: { request: { session_id: "child-one", workspace_id: "ws" } },
  });
  expect(host.fleetCalls.filter(c => c.command === "get_session_lineage")).toHaveLength(1);
  expect(host.fleetCalls).toContainEqual({
    target: "owner", command: "get_session_permission_mode",
    args: { request: { sessionId: "child-one", workspaceId: "ws", workspacePath: "/project", includeInternal: true } },
  });
  await app.press("secondary-permission-mode-pill");
  await app.press("permission-mode-auto");
  await app.waitFor(`${SECONDARY} >> id:permission-mode-icon-shield-check`);
  expect(app.shows(`${PRIMARY} >> id:permission-mode-icon-shield`)).toBe(true);
  expect(host.fleetCalls.find(c => c.command === "update_session_permission_mode")).toMatchObject({
    target: "owner", args: { request: { sessionId: "child-one", includeInternal: true, mode: "auto" } },
  });
  await app.press("label:subagent-card-fork");
  await app.waitFor(`${SECONDARY} >> text:Forked child transcript`);
  await app.waitFor("label:secondary-agent-picker >> text:Explore");
  await app.waitFor("secondary-permission-mode-pill", { state: "gone" });
  expect(app.shows("permission-mode-pill")).toBe(true);
  await app.press("session-pane-close-1");
  await app.waitFor(SECONDARY, { state: "gone" });
  await app.press("permission-mode-pill");
  await app.waitFor("permission-mode-ask");
  await app.keyboard.press("escape");
  await app.waitFor("label:subagent-card-followup >> text:GeneralPurpose");
  // This older host only connects the launch's child id to the follow-up alias through lineage.
  for (const call of ["spawn", "followup"]) {
    const card = "label:subagent-card-" + call;
    expect(app.shows(card + " >> text:" + resolveSubagentName("spawn"))).toBe(true);
    expect(app.shows(card + " >> id:subagent-avatar-" + resolveSubagentAvatarId("spawn"))).toBe(true);
  }
  await app.press("label:subagent-card-followup");
  await app.waitFor(`${SECONDARY} >> text:Spawned child transcript`);
  await app.waitFor("label:secondary-agent-picker >> text:GeneralPurpose");
  await app.waitFor(`${SECONDARY} >> id:permission-mode-icon-shield-check`);
  await app.waitFor(`${SECONDARY} >> label:copy-answer-child-turn`);
  expect(app.shows(`${SECONDARY} >> id:message-actions-child-turn`)).toBe(false);
  expect(app.shows(`${SECONDARY} >> label:fork-turn-child-turn`)).toBe(false);
  await app.press("label:subagent-card-missing");
  await app.waitFor("This tool call has no available child session.");
  expect(app.shows(`${PRIMARY} >> text:Delegate the checks`)).toBe(true);
  expect(app.shows(`${SECONDARY} >> text:Spawned child transcript`)).toBe(true);
  expect(app.shows(`${PRIMARY} >> text:Standard`)).toBe(true);
  await app.hover("id:split-divider-proximity-left");
  await app.press("split-divider-swap");
  await app.waitFor(`${PRIMARY} >> label:copy-answer-child-turn`);
  expect(app.shows(`${PRIMARY} >> id:message-actions-child-turn`)).toBe(false);
  expect(app.shows(`${PRIMARY} >> label:fork-turn-child-turn`)).toBe(false);
  await app.waitFor(`${SECONDARY} >> id:message-actions-delegation`);
  await app.waitFor(`${SECONDARY} >> label:fork-turn-delegation`);
  await app.hover("id:split-divider-proximity-left");
  await app.press("split-divider-swap");
  await app.type("secondary-composer", "Continue the check");
  await app.press("secondary-send-turn");
  await app.waitUntil(() => host.fleetCalls.some(c => c.command === "submit_user_message"));
  expect(host.fleetCalls.find(c => c.command === "submit_user_message")).toMatchObject({
    target: "owner", args: { request: { sessionId: "child-one", agentType: "GeneralPurpose" } },
  });
  const lookups = host.fleetCalls.filter(c => c.command === "get_session_lineage");
  expect(lookups.length).toBe(2);
  expect(lookups.every(c => c.target === "owner")).toBe(true);
  for (const sessionId of ["child-one", "child-two"]) {
    expect(host.fleetCalls.some(c => c.command === "get_session_transcript_view" && c.target === "owner"
      && (c.args.request as { session_id?: string }).session_id === sessionId)).toBe(true);
  }
});

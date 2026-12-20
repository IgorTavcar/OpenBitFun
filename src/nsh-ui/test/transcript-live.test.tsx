// Wave 5 transcript work: the Task card lists its subagent's steps from the
// transcript view, and a turn that was already running when this surface opened
// the session is hydrated from the view's `runningTurn` snapshot.
import { expect, open, test } from "nsh/test";
import { createBackend, openSession } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };

type Backend = ReturnType<typeof createBackend>;

/** Answers `load_session_turns` (which the fake view projects) with custom turns. */
function withTurns(backend: Backend, turnsBySession: Record<string, unknown[]>): void {
  const base = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
    const sessionId = typeof args.request?.session_id === "string" ? args.request.session_id : "";
    if (args.action === "load_session_turns" && sessionId in turnsBySession) {
      return { ok: true, value: turnsBySession[sessionId], transport: "dev" };
    }
    return base(data);
  };
}

/** Adds a `runningTurn` snapshot to the view reads of one session. */
function withRunningTurn(backend: Backend, sessionId: string, snapshot: Record<string, unknown>): void {
  const base = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const result = base(data) as { ok: boolean; value?: Record<string, unknown> };
    const args = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
    if (args.action === "get_session_transcript_view" && args.request?.session_id === sessionId && result.ok) {
      return { ...result, value: { ...result.value, runningTurn: snapshot } };
    }
    return result;
  };
}

test("a Task card lists the subagent's steps from the transcript view", async () => {
  const backend = createBackend();
  const steps = Array.from({ length: 10 }, (_, index) => ({
    id: `sub-read-${index}`,
    toolName: "Read",
    toolCall: { input: { file_path: `/repo/src/module-${index}.ts` } },
    toolResult: { result: "ok", success: true },
    isSubagentItem: true,
    parentTaskToolId: "task-1",
  }));
  withTurns(backend, {
    "session-1": [
      {
        turnId: "turn-task",
        userMessage: { id: "u1", content: "Survey the modules" },
        modelRounds: [
          {
            toolItems: [
              {
                id: "task-1",
                toolName: "Task",
                toolCall: { input: { description: "Survey modules", prompt: "Read every module and report.", subagent_type: "Explore" } },
                toolResult: { result: "All modules read.", success: true },
              },
              ...steps,
            ],
            textItems: [
              { id: "sub-text", content: "Every module is small.", isSubagentItem: true, parentTaskToolId: "task-1" },
              { id: "main-text", content: "The survey is done." },
            ],
          },
        ],
      },
    ],
  });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("The survey is done.");
  // The subagent's own answer belongs to the card, not the transcript.
  expect(app.texts()).not.toContain("Every module is small.");

  // The Task subagent card surfaces directly outside the exploration fold and opens its inline steps in one click.
  await app.press("label:subagent-card-task-1");
  await app.waitFor("11 steps");
  // Only the latest steps show at first; the rest are one press away.
  expect(app.texts()).toContain("module-9.ts");
  expect(app.texts().join("\n")).not.toContain("module-0.ts");
  await app.press("label:subagent-steps-all-subagents:tool:task-1|task-1");
  await app.waitFor("module-0.ts");
  expect(app.texts()).toContain("Every module is small.");
});

for (const name of ["RunCode", "ExecCommand"]) {
  test(`${name} expands and copies its complete input with the appropriate labels`, async () => {
    const backend = createBackend();
    const source = name === "RunCode"
      ? 'const value = 1;\ntext(value);\ntext("finished");'
      : 'time sleep 20\nprintf "%s" "$HOME"';
    const displayed = name === "RunCode" ? source : `$ ${source}`;
    withTurns(backend, {
      "session-1": [{
        turnId: "turn-full-input",
        userMessage: { content: "Run the full input" },
        modelRounds: [{
          toolItems: [{
            id: "full-input", toolName: name,
            toolCall: { input: name === "RunCode" ? { code: source } : { cmd: source } },
            toolResult: { result: "finished", success: true },
          }],
          textItems: [{ id: "done", content: "Full input completed." }],
        }],
      }],
    });
    const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
    await openSession(app, "NSH skeleton");
    await app.waitFor("Full input completed.");
    await app.press("label:explore-group-explore:tool:full-input");
    await app.press(`label:tool-card-${name}`);
    await app.waitFor(`text:${displayed}`);
    expect(app.texts()).toContain(name === "RunCode" ? "Code" : "Command");
    expect(app.texts()).toContain(name === "RunCode" ? "Result" : "Output");
    expect(app.texts()).not.toContain(name === "RunCode" ? "Command" : "Code");
    expect(app.texts()).not.toContain(name === "RunCode" ? "Output" : "Result");
    expect(app.texts()).not.toContain("Copy");
    await app.press("id:copy-explore:tool:full-input|full-input-command");
    await app.waitUntil(() => app.clipboard() === source);
    await app.press("id:copy-explore:tool:full-input|full-input-result");
    await app.waitUntil(() => app.clipboard() === "finished");
  });
}

for (const commands of [1, 2]) {
  test(`PTC shows the program's purpose live and the command count (${commands}) in history`, async () => {
    const backend = createBackend();
    const turnId = "ptc-turn";
    const history: Record<string, unknown[]> = { "session-1": [] };
    withTurns(backend, history);
    const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
    await openSession(app, "NSH skeleton");
    const send = (event: string, payload: Record<string, unknown> = {}) =>
      app.host.send("openbitfun.event", { event, payload: { sessionId: "session-1", turnId, ...payload } });
    const tool = (event_type: string, tool_id: string, tool_name: string, params?: Record<string, string>) =>
      send("agentic://tool-event", { roundId: "r1", toolEvent: { event_type, tool_id, tool_name, params } });

    backend.setRunningTurn("session-1", turnId);
    await send("agentic://dialog-turn-started", { userInput: "Check the time" });
    await tool("Started", "program", "RunCode", {
      activity_label: "Checking the system clock",
      code: `for (let i = 0; i < ${commands}; i++) await ExecCommand({cmd:'date'})`,
    });
    await app.waitFor("label:explore-group-explore:tool:program");
    await app.waitFor("Checking the system clock");
    expect(app.texts().join("")).not.toContain("1 command");
    for (let i = 1; i <= commands; i++) {
      const id = `program:nested:${i}`;
      await tool("Started", id, "ExecCommand", { cmd: "date" });
      expect(app.texts()).toContain("Checking the system clock");
      expect(app.texts().join("")).not.toContain(`${i} command`);
      await tool("Completed", id, "ExecCommand");
      expect(app.texts().join("")).not.toContain(`${i + 1} commands`);
    }
    await tool("Completed", "program", "RunCode");

    history["session-1"] = [{
      turnId, userMessage: { content: "Check the time" },
      toolItems: [{ id: "program", toolName: "RunCode", toolResult: { result: { __ptc_tool_counts: { ExecCommand: commands } } } }],
      modelRounds: [{ textItems: [{ id: "answer", content: "Time check finished." }] }],
    }];
    backend.setRunningTurn("session-1", null);
    await send("agentic://dialog-turn-completed");
    await app.waitFor("Time check finished.");
    expect(app.texts()).toContain("Ran");
    expect(app.texts().join("")).toContain(commands === 1 ? "1 command" : "2 commands");
  });
}

test("a turn already running when the session opens is hydrated from the view", async () => {
  const backend = createBackend();
  const stream = "stream-a";
  const cursorOf = (cursor: number) => ({
    __openbitfunRuntimeStreamId: stream,
    __openbitfunRuntimeEventCursor: cursor,
  });
  withRunningTurn(backend, "session-1", {
    sessionId: "session-1",
    streamId: stream,
    cursor: 10,
    activeTurnId: "turn-run",
    events: [
      {
        eventName: "agentic://dialog-turn-started",
        payload: { sessionId: "session-1", turnId: "turn-run", turnIndex: 2, userInput: "Is it still running?" },
      },
      {
        eventName: "agentic://text-chunk",
        payload: { sessionId: "session-1", turnId: "turn-run", roundId: "r1", text: "Half of the answer" },
      },
      {
        eventName: "agentic://tool-event",
        payload: {
          sessionId: "session-1",
          turnId: "turn-run",
          roundId: "r1",
          toolEvent: { event_type: "Started", tool_id: "t-run", tool_name: "ExecCommand",
            params: { cmd: "cargo test", activity_label: "Verifying the build" } },
        },
      },
    ],
  });
  const app = await open("../App.tsx", { ...DESKTOP, clock: {}, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Half of the answer");
  expect(app.texts()).toContain("Is it still running?");
  await app.waitFor("label:explore-group-explore:tool:t-run");
  expect(app.texts()).toContain("Verifying the build");
  expect(app.texts().join("")).not.toContain("1 command");
  await app.press("label:explore-group-explore:tool:t-run");
  await app.waitFor("cargo test");
  // The replay contains no original start times for this running group or tool.
  await app.clock!.fastForward(8_000);
  expect(app.texts().filter(text => /^\d+s$/.test(text))).toEqual([]);
  // The surface knows the turn runs: the composer offers Stop.
  await app.waitFor("Stop");

  const send = (event: string, payload: Record<string, unknown>) =>
    app.host.send("openbitfun.event", { event, payload: { sessionId: "session-1", turnId: "turn-run", ...payload } });
  // A late delivery the snapshot already covered is dropped.
  await send("agentic://text-chunk", { roundId: "r2", text: "Already covered.", ...cursorOf(9) });
  // What follows the snapshot continues the turn.
  await send("agentic://text-chunk", { roundId: "r2", text: "Tests pass.", ...cursorOf(11) });
  await app.waitFor("Tests pass.");
  expect(app.texts().join("\n")).not.toContain("Already covered.");
  // A merged chunk that straddles the snapshot keeps only the new part.
  await send("agentic://text-chunk", {
    roundId: "r3",
    text: "OLD new tail.",
    ...cursorOf(12),
    __openbitfunChunkSpans: [
      [10, 4],
      [12, 13],
    ],
  });
  await app.waitFor("new tail.");
  expect(app.texts().join("\n")).not.toContain("OLD");
});

test("a turn this surface followed from its start is not replayed again", async () => {
  const backend = createBackend();
  withRunningTurn(backend, "session-1", {
    sessionId: "session-1",
    streamId: "stream-b",
    cursor: 5,
    activeTurnId: "turn-live",
    events: [
      {
        eventName: "agentic://dialog-turn-started",
        payload: { sessionId: "session-1", turnId: "turn-live", userInput: "Go" },
      },
      {
        eventName: "agentic://text-chunk",
        payload: { sessionId: "session-1", turnId: "turn-live", roundId: "r1", text: "Snapshot text" },
      },
    ],
  });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Snapshot text");
  await app.host.send("openbitfun.event", {
    event: "agentic://text-chunk",
    payload: { sessionId: "session-1", turnId: "turn-live", roundId: "r1", text: " and live text." },
  });
  await app.waitFor("Snapshot text and live text.");
  // Switching away and back re-reads the view; the followed turn keeps its stream.
  await openSession(app, "Terminal migration");
  await app.waitFor("Port the terminal.");
  await openSession(app, "NSH skeleton");
  await app.waitFor("Snapshot text and live text.");
});

test("switching workspaces parks a running turn before clearing the visible transcript", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Port the session list.");
  const turn = { sessionId: "session-1", turnId: "turn-workspace-switch" };
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { ...turn, userInput: "Keep the running progress visible" },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://text-chunk",
    payload: { ...turn, roundId: "r1", text: "Progress before switching." },
  });
  await app.waitFor("Progress before switching.");

  await app.hover("id:sidebar-workspace-row-workspace-2");
  await app.press("sidebar-new-session-workspace-2");
  await app.waitUntil(() => !app.texts().includes("Progress before switching."));
  await app.press("label:sidebar-workspace-workspace-1 >> NSH skeleton");
  await app.waitFor("Progress before switching.");
  expect(app.texts()).toContain("Keep the running progress visible");
});

test("a Mermaid reply keeps its source while streaming and uses the shared block when settled", async () => {
  const backend = createBackend();
  const history: Record<string, unknown[]> = { "session-1": [] };
  withTurns(backend, history);
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  const turnId = "diagram-turn";
  const source = "flowchart LR\n  Draft --> Review";
  const markdown = `Here is the workflow.\n\n\`\`\`mermaid\n${source}\n\`\`\``;
  const send = (event: string, payload: Record<string, unknown> = {}) =>
    app.host.send("openbitfun.event", { event, payload: { sessionId: "session-1", turnId, ...payload } });
  backend.setRunningTurn("session-1", turnId);
  await send("agentic://dialog-turn-started", { userInput: "Show the workflow" });
  await send("agentic://text-chunk", { roundId: "r1", text: markdown });
  await app.waitFor("Here is the workflow.");
  expect(app.shows("doc-mermaid-copy-source")).toBe(false);
  history["session-1"] = [{
    turnId, userMessage: { id: "diagram-user", content: "Show the workflow" },
    modelRounds: [{ textItems: [{ id: "workflow-reply", content: markdown }] }],
  }];
  backend.setRunningTurn("session-1", null);
  await send("agentic://dialog-turn-completed");
  await app.waitFor("doc-mermaid-source");
  await app.press("doc-mermaid-copy-source");
  expect(app.clipboard()?.trim()).toBe(source);
  await app.press("Add to whiteboard");
  await app.waitFor("Attach selection");
});

test("a whiteboard proposal appears in its conversation and opens its drawing inspector", async () => {
  const backend = createBackend();
  const turnId = "board-review-turn";
  const proposal = { sessionId: "session-1", turnId, id: "a".repeat(64), revisions: [],
    proposal: { summary: "Reconnect the approval step" } };
  withTurns(backend, { "session-1": [{
    turnId, userMessage: { id: "board-user", content: "Please update #file:.openbitfun/whiteboards/" +
      "1".repeat(64) + "-snapshot-" + "2".repeat(64) + ".excalidraw" },
    modelRounds: [{ textItems: [{ id: "board-reply", content: "Ready for your review." }] }],
  }] });
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const {action, request} = data as {action: string; request?: {path?: string; filePath?: string}};
    if (action === "check_path_exists") return {ok:true, value: Boolean(request?.path?.includes("-review-")), transport:"dev"};
    if (action === "read_file_content" && request?.filePath?.includes("-review-")) return {ok:true, value:JSON.stringify(proposal), transport:"dev"};
    return invoke(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor(proposal.proposal.summary);
  await app.waitFor("Preview on whiteboard");
  await app.press("Apply to whiteboard");
  await app.waitFor("Attach selection");
});

test("streaming ParamsPartial chunks resolve semantic targets without leaking raw JSON fragments", async () => {
  const backend = createBackend();
  withTurns(backend, { "session-1": [] });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  const turnId = "partial-turn";
  const send = (event: string, payload: Record<string, unknown> = {}) =>
    app.host.send("openbitfun.event", { event, payload: { sessionId: "session-1", turnId, ...payload } });
  backend.setRunningTurn("session-1", turnId);
  await send("agentic://dialog-turn-started", { userInput: "Survey architecture" });

  // Stream a Task call chunk by chunk: partial key must not leak raw JSON syntax.
  await send("agentic://tool-event", {
    roundId: "r1",
    toolEvent: { event_type: "EarlyDetected", tool_id: "t-task", tool_name: "Task" },
  });
  await send("agentic://tool-event", {
    roundId: "r1",
    toolEvent: { event_type: "ParamsPartial", tool_id: "t-task", tool_name: "Task", params: '{"pro' },
  });
  await app.waitFor("label:subagent-card-t-task");
  expect(app.texts().join("\n")).not.toContain('{"pro');

  // Prompt streams first: only its clean first line surfaces, never raw escapes.
  await send("agentic://tool-event", {
    roundId: "r1",
    toolEvent: {
      event_type: "ParamsPartial",
      tool_id: "t-task",
      tool_name: "Task",
      params: 'mpt": "Inspect core architecture\\nDo not over-read", ',
    },
  });
  await app.waitFor("Inspect core architecture");
  expect(app.texts().join("\n")).not.toContain("Do not over-read");

  // Once description streams in, it supersedes the prompt fallback cleanly.
  await send("agentic://tool-event", {
    roundId: "r1",
    toolEvent: {
      event_type: "ParamsPartial",
      tool_id: "t-task",
      tool_name: "Task",
      params: '"description": "Survey architecture"}',
    },
  });
  await app.waitFor("Survey architecture");

  // Un-anchored orphan fragments (e.g. missed opening brace) never leak into the card.
  await send("agentic://tool-event", {
    roundId: "r1",
    toolEvent: { event_type: "EarlyDetected", tool_id: "t-orphan", tool_name: "Task" },
  });
  await send("agentic://tool-event", {
    roundId: "r1",
    toolEvent: {
      event_type: "ParamsPartial",
      tool_id: "t-orphan",
      tool_name: "Task",
      params: "ntrollers.rs, do not over-read",
    },
  });
  // ExecCommand accumulates partial cmd chunks cleanly inside its own explore group.
  await send("agentic://tool-event", {
    roundId: "r1",
    toolEvent: { event_type: "EarlyDetected", tool_id: "t-exec", tool_name: "ExecCommand" },
  });
  await send("agentic://tool-event", {
    roundId: "r1",
    toolEvent: { event_type: "ParamsPartial", tool_id: "t-exec", tool_name: "ExecCommand", params: '{"cmd": "git status' },
  });
  await send("agentic://tool-event", {
    roundId: "r1",
    toolEvent: { event_type: "ParamsPartial", tool_id: "t-exec", tool_name: "ExecCommand", params: ' --short"}' },
  });
  await app.press("label:explore-group-explore:tool:t-exec");
  await app.waitFor("git status --short");
  expect(app.texts().join("\n")).not.toContain("ntrollers.rs");

  const followup = { tool_id: "t-followup", tool_name: "AgentSendInput" };
  await send("agentic://tool-event", {
    roundId: "r1",
    toolEvent: { ...followup, event_type: "ParamsPartial", params: '{"agent_id":"explore_hello","prompt":"Check the total' },
  });
  const followupCard = "label:subagent-card-t-followup";
  await app.waitFor(`${followupCard} >> text:Sending…`);
  await app.waitFor(`${followupCard} >> text:Check the total`);
  await send("agentic://tool-event", {
    roundId: "r1",
    toolEvent: { ...followup, event_type: "Started", params: { agent_id: "explore_hello", prompt: "Check the total again" } },
  });
  await send("agentic://tool-event", {
    roundId: "r1", toolEvent: { ...followup, event_type: "Completed",
      result: { status: "started", agent_id: "explore_hello", bg_task_id: "followup-job" } },
  });
  await app.waitFor(`${followupCard} >> text:Running`);
  await send("agentic://subagent-session-linked", {
    sessionId: "child-explore", parentSessionId: "session-1", parentToolCallId: followup.tool_id,
    agentType: "Explore", modelId: "deepseek-flash",
  });
  await app.waitFor(`${followupCard} >> text:Explore`);
  await app.waitFor(`${followupCard} >> text:deepseek-flash`);
  expect(app.texts()).not.toContain("AgentSendInput");
});

test("a visualize Write payload renders before its turn settles", async () => {
  const backend = createBackend();
  withTurns(backend, { "session-1": [] });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  const turnId = "visualize-live-turn";
  const send = (event: string, payload: Record<string, unknown> = {}) =>
    app.host.send("openbitfun.event", { event, payload: { sessionId: "session-1", turnId, ...payload } });
  backend.setRunningTurn("session-1", turnId);
  await send("agentic://dialog-turn-started", { userInput: "Show a live report" });

  const source = JSON.stringify({ kind: "openui-lang", content: 'root = Title("Streaming visualize")' });
  const payload = `+++ artifacts/visualizations/v2/live.html\n${source}`;
  const partialWrite = JSON.stringify({ payload }).slice(0, -2);
  await send("agentic://tool-event", {
    roundId: "r1",
    toolEvent: { event_type: "EarlyDetected", tool_id: "visualize-write", tool_name: "Write" },
  });
  await send("agentic://tool-event", {
    roundId: "r1",
    toolEvent: {
      event_type: "ParamsPartial",
      tool_id: "visualize-write",
      tool_name: "Write",
      params: partialWrite,
    },
  });

  // The skill emits the figure marker in the assistant reply after Write.
  // While the turn is live it must be stripped from Markdown without creating
  // a second placeholder card. The Write preview is the only live figure.
  const marker = `\uE200visualize\uE202${JSON.stringify({ path: "openbitfun://current-session/artifacts/visualizations/v2/live.html" })}\uE201`;
  await send("agentic://text-chunk", { roundId: "r1", text: `Here is the report.\n\n${marker}` });
  await app.waitFor("Here is the report.");

  // The preview is outside the collapsed activity disclosure and appears
  // before Write starts and before the turn receives a persisted figure.
  await app.waitFor("Streaming visualize");
  expect(app.count("text:Streaming visualize")).toBe(1);
  expect(app.count("id:inline-figure-live")).toBe(0);

  // Once the host settles the turn, the published figure row takes over the
  // same figure. It must remain a single mounted figure instead of re-adding
  // the assistant marker as a second card.
  const uri = "openbitfun://current-session/artifacts/visualizations/v2/live.html";
  const settled = {
    turnId,
    userMessage: { content: "Show a live report" },
    publishedFigures: [{ uri, source, contentBytes: source.length }],
    modelRounds: [{
      toolItems: [{
        id: "visualize-write",
        toolName: "Write",
        toolCall: { input: { payload } },
        toolResult: {
          result: { file_path: uri, visualization_uri: uri, content_bytes: source.length },
          resultForAssistant: marker,
          success: true,
        },
      }],
      textItems: [{ id: "visualize-answer", content: `Here is the report.\n\n${marker}` }],
    }],
  };
  withTurns(backend, { "session-1": [settled] });
  backend.setRunningTurn("session-1", null);
  await send("agentic://dialog-turn-completed", { success: true });
  await send("agentic://session-history-changed", { settledTurnId: turnId });
  await app.waitFor(`label:turn-footer-${turnId}`);
  expect(app.count("text:Streaming visualize")).toBe(1);
  expect(app.count("id:inline-figure-live")).toBe(0);
  expect(app.count("id:tool-figure-live")).toBe(0);
});

test("waiting hands off cleanly to live thinking and SmoothDisclosure toggles without stale content", async () => {
  const backend = createBackend({
    sessions: [
      {
        sessionId: "session-flow",
        sessionName: "Flow test",
        lastUpdated: 1763150000000,
        messageCount: 0,
        agentType: "Standard",
      },
    ],
  });
  withTurns(backend, { "session-flow": [] });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "Flow test");
  const turnId = "flow-turn";
  const send = (event: string, payload: Record<string, unknown> = {}) =>
    app.host.send("openbitfun.event", { event, payload: { sessionId: "session-flow", turnId, ...payload } });

  backend.setRunningTurn("session-flow", turnId);
  await send("agentic://dialog-turn-started", { userInput: "Explain the pipeline" });
  await app.waitFor("label:turn-waiting-indicator");
  expect(app.texts()).toContain("Waiting");
  expect(app.texts()).not.toContain("Thinking…");

  // First thinking chunk hands off from TurnWaitingIndicator to ThinkingBlock in place.
  await send("agentic://text-chunk", { roundId: "r1", contentType: "thinking", text: "Tracing event pipeline carefully." });
  await app.waitUntil(() => !app.shows("label:turn-waiting-indicator"));
  expect(app.texts()).toContain("Thinking…");
  expect(app.texts()).not.toContain("Waiting");
  expect(app.texts().join("\n")).not.toContain("Tracing event pipeline carefully.");

  // SmoothDisclosure opens to show reasoning, then collapses cleanly.
  await app.press("Thinking…");
  await app.waitFor("Tracing event pipeline carefully.");
  await app.press("Thinking…");
  await app.waitUntil(() => !app.texts().join("\n").includes("Tracing event pipeline carefully."));

  // Streaming answer text settles thinking and renders cleanly.
  await send("agentic://text-chunk", { roundId: "r1", contentType: "thinking", isThinkingEnd: true });
  await send("agentic://text-chunk", { roundId: "r1", text: "The pipeline routes events through OBP." });
  await app.waitFor("The pipeline routes events through OBP.");
  expect(app.texts()).toContain("Thinking");
  expect(app.texts()).not.toContain("Thinking…");
});

test("thinking rows settle in place while a multi-round tool group stays open", async () => {
  const sessionId = "session-rounds";
  const turnId = "turn-rounds";
  const backend = createBackend({
    sessions: [{ sessionId, sessionName: "Four rounds", lastUpdated: 1763150000000, messageCount: 0, agentType: "Standard" }],
  });
  withTurns(backend, { [sessionId]: [] });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "Four rounds");
  const send = (event: string, payload: Record<string, unknown>) =>
    app.host.send("openbitfun.event", { event, payload: { sessionId, turnId, ...payload } });

  backend.setRunningTurn(sessionId, turnId);
  await send("agentic://dialog-turn-started", { userInput: "Inspect three files" });
  for (let round = 1; round <= 4; round++) {
    const roundId = `r${round}`;
    await send("agentic://model-round-started", { roundId });
    await send("agentic://text-chunk", { roundId, contentType: "thinking", text: `Reasoning in ${roundId}` });
    if (round > 1) await app.waitFor(`label:thinking-live-thinking-${roundId}`);
    if (round === 4) break;

    await send("agentic://text-chunk", { roundId, contentType: "thinking", isThinkingEnd: true });
    if (round === 1) {
      await send("agentic://text-chunk", { roundId, text: "I will inspect the files." });
      await app.waitFor("I will inspect the files.");
    }
    const tool = { tool_id: `read-${round}`, tool_name: "Read" };
    await send("agentic://tool-event", {
      roundId, toolEvent: { ...tool, event_type: "Started", params: { file_path: `/file-${round}` } },
    });
    await send("agentic://tool-event", { roundId, toolEvent: { ...tool, event_type: "Completed", result: "ok" } });
    await send("agentic://model-round-completed", { roundId });
    if (round === 1) {
      const group = "label:explore-group-explore:tool:read-1";
      await app.waitFor(group);
      await app.press(group);
    }
  }

  // Only the group heading and the fourth round still show an active label and clock.
  expect(app.texts().filter(text => text === "Thinking…")).toHaveLength(2);
  expect(app.texts().filter(text => text === "Thinking")).toHaveLength(3);
  await app.waitUntil(() => app.texts().filter(text => /^\d+s$/.test(text)).length === 2);
});

test("each tool group and thinking step keeps its own elapsed time across disclosure", async () => {
  const sessionId = "session-clocks";
  const turnId = "turn-clocks";
  const backend = createBackend({
    sessions: [{ sessionId, sessionName: "Group clocks", lastUpdated: 1763150000000, messageCount: 0, agentType: "Standard" }],
  });
  withTurns(backend, { [sessionId]: [] });
  const app = await open("../App.tsx", { ...DESKTOP, clock: {}, host: { handlers: backend.handlers } });
  await openSession(app, "Group clocks");
  const send = (event: string, payload: Record<string, unknown>) =>
    app.host.send("openbitfun.event", { event, payload: { sessionId, turnId, ...payload } });
  const read = (roundId: string, event_type: "Started" | "Completed") => send("agentic://tool-event", {
    roundId, toolEvent: { event_type, tool_id: roundId, tool_name: "Read", params: { file_path: "/example" }, result: "ok" },
  });
  const group = "label:explore-group-explore:tool:r2";
  const thought = "label:thinking-live-thinking-r3";
  const captions = () => app.texts().filter(text => /^\d+(?:s|m(?: \d+s)?)$/.test(text));

  backend.setRunningTurn(sessionId, turnId);
  await send("agentic://dialog-turn-started", { userInput: "Inspect the files" });
  await read("r1", "Started");
  await app.clock!.fastForward(120_000);
  await read("r1", "Completed");
  await send("agentic://model-round-completed", { roundId: "r1" });
  await send("agentic://text-chunk", { roundId: "r2", text: "First group finished." });
  await app.waitFor("First group finished.");

  await read("r2", "Started");
  await read("r2", "Completed");
  await send("agentic://model-round-completed", { roundId: "r2" });
  await app.waitFor(group);
  await app.clock!.fastForward(50_000);
  await send("agentic://text-chunk", { roundId: "r3", attemptId: "a1", contentType: "thinking", text: "Considering the next step" });
  await app.press(group);
  await app.waitFor(thought);
  expect(captions()).toEqual(["50s"]);
  await app.clock!.fastForward(10_000);
  expect(captions()).toEqual(["1m", "10s"]);
  await send("agentic://text-chunk", { roundId: "r3", attemptId: "a1", contentType: "thinking", text: " in detail" });
  await app.press(group);
  await app.waitFor(thought, { state: "gone" });
  await app.clock!.fastForward(5_000);
  await app.press(group);
  await app.waitFor(thought);
  expect(captions()).toEqual(["1m 5s", "15s"]);
  await send("agentic://model-round-attempt-superseded", { roundId: "r3", diagnostic: { attemptId: "a1" } });
  await send("agentic://text-chunk", { roundId: "r3", attemptId: "a2", contentType: "thinking", text: "Trying again" });
  await app.waitFor(thought);
  await app.clock!.fastForward(4_000);
  expect(captions()).toEqual(["1m 9s", "4s"]);

  await send("agentic://text-chunk", { roundId: "r3", text: "Next group." });
  await app.waitFor("Next group.");
  await send("agentic://text-chunk", { roundId: "r4", contentType: "thinking", text: "Choosing a file" });
  await app.clock!.fastForward(12_000);
  expect(captions()).toEqual(["12s"]);
  await read("r4", "Started");
  await app.waitFor("label:explore-group-explore:tool:r4");
  expect(captions()).toEqual([]);
  await app.press("label:explore-group-explore:tool:r4");
  expect(captions()).toEqual(["12s"]);
});

test("live-to-settled handoff keeps unified cells, TurnJumpRail geometry, and answer position steady with zero jump", async () => {
  const turns: unknown[] = [
    {
      turnId: "turn-1",
      turnIndex: 0,
      status: "completed",
      userMessage: { content: "First prompt before live turn", timestamp: 1763150000000 },
      modelRounds: [
        {
          id: "r0",
          textItems: [{ id: "t0", content: "First persisted answer." }],
        },
      ],
    },
  ];
  const backend = createBackend({
    sessions: [
      {
        sessionId: "session-handoff",
        sessionName: "Handoff test",
        lastUpdated: 1763150000000,
        messageCount: 1,
        agentType: "Standard",
      },
    ],
  });
  withTurns(backend, { "session-handoff": turns });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "Handoff test");
  await app.waitFor("First persisted answer.");
  // Only 1 persisted turn so far: TurnJumpRail is not shown yet.
  expect(app.shows("turn-jump-rail")).toBe(false);

  const turnId = "turn-2";
  const send = (event: string, payload: Record<string, unknown> = {}) =>
    app.host.send("openbitfun.event", { event, payload: { sessionId: "session-handoff", turnId, ...payload } });

  backend.setRunningTurn("session-handoff", turnId);
  await send("agentic://dialog-turn-started", { userInput: "Second prompt streaming live" });
  await app.waitFor("Second prompt streaming live");

  // TurnJumpRail already accounts for the live turn #2 so settling causes zero paddingLeft shift.
  await app.waitFor("turn-jump-rail");
  expect(app.shows("turn-jump-1")).toBe(true);
  expect(app.shows("turn-jump-2")).toBe(true);

  await send("agentic://tool-event", {
    roundId: "r1",
    toolEvent: { event_type: "Started", tool_id: "tool-live-1", tool_name: "ExecCommand", params: { cmd: "cargo check" } },
  });
  await app.waitFor("label:explore-group-explore:tool:tool-live-1");
  expect(app.texts()).toContain("Running a command…");
  expect(app.texts()).not.toContain("Running");

  await send("agentic://tool-event", {
    roundId: "r1",
    toolEvent: {
      event_type: "Completed",
      tool_id: "tool-live-1",
      tool_name: "ExecCommand",
      result: { output: "ok", exit_code: 0 },
    },
  });
  await send("agentic://text-chunk", {
    roundId: "r2",
    text: "Unified live and settled answer line.",
  });
  await app.waitFor("Unified live and settled answer line.");

  // Expand the folded tool group while live; it must remain expanded after settle.
  await app.press("label:explore-group-explore:tool:tool-live-1");
  await app.waitFor("cargo check");

  const answerBefore = app.layout("Unified live and settled answer line.");
  const groupBefore = app.layout("label:explore-group-explore:tool:tool-live-1");
  expect(answerBefore).not.toBeNull();
  expect(groupBefore).not.toBeNull();

  // Persist turn #2 (same round order: r1 tool, r2 text) and settle atomically.
  turns.push({
    turnId,
    turnIndex: 1,
    status: "completed",
    userMessage: { content: "Second prompt streaming live", timestamp: 1763150005000 },
    modelRounds: [
      {
        id: "r1",
        toolItems: [
          {
            id: "tool-live-1",
            toolName: "ExecCommand",
            toolCall: { input: { cmd: "cargo check" } },
            toolResult: { result: { output: "ok", exit_code: 0 }, success: true },
          },
        ],
      },
      {
        id: "r2",
        textItems: [{ id: "t1", content: "Unified live and settled answer line." }],
      },
    ],
  });
  backend.setRunningTurn("session-handoff", null);
  await send("agentic://dialog-turn-completed", { success: true });
  await app.host.send("openbitfun.event", {
    event: "agentic://session-history-changed",
    payload: { sessionId: "session-handoff", settledTurnId: turnId },
  });
  await app.waitFor(`label:turn-footer-${turnId}`);

  // Answer text & expanded tool row stayed continuously rendered at identical x and y.
  expect(app.shows("Unified live and settled answer line.")).toBe(true);
  expect(app.shows("cargo check")).toBe(true);
  const answerAfter = app.layout("Unified live and settled answer line.");
  const groupAfter = app.layout("label:explore-group-explore:tool:tool-live-1");
  expect(answerAfter?.x).toBe(answerBefore?.x);
  expect(answerAfter?.y).toBe(answerBefore?.y);
  expect(groupAfter?.x).toBe(groupBefore?.x);
  expect(groupAfter?.y).toBe(groupBefore?.y);
});

test("navigating upward during active streaming detaches auto-follow without fighting and Latest re-engages", async () => {
  const turns = Array.from({ length: 14 }, (_, idx) => ({
    turnId: `hist-${idx + 1}`,
    turnIndex: idx,
    status: "completed",
    userMessage: { content: `History prompt number ${idx + 1}`, timestamp: 1763150000000 + idx * 1000 },
    modelRounds: [
      {
        id: `hr-${idx}`,
        textItems: [
          {
            id: `ht-${idx}`,
            content: `History reply ${idx + 1} with several lines of explanation.\n\nLine two of reply ${idx + 1}.\n\nLine three of reply ${idx + 1}.`,
          },
        ],
      },
    ],
  }));
  const backend = createBackend({
    sessions: [
      {
        sessionId: "session-scroll-detach",
        sessionName: "Scroll detach",
        lastUpdated: 1763150050000,
        messageCount: turns.length,
        agentType: "Standard",
      },
    ],
  });
  withTurns(backend, { "session-scroll-detach": turns });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "Scroll detach");
  await app.waitFor("History prompt number 14");

  const turnId = "live-scroll-turn";
  const send = (event: string, payload: Record<string, unknown> = {}) =>
    app.host.send("openbitfun.event", { event, payload: { sessionId: "session-scroll-detach", turnId, ...payload } });

  backend.setRunningTurn("session-scroll-detach", turnId);
  await send("agentic://dialog-turn-started", { userInput: "Stream a long explanation" });
  await send("agentic://text-chunk", { roundId: "r1", text: "Streaming start paragraph." });
  await app.waitFor("Streaming start paragraph.");

  // Jump up to history turn #1 while streaming is active.
  await app.waitFor("turn-jump-1");
  await app.press("turn-jump-1");
  await app.waitFor("History prompt number 1");
  await app.waitFor("Latest");

  // Stream more chunks: auto-follow must stay detached and NEVER yank the user back down.
  for (let i = 1; i <= 6; i += 1) {
    await send("agentic://text-chunk", {
      roundId: "r1",
      text: `\n\nAdditional streamed paragraph ${i} while reader inspects turn 1.`,
    });
  }
  expect(app.shows("Latest")).toBe(true);
  expect(app.shows("History prompt number 1")).toBe(true);

  // Pressing Latest re-locks follow and jumps straight to the newest streamed paragraph.
  await app.press("Latest");
  await app.waitFor("Additional streamed paragraph 6 while reader inspects turn 1.");
  await app.waitUntil(() => !app.shows("Latest"));
});

test("delayed Turn 1 settlement reload never wipes Turn 2 user bubble during AI output", async () => {
  const turns: unknown[] = [];
  let releaseDelayedReload: (() => void) | null = null;
  let holdNextTranscriptRead = false;
  let submittedTurnId = "";

  const backend = createBackend({
    sessions: [
      {
        sessionId: "session-race-settle",
        sessionName: "Settle race",
        lastUpdated: 1763150000000,
        messageCount: 0,
        agentType: "Standard",
      },
    ],
  });
  withTurns(backend, { "session-race-settle": turns });
  const baseInvoke = backend.handlers["openbitfun.invoke"]!;
  backend.handlers["openbitfun.invoke"] = (payload: unknown) => {
    const args = payload as { action?: string; request?: Record<string, unknown> };
    if (args.action === "get_session_transcript_view" && holdNextTranscriptRead) {
      holdNextTranscriptRead = false;
      return new Promise(resolve => {
        releaseDelayedReload = () => resolve(baseInvoke(payload));
      });
    }
    if (args.action === "submit_user_message") {
      const req = args.request ?? {};
      submittedTurnId = String(req.turnId ?? req.turn_id ?? "turn-2-fallback");
      backend.setRunningTurn("session-race-settle", submittedTurnId);
      return {
        ok: true,
        value: { outcome: "started", turnId: submittedTurnId },
        transport: "dev",
      };
    }
    return baseInvoke(payload);
  };

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "Settle race");

  const sendEvent = (event: string, payload: Record<string, unknown> = {}) =>
    app.host.send("openbitfun.event", { event, payload: { sessionId: "session-race-settle", ...payload } });

  // Turn 1 runs and completes, triggering a slow settlement reload that holds in flight.
  backend.setRunningTurn("session-race-settle", "turn-1");
  await sendEvent("agentic://dialog-turn-started", { turnId: "turn-1", userInput: "First question" });
  await sendEvent("agentic://text-chunk", { turnId: "turn-1", roundId: "r1", text: "First answer." });
  await app.waitFor("First answer.");

  turns.push({
    turnId: "turn-1",
    turnIndex: 0,
    status: "completed",
    userMessage: { content: "First question", timestamp: 1763150001000 },
    modelRounds: [{ id: "r1", textItems: [{ id: "t1", content: "First answer." }] }],
  });
  holdNextTranscriptRead = true;
  backend.setRunningTurn("session-race-settle", null);
  const completePromise = sendEvent("agentic://dialog-turn-completed", { turnId: "turn-1", success: true });
  await app.waitUntil(() => releaseDelayedReload !== null);

  // User immediately sends Turn 2 while Turn 1's transcript reload is still in flight.
  await app.type("composer", "Second user prompt must stay visible");
  await app.press("Send");
  await app.waitFor("Second user prompt must stay visible");
  expect(app.shows("First question")).toBe(true);
  await app.waitUntil(() => Boolean(submittedTurnId));

  // Turn 1's delayed reload now resolves (returning only Turn 1).
  releaseDelayedReload!();
  releaseDelayedReload = null;
  await completePromise;
  await app.waitFor("label:turn-footer-turn-1");

  // Turn 2's user bubble MUST still be visible while Turn 2 streams AI output.
  expect(app.shows("First question")).toBe(true);
  expect(app.shows("Second user prompt must stay visible")).toBe(true);
  await sendEvent("agentic://text-chunk", {
    turnId: submittedTurnId,
    roundId: "r2",
    text: "Streaming reply for turn two.",
  });
  await app.waitFor("Streaming reply for turn two.");
  expect(app.shows("Second user prompt must stay visible")).toBe(true);
});

test("out-of-order chunks before dialog-turn-started and mid-turn steering keep user input visible", async () => {
  const backend = createBackend({
    sessions: [
      {
        sessionId: "session-ooo-steer",
        sessionName: "Out of order",
        lastUpdated: 1763150000000,
        messageCount: 0,
        agentType: "Standard",
      },
    ],
  });
  withTurns(backend, { "session-ooo-steer": [] });

  let capturedTurnId = "";
  const baseInvoke = backend.handlers["openbitfun.invoke"]!;
  backend.handlers["openbitfun.invoke"] = async (payload: unknown) => {
    const args = payload as { action?: string; request?: Record<string, unknown> };
    if (args.action === "submit_user_message") {
      const req = args.request ?? {};
      capturedTurnId = String(req.turnId ?? req.turn_id ?? "turn-ooo-1");
      backend.setRunningTurn("session-ooo-steer", capturedTurnId);
      return {
        ok: true,
        value: { outcome: "started", turnId: capturedTurnId },
        transport: "dev",
      };
    }
    return baseInvoke(payload);
  };

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "Out of order");

  const sendEvent = (event: string, payload: Record<string, unknown> = {}) =>
    app.host.send("openbitfun.event", { event, payload: { sessionId: "session-ooo-steer", ...payload } });

  await app.type("composer", "Prompt before out of order chunks");
  await app.press("Send");
  await app.waitFor("Prompt before out of order chunks");
  await app.waitUntil(() => Boolean(capturedTurnId));

  // Round and text chunk arrive BEFORE dialog-turn-started.
  await sendEvent("agentic://model-round-started", { turnId: capturedTurnId, roundId: "r1", roundIndex: 0 });
  await sendEvent("agentic://text-chunk", { turnId: capturedTurnId, roundId: "r1", text: "Early streamed output." });
  await app.waitFor("Early streamed output.");
  expect(app.shows("Prompt before out of order chunks")).toBe(true);

  // Late dialog-turn-started arrives: must keep both the user prompt and the already-streamed round.
  await sendEvent("agentic://dialog-turn-started", {
    turnId: capturedTurnId,
    userInput: "Prompt before out of order chunks",
  });
  expect(app.shows("Prompt before out of order chunks")).toBe(true);
  expect(app.shows("Early streamed output.")).toBe(true);

  // Mid-turn steering injects a follow-up user message: must appear immediately while running.
  await sendEvent("agentic://user-steering-injected", {
    turnId: capturedTurnId,
    steeringId: "steer-1",
    displayContent: "Steered follow-up instruction",
  });
  await app.waitFor("Steered follow-up instruction");
  expect(app.shows("Prompt before out of order chunks")).toBe(true);
  expect(app.shows("Early streamed output.")).toBe(true);
});

test("switching away right after send before dialog-turn-started restores user bubble on return", async () => {
  const backend = createBackend({
    sessions: [
      {
        sessionId: "session-park-a",
        sessionName: "Park A",
        lastUpdated: 1763150002000,
        messageCount: 0,
        agentType: "Standard",
      },
      {
        sessionId: "session-park-b",
        sessionName: "Park B",
        lastUpdated: 1763150001000,
        messageCount: 0,
        agentType: "Standard",
      },
    ],
  });
  withTurns(backend, { "session-park-a": [], "session-park-b": [] });

  let submittedTurnId = "";
  const baseInvoke = backend.handlers["openbitfun.invoke"]!;
  backend.handlers["openbitfun.invoke"] = async (payload: unknown) => {
    const args = payload as { action?: string; request?: Record<string, unknown> };
    if (args.action === "submit_user_message") {
      const req = args.request ?? {};
      submittedTurnId = String(req.turnId ?? req.turn_id ?? "turn-park-1");
      backend.setRunningTurn("session-park-a", submittedTurnId);
      return {
        ok: true,
        value: { outcome: "started", turnId: submittedTurnId },
        transport: "dev",
      };
    }
    return baseInvoke(payload);
  };

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "Park A");

  await app.type("composer", "Prompt sent right before switching away");
  await app.press("Send");
  await app.waitFor("Prompt sent right before switching away");
  await app.waitUntil(() => Boolean(submittedTurnId));

  // Switch to Park B before dialog-turn-started arrives, then switch back to Park A.
  await openSession(app, "Park B");
  await openSession(app, "Park A");

  // Stream AI output into Park A: user prompt must still be shown.
  await app.host.send("openbitfun.event", {
    event: "agentic://text-chunk",
    payload: { sessionId: "session-park-a", turnId: submittedTurnId, roundId: "r1", text: "Answer after return." },
  });
  await app.waitFor("Answer after return.");
  expect(app.shows("Prompt sent right before switching away")).toBe(true);
});

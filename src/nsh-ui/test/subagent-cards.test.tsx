import { expect, open, test } from "nsh/test";
import { hashSubagentIdentity, resolveSubagentAvatarId, resolveSubagentName, resolveSubagentPhaseOffset } from "../src/subagentIdentity";
import { resetSubagentLinkStore } from "../src/subagentLinkStore";
import { createBackend, openSession } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };

type Backend = ReturnType<typeof createBackend>;

function withTurns(
  backend: Backend,
  turnsBySession: Record<string, unknown[]>,
  lineageBySession?: Record<string, unknown>,
): void {
  const base = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
    const sessionId = typeof args.request?.session_id === "string" ? args.request.session_id : "";
    if (args.action === "load_session_turns" && sessionId in turnsBySession) {
      return { ok: true, value: turnsBySession[sessionId], transport: "dev" };
    }
    if (args.action === "get_session_lineage" && lineageBySession && sessionId in lineageBySession) {
      return { ok: true, value: lineageBySession[sessionId], transport: "dev" };
    }
    return base(data);
  };
}

test("ACP child cards use their product marks and task text for MCP and direct calls", async () => {
  resetSubagentLinkStore();
  const backend = createBackend();
  const products = [
    ["claude-code", "Claude Code"], ["codex", "Codex"],
    ["opencode", "OpenCode"], ["antigravity", "Antigravity"],
  ];
  const toolItems = products.map(([id], index) => {
    const args = { agent_id: "worker-" + index, agent_type: "acp:" + id, prompt: "Introduce yourself" };
    const input = index === 0 ? { arguments: args, server: "openbitfun", tool: "AgentSpawn" } : args;
    return { id, toolName: "AgentSpawn", status: "completed", toolCall: { input },
      toolResult: { result: { status: "completed" }, success: true } };
  });
  withTurns(backend, { "session-1": [{
    turnId: "brand-turn", userMessage: { id: "u", content: "Ask the agents" },
    modelRounds: [{ toolItems }],
  }] });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("label:subagent-card-antigravity");
  for (const [id, name] of products) {
    const card = "label:subagent-card-" + id;
    expect(app.shows(card + " >> text:" + name)).toBe(true);
    expect(app.shows(card + " >> id:subagent-logo-" + id)).toBe(true);
    expect(app.shows(card + " >> text:Introduce yourself")).toBe(true);
  }
  await app.press("label:subagent-card-claude-code");
  await app.waitFor("label:subagent-inspector-close");
  expect(app.shows("id:subagent-detail-logo-claude-code")).toBe(true);
});

test("custom ACP cards show the configured name or client id and a terminal in both views", async () => {
  resetSubagentLinkStore();
  const backend = createBackend({ agentModes: [
    { id: "Standard", name: "Standard" },
    { id: "acp:custom", name: "青禾", runtimeKind: "acp", clientId: "custom" },
  ] });
  withTurns(backend, { "session-1": [{
    turnId: "custom-turn", userMessage: { id: "u", content: "Delegate tasks" },
    modelRounds: [{ toolItems: ["custom", "removed-client"].map(id => ({
      id, toolName: "AgentSpawn", status: "completed",
      toolCall: { input: { arguments: { agent_id: "codex", agent_type: "acp:" + id, prompt: "Check changes" } } },
      toolResult: { result: { status: "completed" }, success: true },
    })) }],
  }] });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  const card = "label:subagent-card-custom";
  await app.waitFor(card + " >> text:青禾");
  expect(app.shows(card + " >> id:subagent-acp-terminal")).toBe(true);
  expect(app.shows(card + " >> text:Check changes")).toBe(true);
  expect(app.shows("label:subagent-card-removed-client >> text:removed-client")).toBe(true);
  await app.press(card);
  await app.waitFor("id:subagent-detail-acp-terminal");
});

test("a live card switches from the default character to the linked ACP child", async () => {
  resetSubagentLinkStore();
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  const turn = { sessionId: "session-1", turnId: "live-brand" };
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started", payload: { ...turn, userInput: "Start worker" },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://tool-event",
    payload: { ...turn, roundId: "round-1", toolEvent: {
      event_type: "Started", tool_id: "spawn", tool_name: "AgentSpawn",
      params: { agent_id: "codex", prompt: "Ask Claude Code" },
    } },
  });
  const card = "label:subagent-card-spawn";
  await app.waitFor(card);
  expect(app.shows(card + " >> text:" + resolveSubagentName("codex"))).toBe(true);
  await app.host.send("openbitfun.event", {
    event: "agentic://subagent-session-linked",
    payload: { sessionId: "child", parentSessionId: turn.sessionId, parentDialogTurnId: turn.turnId,
      parentToolCallId: "spawn", agentType: "acp:opencode" },
  });
  await app.waitFor(card + " >> id:subagent-logo-opencode");
  expect(app.shows(card + " >> text:OpenCode")).toBe(true);
});

test("subagent cards keep equal widths and metadata columns across an incomplete row", async () => {
  resetSubagentLinkStore();
  const backend = createBackend();
  const ids = ["layout-1", "layout-2", "layout-3", "layout-4"];
  const models = ["gpt-6.1-sol", "gpt-6.1-sol", "gpt-6.1-sol", "a-longer-model-display-name"];
  withTurns(backend, { "session-1": [{
    turnId: "layout-turn", userMessage: { id: "layout-user", content: "Research in parallel" },
    modelRounds: [{ toolItems: ids.map((id, index) => ({
      id, toolName: "AgentSpawn", status: "completed",
      toolCall: { input: { agent_type: "ResearchSpecialist", model_id: models[index],
        ...(index < 3 ? { prompt: "Research a paper" } : {}) } },
      toolResult: { result: { status: "completed" }, success: true },
    })), textItems: [{ id: "layout-summary", content: "Research complete" }] }],
  }] });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("label:subagent-card-layout-4");
  const cards = ids.map(id => app.layout(`label:subagent-card-${id}`)!);
  // Native pixel snapping can distribute one pixel between equal columns.
  expect(cards[3].y > cards[0].y).toBe(true);
  for (const [index, id] of ids.entries()) {
    expect(Math.abs(cards[index].width - cards[0].width) <= 1).toBe(true);
    const role = app.layout(`label:subagent-card-${id} >> text:ResearchSpecialist`)!;
    const model = app.layout(`label:subagent-card-${id} >> text:${models[index]}`)!;
    const firstRole = app.layout("label:subagent-card-layout-1 >> text:ResearchSpecialist")!;
    const firstModel = app.layout(`label:subagent-card-layout-1 >> text:${models[0]}`)!;
    expect(Math.abs(role.width - firstRole.width) <= 1).toBe(true);
    expect(Math.abs(model.width - firstModel.width) <= 1).toBe(true);
    expect(role.x + role.width <= model.x).toBe(true);
  }
  expect(Math.abs(cards[3].x - cards[0].x) < 1).toBe(true);
});

test("subagent identity hashing is deterministic across avatars, names, and phase offsets", () => {
  expect(hashSubagentIdentity("child-session-1")).toBe(hashSubagentIdentity("child-session-1"));
  const avatarA = resolveSubagentAvatarId("child-session-1");
  const avatarB = resolveSubagentAvatarId("child-session-1");
  expect(avatarA).toBe(avatarB);
  expect(avatarA.startsWith("robot-")).toBe(true);

  const nameA = resolveSubagentName("child-session-1");
  const nameB = resolveSubagentName("child-session-1");
  expect(nameA).toBe(nameB);
  expect(nameA.length).toBeGreaterThan(0);

  const p0 = resolveSubagentPhaseOffset("child-session-1", 0);
  const p1 = resolveSubagentPhaseOffset("child-session-2", 1);
  expect(p0).toBeGreaterThanOrEqual(0);
  expect(p0).toBeLessThan(1);
  expect(p1).toBeGreaterThanOrEqual(0);
  expect(p1).toBeLessThan(1);
  expect(p0).not.toBe(p1);
});

test("parallel AgentSpawn cards surface directly in a grid between folded explore runs and open child sessions in split view", async () => {
  resetSubagentLinkStore();
  const backend = createBackend();
  withTurns(
    backend,
    {
      "session-1": [
        {
          turnId: "turn-swarm",
          userMessage: { id: "u1", content: "Analyze distinctive features" },
          modelRounds: [
            {
              toolItems: [
                {
                  id: "read-before",
                  toolName: "Read",
                  toolCall: { input: { file_path: "/repo/package.json" } },
                  toolResult: { result: "ok", success: true },
                },
                {
                  id: "spawn-1",
                  toolName: "AgentSpawn",
                  toolCall: {
                    input: {
                      agent_id: "pkg-1",
                      agent_type: "SwarmWorker",
                      model_id: "deepseek-flash",
                      prompt: "Inspect workspace crates",
                    },
                  },
                  toolResult: {
                    result: { status: "started", agent_id: "pkg-1", bg_task_id: "bg-1" },
                    success: true,
                  },
                  subagentSessionId: "child-session-1",
                  subagentModelDisplayName: "deepseek-flash",
                },
                {
                  id: "spawn-2",
                  toolName: "AgentSpawn",
                  toolCall: {
                    input: {
                      agent_id: "pkg-2",
                      agent_type: "SwarmWorker",
                      model_id: "deepseek-flash",
                      prompt: "Inspect frontend architecture",
                    },
                  },
                  toolResult: {
                    result: { status: "started", agent_id: "pkg-2", bg_task_id: "bg-2" },
                    success: true,
                  },
                  subagentSessionId: "child-session-2",
                  subagentModelDisplayName: "deepseek-flash",
                },
                {
                  id: "wait-after",
                  toolName: "AgentWait",
                  toolCall: { input: { bg_task_ids: ["bg-1", "bg-2"] } },
                  toolResult: { result: { completed: 2 }, success: true },
                },
              ],
              textItems: [{ id: "summary", content: "Swarm decomposition finished." }],
            },
          ],
        },
      ],
      "child-session-1": [
        {
          turnId: "child-turn-1",
          userMessage: { id: "cu1", content: "Inspect workspace crates" },
          modelRounds: [
            {
              textItems: [{ id: "ct1", content: "Found 55 Rust workspace crates." }],
            },
          ],
        },
      ],
    },
    {
      "session-1": {
        rootSessionId: "session-1",
        entries: [
          {
            sessionId: "child-session-1",
            parentSessionId: "session-1",
            parentToolCallId: "spawn-1",
            subagentType: "SwarmWorker",
            status: "active",
            activeTurnId: "child-turn-live",
          },
          {
            sessionId: "child-session-2",
            parentSessionId: "session-1",
            parentToolCallId: "spawn-2",
            subagentType: "SwarmWorker",
            status: "completed",
          },
        ],
      },
    },
  );

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Swarm decomposition finished.");

  // Both subagent cards surface directly outside exploration folds with deterministic names, role, and model.
  await app.waitFor("label:subagent-card-spawn-1");
  await app.waitFor("label:subagent-card-spawn-2");
  const expectedName1 = resolveSubagentName("child-session-1");
  const expectedName2 = resolveSubagentName("child-session-2");
  expect(app.texts()).toContain(expectedName1);
  expect(app.texts()).toContain(expectedName2);
  expect(app.texts()).toContain("SwarmWorker");
  expect(app.texts()).toContain("deepseek-flash");

  // Lineage hydration reflects live running vs completed status.
  await app.waitFor("Running");
  expect(app.texts()).toContain("Done");

  // Surrounding non-subagent tools remain collapsed in their own exploration groups.
  expect(app.shows("label:explore-group-explore:tool:read-before")).toBe(true);
  expect(app.shows("label:explore-group-explore:tool:wait-after")).toBe(true);

  // Clicking a linked subagent card on desktop opens the child session side-by-side in Split View.
  await app.hover("label:subagent-card-spawn-1");
  await app.waitFor("text:Inspect workspace crates");
  await app.press("label:subagent-card-spawn-1");
  await app.waitFor("Found 55 Rust workspace crates.");
});

test("each agent prompt stays open for selection and copying in a card-width hover panel", async () => {
  const backend = createBackend();
  const toolNames = ["AgentSpawn", "AgentFork", "AgentSendInput"];
  const prompts = ["Inspect workspace crates", "Review the data flow", "Focus on the transport.\n  Keep this indentation.\n"];
  withTurns(backend, {
    "session-1": [{
      turnId: "turn-prompts",
      userMessage: { id: "u1", content: "Review the workspace" },
      modelRounds: [{
        toolItems: toolNames.map((toolName, i) => ({
          id: `agent-${i}`, toolName,
          toolCall: { input: { agent_id: "worker", agent_type: "SwarmWorker", prompt: prompts[i] } },
        })),
      }],
    }],
  });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("label:subagent-card-agent-0");
  for (const [i, prompt] of prompts.entries()) {
    const card = `label:subagent-card-agent-${i}`;
    const tip = "text:PROMPT";
    expect(app.shows(tip)).toBe(false);
    await app.hover(card);
    await app.waitFor(tip);
    const bounds = app.layout(card)!;
    const panel = app.layout(`id:subagent-prompt-subagents:tool:agent-0|agent-${i}`)!;
    expect(panel.y).toBeGreaterThanOrEqual(bounds.y + bounds.height);
    expect(Math.abs(panel.width - bounds.width)).toBeLessThan(1);
    expect(Math.abs(panel.x - bounds.x)).toBeLessThan(1);
    await app.hover(tip);
    await app.wait(450);
    expect(app.shows(tip)).toBe(true);
    if (i === 0) {
      await app.drag(`text:${prompt}`, { x: -45 });
      await app.keyboard.press("mod+c");
      await app.waitUntil(() => {
        const excerpt = app.clipboard() ?? "";
        return excerpt.length > 0 && excerpt.length < prompt.length && prompt.includes(excerpt);
      });
    }
    await app.press("label:Copy");
    await app.waitUntil(() => app.clipboard() === prompt);
    expect(app.shows(tip)).toBe(true);
    await app.hover("text:Review the workspace");
    await app.waitUntil(() => !app.shows(tip));
  }
});

test("live AgentSpawn card transitions from Spawning -> Running -> Done -> Failed via live runtime events", async () => {
  resetSubagentLinkStore();
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("composer");

  // Start a live parent turn.
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: {
      sessionId: "session-1",
      turnId: "turn-live-sa",
      userInput: "Run two workers in parallel",
    },
  });

  // 1. Streaming parameters -> Spawning (incubating egg).
  await app.host.send("openbitfun.event", {
    event: "agentic://tool-event",
    payload: {
      sessionId: "session-1",
      turnId: "turn-live-sa",
      roundId: "round-1",
      toolEvent: {
        event_type: "ParamsPartial",
        tool_id: "spawn-live-1",
        tool_name: "AgentSpawn",
        params: '{"agent_id":"worker-a","agent_type":"SwarmWorker","model_id":"deepseek-flash"',
      },
    },
  });
  await app.waitFor("label:subagent-card-spawn-live-1");
  await app.waitFor("Spawning");
  expect(app.texts()).toContain("SwarmWorker");

  // 2. Tool starts + child session links -> Running (hatches into lively IP character).
  await app.host.send("openbitfun.event", {
    event: "agentic://tool-event",
    payload: {
      sessionId: "session-1",
      turnId: "turn-live-sa",
      roundId: "round-1",
      toolEvent: {
        event_type: "Started",
        tool_id: "spawn-live-1",
        tool_name: "AgentSpawn",
        params: {
          agent_id: "worker-a",
          agent_type: "SwarmWorker",
          model_id: "deepseek-flash",
          prompt: "Audit backend crates",
        },
      },
    },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://subagent-session-linked",
    payload: {
      sessionId: "child-live-1",
      parentSessionId: "session-1",
      parentDialogTurnId: "turn-live-sa",
      parentToolCallId: "spawn-live-1",
      agentType: "SwarmWorker",
      modelId: "deepseek-flash",
    },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://tool-event",
    payload: {
      sessionId: "session-1",
      turnId: "turn-live-sa",
      roundId: "round-1",
      toolEvent: {
        event_type: "Completed",
        tool_id: "spawn-live-1",
        tool_name: "AgentSpawn",
        result: { status: "started", agent_id: "worker-a", bg_task_id: "bg-live-1" },
      },
    },
  });

  // Even though AgentSpawn returned `{ status: "started" }`, the card remains Running while the child executes.
  await app.waitFor("Running");
  expect(app.texts()).toContain(resolveSubagentName("child-live-1"));

  // 3. Child session completes -> card transitions cleanly out of Running.
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "child-live-1", turnId: "child-t1" },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-completed",
    payload: { sessionId: "child-live-1", turnId: "child-t1", success: true },
  });
  await app.waitUntil(() => !app.texts().includes("Running"));
  expect(app.texts().some(t => t === "Done" || /^\d+(?:\.\d+)?\s*(?:ms|s)$/.test(t))).toBe(true);

  // 4. Spawn a second worker whose child turn fails -> Failed.
  await app.host.send("openbitfun.event", {
    event: "agentic://tool-event",
    payload: {
      sessionId: "session-1",
      turnId: "turn-live-sa",
      roundId: "round-1",
      toolEvent: {
        event_type: "Started",
        tool_id: "spawn-live-2",
        tool_name: "AgentSpawn",
        params: { agent_id: "worker-b", agent_type: "SwarmWorker", prompt: "Inspect failing hook" },
      },
    },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://subagent-session-linked",
    payload: {
      sessionId: "child-live-2",
      parentSessionId: "session-1",
      parentDialogTurnId: "turn-live-sa",
      parentToolCallId: "spawn-live-2",
      agentType: "SwarmWorker",
    },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "child-live-2", turnId: "child-t2" },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-failed",
    payload: { sessionId: "child-live-2", turnId: "child-t2", error: "Rate limited" },
  });
  await app.waitFor("Failed");
});

for (const parentToolCallId of ["provider-42", "external-live-brand-worker"]) {
  test(`ACP child failure settles the provider card through link ${parentToolCallId}`, async () => {
    resetSubagentLinkStore();
    const backend = createBackend();
    const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
    await openSession(app, "NSH skeleton");
    const turn = { sessionId: "session-1", turnId: "live-brand" };
    await app.host.send("openbitfun.event", {
      event: "agentic://dialog-turn-started", payload: { ...turn, userInput: "Start worker" },
    });
    await app.host.send("openbitfun.event", {
      event: "agentic://tool-event",
      payload: { ...turn, roundId: "round-1", toolEvent: {
        event_type: "Started", tool_id: "provider-42", tool_name: "AgentSpawn",
        params: { agent_id: "worker", agent_type: "acp:codex", prompt: "Ask Claude Code" },
      } },
    });
    const card = "label:subagent-card-provider-42";
    await app.waitFor(card);
    await app.host.send("openbitfun.event", {
      event: "agentic://subagent-session-linked",
      payload: { sessionId: "child", parentSessionId: turn.sessionId, parentDialogTurnId: turn.turnId,
        parentToolCallId, agentType: "acp:codex" },
    });
    const child = { sessionId: "child", turnId: "child-t" };
    await app.host.send("openbitfun.event", {
      event: "agentic://tool-event",
      payload: { ...turn, roundId: "round-1", toolEvent: {
        event_type: "Completed", tool_id: "provider-42", tool_name: "AgentSpawn",
        result: { agent_id: "worker", bg_task_id: "worker_bg1", status: "started" },
      } },
    });
    await app.host.send("openbitfun.event", { event: "agentic://dialog-turn-started", payload: child });
    await app.waitFor(card + " >> text:Running");
    await app.host.send("openbitfun.event", {
      event: "agentic://dialog-turn-failed", payload: { ...child, error: "Rate limited" },
    });
    await app.waitFor(card + " >> text:Failed");
  });
}

test("saved ACP cards resolve the same worker alias separately for each parent turn", async () => {
  resetSubagentLinkStore();
  const backend = createBackend();
  const turns = ["first", "second"];
  withTurns(backend, { "session-1": turns.map(turnId => ({
    turnId, userMessage: { id: "u-" + turnId, content: "Ask the worker" },
    modelRounds: [{ toolItems: [{
      id: "provider-" + turnId, toolName: "AgentSpawn", status: "completed",
      toolCall: { input: { arguments: { agent_id: "worker", agent_type: "acp:codex", prompt: "Check changes" } } },
      toolResult: { result: { status: "started", agent_id: "worker" }, success: true },
    }] }],
  })) }, { "session-1": {
    rootSessionId: "session-1",
    entries: turns.map(turnId => ({
      sessionId: "child-" + turnId, parentSessionId: "session-1", agentId: "worker",
      parentToolCallId: `external-${turnId}-worker`, agentType: "acp:codex",
      status: "completed", unreadCompletion: turnId === "first" ? "error" : "success",
    })),
  } });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("label:subagent-card-provider-first >> text:Failed");
  expect(app.shows("label:subagent-card-provider-second >> text:Done")).toBe(true);
});

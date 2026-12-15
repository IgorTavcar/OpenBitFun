import { expect, open, test } from "nsh/test";
import { currentLocale, localizeHostError } from "../src/i18n";
import { createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow, openSession, type Backend } from "./support";

const DESKTOP = { width: 1280, height: 820, platform: "macos" as const };
const APP = "../App.tsx";

const ACP_MODES = [
  { id: "Standard", name: "Standard", description: "Balanced built-in mode" },
  { id: "Ultimate", name: "Ultimate", description: "Deep multi-step execution" },
  {
    id: "acp:claude-code",
    name: "Claude Code",
    description: "npx --yes @agentclientprotocol/claude-agent-acp@latest",
    runtimeKind: "acp",
    clientId: "claude-code",
    availability: "ready",
  },
  {
    id: "acp:pi",
    name: "Pi",
    description: "npx --yes pi-acp@0.0.35",
    runtimeKind: "acp",
    clientId: "pi",
    availability: "needs_setup",
    statusHint: "pi-acp is not installed",
  },
];

function wrapInvoke(
  backend: Backend,
  overrides: Record<string, (req: Record<string, unknown>) => unknown>,
): Record<string, (args: Record<string, unknown>) => unknown> {
  const baseInvoke = backend.handlers["openbitfun.invoke"]!;
  return {
    ...backend.handlers,
    "openbitfun.invoke": args => {
      const action = String(args.action ?? "");
      const handler = overrides[action];
      if (handler) {
        const req = (args.request ?? args.raw ?? {}) as Record<string, unknown>;
        return { ok: true, value: handler(req), transport: "dev" };
      }
      return baseInvoke(args);
    },
  };
}

test("grouped AgentPicker selects an external ACP agent lazily and switches model capsule to ACP options", async () => {
  const optionsCalls: Array<Record<string, unknown>> = [];
  const modelSetCalls: Array<Record<string, unknown>> = [];
  const configSetCalls: Array<Record<string, unknown>> = [];
  let connected = false;
  let currentModelId = "claude-sonnet-4-5";
  let currentMode = "code";

  const makeOptions = () => ({
    agentDisconnected: !connected,
    needsInitialOptions: !connected,
    availableCommands: connected
      ? [{ name: "plan", description: "Create a Claude Code plan", inputHint: "[task]" }]
      : [],
    currentModelId: connected ? currentModelId : null,
    availableModels: connected
      ? [
          { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5 (ACP)" },
          { id: "claude-opus-4-1", name: "Claude Opus 4.1 (ACP)" },
        ]
      : [],
    modelConfigId: null,
    configOptions: connected
      ? [
          {
            id: "mode",
            name: "Execution mode",
            type: "select",
            currentValue: currentMode,
            options: [
              { value: "code", name: "Code" },
              { value: "plan", name: "Plan" },
            ],
          },
        ]
      : [],
  });

  const backend = createBackend({
    agentModes: ACP_MODES as never,
    sessions: [
      {
        sessionId: "sess-blank",
        sessionName: "New session",
        workspaceId: "workspace-1",
        agentType: "Standard",
        messageCount: 0,
        lastActiveAt: Date.now(),
      },
    ],
  });
  const handlers = wrapInvoke(backend, {
    get_acp_session_options: req => {
      optionsCalls.push(req);
      if (req.observeOnly === false) connected = true;
      return makeOptions();
    },
    set_acp_session_model: req => {
      modelSetCalls.push(req);
      currentModelId = String(req.modelId);
      return makeOptions();
    },
    set_acp_session_config_option: req => {
      configSetCalls.push(req);
      const val = req.value as { type?: string; value?: string };
      if (val?.value) currentMode = val.value;
      return makeOptions();
    },
  });

  const app = await open(APP, { ...DESKTOP, host: { handlers } });
  await openSession(app, "New session");
  await app.waitFor("label:agent-picker");
  await app.wait(250);

  // Open AgentPicker: top level shows only the main modes plus the External agents submenu trigger.
  await app.press("agent-picker");
  await app.waitFor("label:agent-option-Standard");
  expect(app.shows("label:agent-option-Standard")).toBe(true);
  expect(app.shows("label:agent-option-Ultimate")).toBe(true);
  expect(app.shows("label:agent-submenu-external")).toBe(true);
  expect(app.shows("label:agent-option-acp:claude-code")).toBe(false);
  expect(app.shows("label:agent-picker-manage-acp")).toBe(false);

  // Opening External agents reveals ready & needs_setup rows plus the manage footer in a secondary menu.
  await app.hover("label:agent-submenu-external");
  await app.waitFor("label:agent-option-acp:claude-code");
  expect(app.shows("label:agent-option-acp:pi")).toBe(true);
  expect(app.shows("label:agent-picker-manage-acp")).toBe(true);

  // Pick Claude Code lazily: binds mode via update_session_mode without spawning any ACP session.
  await app.press("label:agent-option-acp:claude-code");
  await app.waitFor("text:Managed by Claude Code");
  expect(backend.calls.some(call => call.action === "create_acp_flow_session")).toBe(false);
  expect(backend.calls.some(call => call.action === "start_acp_dialog_turn")).toBe(false);
  expect(optionsCalls.every(req => req.observeOnly === true)).toBe(true);

  // Open model capsule: renders ACP options popover instead of OpenBitFun native models.
  await app.press("bot-capsule-trigger");
  await app.waitFor("id:acp-options-popover");
  expect(app.shows("label:acp-options-connect")).toBe(true);

  // Explicit on-demand connect loads live ACP models & dynamic config options.
  await app.press("acp-options-connect");
  await app.waitFor("label:acp-model-option-claude-opus-4-1");
  expect(optionsCalls.some(req => req.observeOnly === false && req.clientId === "claude-code")).toBe(true);

  // Switch ACP model and dynamic config option.
  await app.press("acp-model-option-claude-opus-4-1");
  await app.wait(100);
  expect(modelSetCalls).toHaveLength(1);
  expect(modelSetCalls[0]?.modelId).toBe("claude-opus-4-1");

  await app.press("acp-config-mode-plan");
  await app.wait(100);
  expect(configSetCalls).toHaveLength(1);
  expect(configSetCalls[0]?.configId).toBe("mode");
});

test("historical ACP session shows sidebar badge, degraded resume banner, and ACP slash commands without spawning", async () => {
  const optionsCalls: Array<Record<string, unknown>> = [];
  const backend = createBackend({
    agentModes: ACP_MODES as never,
    sessions: [
      {
        sessionId: "acp_claude-code_hist",
        sessionName: "Fix list jitter",
        workspaceId: "workspace-1",
        agentType: "acp:claude-code",
        messageCount: 2,
        lastActiveAt: Date.now(),
        customMetadata: {
          provider: "acp",
          acpClientId: "claude-code",
          acpLastResumeError: "Original remote session expired",
        },
      },
    ],
  });
  const handlers = wrapInvoke(backend, {
    get_acp_session_options: req => {
      optionsCalls.push(req);
      return {
        agentDisconnected: true,
        availableCommands: [{ name: "plan", description: "Draft an execution plan" }],
        currentModelId: "claude-sonnet-4-5",
        availableModels: [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5 (ACP)" }],
        configOptions: [],
      };
    },
  });

  const app = await open(APP, { ...DESKTOP, host: { handlers } });
  await openSession(app, "Fix list jitter");
  await app.waitFor("id:acp-resume-degraded-banner");
  expect(app.shows("id:sidebar-session-acp_claude-code_hist >> text:Claude Code")).toBe(true);
  expect(app.shows("text:Previous external context could not be restored")).toBe(true);
  await app.waitUntil(() => optionsCalls.length > 0);
  expect(optionsCalls.every(req => req.observeOnly === true)).toBe(true);

  // Typing `/` in the ACP session surfaces ACP-advertised commands.
  await app.type("composer", "/pl");
  await app.waitFor("label:slash-acp-plan");
  expect(app.shows("text:External agent commands")).toBe(true);
});

test("clicking a needs_setup external ACP agent navigates to Settings -> ACP", async () => {
  const backend = createBackend({
    agentModes: ACP_MODES as never,
    sessions: [
      {
        sessionId: "sess-blank",
        sessionName: "New session",
        workspaceId: "workspace-1",
        agentType: "Standard",
        messageCount: 0,
        lastActiveAt: Date.now(),
      },
    ],
  });

  const app = await open(APP, { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "New session");
  await app.waitFor("label:agent-picker");
  await app.wait(250);

  await app.press("agent-picker");
  await app.waitFor("label:agent-submenu-external");
  await app.press("label:agent-submenu-external");
  await app.waitFor("label:agent-option-acp:pi");
  await app.press("label:agent-option-acp:pi");
  await app.waitFor("label:acp-reload");
});

test("followed external Codex history offers Continue with Codex (ACP) when acp:codex is ready", async () => {
  const forkRequests: Record<string, unknown>[] = [];
  const modes = [
    ...ACP_MODES,
    {
      id: "acp:codex",
      name: "Codex",
      description: "codex-acp",
      runtimeKind: "acp",
      clientId: "codex",
      availability: "ready",
    },
  ];
  const codexSource = {
    sessionId: "external-codex-1",
    sessionName: "Imported Codex task",
    workspaceId: "workspace-1",
    agentType: "Standard",
    messageCount: 1,
    lastActiveAt: Date.now(),
    customMetadata: {
      externalHistoryMode: "follow",
      importedFrom: "codex",
      sourceSessionId: "019a-codex-native",
    },
  };
  const acpBranch = {
    sessionId: "branch-acp-codex-1",
    sessionName: "Imported Codex task (ACP)",
    workspaceId: "workspace-1",
    agentType: "acp:codex",
    messageCount: 1,
    lastActiveAt: Date.now(),
    customMetadata: {
      sessionProvider: "acp",
      acpClientId: "codex",
      acpRemoteSessionId: "019a-codex-native",
      externalBranchOf: {
        sessionId: "external-codex-1",
        ecosystemId: "codex",
        sourceSessionId: "019a-codex-native",
      },
    },
  };
  let forked = false;
  const backend = createBackend({
    agentModes: modes as never,
    sessions: [codexSource],
  });
  const handlers = wrapInvoke(backend, {
    list_persisted_sessions_page: () => ({
      sessions: forked ? [acpBranch, codexSource] : [codexSource],
      totalTopLevelCount: forked ? 2 : 1,
      hasMore: false,
    }),
    get_session_transcript_view: req => {
      const sid = String(req.sessionId ?? req.session_id ?? "");
      const isBranch = sid === acpBranch.sessionId;
      return {
        sessionId: sid,
        mode: "full",
        hasEarlier: false,
        turns: [{
          turnId: "turn-1",
          turnIndex: 0,
          kind: "user_dialog",
          status: "done",
          settled: true,
          user: { id: "prior-user", text: "Inspect the repo", timestampMs: Date.now() - 1000 },
          items: [],
        }],
        externalHistory: isBranch
          ? { kind: "branch", ecosystemId: "codex", sourceSessionId: "external-codex-1" }
          : { kind: "source", ecosystemId: "codex", viewedTurnId: "turn-1", incomplete: false },
      };
    },
    fork_session: req => {
      forkRequests.push(req);
      forked = true;
      return {
        sessionId: acpBranch.sessionId,
        sessionName: acpBranch.sessionName,
        agentType: "acp:codex",
      };
    },
    get_acp_session_options: () => ({
      agentDisconnected: true,
      availableModels: [],
      configOptions: [],
      availableCommands: [],
    }),
  });

  const app = await open(APP, { ...DESKTOP, host: { handlers } });
  await openSession(app, "Imported Codex task");
  await app.waitFor("label:external-history-continue-acp");
  expect(app.shows("text:Continue with Codex (ACP)")).toBe(true);
  expect(app.shows("label:external-history-fork")).toBe(true);

  await app.press("external-history-continue-acp");
  await app.waitFor("text:Managed by Codex");
  expect(forkRequests).toHaveLength(1);
  expect(forkRequests[0]).toMatchObject({
    source_session_id: "external-codex-1",
    source_turn_id: "turn-1",
    workspace_id: "workspace-1",
    target_agent_type: "acp:codex",
  });
});

test("localizeHostError translates raw ACP resume provider-mismatch and active-writer JSON errors", () => {
  const rawProviderError = `Service error: ACP protocol error: Internal error: {\n  "details": "failed to load configuration: Cannot change this thread's model provider from \`openai\` to \`custom\` on resume.\\n\\nCheck /Users/user/.codex"\n}`;
  const rawBusyError = `Service error: ACP protocol error: Invalid request: This Codex session is in use by another Codex client: {"reason":"thread_active_writer"}`;
  const previous = currentLocale();
  try {
    currentLocale.set("zh-CN");
    const zhProvider = localizeHostError(rawProviderError);
    expect(zhProvider).toContain("无法通过 ACP 恢复该历史会话");
    expect(zhProvider).toContain("openai");
    expect(zhProvider).toContain("custom");
    expect(zhProvider).not.toContain("\"details\"");

    const zhBusy = localizeHostError(rawBusyError);
    expect(zhBusy).toContain("其他客户端");

    const zhEmpty = localizeHostError(
      "Service error: ACP client 'opencode' finished without a response (model: opencode/big-pickle). Check the selected model, account sign-in, or network proxy settings.",
    );
    expect(zhEmpty).toContain("未返回任何内容");
    expect(zhEmpty).toContain("opencode/big-pickle");

    currentLocale.set("en-US");
    const enProvider = localizeHostError(rawProviderError);
    expect(enProvider).toContain("Cannot resume via ACP");
    expect(enProvider).toContain("openai");
    expect(enProvider).toContain("custom");

    const enEmpty = localizeHostError(
      "Service error: ACP client 'opencode' finished without a response. Check the selected model, account sign-in, or network proxy settings.",
    );
    expect(enEmpty).toContain("finished without returning a response");
    expect(enEmpty).toContain("opencode");
  } finally {
    currentLocale.set(previous);
  }
});

test("compact agent picker drills down into external agents submenu and backs out cleanly", async () => {
  const backend = createBackend({
    agentModes: ACP_MODES as never,
    sessions: [
      {
        sessionId: "sess-compact",
        sessionName: "Compact session",
        workspaceId: "workspace-1",
        agentType: "Standard",
        messageCount: 0,
        lastActiveAt: Date.now(),
      },
    ],
  });

  const app = await open(APP, { width: 420, height: 840, platform: "macos" as const, host: { handlers: backend.handlers } });
  await app.waitFor("Compact session");
  await app.press("Compact session");
  await app.waitFor("composer-plus");

  await app.press("composer-plus");
  await app.waitFor("label:agent-picker");
  await app.press("agent-picker");
  await app.waitFor("label:agent-option-Standard");
  expect(app.shows("label:agent-submenu-external")).toBe(true);
  expect(app.shows("label:agent-option-acp:claude-code")).toBe(false);

  // Tapping External agents drills down inside the same popover.
  await app.press("label:agent-submenu-external");
  await app.waitFor("label:agent-submenu-back");
  expect(app.shows("label:agent-option-acp:claude-code")).toBe(true);
  expect(app.shows("label:agent-picker-manage-acp")).toBe(true);
  expect(app.shows("label:agent-option-Standard")).toBe(false);

  // Tapping back returns to the 4 main modes without closing the picker.
  await app.press("label:agent-submenu-back");
  await app.waitFor("label:agent-option-Standard");
  expect(app.shows("label:agent-option-acp:claude-code")).toBe(false);
});

function handoffHost(supported = true) {
  const seen: Record<string, unknown>[] = [];
  const submitted: Record<string, unknown>[] = [];
  const backend = createBackend({
    agentModes: [...ACP_MODES,
      { id: "acp:agy", name: "Antigravity CLI", runtimeKind: "acp", clientId: "agy", availability: "ready" },
      { id: "acp:codex", name: "Codex", runtimeKind: "acp", clientId: "codex", availability: "ready" },
    ] as never,
    sessions: [
      { sessionId: "acp-work", sessionName: "Build a menu", workspaceId: "workspace-1",
        agentType: "acp:claude-code", messageCount: 4, lastActiveAt: Date.now() },
      { sessionId: "other", sessionName: "Another task", workspaceId: "workspace-1",
        agentType: "acp:claude-code", messageCount: 2, lastActiveAt: Date.now() - 100 },
    ],
  });
  const handlers = wrapInvoke(backend, {
    get_acp_session_options: req => {
      seen.push(req);
      return {
        ...(supported ? { supportsAgentHandoff: true } : {}),
        availableCommands: [{ name: req.clientId === "codex" ? "compact" : "plan", description: "Agent command" }],
        currentModelId: "model",
        availableModels: [{ id: "model", name: "Model for " + req.clientId }],
        configOptions: [],
        ...(req.handoffFromClientId ? { handoffRevision: "v1", handoffExcerpts: [
          { turnId: "t1", question: "Design the menu", answer: "Place it on the left", clientId: "claude-code" },
          { turnId: "t2", question: "Check the layout", answer: "Fits on mobile", clientId: "agy" },
        ] } : {}),
      };
    },
    submit_user_message: req => {
      submitted.push(req);
      return { outcome: "started", turnId: req.turnId };
    },
  });
  return { backend, handlers, seen, submitted };
}

async function pickRecipient(app: Awaited<ReturnType<typeof open>>, clientId: string) {
  await app.press("agent-picker");
  await app.waitFor("text:Next message");
  expect(app.shows("label:agent-submenu-external")).toBe(false);
  await app.press("label:agent-option-acp:" + clientId);
  await app.waitFor("text:Share 2 turns");
}

test("running ACP keeps Stop beside Steer and submits to the same conversation", async () => {
  const { backend, handlers, submitted } = handoffHost();
  const invoke = handlers["openbitfun.invoke"]!;
  handlers["openbitfun.invoke"] = args => {
    if (args.action === "submit_user_message") {
      submitted.push(args.request as Record<string, unknown>);
      return { ok: true, value: { outcome: "steered", turnId: "live", steeringId: "followup" }, transport: "dev" };
    }
    return invoke(args);
  };
  const app = await open(APP, { ...DESKTOP, host: { handlers } });
  await openSession(app, "Build a menu");
  await app.waitFor("Model for claude-code");
  backend.setRunningTurn("acp-work", "live");
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "acp-work", turnId: "live", agentType: "acp:claude-code", userInput: "check" },
  });
  await app.waitFor("label:Stop");
  await app.type("composer", "Check the docs too");
  await app.waitFor("id:acp-steer");
  expect(app.shows("label:Stop")).toBe(true);
  await app.press("id:acp-steer");
  await app.waitUntil(() => submitted.length === 1);
  expect(submitted[0]).toMatchObject({
    sessionId: "acp-work", agentType: "acp:claude-code", sendDuringTurn: "immediate", text: "Check the docs too",
  });
  await app.type("composer", "unsent text");
  await app.press("label:Stop");
  await app.waitUntil(() => backend.actions().includes("stop_dialog_turn"));
  expect(backend.calls.find(call => call.action === "stop_dialog_turn")?.request)
    .toMatchObject({ sessionId: "acp-work", dialogTurnId: "live" });
  expect(app.value("composer")).toBe("unsent text");
});

test("choose another ACP inline, preview selected text and submit only IDs without rebinding the session", async () => {
  const { handlers, backend, seen, submitted } = handoffHost();
  const app = await open(APP, { ...DESKTOP, host: { handlers } });
  await openSession(app, "Build a menu");
  await app.waitFor("Model for claude-code");
  await app.type("composer", "Implement this");
  await pickRecipient(app, "codex");
  await app.waitFor("Model for codex");
  expect(app.shows("text:Claude Code → Codex")).toBe(true);
  expect(app.value("composer")).toBe("Implement this");
  expect(seen.some(req => req.clientId === "codex" && req.handoffFromClientId === "claude-code")).toBe(true);
  expect(submitted).toHaveLength(0);
  await app.press("id:acp-handoff-context");
  await app.waitFor("text:Fits on mobile");
  await app.press("id:acp-handoff-turn-t1");
  await app.waitFor("text:Share 1 turn");
  await app.submit("composer");
  await app.waitUntil(() => submitted.length === 1);
  expect(submitted[0]?.sessionId).toBe("acp-work");
  expect(submitted[0]?.agentType).toBe("acp:codex");
  expect(submitted[0]?.text).toBe("Implement this");
  expect(submitted[0]?.displayText).toBe("Implement this");
  expect(submitted[0]?.userMessageMetadata).toEqual({
    acpHandoff: { fromClientId: "claude-code", toClientId: "codex", turnIds: ["t2"], revision: "v1" },
  });
  expect(seen.every(req => req.observeOnly === true)).toBe(true);
  expect(backend.calls.some(call => call.action === "update_session_mode")).toBe(false);
  await app.waitUntil(() => !app.shows("id:acp-handoff-preview"));
  expect(app.shows("Model for codex")).toBe(true);
});

test("the proposed ACP stays with a session draft and undo restores the previous model and text", async () => {
  const { handlers, submitted } = handoffHost();
  const app = await open(APP, { ...DESKTOP, host: { handlers } });
  await openSession(app, "Build a menu");
  await app.waitFor("Model for claude-code");
  await app.type("composer", "Validate the design");
  await pickRecipient(app, "agy");
  await app.press("id:acp-handoff-context");
  await app.press("id:acp-handoff-all");
  await app.waitFor("text:No new context");
  await openSession(app, "Another task");
  await app.waitUntil(() => !app.shows("id:acp-handoff-preview"));
  await openSession(app, "Build a menu");
  await app.waitFor("text:No new context");
  await app.press("id:acp-handoff-undo");
  await app.waitFor("Model for claude-code");
  expect(app.value("composer")).toBe("Validate the design");
  expect(submitted).toHaveLength(0);
});

test("compact ACP picker sends a recipient slash command unchanged without history or native dispatch", async () => {
  const { handlers, backend, submitted } = handoffHost();
  const app = await open(APP, { width: 390, height: 844, platform: "ios", host: { handlers } });
  await openSession(app, "Build a menu");
  await app.waitFor("label:agent-picker");
  await pickRecipient(app, "codex");
  await app.type("composer", "/compact");
  await app.waitFor("text:Command only");
  await app.submit("composer");
  await app.waitUntil(() => submitted.length === 1);
  expect(submitted[0]?.text).toBe("/compact");
  expect(submitted[0]?.userMessageMetadata).toEqual({
    acpHandoff: { fromClientId: "claude-code", toClientId: "codex", turnIds: [] },
  });
  expect(backend.calls.some(call => call.action === "execute_session_command")).toBe(false);
});

test("an older host keeps the active ACP and explains why handoff is unavailable", async () => {
  const { handlers, submitted } = handoffHost(false);
  const app = await open(APP, { ...DESKTOP, host: { handlers } });
  await openSession(app, "Build a menu");
  await app.waitFor("Model for claude-code");
  await app.press("agent-picker");
  await app.waitFor("text:Update the host to switch agents in this conversation.");
  expect(app.shows("id:acp-handoff-preview")).toBe(false);
  expect(submitted).toHaveLength(0);
});

test("a rejected handoff keeps the draft, recipient and selected context until the user retries", async () => {
  const { handlers, submitted } = handoffHost();
  const invoke = handlers["openbitfun.invoke"]!;
  let rejected = false;
  handlers["openbitfun.invoke"] = args => {
    if (args.action === "submit_user_message" && !rejected) {
      rejected = true;
      return { ok: false, error: "The ACP conversation changed. Review the handoff again before sending." };
    }
    return invoke(args);
  };
  const app = await open(APP, { ...DESKTOP, host: { handlers } });
  await openSession(app, "Build a menu");
  await app.waitFor("Model for claude-code");
  await pickRecipient(app, "agy");
  await app.press("id:acp-handoff-context");
  await app.press("id:acp-handoff-turn-t2");
  await app.type("composer", "Plan the work");
  await app.submit("composer");
  await app.waitUntil(() => rejected && app.value("composer") === "Plan the work");
  expect(app.shows("text:Share 1 turn")).toBe(true);
  await app.press("id:acp-handoff-undo");
  await app.waitFor("Model for claude-code");
  await app.submit("composer");
  await app.waitUntil(() => submitted.length === 1);
  expect(submitted[0]?.agentType).toBe("acp:claude-code");
  expect(submitted[0]?.userMessageMetadata).toBeUndefined();
});

test("handoff in the right split pane leaves the left composer intact", async () => {
  const { handlers, submitted } = handoffHost();
  const app = await open(APP, { ...DESKTOP, width: 1500, host: { handlers } });
  await openSession(app, "Build a menu");
  await app.waitFor("Model for claude-code");
  await app.type("composer", "Stay here");
  await app.press("id:session-split-toggle");
  await app.waitFor("label:secondary-agent-picker");
  await app.press("secondary-agent-picker");
  await app.waitFor("text:Next message");
  await app.press("label:agent-option-acp:agy");
  await app.waitFor("text:Share 2 turns");
  await app.type("secondary-composer", "Plan it");
  await app.submit("secondary-composer");
  await app.waitUntil(() => submitted.length === 1);
  expect(submitted[0]?.sessionId).toBe("other");
  expect(submitted[0]?.agentType).toBe("acp:agy");
  expect(app.value("composer")).toBe("Stay here");
  expect(app.shows("label:agent-picker >> text:Claude Code")).toBe(true);
});

test("an OBP controller previews and submits to the session owner, including on SSH workspaces", async () => {
  const { backend, handlers, submitted } = handoffHost();
  Object.assign(backend.handlers, handlers);
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "entry" },
    navigator: { revision: 1, full: true, removedDeviceIds: [], devices: [
      fleetDeviceRow("entry", "Controller", [], { isClientDevice: true }),
      fleetDeviceRow("owner", "Developer host", [{
        workspaceId: "workspace-1", name: "Project", rootPath: "/home/dev/project", kind: "ssh",
        sessions: [{ ...fleetSessionRow("owner", "workspace-1", "acp-work", "Build a menu"), agentType: "acp:claude-code" }],
      }]),
    ] },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, platform: "web", host: { handlers: host.handlers } });
  await app.press("id:sidebar-session-acp-work");
  await app.waitFor("Model for claude-code");
  await pickRecipient(app, "codex");
  await app.type("composer", "Implement it");
  await app.submit("composer");
  await app.waitUntil(() => submitted.length === 1);
  expect(submitted[0]?.workspaceId).toBe("workspace-1");
  const requests = host.fleetCalls.filter(call =>
    call.command === "get_acp_session_options" || call.command === "submit_user_message");
  expect(requests.some(call => call.command === "submit_user_message")).toBe(true);
  expect(requests.every(call => call.target === "owner")).toBe(true);
  expect(host.pageHostCalls).toHaveLength(0);
});

test("a host downgrade after preview blocks recipient model writes and submission", async () => {
  const { handlers, submitted } = handoffHost();
  const invoke = handlers["openbitfun.invoke"]!;
  let downgraded = false;
  let writes = 0;
  handlers["openbitfun.invoke"] = args => {
    if (downgraded && args.action === "get_acp_session_options") {
      return { ok: true, value: { availableModels: [], configOptions: [] } };
    }
    if (args.action === "set_acp_session_model") writes++;
    return invoke(args);
  };
  const app = await open(APP, { ...DESKTOP, host: { handlers } });
  await openSession(app, "Build a menu");
  await app.waitFor("Model for claude-code");
  await pickRecipient(app, "codex");
  downgraded = true;
  await app.press("bot-capsule-trigger");
  await app.waitFor("label:acp-model-option-model");
  await app.press("acp-model-option-model");
  await app.waitFor("text:Update the host to switch agents in this conversation.");
  expect(writes).toBe(0);
  await app.keyboard.press("escape");
  await app.type("composer", "Do the work");
  await app.submit("composer");
  await app.waitUntil(() => app.value("composer") === "Do the work" && app.shows("id:acp-handoff-preview"));
  expect(submitted).toHaveLength(0);
});

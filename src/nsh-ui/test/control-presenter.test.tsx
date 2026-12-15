// The OpenBitFunControl presentation surface: the host resolves where an Agent
// request leads (`destination`), this UI opens that screen and reports back.
import { expect, open, test } from "nsh/test";
import { backendConnection, installBackendConnection } from "../src/bridge";
import { installControlPresenter, resolveControlDestination } from "../src/controlPresenter";
import { showAllSessions, createBackend, fleetObpHost, fleetDeviceRow } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };

async function request(app: Awaited<ReturnType<typeof open>>, payload: Record<string, unknown>): Promise<void> {
  await app.host.send("openbitfun.event", { event: "agentic://openbitfun-control-request", payload });
}

test("a replacement presenter keeps the backend attached until the new mount detaches", async () => {
  const original = backendConnection();
  const commands: string[] = [];
  installBackendConnection({
    ...original,
    invoke: async command => { commands.push(command); },
    subscribe: () => () => undefined,
    ready: async () => ({ version: null, platform: null, dataDir: null }),
  });
  const noop = () => undefined;
  const actions = { openSettingsPage: noop, openFolder: noop, newWorkspace: noop, newSession: noop };
  const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));
  let detach = installControlPresenter(actions);
  try {
    await settle();
    const ready = "mark_openbitfun_control_surface_ready";
    const unready = "mark_openbitfun_control_surface_unready";
    expect(commands).toEqual([ready]);

    detach();
    detach = installControlPresenter(actions);
    await settle();
    expect(commands).toEqual([ready]);

    detach();
    await settle();
    expect(commands).toEqual([ready, unready]);
  } finally {
    detach();
    await settle();
    installBackendConnection(original);
  }
});

test("an Agent request opens the screen the host resolved and reports it", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await showAllSessions(app, "NSH skeleton");
  // The window declares itself the presentation surface without claiming creation support.
  expect(backend.calls.find(call => call.action === "mark_openbitfun_control_surface_ready")?.request).toEqual({});

  await request(app, {
    requestId: "r-1",
    action: "open",
    capabilityId: "setting.tools.mcp",
    destination: { kind: "settings", pageId: "tools.mcp" },
  });
  await app.waitFor("MCP servers");
  expect(backend.controlReports?.[0]).toMatchObject({
    requestId: "r-1",
    success: true,
    result: { opened: true, surface: "desktop", target: "settings:mcp" },
  });

  await request(app, {
    requestId: "r-2",
    action: "open",
    capabilityId: "feature.git",
    destination: { kind: "scene", sceneId: "git" },
  });
  await app.waitUntil(() => (backend.controlReports?.length ?? 0) >= 2);
  expect(backend.controlReports?.[1]).toMatchObject({ requestId: "r-2", success: true, result: { target: "scene:git" } });

  await request(app, {
    requestId: "r-3",
    action: "execute",
    capabilityId: "feature.skills",
    operationId: "open",
    destination: { kind: "action", actionId: "surface.skills.open" },
  });
  await app.waitUntil(() => (backend.controlReports?.length ?? 0) >= 3);
  expect(backend.controlReports?.[2]).toMatchObject({ requestId: "r-3", success: true, result: { executed: true } });
});

test("both todos destinations open the same schedules as the pinned entry", async () => {
  expect(resolveControlDestination({ kind: "scene", sceneId: "todos" })).toEqual({
    kind: "scene", scene: "task-board",
  });
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.waitFor("nav-task-board");
  await request(app, {
    requestId: "schedule", action: "open", capabilityId: "feature.tasks-automation",
    destination: { kind: "action", actionId: "surface.todos.open" },
  });
  await app.waitFor("routines-toolbar");
  expect(app.accessibility("nav-task-board")?.selected).toBe(true);
  expect(backend.controlReports?.[0]).toMatchObject({ success: true, result: { target: "scene:task-board" } });
});

test("a destination this UI has no screen for fails loudly instead of pretending", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await showAllSessions(app, "NSH skeleton");
  await request(app, {
    requestId: "r-pet",
    action: "open",
    capabilityId: "setting.application.pet",
    destination: { kind: "settings", pageId: "application.pet" },
  });
  await app.waitUntil(() => (backend.controlReports?.length ?? 0) >= 1);
  expect(backend.controlReports?.[0]).toMatchObject({ requestId: "r-pet", success: false });
  expect(String(backend.controlReports?.[0]?.error)).toContain("settings page application.pet");

  // An older host sends no destination: the surface says the host needs an update.
  await request(app, { requestId: "r-old", action: "open", capabilityId: "setting.tools.mcp" });
  await app.waitUntil(() => (backend.controlReports?.length ?? 0) >= 2);
  expect(backend.controlReports?.[1]).toMatchObject({ requestId: "r-old", success: false });
  expect(String(backend.controlReports?.[1]?.error)).toContain("update the OpenBitFun host");
});

test("a persisted language change from the executor is applied and acknowledged", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await showAllSessions(app, "NSH skeleton");
  await app.host.send("openbitfun.event", {
    event: "agentic://openbitfun-control-effect",
    payload: { requestId: "e-1", phase: "commit", changedPaths: ["app.language"], value: "zh-CN" },
  });
  // The shell repaints in the new language (the sidebar's Library row).
  await app.waitFor("资源库");
  expect(backend.controlReports?.[0]).toMatchObject({ requestId: "e-1", success: true, result: { status: "applied" } });
});

test("a persisted appearance change to system is applied and acknowledged without rolling back", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, colorScheme: "dark", host: { handlers: backend.handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-appearance");

  await app.host.send("openbitfun.event", {
    event: "agentic://openbitfun-control-effect",
    payload: { requestId: "e-light", phase: "commit", changedPaths: ["appearance.selection"], value: "openbitfun-light" },
  });
  await app.waitFor("Showing the light scheme");
  await app.waitFor("appearance-swatch-openbitfun-light");
  expect(backend.controlReports?.[0]).toMatchObject({ requestId: "e-light", success: true, result: { status: "applied" } });

  await app.host.send("openbitfun.event", {
    event: "agentic://openbitfun-control-effect",
    payload: { requestId: "e-system", phase: "commit", changedPaths: ["appearance.selection"], value: "system" },
  });
  await app.waitFor("Showing the dark scheme");
  expect(app.shows("appearance-swatch-openbitfun-light")).toBe(false);
  expect(backend.controlReports?.[1]).toMatchObject({ requestId: "e-system", success: true, result: { status: "applied" } });
});

test("the storage destination opens settings without scanning a non-native controller", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await showAllSessions(app, "NSH skeleton");
  await request(app, { requestId: "storage", action: "open", destination: { kind: "settings", pageId: "data.storage" } });
  await app.waitFor("Open Storage in the desktop app to manage snapshots on this device.");
  expect(backend.controlReports?.[0]).toMatchObject({ success: true, result: { target: "settings:storage" } });
  expect(backend.actions()).not.toContain("inspect_snapshot_storage");
});

test("an applied default-model operation refreshes the composer and settings without a second write", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await showAllSessions(app, "NSH skeleton");
  const start = backend.calls.length;
  await app.host.send("openbitfun.event", {
    event: "agentic://openbitfun-control-applied",
    payload: { capabilityId: "setting.ai.models", operationId: "set-default-models" },
  });
  await app.waitUntil(() => {
    const calls = backend.calls.slice(start);
    return calls.some(call => call.action === "get_ai_model_catalog")
      && calls.some(call => call.action === "get_config" && (call.request as { path?: string } | null)?.path === "ai.default_models");
  });
  const actions = backend.calls.slice(start).map(call => call.action);
  expect(actions).not.toContain("set_config");
  expect(actions).not.toContain("report_openbitfun_control_result");
});

test("a fleet controller refreshes the settings of the selected device only", async () => {
  const backend = createBackend();
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: {
      revision: 1, full: true, removedDeviceIds: [], totals: { running: 0, waiting: 0, unread: 0 },
      devices: [fleetDeviceRow("dev-a", "MacBook", [], { isClientDevice: true }), fleetDeviceRow("dev-b", "Linux", [])],
    },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await app.waitUntil(() => host.calls.some(call => call.command === "fleet_navigator"));
  const start = backend.calls.length;
  const event = (origin: string, seq: number, capabilityId: string, optionId: string) => JSON.stringify({
    jsonrpc: "2.0", method: "event", params: { seq, origin, event: "agentic://openbitfun-control-applied", payload: { capabilityId, optionId } },
  });
  await app.host.send("openbitfun.obpFrames", [
    event("dev-b", 71, "setting.application.terminal", "terminal-font-size"),
    event("dev-a", 72, "setting.application.input", "send-during-turn"),
  ]);
  const paths = () => backend.calls.slice(start).filter(call => call.action === "get_config")
    .map(call => (call.request as { path: string }).path);
  await app.waitUntil(() => paths().includes("app.flow_chat.send_during_turn"));
  expect(paths()).not.toContain("terminal");
});

test("an applied entry language change repaints a connected surface without acknowledging the transaction", async () => {
  const backend = createBackend();
  let language = "en-US";
  const invoke = backend.handlers["openbitfun.invoke"];
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: {
    ...backend.handlers,
    "openbitfun.invoke": (data: unknown) => (data as { action?: string }).action === "i18n_get_current_language"
      ? { ok: true, value: language, transport: "dev" } : invoke(data),
  } } });
  await showAllSessions(app, "NSH skeleton");
  language = "zh-CN";
  await app.host.send("openbitfun.event", {
    event: "agentic://openbitfun-control-applied",
    payload: { capabilityId: "setting.application.appearance", optionId: "language" },
  });
  await app.waitFor("资源库");
  expect(backend.controlReports?.length ?? 0).toBe(0);
  expect(backend.settingsWrites.length).toBe(0);
});

test("the Insights action goes straight to analysis inside Activity and usage", () => {
  expect(resolveControlDestination({ kind: "action", actionId: "surface.insights.open" }, true))
    .toEqual({ kind: "settings", page: "usage", anchor: "insights" });
});

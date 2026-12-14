// Wave 22 P5: Settings › Shortcuts remapping, the device's desktop-control
// permissions and the settings export/import, each over its backend command.
import { expect, open, test } from "nsh/test";
import { createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };
const HARNESS = "./fixtures/settingsApp.tsx";

function fleetNavigator() {
  return {
    revision: 2,
    full: true,
    devices: [
      fleetDeviceRow("dev-a", "MacBook", [
        {
          workspaceId: "workspace-1",
          name: "OpenBitFun",
          rootPath: "/repo",
          isHostCurrent: true,
          sessions: [fleetSessionRow("dev-a", "workspace-1", "session-1", "NSH skeleton")],
        },
      ]),
      fleetDeviceRow(
        "dev-b",
        "linux-box",
        [{ workspaceId: "workspace-2", name: "infra", rootPath: "/srv/infra", isHostCurrent: true, sessions: [] }],
        { hostKind: "cli" },
      ),
    ],
    removedDeviceIds: [],
    totals: { running: 0, waiting: 0, unread: 0 },
  };
}

const MAC_PERMISSIONS = {
  computerUseEnabled: true,
  accessibilityGranted: false,
  screenCaptureGranted: true,
  platformNote: "",
  permissions: {
    platform: "macos",
    process_id: 42,
    executable: "/Applications/OpenBitFun.app",
    prompts_requested: false,
    permissions: [
      {
        kind: "accessibility",
        state: "required",
        requestable: true,
        settings_url: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
        detail: "Needed to click and type for you.",
      },
      { kind: "screen_recording", state: "granted", requestable: false, settings_url: null, detail: "Screenshots." },
      { kind: "input_posting", state: "session_required", requestable: true, settings_url: null },
      { kind: "input_monitoring", state: "required", requestable: false, settings_url: "test:settings" },
    ],
  },
};

/** The settings harness over a fleet entry; the CLI device refuses desktop control as a CLI host does. */
async function openFleetSettings(backend = createBackend()) {
  const base = backend.handlers["openbitfun.invoke"];
  const sent: Array<{ action: string; target: string | null; request: unknown }> = [];
  let accessibilityGranted = false;
  let imported: unknown = null;
  // eslint-disable-next-line prefer-const
  let host: ReturnType<typeof fleetObpHost>;
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const { action, request } = data as { action?: string; request?: unknown };
    const target = host?.fleetCalls.at(-1)?.target ?? null;
    switch (action) {
      case "computer_use_get_status":
      case "computer_use_request_permission":
      case "computer_use_open_system_settings":
        sent.push({ action, target, request });
        if (target === "dev-b") {
          return { ok: false, error: `${action} is not available on this host: no browser or OS automation` };
        }
        if (action === "computer_use_request_permission" && (request as { kind: string }).kind === "accessibility") {
          accessibilityGranted = true;
        }
        if (action !== "computer_use_get_status") return { ok: true, value: null };
        return { ok: true, value: { ...MAC_PERMISSIONS, accessibilityGranted, permissions: {
          ...MAC_PERMISSIONS.permissions,
          permissions: MAC_PERMISSIONS.permissions.permissions.map(row => row.kind === "accessibility" && accessibilityGranted
            ? { ...row, state: "granted", requestable: false } : row),
        } } };
      case "export_config":
        sent.push({ action, target, request });
        return {
          ok: true,
          value: { product_id: "openbitfun", format_version: 1, config: { app: {} }, export_timestamp: "2026-11-21T00:00:00Z", version: "2.0.0" },
        };
      case "import_config":
        sent.push({ action, target, request });
        imported = (request as { configData?: unknown })?.configData;
        return { ok: true, value: { success: true, errors: [], warnings: [] } };
      default:
        return base(data);
    }
  };
  host = fleetObpHost(backend, { fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" }, navigator: fleetNavigator() });
  const app = await open(HARNESS, { ...DESKTOP, host: { handlers: host.handlers } });
  return { app, sent, backend, host, imported: () => imported };
}

test("memory keeps three sections and reveals processing fields only when expanded or searched", async () => {
  const { app } = await openFleetSettings();
  await app.waitFor("nav-settings-page-session-memory");
  await app.press("nav-settings-page-session-memory");
  await app.waitFor("id:memory-advanced-toggle");
  expect(app.texts()).toContain("Memory");
  expect(app.texts()).toContain("Memory models");
  expect(app.texts()).toContain("Advanced memory settings");
  expect(app.texts()).toContain("Clear external tool output");
  expect(app.shows("memory-enabled")).toBe(true);
  expect(app.shows("memory-manage")).toBe(true);
  expect(app.shows("memory-extract-model")).toBe(true);
  expect(app.shows("memory-consolidation-model")).toBe(true);
  expect(app.shows("memory-idle-hours")).toBe(false);
  expect(app.shows("memory-consolidation-batch")).toBe(false);
  expect(app.shows("memory-max-unused-days")).toBe(false);

  await app.press("id:memory-advanced-toggle");
  await app.waitFor("memory-idle-hours");
  const firstAdvanced = app.layout("memory-idle-hours")!;
  expect(firstAdvanced.y + firstAdvanced.height).toBeLessThanOrEqual(DESKTOP.height);
  expect(app.shows("memory-consolidation-batch")).toBe(true);
  expect(app.shows("memory-max-unused-days")).toBe(true);
  await app.press("id:memory-advanced-toggle");
  expect(app.shows("memory-idle-hours")).toBe(false);

  await app.type("settings-search", "Days before unused memories expire");
  await app.waitFor("settings-search-hit-field-memory-max-unused-days");
  await app.press("settings-search-hit-field-memory-max-unused-days");
  await app.waitFor("memory-max-unused-days");
  expect(app.value("memory-max-unused-days")).toBe("30");

  await app.press("memory-manage");
  await app.waitFor("memory-open-folder");
});

for (const [generate, use] of [[true, false], [false, true]] as const) {
  test(`memory toggle reads legacy flags ${generate}/${use} and changes both without overwriting other settings`, async () => {
    const memories = {
      generate_memories: generate,
      use_memories: use,
      generate_for_btw_sessions: true,
      extract_model: "model-1",
      max_unused_days: 30,
    };
    const backend = createBackend({ configs: { memories } });
    const { app } = await openFleetSettings(backend);
    await app.press("nav-settings-page-session-memory");
    await app.waitFor("memory-enabled");
    expect(app.accessibility("memory-enabled")?.checked).toBe("false");
    expect(app.shows("generate-memories")).toBe(false);
    expect(app.shows("use-memories")).toBe(false);
    expect(app.shows("memory-btw-sessions")).toBe(false);
    expect(backend.settingsWrites).toHaveLength(0);

    // A sibling changed after this page loaded must survive the combined write.
    backend.handlers["openbitfun.invoke"]({ action: "set_config", request: { path: "memories.max_unused_days", value: 90 } });
    for (const enabled of [true, false]) {
      await app.press("memory-enabled");
      expect(app.accessibility("memory-enabled")?.checked).toBe(String(enabled));
      expect(backend.settingsWrites.at(-1)).toEqual({
        path: "memories",
        value: { ...memories, generate_memories: enabled, use_memories: enabled, max_unused_days: 90 },
      });
    }
    const mutations = backend.calls.filter(call => call.action === "product_control_invoke" &&
      (call.request as { capabilityId?: string })?.capabilityId === "setting.ai.memory");
    expect(mutations.map(call => call.request)).toEqual([true, false].map(value => ({
      action: "configure", capabilityId: "setting.ai.memory", optionId: "enabled", value,
    })));
  });
}

test("memory toggle keeps the stored state and reports a refused combined write", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const call = data as { action: string; request?: { capabilityId?: string } };
    if (call.action === "product_control_invoke" && call.request?.capabilityId === "setting.ai.memory") {
      return { ok: false, error: "Failed to save memory settings" };
    }
    return invoke(data);
  };
  const { app } = await openFleetSettings(backend);
  await app.press("nav-settings-page-session-memory");
  await app.waitFor("memory-enabled");
  await app.press("memory-enabled");
  await app.waitFor("Failed to save memory settings");
  expect(app.accessibility("memory-enabled")?.checked).toBe("true");
  expect(backend.settingsWrites).toHaveLength(0);
});

test("memory toggle sends one combined intent to the selected fleet device", async () => {
  const { app, host } = await openFleetSettings();
  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-dev-b");
  await app.press("nav-settings-page-session-memory");
  await app.waitFor("memory-enabled");
  await app.press("memory-enabled");
  expect(host.fleetCalls.filter(call => call.command === "product_control_invoke" &&
    (call.args.request as { capabilityId?: string })?.capabilityId === "setting.ai.memory")).toEqual([{
      target: "dev-b",
      command: "product_control_invoke",
      args: { request: { action: "configure", capabilityId: "setting.ai.memory", optionId: "enabled", value: false } },
    }]);
});

test("desktop control identifies the Windows peer and explains a locked desktop on a Mac client", async () => {
  const backend = createBackend();
  const base = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    if ((data as { action: string }).action === "computer_use_get_status") {
      return { ok: true, value: { computerUseEnabled: true, permissions: { platform: "windows", permissions: [
        { kind: "accessibility", state: "not_required", requestable: false, detail: "Windows has no consent prompt. UIPI" },
        { kind: "screen_recording", state: "unavailable", requestable: false, detail: "Windows interactive desktop is locked or unavailable." },
      ] } } };
    }
    return base(data);
  };
  const nav = fleetNavigator();
  nav.devices[1] = fleetDeviceRow("dev-b", "Office", []);
  const host = fleetObpHost(backend, { fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" }, navigator: nav });
  const app = await open(HARNESS, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.press("nav-settings-page-desktop-control");
  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-dev-b");
  await app.waitFor("Device · Office · Windows");
  await app.waitFor("No separate grant needed");
  await app.waitFor("Windows has no accessible desktop. Unlock the device or reconnect to Remote Desktop, then refresh.");
  expect(app.shows("computer-use-request-accessibility")).toBe(false);
  expect(app.texts().join(" ")).not.toContain("UIPI");
  expect(host.fleetCalls.some(call => call.command === "computer_use_get_status" && call.target === "dev-b")).toBe(true);
});

test("desktop control lists the device's own permissions and asks for one there; a CLI device says it can't", async () => {
  const { app, sent } = await openFleetSettings();
  await app.waitFor("nav-settings-page-desktop-control");
  await app.press("nav-settings-page-desktop-control");
  await app.waitFor("text:Desktop control");
  await app.waitFor("computer-use-accessibility");
  const pending = "Permission required";
  await app.waitFor(`id:computer-use-accessibility >> text:${pending}`);
  await app.waitFor("id:computer-use-request-accessibility >> text:Request access");
  expect(app.texts().filter(text => text === pending)).toHaveLength(2);
  expect(app.shows("id:computer-use-input_posting >> text:Session permission required")).toBe(true);
  expect(app.shows("id:computer-use-request-input_monitoring")).toBe(false);
  expect(app.shows("id:computer-use-input_monitoring >> text:Permission required")).toBe(true);
  expect(app.shows("id:computer-use-open-input_monitoring")).toBe(true);
  expect(app.texts()).toContain("Allowed");
  // A granted permission offers nothing to do.
  expect(app.shows("computer-use-request-screen_recording")).toBe(false);

  await app.press("computer-use-open-accessibility");
  await app.waitUntil(() => sent.some(call => call.action === "computer_use_open_system_settings"));
  expect(sent.find(call => call.action === "computer_use_open_system_settings")?.request).toEqual({ pane: "accessibility" });

  await app.press("computer-use-request-accessibility");
  await app.waitUntil(() => sent.some(call => call.action === "computer_use_request_permission"));
  expect(sent.find(call => call.action === "computer_use_request_permission")).toMatchObject({
    target: "dev-a",
    request: { kind: "accessibility" },
  });
  await app.waitFor("id:computer-use-accessibility >> text:Allowed");
  expect(app.shows("id:computer-use-request-accessibility")).toBe(false);

  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-dev-b");
  await app.waitFor("Not available on linux-box");
  expect(app.shows("computer-use-accessibility")).toBe(false);
  expect(app.enabled("computer-use")).toBe(false);
});

test("Parallel and Octen keys follow the selected fleet device and provider", async () => {
  const { app, host } = await openFleetSettings();
  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-dev-b");
  await app.press("nav-settings-page-web-search");
  for (const provider of ["parallel", "octen"]) {
    await app.press("search-provider-select");
    await app.press(`search-provider-${provider}`);
    await app.type("search-secret", `key-${provider}`);
    await app.press("search-save-key");
    expect(host.fleetCalls).toContainEqual({
      target: "dev-b", command: "save_web_search_credential",
      args: { request: { provider, secret: `key-${provider}` } },
    });
    await app.press("search-clear-key");
    expect(host.fleetCalls).toContainEqual({
      target: "dev-b", command: "clear_web_search_credential", args: { request: { provider } },
    });
  }
});

test("custom HTTP search shows and copies the full protocol while configuring a fleet device", async () => {
  const { app, host } = await openFleetSettings();
  await app.press("nav-settings-page-web-search");
  expect(app.shows("search-copy-protocol")).toBe(false);
  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-dev-b");
  await app.press("search-provider-select");
  await app.press("search-provider-openbitfun_search_http");
  await app.waitFor("search-copy-protocol");
  expect(app.texts()).toContain("OpenBitFun Search HTTP Protocol v1");
  expect(app.texts()).toContain("Success response");
  expect(app.texts()).toContain("Error response");
  expect(host.fleetCalls.some(call => call.target === "dev-b" && call.command === "set_web_search_provider")).toBe(true);
  await app.press("search-copy-protocol");
  await app.waitUntil(() => (app.clipboard() ?? "").includes("retryAfterSeconds"));
  const protocol = app.clipboard() ?? "";
  for (const content of [
    "OpenBitFun Search HTTP Protocol v1", "POST <configured endpoint>",
    "Content-Type: application/json", "application/vnd.openbitfun.web-search.v1+json",
    '"maxResults": 10', '"results": [', '"publishedAt":', '"author":',
    '"error": {', '"retryAfterSeconds": 30', "authentication_failed", "invalid_response",
    "1 to 20", "2xx", "60 seconds", "1 MiB", "redirects", "deduplicates",
  ]) expect(protocol).toContain(content);

  // The same protocol remains available on a narrow controller, including its copy action.
  await app.setViewport(375, 812);
  await app.scroll("settings-page-scroll", 10000);
  await app.scroll("settings-page-scroll", -10000);
  await app.press("search-copy-protocol");
  expect(app.clipboard()).toBe(protocol);
  await app.press("search-provider-select");
  await app.press("search-provider-tavily");
  expect(app.shows("search-copy-protocol")).toBe(false);
});

test("settings export copies the device's document and import sends a picked file to it", async () => {
  const { app, sent, imported } = await openFleetSettings();
  await app.press("nav-settings-page-diagnostics");
  await app.waitFor("config-export-copy");
  await app.press("config-export-copy");
  await app.waitUntil(() => sent.some(call => call.action === "export_config"));
  await app.waitUntil(() => (app.clipboard() ?? "").includes('"format_version": 1'));

  app.onPick(() => [
    {
      name: "openbitfun-settings.json",
      type: "application/json",
      data: new TextEncoder().encode(JSON.stringify({ product_id: "openbitfun", format_version: 1, config: { app: {} } })),
    },
  ]);
  await app.press("config-import-open");
  await app.waitFor("config-import-dialog");
  // Text that is not JSON never reaches the device.
  await app.type("config-import-text", "not json");
  await app.press("config-import-confirm");
  await app.waitFor("That isn't an exported settings file.");
  expect(sent.some(call => call.action === "import_config")).toBe(false);

  await app.press("config-import-choose");
  await app.waitFor("openbitfun-settings.json");
  await app.press("config-import-confirm");
  await app.waitUntil(() => sent.some(call => call.action === "import_config"));
  expect(imported()).toMatchObject({ product_id: "openbitfun", format_version: 1 });
  expect(sent.find(call => call.action === "import_config")?.target).toBe("dev-a");
  // An accepted import closes the dialog (the harness mounts no toast host).
  await app.waitUntil(() => !app.shows("config-import-dialog"));
});

test("a stored shortcut override rebinds the shell, and Settings resets it to the default", async () => {
  const backend = createBackend();
  const base = backend.handlers["openbitfun.invoke"];
  let keybindings: unknown = { __version__: 1, overrides: { "panel.toggleLeft": { key: "b", ctrl: true, shift: true } } };
  const writes: unknown[] = [];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const { action, request } = data as { action?: string; request?: { path?: string; value?: unknown } };
    if (action === "get_config" && request?.path === "app.keybindings") return { ok: true, value: keybindings };
    if (action === "set_config" && request?.path === "app.keybindings") {
      keybindings = request.value;
      writes.push(request.value);
      return { ok: true, value: null };
    }
    return base(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.waitFor("label:nav-split-handle");
  const sidebarCmd = app.layout("global-search-trigger >> text:⌘");
  const sidebarKey = app.layout("global-search-trigger >> text:K");
  expect(sidebarCmd).not.toBeNull();
  expect(sidebarKey).not.toBeNull();
  expect(sidebarKey!.x - (sidebarCmd!.x + sidebarCmd!.width)).toBeGreaterThanOrEqual(3);
  // The override replaced the default: Command-Shift-B toggles the sidebar.
  await app.keyboard.press("mod+shift+b");
  await app.waitUntil(() => !app.shows("label:nav-split-handle"));
  await app.keyboard.press("mod+shift+b");
  await app.waitFor("label:nav-split-handle");

  await app.keyboard.press("mod+,");
  await app.press("nav-settings-page-shortcuts");
  await app.waitFor("shortcut-keys-panel.toggleLeft");
  expect(app.texts()).toContain("Show or hide the sidebar");
  expect(app.shows("label:⇧⌘B")).toBe(true);
  expect(app.shows("label:⌘K")).toBe(true);
  const cmdLayout = app.layout("shortcut-keys-search.global >> text:⌘");
  const keyLayout = app.layout("shortcut-keys-search.global >> text:K");
  expect(cmdLayout).not.toBeNull();
  expect(keyLayout).not.toBeNull();
  expect(keyLayout!.x - (cmdLayout!.x + cmdLayout!.width)).toBeGreaterThanOrEqual(3);

  await app.press("shortcut-reset-panel.toggleLeft");
  await app.waitUntil(() => writes.length === 1);
  expect(writes[0]).toEqual({ __version__: 1, overrides: {} });
  await app.waitUntil(() => !app.shows("shortcut-reset-panel.toggleLeft"));
  // The shell follows the write without a restart: Command-B is back.
  await app.keyboard.press("mod+b");
  await app.waitUntil(() => !app.shows("label:nav-split-handle"));
});

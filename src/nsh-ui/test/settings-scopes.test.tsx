// Settings scopes (visual spec §4.9): a left list of Preferences, Account and
// Device (with the device scope chip), pages 680 wide with a 22/600 title,
// "Synced with your account" on Preferences pages only, Account › OpenBitFun
// over the cloud agent's commands, the OpenBitFun device switches on
// Permissions, Device › Activity and the phone push layout.

import { expect, open, test } from "nsh/test";
import { designTokens } from "../src/generated/designTokens";
import type { MediaConfig } from "../src/api";
import { createBackend, DEFAULT_USAGE, fixtureUsageActivity, fleetDeviceRow, fleetObpHost, fleetSessionRow } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };
const PHONE = { width: 375, height: 812, platform: "ios" as const };
const HARNESS = "./fixtures/settingsApp.tsx";
/** The same harness with the Super Agent UI gate on (`src/productGates.ts`). */
const HARNESS_SUPER_AGENT = "./fixtures/settingsAppSuperAgent.tsx";
const IMAGE_TEST_RESULT = {
  success: true,
  mime: "image/png",
  image_base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
};

function fleetNavigator(peerCapabilities: string[] = ["fleet_v1"]) {
  return {
    revision: 2,
    full: true,
    devices: [
      fleetDeviceRow("cloud-1", "OpenBitFun", [], { hostKind: "cloud" }),
      fleetDeviceRow(
        "dev-a",
        "MacBook",
        [
          {
            workspaceId: "workspace-1",
            name: "OpenBitFun",
            rootPath: "/repo",
            isHostCurrent: true,
            sessions: [fleetSessionRow("dev-a", "workspace-1", "session-1", "NSH skeleton")],
          },
        ],
        { isClientDevice: true },
      ),
      fleetDeviceRow(
        "dev-b",
        "linux-box",
        [{ workspaceId: "workspace-2", name: "infra", rootPath: "/srv/infra", isHostCurrent: true, sessions: [] }],
        { hostKind: "cli", hostCapabilities: peerCapabilities },
      ),
      fleetDeviceRow("dev-c", "win-pc", [], { state: "offline" }),
    ],
    removedDeviceIds: [],
    totals: { running: 0, waiting: 0, unread: 0 },
  };
}

interface SettingsOptions {
  /** The cloud agent's `superagent_status`; `null` makes it a node without the commands. */
  superagent?: Record<string, unknown> | null;
  /** Opens the harness with the Super Agent UI gate on. */
  superAgentUi?: boolean;
  /** Optional custom invoke override run before default fixture dispatch. */
  onInvoke?: (action: string, request: Record<string, unknown> | undefined) => unknown | undefined;
  peerCapabilities?: string[];
}

async function openSettings(options: SettingsOptions = {}, size: typeof DESKTOP | typeof PHONE = DESKTOP) {
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  let status = options.superagent === undefined ? { enabled: true, deviceId: "cloud-1" } : options.superagent;
  const superagentCalls: Array<{ action: string; request: unknown }> = [];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const { action, request } = data as { action?: string; request?: Record<string, unknown> };
    if (options.onInvoke && action) {
      const custom = options.onInvoke(action, request);
      if (custom !== undefined) return custom;
    }
    if (status && action?.startsWith("superagent_")) {
      superagentCalls.push({ action, request });
      if (action === "superagent_status") return { ok: true, value: status };
      if (action === "superagent_enable" || action === "superagent_disable") {
        status = { ...status, enabled: action === "superagent_enable" };
        return { ok: true, value: { enabled: status.enabled } };
      }
      if (action === "superagent_delete_data") return { ok: true, value: { deleted: true } };
    }
    return baseInvoke(data);
  };
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: fleetNavigator(options.peerCapabilities),
  });
  const app = await open(options.superAgentUi ? HARNESS_SUPER_AGENT : HARNESS, { ...size, host: { handlers: host.handlers } });
  return { app, host, backend, superagentCalls };
}

test("the left list keeps three scopes, and only Preferences pages say they sync", async () => {
  const { app } = await openSettings();
  await app.waitFor("nav-settings-page-general");
  for (const scope of ["Preferences", "Account", "Device"]) {
    expect([scope, app.shows(`text:${scope}`)]).toEqual([scope, true]);
  }
  for (const page of ["profile", "devices", "usage", "models", "permissions", "archived", "mcp"]) {
    expect([page, app.shows(`nav-settings-page-${page}`)]).toEqual([page, true]);
  }
  // Account › Super Agent is gated off with the Super Agent entry (`src/productGates.ts`).
  expect(app.shows("nav-settings-page-openbitfun")).toBe(false);
  // The pet page is listed everywhere and says "Desktop only" off the desktop
  // app (tauri-gap §1.5, wave22-p3); the old groups are gone.
  expect(app.shows("nav-settings-page-pet")).toBe(true);
  expect(app.shows("nav-settings-page-automation")).toBe(false);
  expect(app.shows("nav-settings-page-activity")).toBe(false);
  await app.waitFor("nav-settings-page-external-agents >> text:ACP external agents");
  await app.waitFor("nav-settings-page-usage >> text:Activity & usage");
  const top = (page: string) => app.layout("nav-settings-page-" + page)!.y;
  expect(top("usage")).toBeGreaterThan(top("models"));
  expect(top("external-import") - top("external-agents")).toBe(top("external-agents") - top("mcp"));

  // A Preferences page shows the synced line.
  await app.waitFor("settings-synced");
  expect(Number(app.spanStyle("Synced with your account").fontSize)).toBe(12);
  await app.waitFor("Interface language");

  // A Device page drops the synced line.
  await app.press("nav-settings-page-models");
  await app.waitFor("Default models");
  expect(app.shows("settings-synced")).toBe(false);
  expect(Number(app.spanStyle("Models >> nth=1").fontSize)).toBe(designTokens.typography.pageTitle.size);
  expect(String(app.spanStyle("Models >> nth=1").fontWeight)).toBe(designTokens.typography.pageTitle.weight);
});

test("the device scope chip lists runtime devices, disables an offline one and moves the context", async () => {
  const { app, host } = await openSettings();
  await app.waitFor("settings-scope-chip");
  await app.press("settings-scope-chip");
  // Local runtime desktop (isClientDevice: true) and peer runtimes are both selectable.
  await app.waitFor("settings-scope-device-dev-a");
  await app.waitFor("settings-scope-device-dev-b");
  expect(app.shows("settings-scope-device-cloud-1")).toBe(false);
  expect(app.shows("settings-scope-device-dev-c")).toBe(true);
  expect(app.enabled("settings-scope-device-dev-c")).toBe(false);
  expect(app.shows("settings-scope-device-dev-c >> text:Offline")).toBe(false);
  expect(app.layout("settings-scope-device-dev-c")!.height).toBe(app.layout("settings-scope-device-dev-b")!.height);

  await app.press("settings-scope-device-dev-b");
  await app.press("nav-settings-page-mcp");
  // The device pages now read linux-box.
  await app.waitUntil(() => host.fleetCalls.some(call => call.target === "dev-b" && call.command === "get_mcp_servers"));

  // Switching back to the local desktop reloads device-scoped stores for dev-a.
  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-dev-a");
  await app.waitUntil(() => host.fleetCalls.some(call => call.target === "dev-a" && call.command === "get_mcp_servers"));
});

test("MCP page and editor share the small action button height", async () => {
  const { app } = await openSettings();
  await app.press("nav-settings-page-mcp");
  await app.waitFor("mcp-add");
  const height = designTokens.metrics.controlHeight.sm;
  expect(app.layout("mcp-add")?.height).toBe(height);

  await app.press("mcp-add");
  await app.waitFor("mcp-draft-save");
  expect(app.layout("mcp-draft-cancel")?.height).toBe(height);
  expect(app.layout("mcp-draft-save")?.height).toBe(height);

  await app.press("mcp-draft-advanced");
  await app.waitFor("mcp-draft-startup");
  await app.clear("mcp-draft-startup");
  await app.type("mcp-draft-startup", "42");
  await app.press("mcp-draft-advanced");
  await app.waitFor("mcp-draft-startup", { state: "gone" });
  await app.press("mcp-draft-advanced");
  await app.waitFor("mcp-draft-startup");
  expect(app.value("mcp-draft-startup")).toBe("42");
  await app.press("mcp-draft-cancel");
  await app.press("settings-unsaved-discard");
  await app.waitFor("mcp-draft-modal", { state: "gone" });
});

test("MCP ignores delayed catalog and config responses from the previous device", async () => {
  const host = fleetObpHost(createBackend(), {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" }, navigator: fleetNavigator(),
  });
  const send = host.handlers["openbitfun.obpSend"];
  const delayed: string[] = [];
  host.handlers["openbitfun.obpSend"] = data => {
    const frame = JSON.parse((data as { frame: string }).frame);
    const request = frame.params?.args?.request;
    if (frame.params?.command !== "fleet_call" || request?.target !== "dev-a") return send(data);
    const reply = (result: unknown) => JSON.stringify({ jsonrpc: "2.0", id: frame.id, result });
    if (request.command === "get_mcp_servers") {
      delayed.push(reply([{ id: "old", name: "Previous device server", status: "Stopped", transport: "stdio", enabled: false }]));
      return [];
    }
    if (request.command === "load_mcp_json_config") {
      delayed.push(reply({ jsonConfig: '{"mcpServers":{}}', fingerprint: "old-device" }));
      return [];
    }
    return send(data);
  };
  const app = await open(HARNESS, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.press("nav-settings-page-mcp");
  await app.waitUntil(() => delayed.length === 2);
  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-dev-b");
  await app.waitFor("mcp-add");
  await app.host.send("openbitfun.obpFrames", delayed);
  expect(app.shows("Previous device server")).toBe(false);
  await app.press("mcp-stop-fs-server");
  await app.waitUntil(() => host.fleetCalls.some(call => call.target === "dev-b" && call.command === "stop_mcp_server"));
  await app.waitFor("mcp-start-fs-server");
  await app.press("mcp-actions-fs-server");
  await app.press("mcp-edit-fs-server");
  await app.waitFor("mcp-draft-save");
  await app.clear("mcp-draft-name");
  await app.type("mcp-draft-name", "Device B files");
  await app.press("mcp-draft-save");
  await app.waitFor("mcp-draft-modal", { state: "gone" });
  expect(host.fleetCalls.filter(call => call.command === "save_mcp_json_config")).toMatchObject([
    { target: "dev-b", args: { expectedFingerprint: "fp-1" } },
  ]);
});

test("image settings keep stored services and send draft tests and writes to the selected device", async () => {
  const legacy = {
    id: "legacy-image",
    name: "Legacy image service",
    enabled: true,
    dialect: "openai_images",
    base_url: "https://images.example.test/v1",
    request_url: "https://images.example.test/custom/generate",
    model_name: "old-image-model",
    api_key: "fixture-key",
    params: { size: "768x768", quality: "high" },
    custom_headers: { "X-Provider": "fixture" },
  };
  const retired = { ...legacy, id: "sub-image", name: "Old subscription image", dialect: "chatgpt_codex" as const };
  let media: MediaConfig = { image_services: [{ ...legacy, dialect: "openai_images" }, retired], default_image_service: retired.id };
  const host = fleetObpHost(createBackend(), {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: fleetNavigator(),
  });
  const send = host.handlers["openbitfun.obpSend"];
  const imageCalls: Array<{ target: string; command: string; args: unknown }> = [];
  let providerReads = 0;
  host.handlers["openbitfun.obpSend"] = data => {
    const frame = JSON.parse((data as { frame: string }).frame);
    const call = frame.params?.args?.request;
    if (frame.params?.command !== "fleet_call" || !call) return send(data);
    const args = call.args.request;
    const reply = (result: unknown) => [JSON.stringify({ jsonrpc: "2.0", id: frame.id, result })];
    if (call.command === "get_config" && args?.path === "media") {
      if (call.target !== "dev-b") return reply({ image_services: [] });
      if (args.modelApiSettings) return reply({
        image_services: media.image_services.filter(service => service.id !== retired.id),
        default_image_service: media.default_image_service === retired.id ? null : media.default_image_service,
      });
      return reply(media);
    }
    if (call.target === "dev-b" && call.command === "set_config" && args?.path === "media") {
      imageCalls.push({ ...call, args });
      media = args.value;
      return reply("saved");
    }
    if (call.target === "dev-b" && call.command === "test_image_generation_service") {
      imageCalls.push({ ...call, args });
      return reply(IMAGE_TEST_RESULT);
    }
    if (call.target === "dev-b" && call.command === "get_image_generation_providers") {
      providerReads += 1;
      return reply([{
        id: "siliconflow", label: "SiliconFlow", available: true, endpoint_required: false,
        model_required: true, model_example: "OpenMOSS-Team/MOSS-Image", client_id_required: false,
        fields: ["size", "num_inference_steps", "guidance_scale"],
      }]);
    }
    return send(data);
  };

  const app = await open(HARNESS, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.press("nav-settings-page-models");
  await app.waitFor("Add a service to generate images in conversations.");
  expect(app.shows("image-service-default")).toBe(false);
  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-dev-b");
  await app.waitFor("image-service-edit-legacy-image");
  expect(app.shows("image-service-edit-sub-image")).toBe(false);
  await app.press("image-service-edit-legacy-image");
  await app.waitFor("image-service-model");
  expect(app.shows("image-service-size")).toBe(false);
  expect(app.shows("image-service-advanced")).toBe(false);
  await app.clear("image-service-model");
  await app.type("image-service-model", "updated-image-model");
  await app.clear("image-service-base-url");
  await app.type("image-service-base-url", "https://images.example.test/custom/new");
  await app.press("image-service-test");
  expect(imageCalls).toEqual([]);
  await app.press("Confirm");
  await app.waitFor("The service generated an image successfully.");
  await app.waitFor("image-service-test-preview");
  expect(imageCalls).toMatchObject([{
    target: "dev-b",
    command: "test_image_generation_service",
    args: { service: { id: legacy.id, params: legacy.params, request_url: "https://images.example.test/custom/new" } },
  }]);
  expect(media.image_services).toEqual([legacy, retired]);
  await app.press("image-service-save");
  await app.waitFor("image-service-editor", { state: "gone" });
  expect(imageCalls[1]).toMatchObject({
    target: "dev-b",
    command: "set_config",
    args: { expectedMedia: { image_services: [legacy, retired], default_image_service: retired.id } },
  });
  expect(media.image_services[0]).toMatchObject({
    id: legacy.id, params: legacy.params, custom_headers: legacy.custom_headers,
    base_url: legacy.base_url, request_url: "https://images.example.test/custom/new",
  });

  await app.press("image-service-add");
  await app.waitUntil(() => providerReads >= 2);
  await app.press("image-service-provider");
  await app.press("label:image-provider-siliconflow");
  await app.type("image-service-api-key", "fixture-key");
  expect(app.shows("image-service-size")).toBe(false);
  await app.press("image-service-advanced");
  await app.type("image-service-size", "1024x1024");
  await app.type("image-service-steps", "20");
  await app.type("image-service-guidance", "7.5");
  await app.press("image-service-save");
  await app.waitFor("image-service-editor", { state: "gone" });
  expect(media.image_services[1]).toEqual(retired);
  expect(media.image_services[2]).toMatchObject({
    name: "SiliconFlow", provider: { id: "siliconflow" },
    params: { size: "1024x1024", num_inference_steps: 20, guidance_scale: 7.5 },
  });
  const added = media.image_services[2];
  await app.press("image-service-default");
  expect(app.shows("label:image-service-default-sub-image")).toBe(false);
  await app.press(`label:image-service-default-${added.id}`);
  await app.waitUntil(() => media.default_image_service === added.id);
  expect(imageCalls.slice(1).every(call => call.target === "dev-b")).toBe(true);
});

test("image provider presets are negotiated and use provider-specific configuration", async () => {
  const presets = [
    {
      id: "together", label: "Together AI", available: true, endpoint_required: false,
      model_required: true, model_example: "black-forest-labs/FLUX.1-schnell", client_id_required: false,
      fields: ["size", "n"],
    },
    {
      id: "midjourney", label: "Midjourney", available: false, endpoint_required: false,
      model_required: false, model_example: "", client_id_required: false, fields: [],
    },
  ];
  let media: MediaConfig = { image_services: [] };
  let tested: unknown;
  let testCalls = 0;
  const { app, host } = await openSettings({
    onInvoke(command, request) {
      if (command === "get_image_generation_providers") return { ok: true, value: presets };
      if (command === "get_config" && request?.path === "media") return { ok: true, value: media };
      if (command === "set_config" && request?.path === "media") {
        media = request.value as MediaConfig;
        return { ok: true, value: "saved" };
      }
      if (command === "test_image_generation_service") {
        tested = request?.service;
        return { ok: true, value: ++testCalls === 1 ? IMAGE_TEST_RESULT : { success: true } };
      }
      return undefined;
    },
  });
  await app.press("nav-settings-page-models");
  await app.waitFor("Add a service to generate images in conversations.");
  expect(app.shows("image-service-default")).toBe(false);
  await app.press("image-service-add");
  await app.waitUntil(() => host.fleetCalls.some(call => call.command === "get_image_generation_providers"));
  await app.press("image-service-provider");
  expect(app.shows("label:image-provider-midjourney")).toBe(true);
  await app.press("label:image-provider-together");
  expect(app.shows("image-service-base-url")).toBe(false);
  await app.type("image-service-api-key", "fixture-key");
  expect(app.shows("image-service-size")).toBe(false);
  await app.press("image-service-advanced");
  expect(app.shows("image-service-steps")).toBe(false);
  await app.type("image-service-size", "1280x768");
  await app.press("image-service-test");
  await app.press("Confirm");
  await app.waitFor("The service generated an image successfully.");
  await app.waitFor("image-service-test-preview");
  expect(tested).toMatchObject({
    provider: { id: "together" }, base_url: "", model_name: "black-forest-labs/FLUX.1-schnell",
    params: { size: "1280x768" },
  });
  expect(media.image_services).toEqual([]);
  await app.clear("image-service-size");
  await app.type("image-service-size", "1024x1024");
  expect(app.shows("image-service-test-preview")).toBe(false);
  await app.press("image-service-test");
  await app.press("Confirm");
  await app.waitFor("The service did not return a preview image.");
  expect(app.shows("image-service-test-preview")).toBe(false);
  await app.press("image-service-save");
  await app.waitFor("image-service-editor", { state: "gone" });
  expect(media.image_services[0]).toMatchObject({ provider: { id: "together" }, base_url: "" });
});

test("model pools show the selected device and retry a member on its owning device", async () => {
  const backend = createBackend();
  backend.handlers["openbitfun.invoke"]({ action: "save_model_pool", internal: true,
    request: { pool: { id: "", name: "Device B pool", strategy: "ordered", member_model_ids: ["model-1"] } } });
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" }, navigator: fleetNavigator(),
  });
  const send = host.handlers["openbitfun.obpSend"];
  const delayed: string[] = [];
  let delayedPools = false;
  let delayedModels = false;
  host.handlers["openbitfun.obpSend"] = data => {
    const frame = JSON.parse((data as { frame: string }).frame);
    const request = frame.params?.args?.request;
    if (frame.params?.command !== "fleet_call" || request?.target !== "dev-a") return send(data);
    let result: unknown;
    if (request.command === "get_model_pools") {
      delayedPools = true;
      result = { version: 1, pools: [
        { id: "pool-1", name: "Previous device pool", strategy: "balanced", member_model_ids: [] },
      ] };
    } else if (request.command === "get_config" && request.args?.request?.path === "ai.models") {
      delayedModels = true;
      result = [{ id: "old-model", name: "Previous device model", enabled: true, capabilities: ["text_chat"] }];
    } else {
      return send(data);
    }
    delayed.push(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }));
    return [];
  };

  const app = await open(HARNESS, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.press("nav-settings-page-models");
  await app.waitUntil(() => delayedPools && delayedModels);
  await app.press("models-tab-pools");
  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-dev-b");
  await app.waitFor("Device B pool");
  await app.host.send("openbitfun.obpFrames", delayed);
  expect(app.shows("Previous device pool")).toBe(false);
  await app.press("edit-pool-pool-1");
  await app.press("pool-add-members");
  await app.waitFor("pool-toggle-model-1");
  expect(app.shows("pool-toggle-old-model")).toBe(false);
  await app.type("pool-member-search", "missing-name");
  expect(app.shows("pool-toggle-model-1")).toBe(false);
  await app.keyboard.press("escape");
  await app.waitFor("pool-toggle-model-1");
  expect(app.value("pool-member-search")).toBe("");
  await app.press("pool-member-picker-done");
  await app.waitFor("Cooling down");
  await app.press("pool-member-actions-model-1");
  await app.press("pool-member-retry-model-1");
  await app.waitFor("Available");
  expect(host.fleetCalls.filter(call => call.command === "retry_model_pool_member")).toMatchObject([
    { target: "dev-b", args: { request: { modelId: "model-1" } } },
  ]);
  expect(host.fleetCalls.filter(call => call.command === "get_model_pool_status").map(call => call.target)).toEqual(["dev-b", "dev-b"]);
});

test("MCP reopens authorization for an expired credential on the owning device", async () => {
  const backend = createBackend({ mcpRemoteAuthConfigured: true });
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const action = (data as { action: string }).action;
    if (action === "restart_mcp_server") return { ok: false, error: "Handshake failed: 401 Unauthorized" };
    if (action !== "get_mcp_servers") return invoke(data);
    const reply = invoke(data) as { ok: true; value: Array<Record<string, unknown>> };
    return { ...reply, value: reply.value.map(row => row.id === "remote-docs"
      ? { ...row, enabled: true, status: "Connected" } : row) };
  };
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" }, navigator: fleetNavigator(),
  });
  const send = host.handlers["openbitfun.obpSend"];
  const delayed: string[] = [];
  host.handlers["openbitfun.obpSend"] = data => {
    const frame = JSON.parse((data as { frame: string }).frame);
    const request = frame.params?.args?.request;
    if (frame.params?.command !== "fleet_call" || request?.command !== "restart_mcp_server" || request.target !== "dev-a") {
      return send(data);
    }
    delayed.push(JSON.stringify({ jsonrpc: "2.0", id: frame.id, error: { code: -32000, message: "401 Unauthorized" } }));
    return [];
  };

  const app = await open(HARNESS, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.press("nav-settings-page-mcp");
  await app.press("mcp-actions-remote-docs");
  await app.press("mcp-restart-remote-docs");
  await app.waitUntil(() => delayed.length === 1);
  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-dev-b");
  await app.press("mcp-actions-remote-docs");
  await app.waitUntil(() => app.enabled("mcp-restart-remote-docs"));
  await app.host.send("openbitfun.obpFrames", delayed);
  expect(app.shows("mcp-auth-modal")).toBe(false);

  await app.press("mcp-restart-remote-docs");
  await app.waitFor("OAuth status: waiting for the browser");
  await app.waitUntil(() => app.enabled("mcp-auth-close"));
  await app.press("mcp-auth-close");
  await app.waitFor("mcp-auth-modal", { state: "gone" });
  expect(host.fleetCalls.filter(call => ["restart_mcp_server", "start_mcp_remote_oauth", "cancel_mcp_remote_oauth"].includes(call.command)))
    .toMatchObject([
      { target: "dev-b", command: "restart_mcp_server", args: { serverId: "remote-docs" } },
      { target: "dev-b", command: "start_mcp_remote_oauth", args: { request: { serverId: "remote-docs" } } },
      { target: "dev-b", command: "cancel_mcp_remote_oauth", args: { request: { serverId: "remote-docs" } } },
    ]);

  backend.setMcpOAuthSession({ serverId: "remote-docs", status: "awaitingCallback" });
  await app.press("mcp-actions-remote-docs");
  await app.press("mcp-auth-remote-docs");
  await app.waitFor("OAuth status: waiting for the provider to redirect back");
  backend.setMcpOAuthSession({ serverId: "remote-docs", status: "authorized" });
  await app.waitFor("mcp-auth-modal", { state: "gone" });
  await app.waitFor("remote-docs is authorized");
  expect(host.fleetCalls.filter(call => call.command === "start_mcp_remote_oauth")).toHaveLength(1);
});

test("usage ignores a delayed period from the previous device and only reads the selected range", async () => {
  const host = fleetObpHost(createBackend(), {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" }, navigator: fleetNavigator(),
  });
  const send = host.handlers["openbitfun.obpSend"];
  const delayed: string[] = [];
  host.handlers["openbitfun.obpSend"] = data => {
    const frame = JSON.parse((data as { frame: string }).frame);
    const request = frame.params?.args?.request;
    if (frame.params?.command !== "fleet_call" || request?.target !== "dev-a") return send(data);
    const result = request.command === "get_token_usage_statistics"
      ? { ...DEFAULT_USAGE, totalTokens: 999_000 }
      : request.command === "get_token_usage_activity"
        ? { ...fixtureUsageActivity(), totalTokens: 888_000 }
        : undefined;
    if (!result) return send(data);
    delayed.push(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }));
    return [];
  };

  const app = await open(HARNESS, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.press("nav-settings-page-usage");
  await app.waitUntil(() => delayed.length === 1);
  expect(app.enabled("id:usage-range-select")).toBe(true);
  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-dev-b");
  await app.waitFor("id:usage-total-tokens >> text:120K");
  expect(app.shows("usage-activity-heatmap")).toBe(false);
  await app.host.send("openbitfun.obpFrames", delayed);

  expect(app.shows("id:usage-total-tokens >> text:120K")).toBe(true);
  expect(app.shows("text:999K")).toBe(false);
  expect(host.fleetCalls.filter(call => call.target === "dev-b" && call.command.startsWith("get_token_usage_"))
    .map(call => call.command).sort()).toEqual(["get_token_usage_statistics"]);
});

test("a slow six-month calendar cannot overwrite a newer selection or block the range picker", async () => {
  const host = fleetObpHost(createBackend(), {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" }, navigator: fleetNavigator(),
  });
  const send = host.handlers["openbitfun.obpSend"];
  const delayed: string[] = [];
  host.handlers["openbitfun.obpSend"] = data => {
    const frame = JSON.parse((data as { frame: string }).frame);
    const request = frame.params?.args?.request;
    if (frame.params?.command !== "fleet_call" || request?.command !== "get_token_usage_activity") return send(data);
    delayed.push(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: fixtureUsageActivity() }));
    return [];
  };
  const app = await open(HARNESS, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.press("nav-settings-page-usage");
  await app.waitFor("id:usage-total-tokens");
  await app.press("id:usage-range-select");
  await app.press("label:usage-range-lastSixMonths");
  await app.waitUntil(() => delayed.length === 1);
  expect(app.shows("id:usage-total-tokens")).toBe(false);
  await app.press("id:usage-range-select");
  await app.press("label:usage-range-today");
  await app.waitFor("id:usage-total-tokens >> text:120K");
  await app.host.send("openbitfun.obpFrames", delayed);
  expect(app.shows("id:usage-range-select >> text:Today")).toBe(true);
  expect(app.shows("usage-trend")).toBe(true);
  expect(app.shows("usage-activity-heatmap")).toBe(false);
});

test("usage reopens after offscreen results from a previous device are discarded", async () => {
  const host = fleetObpHost(createBackend(), {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" }, navigator: fleetNavigator(),
  });
  const send = host.handlers["openbitfun.obpSend"];
  const delayed: string[] = [];
  let delayRequests = true;
  host.handlers["openbitfun.obpSend"] = data => {
    const frame = JSON.parse((data as { frame: string }).frame);
    const request = frame.params?.args?.request;
    if (!delayRequests || frame.params?.command !== "fleet_call" || request?.target !== "dev-a") return send(data);
    const result = request.command === "get_token_usage_statistics"
      ? DEFAULT_USAGE
      : request.command === "get_token_usage_activity" ? fixtureUsageActivity() : undefined;
    if (!result) return send(data);
    delayed.push(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }));
    return [];
  };
  const app = await open(HARNESS, { ...DESKTOP, host: { handlers: host.handlers } });

  await app.press("nav-settings-page-usage");
  await app.waitUntil(() => delayed.length === 1);
  await app.press("nav-settings-page-general");
  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-dev-b");
  await app.host.send("openbitfun.obpFrames", delayed);
  delayRequests = false;
  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-dev-a");
  await app.press("nav-settings-page-usage");
  await app.waitFor("id:usage-total-tokens >> text:120K");
  expect(app.enabled("id:usage-range-select")).toBe(true);
  expect(app.shows("usage-activity-heatmap")).toBe(false);
});

test("a device switch holds an MCP JSON draft and saves it on the device where it was edited", async () => {
  const { app, host } = await openSettings();
  await app.press("nav-settings-page-mcp");
  await app.press("mcp-json-toggle");
  await app.waitUntil(() => (app.value("mcp-json") ?? "").includes("fs-server"));
  const draft = JSON.stringify({ ...JSON.parse(app.value("mcp-json")!), deviceDraft: "saved on dev-a" });
  await app.clear("mcp-json");
  await app.paste("mcp-json", { text: draft });

  const requestClose = async () => {
    await app.press("mcp-json-cancel");
    await app.waitFor("settings-unsaved-dialog");
  };
  await requestClose();
  expect(host.fleetCalls.some(call => call.target === "dev-b" && call.command === "get_mcp_servers")).toBe(false);
  await app.press("settings-unsaved-keep");
  expect(app.value("mcp-json")).toBe(draft);
  await requestClose();
  await app.press("settings-unsaved-save");
  await app.waitFor("mcp-json-editor", { state: "gone" });
  expect(host.fleetCalls.filter(call => call.command === "save_mcp_json_config")).toMatchObject([
    { target: "dev-a", args: { jsonConfig: draft, expectedFingerprint: "fp-1" } },
  ]);
  expect(app.shows("mcp-json-editor")).toBe(false);
  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-dev-b");
  await app.waitUntil(() => host.fleetCalls.some(call => call.target === "dev-b" && call.command === "get_mcp_servers"));
});

test("a picked MCP file is read on the controller and imported only on the selected fleet device", async () => {
  const { app, host } = await openSettings();
  await app.press("nav-settings-page-mcp");
  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-dev-b");
  await app.waitUntil(() => host.fleetCalls.some(call => call.target === "dev-b" && call.command === "load_mcp_json_config"));
  await app.waitFor("mcp-add");
  await app.press("mcp-page-actions");
  await app.press("mcp-import");
  app.onPick(() => [{ name: "controller-only.json", data: new TextEncoder().encode(JSON.stringify({
    mcpServers: { "fleet-fixture": { command: "fixture-only-command" } },
  })) }]);
  await app.press("mcp-import-pick");
  await app.waitFor("controller-only.json");
  await app.press("mcp-import-preview");
  expect(host.fleetCalls.some(call => call.command === "read_file_content" || call.command === "save_mcp_json_config")).toBe(false);
  await app.press("mcp-import-save");
  await app.waitFor("mcp-import-modal", { state: "gone" });
  const writes = host.fleetCalls.filter(call => call.command === "save_mcp_json_config");
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ target: "dev-b", args: { expectedFingerprint: "fp-1" } });
  expect(String(writes[0].args.jsonConfig)).not.toContain("controller-only.json");
  expect(JSON.parse(String(writes[0].args.jsonConfig))).toMatchObject({ mcpServers: { "fleet-fixture": {
    command: "fixture-only-command", enabled: false,
  } } });
});

test("Account › OpenBitFun turns the agent off and deletes its data through the cloud node", async () => {
  const { app, host, superagentCalls } = await openSettings({ superAgentUi: true });
  await app.press("nav-settings-page-openbitfun");
  await app.waitFor("Talk to one agent that starts work on all your devices.");
  await app.waitFor("obf-toggle");
  // Every superagent command is addressed to the cloud device.
  await app.waitUntil(() => host.fleetCalls.some(call => call.command === "superagent_status"));
  expect(
    host.fleetCalls.filter(call => call.command.startsWith("superagent_")).every(call => call.target === "cloud-1"),
  ).toBe(true);

  await app.press("obf-toggle");
  // The switch was on (the node answered enabled), so a press turns it off.
  await app.waitUntil(() => superagentCalls.some(call => call.action === "superagent_disable"));
  expect(superagentCalls.some(call => call.action === "superagent_enable")).toBe(false);

  await app.press("obf-delete-data");
  await app.waitFor("obf-delete-confirm");
  expect(app.shows("obf-delete-dialog")).toBe(false);
  await app.press("obf-delete-confirm");
  await app.waitUntil(() => superagentCalls.some(call => call.action === "superagent_delete_data"));
  expect(superagentCalls.find(call => call.action === "superagent_delete_data")?.request).toEqual({ cancelJobs: true });
});

test("a node without the OpenBitFun commands answers with an explicit unsupported row", async () => {
  const { app } = await openSettings({ superagent: null, superAgentUi: true });
  await app.press("nav-settings-page-openbitfun");
  await app.waitFor("Super Agent can't be reached from here yet.");
  expect(app.shows("obf-toggle")).toBe(false);
});

test("with Super Agent gated off, Permissions shows the modes without the Super Agent switches", async () => {
  const { app, superagentCalls } = await openSettings();
  await app.press("nav-settings-page-permissions");
  await app.waitFor("Full access");
  expect(app.shows("superagent-accept-dispatch")).toBe(false);
  expect(app.texts().some(text => text.includes("Super Agent"))).toBe(false);
  // No superagent command leaves the UI while the gate is off.
  expect(superagentCalls).toEqual([]);
});

test("Permissions names the modes in plain words and writes the OpenBitFun device switches through set_superagent_settings", async () => {
  const { app, backend } = await openSettings({ superAgentUi: true });
  await app.press("nav-settings-page-permissions");
  await app.waitFor("Let Super Agent answer for me");
  await app.waitFor("Accept jobs from Super Agent");
  await app.waitFor("Full access");
  await app.waitFor("Ask first");
  await app.press("label:permission-mode-ask");
  // Both switches are on unless the device stored exactly false, so a press writes false,
  // as the device's own typed command (it applies the rule), never a leaf config write.
  await app.press("superagent-accept-dispatch");
  await app.waitUntil(() =>
    backend.calls.some(
      call =>
        call.action === "set_superagent_settings" &&
        (call.request as Record<string, unknown> | null)?.acceptDispatch === false,
    ),
  );
  expect(backend.settingsWrites.some(write => write.path === "superagent.acceptDispatch")).toBe(false);
});

test("Device › Activity keeps the pending job after a refused cancellation and accepts the report", async () => {
  const backend = createBackend();
  const base = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action } = data as { action?: string };
    if (action === "get_latest_insights") return { ok: true, value: [] };
    return base(data);
  };
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" }, navigator: fleetNavigator(),
  });
  const send = host.handlers["openbitfun.obpSend"];
  const held: string[] = [];
  let generationId = "";
  let cancelId = "";
  host.handlers["openbitfun.obpSend"] = data => {
    const frame = JSON.parse((data as { frame: string }).frame);
    if (frame.params?.command === "generate_insights") {
      generationId = frame.params.args.request.generationId;
      held.push(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { path: "/insights/report.json", days_covered: 30, html_report_path: "/insights/report.html" } }));
      return [];
    }
    if (frame.params?.command === "cancel_insights_generation") {
      cancelId = frame.params.args.request.generationId;
      return [JSON.stringify({ jsonrpc: "2.0", id: frame.id, error: { code: -32000, message: "Could not cancel this generation" } })];
    }
    return send(data);
  };
  const app = await open(HARNESS, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-dev-b");
  await app.press("nav-settings-page-usage");
  await app.press("id:usage-range-select");
  await app.press("label:usage-range-lastSixMonths");
  await app.waitUntil(() => host.fleetCalls.some(call => call.command === "get_token_usage_activity" && call.target === "dev-b"));
  await app.press("id:usage-tab-insights");
  await app.waitFor("insights-switch-device");
  expect(app.shows("activity-generate-insights")).toBe(false);
  expect(app.shows("activity-insights-model")).toBe(false);
  await app.press("insights-switch-device");
  await app.waitUntil(() => app.enabled("activity-generate-insights"));
  expect(host.fleetCalls.filter(call => call.command === "get_ai_model_catalog").at(-1)?.target).toBe("dev-a");
  await app.press("activity-generate-insights");
  await app.waitUntil(() => held.length === 1);
  await app.press("activity-cancel-insights");
  await app.waitFor("activity-insights-error");
  expect(app.shows("activity-cancel-insights")).toBe(true);
  expect(cancelId).toBe(generationId);
  await app.host.send("openbitfun.obpFrames", held);
  await app.waitFor("insights-reader-modal");
  await app.press("insights-show-html");
  await app.waitUntil(() => host.fleetCalls.some(call => call.command === "reveal_in_explorer"));
  expect(host.fleetCalls.find(call => call.command === "reveal_in_explorer")?.target).toBe("dev-a");
});

test("settings search opens the requested view on the single activity and usage page", async () => {
  const { app } = await openSettings();
  await app.type("settings-search", "Activity calendar");
  await app.press("settings-search-hit-anchor-usage-activity");
  await app.waitFor("usage-activity-heatmap");
  expect(app.shows("id:usage-range-select")).toBe(true);
  expect(app.shows("id:usage-tab-activity")).toBe(false);
  await app.type("settings-search", "Insights");
  await app.press("settings-search-hit-anchor-usage-insights");
  await app.waitFor("activity-insights");
  expect(app.shows("usage-activity-heatmap")).toBe(false);
  await app.press("id:usage-tab-statistics");
  await app.waitFor("id:usage-range-select");
  expect(app.shows("activity-insights")).toBe(false);
});

test("the device calendar uses the selected period and keeps it when switching to Insights", async () => {
  const { app } = await openSettings();
  await app.press("nav-settings-page-usage");
  await app.press("id:usage-range-select");
  await app.press("label:usage-range-lastSixMonths");
  await app.waitFor("usage-activity-heatmap");
  await app.waitFor("settings-activity-summary >> text:4.0K");
  await app.waitFor("settings-activity-summary >> text:2");
  await app.waitFor("text:Active days");
  await app.waitFor("id:usage-range-select >> text:Last 6 months");
  await app.press("id:usage-tab-insights");
  await app.waitFor("activity-insights");
  expect(app.shows("id:usage-range-select")).toBe(false);
  await app.press("id:usage-tab-statistics");
  await app.waitFor("usage-activity-heatmap");
});

test("Devices renders five rows per page and folds offline devices, including a fleet of 100", async () => {
  const nav = fleetNavigator();
  for (let index = 1; index <= 97; index++) {
    nav.devices.push(fleetDeviceRow(`extra-${index}`, `Device ${index}`, [], { state: index <= 4 ? "online" : "offline" }));
  }
  const host = fleetObpHost(createBackend(), {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" }, navigator: nav,
  });
  const app = await open(HARNESS, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.press("nav-settings-page-devices");
  await app.waitFor("account-device-extra-3");
  expect(app.shows("account-device-extra-4")).toBe(false);
  expect(app.shows("account-device-dev-c")).toBe(false);
  await app.press("id:account-devices-online-next");
  await app.waitFor("account-device-extra-4");
  expect(app.shows("account-device-dev-a")).toBe(false);
  await app.press("id:account-devices-online-previous");
  await app.waitFor("account-device-dev-a");
  await app.press("account-devices-offline");
  await app.waitFor("account-device-dev-c");
  expect(app.shows("account-device-extra-9")).toBe(false);
  await app.press("id:account-devices-offline-next");
  await app.waitFor("account-device-extra-9");
  await app.press("account-devices-offline");
  expect(app.shows("account-device-extra-9")).toBe(false);
});

test("Account › Devices and chat apps lists the account's devices, this device's switch and one phone row", async () => {
  const { app } = await openSettings();
  await app.press("nav-settings-page-devices");
  await app.waitFor("account-device-dev-b");
  expect(app.shows("text:linux-box")).toBe(true);
  expect(app.shows("text:Offline")).toBe(true);
  // Device rows are informative: what the device is, and no page to open.
  expect(app.shows("text:This device")).toBe(true);
  expect(app.shows("text:Server · OpenBitFun 9.9.9")).toBe(true);
  let opensPage = true;
  try {
    await app.press("account-device-dev-b");
  } catch {
    opensPage = false;
  }
  expect(opensPage).toBe(false);
  // The switch that hides this device from the others is a device setting, not a chat-app one.
  expect(app.shows("text:Allow other devices to control this device")).toBe(true);
  await app.press("account-open-on-phone");
  await app.waitFor("account-phone-sheet");
});

test("Account › Devices places a rename button right next to each device name and renames via the shared dialog", async () => {
  const nav = fleetNavigator();
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"]!;
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const req = (data ?? {}) as { action?: string; request?: { device_id?: string; device_alias?: string | null } };
    if (req.action === "account_update_device_alias" && req.request?.device_id) {
      nav.revision += 1;
      for (const device of nav.devices) {
        if ((device as { deviceId?: string }).deviceId === req.request.device_id) {
          (device as { name: string }).name = req.request.device_alias || "linux-box";
        }
      }
    }
    return baseInvoke(data);
  };
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: nav,
  });
  const app = await open(HARNESS_SUPER_AGENT, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.press("nav-settings-page-devices");
  await app.waitFor("account-device-rename-dev-b");

  // Cloud superagent row has no rename button; local and peer runtime rows do.
  expect(app.shows("account-device-rename-cloud-1")).toBe(false);
  expect(app.shows("account-device-rename-dev-a")).toBe(true);

  const nameBox = app.layout("text:linux-box");
  const renameBox = app.layout("account-device-rename-dev-b");
  const rowBox = app.layout("account-device-dev-b");
  expect(nameBox).toBeTruthy();
  expect(renameBox).toBeTruthy();
  expect(rowBox).toBeTruthy();
  // Placed directly to the right of the device name on the same line, not pushed to the far right edge.
  expect(renameBox!.x).toBeGreaterThanOrEqual(nameBox!.x + nameBox!.width);
  expect(renameBox!.x - (nameBox!.x + nameBox!.width)).toBeLessThanOrEqual(16);
  const nameMidY = nameBox!.y + nameBox!.height / 2;
  const renameMidY = renameBox!.y + renameBox!.height / 2;
  expect(Math.abs(nameMidY - renameMidY)).toBeLessThanOrEqual(4);
  expect(renameBox!.x + renameBox!.width).toBeLessThan(rowBox!.x + rowBox!.width - 100);

  await app.press("account-device-rename-dev-b");
  await app.waitFor("device-rename-field");
  await app.clear("device-rename-field");
  await app.type("device-rename-field", "gpu-box");
  await app.press("device-rename-save");
  await app.waitUntil(() => backend.calls.some(call => call.action === "account_update_device_alias"));
  expect(backend.calls.find(call => call.action === "account_update_device_alias")?.request).toMatchObject({
    device_id: "dev-b",
    device_alias: "gpu-box",
  });
  await app.waitFor("text:gpu-box");
});

for (const size of [DESKTOP, PHONE]) {
  test(`device and chat rows share the General page's label inset on ${size.platform}`, async () => {
    const { app } = await openSettings({
      onInvoke: action => action === "remote_connect_status"
        ? { ok: true, value: { remote_control_allowed: true } }
        : undefined,
    }, size);
    const nav = size === PHONE ? "settings-compact-page-" : "nav-settings-page-";
    if (size === PHONE) await app.press(nav + "general");
    await app.waitFor("id:app-language-select");
    const labelX = app.layout("text:Interface language")!.x;
    const labelStyle = app.spanStyle("text:Interface language");

    if (size === PHONE) await app.press("settings-compact-pages");
    await app.press(nav + "devices");
    await app.waitFor("channel-toggle-telegram");
    for (const text of [
      "label:account-device-dev-b >> text:linux-box",
      "text:Allow other devices to control this device",
      "label:channel-row-telegram >> text:Telegram",
    ]) {
      expect(Math.abs(app.layout(text)!.x - labelX)).toBeLessThanOrEqual(1);
      expect(app.spanStyle(text).fontSize).toBe(labelStyle.fontSize);
      expect(app.spanStyle(text).fontWeight).toBe(labelStyle.fontWeight);
    }
    expect(app.layout("account-open-on-phone")!.height).toBe(48);
  });

  test(`single-line settings center labels and controls on ${size.platform}`, async () => {
    const { app } = await openSettings({}, size);
    const nav = size === PHONE ? "settings-compact-page-" : "nav-settings-page-";
    if (size === PHONE) await app.press(nav + "general");
    await app.waitFor("id:app-language-select");
    const language = app.layout("id:app-language-select")!;
    const title = app.layout("text:Interface language")!;
    expect(language.width).toBeGreaterThan(40);
    expect(Math.abs(language.y + language.height / 2 - title.y - title.height / 2)).toBeLessThanOrEqual(1);

    if (size === PHONE) await app.press("settings-compact-pages");
    await app.press(nav + "shortcuts");
    await app.waitFor("shortcut-change-panel.toggleLeft");
    const row = app.layout("label:Show or hide the sidebar")!;
    const center = row.y + row.height / 2;
    expect(row.height).toBe(48);
    for (const selector of ["text:Show or hide the sidebar", "shortcut-keys-panel.toggleLeft", "shortcut-change-panel.toggleLeft"]) {
      const box = app.layout(selector)!;
      expect(Math.abs(box.y + box.height / 2 - center)).toBeLessThanOrEqual(1);
    }
  });

  test(`quick action switches align with adjacent settings on ${size.platform}`, async () => {
    const { app } = await openSettings({}, size);
    await app.press(size === PHONE ? "settings-compact-page-execution" : "nav-settings-page-execution");
    await app.waitFor("quick-action-toggle-commit");

    const repair = app.layout("id:tool-json-repair")!;
    const hooks = app.layout("id:hooks-enabled")!;
    for (const id of ["commit", "create_pr"]) {
      const toggle = app.layout(`quick-action-toggle-${id}`)!;
      const menu = app.layout(`quick-action-actions-${id}`)!;
      expect(menu.x + menu.width).toBeLessThan(toggle.x);
      expect(toggle.x + toggle.width).toBe(repair.x + repair.width);
      expect(toggle.x + toggle.width).toBe(hooks.x + hooks.width);
    }

    await app.press("quick-action-actions-create_pr");
    await app.waitFor("quick-action-edit-create_pr");
  });
}

test("compact settings keep the back button to the left of the target and refresh next to the period", async () => {
  const { app } = await openSettings({}, PHONE);
  await app.press("settings-compact-page-desktop-control");
  await app.waitFor("control-target");
  const back = app.layout("settings-compact-pages")!;
  expect(back.x + back.width).toBeLessThanOrEqual(app.layout("control-target")!.x);
  await app.press("settings-compact-pages");
  await app.press("settings-compact-page-usage");
  await app.waitFor("id:usage-range-select");
  const period = app.layout("id:usage-range-select")!;
  const refresh = app.layout("usage-reload")!;
  expect(refresh.x).toBeGreaterThanOrEqual(period.x + period.width);
  expect(refresh.x + refresh.width).toBeLessThanOrEqual(PHONE.width);
  expect(Math.abs(refresh.y - period.y)).toBeLessThan(10);
  expect(app.layout("settings-compact-pages")!.x).toBe(back.x);
});

test("the phone lists the scopes first, hides desktop-only Pet, and pushes one page with a pages switcher", async () => {
  const { app } = await openSettings({}, PHONE);
  await app.waitFor("settings-compact-page-general");
  expect(app.shows("settings-scope-list")).toBe(false);
  expect(app.shows("settings-compact-page-openbitfun")).toBe(false);
  expect(app.shows("settings-compact-page-pet")).toBe(false);
  for (const [lastPage, nextScope] of [["shortcuts", "account"], ["devices", "device"]]) {
    const row = app.layout("settings-compact-page-" + lastPage)!;
    const group = app.layout("settings-page-group-" + nextScope)!;
    expect(row.height).toBeGreaterThanOrEqual(44);
    expect(group.y - (row.y + row.height)).toBe(16);
  }
  await app.press("settings-compact-page-permissions");
  await app.waitFor("settings-compact-pages");
  expect(app.shows("settings-compact-back")).toBe(false);
  await app.waitFor("Full access");
  await app.press("label:permission-mode-ask");
  await app.press("settings-compact-pages");
  await app.waitFor("settings-compact-page-general");
});

test("switching device scope guards unsaved drafts, masks secrets, and Default models omits Not set", async () => {
  const { app, host } = await openSettings();
  await app.press("nav-settings-page-models");
  await app.waitFor("Default models");
  // Unset default model slots show the Choose a model placeholder, never raw "Not set".
  expect(app.texts()).not.toContain("Not set");

  // The proxy fields live on the Models page's Network tab.
  await app.press("models-tab-network");
  await app.waitFor("proxy-password");
  await app.type("proxy-password", "super-secret-value");
  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-dev-b");
  await app.waitFor("settings-unsaved-dialog");
  expect(app.texts()).toContain("Proxy password: Hidden");
  expect(app.texts().join("\n")).not.toContain("super-secret-value");

  await app.press("settings-unsaved-discard");
  await app.waitUntil(() => !app.shows("settings-unsaved-dialog"));
  await app.waitUntil(() => host.fleetCalls.some(call => call.target === "dev-b" && call.command === "get_config"));
});

test("Device › Archived sessions queries list_archived_sessions on the selected fleet device and restores there", async () => {
  const archivedByWorkspace: Record<string, Array<Record<string, unknown>>> = {
    "workspace-1": [{ session_id: "arch-a1", session_name: "Archived on MacBook", workspace_id: "workspace-1" }],
    "workspace-2": [{ session_id: "arch-b1", session_name: "Archived on Linux", workspace_id: "workspace-2" }],
  };
  const { app, host } = await openSettings({
    onInvoke: (action, request) => {
      if (action === "list_archived_sessions") {
        const wsId = String(request?.workspace_id ?? "");
        return { ok: true, value: archivedByWorkspace[wsId] ?? [] };
      }
      if (action === "unarchive_session") {
        const wsId = request?.workspace_id;
        const sessionId = request?.session_id;
        if (typeof sessionId !== "string" || typeof wsId !== "string" || !archivedByWorkspace[wsId]) {
          return { ok: false, error: "Restore requires session_id and workspace_id" };
        }
        archivedByWorkspace[wsId] = archivedByWorkspace[wsId].filter(row => row.session_id !== sessionId);
        return { ok: true, value: null };
      }
      return undefined;
    },
  });
  await app.press("nav-settings-page-archived");
  await app.waitFor("settings-archived-restore-arch-a1");
  expect(host.fleetCalls.some(call => call.target === "dev-a" && call.command === "list_archived_sessions")).toBe(true);
  await app.press("settings-archived-restore-arch-a1");
  await app.waitFor("settings-archived-restore-arch-a1", { state: "gone" });

  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-dev-b");
  await app.waitFor("settings-archived-restore-arch-b1");
  await app.press("settings-archived-restore-arch-b1");
  await app.waitFor("settings-archived-restore-arch-b1", { state: "gone" });

  expect(host.fleetCalls.filter(call => call.command === "unarchive_session")).toMatchObject([
    { target: "dev-a", args: { request: { session_id: "arch-a1", workspace_id: "workspace-1" } } },
    { target: "dev-b", args: { request: { session_id: "arch-b1", workspace_id: "workspace-2" } } },
  ]);
});

test("Settings coalesces parent config reads when the host returns full section documents", async () => {
  const fullDocs: Record<string, Record<string, unknown>> = {
    app: {
      language: "en-US",
      auto_update: true,
      prevent_sleep: false,
      close_button_behavior: "minimize_to_tray",
      notifications: { dialog_completion_notify: true, permission_request_notify: false },
      flow_chat: { auto_show_selection_toolbar: true },
      ai_experience: {
        enable_session_title_generation: true,
        enable_prompt_suggestion: true,
        enable_workspace_search: false,
        enable_git_commit_coauthor: true,
        voice_input: { enabled: true, default_language: "auto", max_recording_seconds: 60, microphone_device_id: "" },
      },
      worktrees: { rootPath: "~/.openbitfun/worktrees", branchPrefix: "openbitfun/", copyLocalChanges: false, autoDeleteEnabled: true, autoDeleteLimit: 15 },
      logging: { level: "info", include_sensitive_diagnostics: false },
      hooks: { enabled: true, project_hooks_enabled: false },
      keybindings: {},
    },
    ai: {
      enable_deferred_tool_loading: true,
      subagent_max_concurrency: 4,
      swarm_max_concurrency: 4,
      subagent_batch_execution_policy: "force_parallel",
      tool_execution_timeout_secs: 120,
      user_question_timeout_secs: 180,
      tool_presentation_mode: "native",
      proxy: { enabled: false, url: "", username: "", password: "" },
      stream_idle_timeout_secs: 60,
      stream_ttft_timeout_secs: 30,
      computer_use_enabled: true,
      browser_control_auto_connect_on_startup: false,
      browser_control_preferred_browser: "default",
    },
    memories: {
      generate_memories: true,
      use_memories: true,
      generate_for_btw_sessions: false,
      external_context_policy: "clear_tool_results",
      max_unused_days: 30,
      max_raw_memories_for_consolidation: 64,
      extract_model: "",
      consolidation_model: "",
      min_rollout_idle_hours: 6,
      max_rollout_age_days: 10,
      max_rollouts_per_startup: 5,
      max_rollouts_scan_limit: 2000,
      phase1_max_concurrency: 1,
    },
    editor: {
      font_size: 14, tab_size: 4, insert_spaces: true, detect_indentation: true,
      line_height: 1.5, word_wrap: "off", line_numbers: "on", minimap: { enabled: true },
      scroll_beyond_last_line: false, render_line_highlight: "line", render_whitespace: "selection",
    },
    terminal: { font_size: 14, scrollback: 1000, cursor_style: "block" },
    superagent: { allowAutoApproval: true, acceptDispatch: true },
  };
  const readPaths: string[] = [];
  const { app } = await openSettings({
    onInvoke: (action, request) => {
      if (action === "get_config") {
        const path = String(request?.path ?? "");
        readPaths.push(path);
        if (path in fullDocs) return { ok: true, value: fullDocs[path] };
      }
      return undefined;
    },
  });
  await app.waitFor("nav-settings-page-general");
  // Wait for the initial settings load to settle.
  await app.waitUntil(() => readPaths.includes("terminal") && readPaths.includes("memories"));
  // Coalesced parent reads: only the section roots are read for SETTINGS_SECTIONS (never 63 leaf RPCs);
  // `superagent` is not among them while the Super Agent UI is gated off (`src/productGates.ts`).
  const settingsRootReads = readPaths.filter(p => p in fullDocs);
  expect(new Set(settingsRootReads).size).toBe(5);
  expect(settingsRootReads.includes("superagent")).toBe(false);
  expect(readPaths.filter(p => p.startsWith("editor.") || p.startsWith("terminal.") || p.startsWith("memories.")).length).toBe(0);
});

test("execution settings use the selected runtime's model targets and write only the requested leaves", async () => {
  const { app, host } = await openSettings({
    peerCapabilities: ["fleet_v1", "model_routing_v1", "model_pool_selection_v1", "subagent_model_override_policy_v1"],
    onInvoke: (action, request) => {
      if (action === "get_config" && request?.path === "ai") return { ok: true, value: {
        allow_subagent_model_override: true, allow_tool_json_repair: true,
        agent_model_selections: { subagents: { default: { kind: "model", model_ref: "fast" }, fork: { kind: "inherit" } } },
      } };
      if (action === "get_model_pools") return { ok: true, value: { version: 1, pools: [
        { id: "review-pool", name: "Review pool", strategy: "ordered", member_model_ids: ["model-1"] },
      ] } };
      if (action === "set_config" && request?.path === "ai.allow_tool_json_repair" && request.value === true) {
        return { ok: false, error: "This fixture refused the tool argument setting" };
      }
      return undefined;
    },
  });
  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-dev-b");
  await app.press("nav-settings-page-execution");
  await app.waitFor("Tool schema loading");
  await app.waitFor("Subagents");
  await app.waitUntil(() => app.enabled("id:subagent-default-model") &&
    host.fleetCalls.some(call => call.command === "get_model_pools" && call.target === "dev-b"));
  await app.press("id:subagent-default-model");
  await app.press("subagent-default-model-pool-review-pool");
  await app.waitFor("Review pool");
  await app.press("id:subagent-fork-model");
  await app.press("subagent-fork-model-primary");
  await app.press("id:subagent-model-override");
  await app.press("id:tool-json-repair");
  await app.waitUntil(() => app.enabled("id:tool-json-repair"));
  await app.press("id:tool-json-repair");
  await app.waitFor("This fixture refused the tool argument setting");

  expect(host.fleetCalls.filter(call => call.command === "set_config")).toMatchObject([
    { target: "dev-b", args: { request: { path: "ai.agent_model_selections.subagents.default", value: { kind: "pool", pool_id: "review-pool" } } } },
    { target: "dev-b", args: { request: { path: "ai.agent_model_selections.subagents.fork", value: { kind: "model", model_ref: "primary" } } } },
    { target: "dev-b", args: { request: { path: "ai.allow_subagent_model_override", value: false } } },
    { target: "dev-b", args: { request: { path: "ai.allow_tool_json_repair", value: false } } },
    { target: "dev-b", args: { request: { path: "ai.allow_tool_json_repair", value: true } } },
  ]);
  expect(app.accessibility("id:tool-json-repair")?.checked).toBe("false");
});

test("execution settings retain legacy subagent selections and hide pool choices on an older host", async () => {
  const { app, host } = await openSettings({
    onInvoke: (action, request) => {
      if (action === "get_config" && request?.path === "ai") return { ok: true, value: {
        allow_subagent_model_override: true,
        agent_model_defaults: { subagents: { default: { kind: "fixed", model_id: "removed-model" }, fork: { kind: "inherit" } } },
      } };
      return undefined;
    },
  });
  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-dev-b");
  await app.press("nav-settings-page-execution");
  await app.waitFor("removed-model (not configured)");
  expect(app.enabled("id:subagent-model-override")).toBe(false);
  await app.press("id:subagent-default-model");
  expect(app.enabled("subagent-default-model-unavailable")).toBe(false);
  expect(host.fleetCalls.some(call => call.command === "get_model_pools" && call.target === "dev-b")).toBe(false);
  await app.press("subagent-default-model-primary");
  expect(host.fleetCalls.filter(call => call.command === "set_config")).toMatchObject([
    { target: "dev-b", args: { request: { path: "ai.agent_model_defaults.subagents.default", value: { kind: "fixed", model_id: "primary" } } } },
  ]);
});

test("memory settings group advanced fields and send paired changes and settings reset to the selected device", async () => {
  let document = {
    generate_memories: true, use_memories: false, generate_for_btw_sessions: true,
    external_context_policy: "clear_tool_results", extract_model: "fast", consolidation_model: null,
    min_rollout_idle_hours: 12,
  };
  const { app, host } = await openSettings({
    onInvoke: (action, request) => {
      if (action === "get_config" && request?.path === "memories") return { ok: true, value: document };
      if (action === "product_control_invoke" && request?.capabilityId === "setting.ai.memory") {
        if (request.value === false) return { ok: false, error: "Memory settings fixture refused the write" };
        document = { ...document, generate_memories: true, use_memories: true };
        return { ok: true, value: { configured: true, effectiveValue: true } };
      }
      if (action === "reset_config" && request?.path === "memories") {
        document = { ...document, generate_memories: false, use_memories: false, extract_model: "", min_rollout_idle_hours: 6 };
        return { ok: true, value: "Configuration reset" };
      }
      return undefined;
    },
  });
  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-dev-b");
  await app.press("nav-settings-page-session-memory");
  await app.waitUntil(() => app.enabled("id:memory-enabled"));
  expect(document).toMatchObject({ generate_memories: true, use_memories: false, generate_for_btw_sessions: true });
  expect(app.shows("id:memory-btw-sessions")).toBe(false);
  expect(app.enabled("id:memory-extract-model")).toBe(false);
  expect(app.shows("id:memory-idle-hours")).toBe(false);
  await app.type("settings-search", "A session must be idle");
  await app.press("settings-search-hit-field-memory-idle-hours");
  await app.waitFor("id:memory-idle-hours");
  expect(app.enabled("memory-idle-hours-increase")).toBe(false);
  await app.press("id:memory-advanced-toggle");
  await app.waitFor("id:memory-idle-hours", { state: "gone" });
  await app.type("settings-search", "A session must be idle");
  await app.press("settings-search-hit-field-memory-idle-hours");
  await app.waitFor("id:memory-idle-hours");

  await app.press("id:memory-enabled");
  await app.waitUntil(() => app.enabled("id:memory-extract-model"));
  expect(document.generate_for_btw_sessions).toBe(true);
  expect(app.shows("id:memory-btw-sessions")).toBe(false);
  expect(app.enabled("memory-idle-hours-increase")).toBe(true);
  expect(app.value("id:memory-idle-hours")).toBe("12");
  await app.press("id:memory-enabled");
  await app.waitFor("Memory settings fixture refused the write");
  expect(app.enabled("id:memory-extract-model")).toBe(true);
  expect(host.fleetCalls.filter(call => call.command === "product_control_invoke" &&
    (call.args.request as { capabilityId?: string }).capabilityId === "setting.ai.memory")).toMatchObject([true, false].map(value => ({
      target: "dev-b", args: { request: { action: "configure", capabilityId: "setting.ai.memory", optionId: "enabled", value } },
    })));
  expect(host.fleetCalls.some(call => call.command === "set_config" &&
    String((call.args.request as { path?: string }).path).startsWith("memories"))).toBe(false);

  await app.press("memory-manage");
  expect(app.enabled("memory-open-folder")).toBe(true);
  await app.press("memory-reset-settings");
  await app.waitFor("memory-reset-settings-confirm");
  expect(host.fleetCalls.some(call => call.command === "reset_config")).toBe(false);
  await app.press("memory-reset-settings-confirm");
  await app.waitFor("Follow the primary model");
  expect(app.enabled("id:memory-extract-model")).toBe(false);
  expect(host.fleetCalls.filter(call => call.command === "reset_config")).toMatchObject([
    { target: "dev-b", args: { request: { path: "memories" } } },
  ]);
  expect(host.fleetCalls.some(call => call.command === "reset_memory" || call.command === "get_memory_paths")).toBe(false);
});

test("a peer device without snapshot_storage_v1 never scans or cleans the controller's snapshot store", async () => {
  const { app, host, backend } = await openSettings();
  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-dev-b");
  await app.press("nav-settings-page-storage");
  await app.waitFor("Open Storage in the desktop app to manage snapshots on this device.");
  expect(app.shows("snapshot-storage-clean")).toBe(false);
  for (const command of ["inspect_snapshot_storage", "clean_snapshot_storage"]) {
    expect(backend.actions()).not.toContain(command);
    expect(host.fleetCalls.some(call => call.command === command)).toBe(false);
  }
});

test("a peer device advertising snapshot_storage_v1 inspects and cleans its own snapshot store via fleet_call", async () => {
  let cleaned = false;
  const { app, host, backend } = await openSettings({
    peerCapabilities: ["fleet_v1", "snapshot_storage_v1"],
    onInvoke: (action, request) => {
      if (action === "inspect_snapshot_storage") {
        return {
          ok: true,
          value: {
            totalBytes: cleaned ? 0 : 12_582_912,
            unidentifiedBytes: 0,
            scanErrors: [],
            workspaces: [
              {
                workspaceId: "workspace-2",
                name: "infra",
                location: "/srv/infra",
                bytes: cleaned ? 0 : 12_582_912,
                sharedBytes: 0,
                estimatedBytes: cleaned ? 0 : 12_582_912,
                skippedSessions: 0,
                candidates: cleaned ? [] : [
                  { sessionId: "sess-old", name: "Old deploy", activeAt: new Date(2023, 10, 14, 12).getTime(), revision: "rev-1" },
                ],
                warning: null,
                unverifiedReferences: false,
              },
            ],
          },
        };
      }
      if (action === "clean_snapshot_storage") {
        cleaned = true;
        return {
          ok: true,
          value: { removedSessions: 1, skippedSessions: 0, freedBytes: 12_582_912, errors: [] },
        };
      }
      return undefined;
    },
  });
  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-dev-b");
  await app.press("nav-settings-page-storage");
  await app.waitFor("File snapshots");
  await app.waitFor("snapshot-storage-clean");
  await app.press("snapshot-candidates-workspace-2");
  await app.waitFor("Old deploy");
  await app.waitFor("text:Nov 14, 2023");
  expect(app.enabled("snapshot-storage-clean")).toBe(true);
  expect(host.fleetCalls.some(call => call.command === "inspect_snapshot_storage" && call.target === "dev-b")).toBe(true);
  expect(backend.actions()).not.toContain("inspect_snapshot_storage");

  await app.press("snapshot-storage-clean");
  await app.waitFor("snapshot-storage-confirm");
  await app.press("snapshot-storage-confirm");
  await app.waitUntil(() => host.fleetCalls.some(call => call.command === "clean_snapshot_storage" && call.target === "dev-b"));
  expect(backend.actions()).not.toContain("clean_snapshot_storage");
});

test("a long device name in the Device scope chip truncates inside its column without overlapping the Device label", async () => {
  const nav = fleetNavigator();
  nav.devices = nav.devices.map(device =>
    (device as { deviceId?: string }).deviceId === "dev-b"
      ? { ...device, name: "ecs-openbitfun-personal-lwb" }
      : device,
  );
  const backend = createBackend();
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: nav,
  });
  for (const viewport of [DESKTOP, { width: 760, height: 800, platform: "macos" as const }]) {
    const app = await open(HARNESS, { ...viewport, host: { handlers: host.handlers } });
    await app.waitFor("settings-scope-chip");
    await app.press("settings-scope-chip");
    await app.press("settings-scope-device-dev-b");
    await app.waitUntil(() => app.texts().includes("ecs-openbitfun-personal-lwb"));

    const listBox = app.layout("settings-scope-list");
    const labelBox = app.layout("text:Device");
    const chipBox = app.layout("settings-scope-chip");
    expect(listBox).toBeTruthy();
    expect(labelBox).toBeTruthy();
    expect(chipBox).toBeTruthy();
    expect(chipBox!.width).toBeGreaterThan(0);
    expect(chipBox!.x).toBeGreaterThanOrEqual(labelBox!.x + labelBox!.width);
    expect(chipBox!.x + chipBox!.width).toBeLessThanOrEqual(listBox!.x + listBox!.width);
  }
});

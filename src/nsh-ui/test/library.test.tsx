// Library contains reusable resources. Scheduled tasks live on their own page.

import { expect, open, test } from "nsh/test";
import { designTokens } from "../src/generated/designTokens";
import { createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };
const PHONE = { width: 375, height: 812, platform: "ios" as const };
const HARNESS = "./fixtures/libraryApp.tsx";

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
      ], { hostKind: "desktop", isClientDevice: true }),
      fleetDeviceRow("dev-b", "linux-box", [
        { workspaceId: "workspace-2", name: "infra", rootPath: "/srv/infra", sessions: [] },
      ], { hostKind: "cli" }),
      fleetDeviceRow("dev-c", "win-pc", [], { state: "offline" }),
      fleetDeviceRow("dev-phone", "Pixel", [], { hostKind: "mobile", isClientDevice: true }),
      fleetDeviceRow("dev-cloud", "OpenBitFun Cloud", [], { hostKind: "cloud" }),
    ],
    removedDeviceIds: [],
    totals: { running: 0, waiting: 0, unread: 0 },
  };
}

function openLibrary(size: typeof DESKTOP | typeof PHONE = DESKTOP, options: { fleet?: boolean } = {}) {
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const action = (data as { action?: string }).action;
    if (action === "get_assistant_workspaces") return { ok: true, value: [] };
    return baseInvoke(data);
  };
  const host = fleetObpHost(backend, {
    fleet: options.fleet === false ? null : { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: fleetNavigator(),
  });
  return open(HARNESS, { ...size, host: { handlers: host.handlers } }).then(app => ({ app, host }));
}

test("the Library header draws the title, the scope chip, and four resource tabs", async () => {
  const { app } = await openLibrary();
  await app.waitFor("Library");
  await app.waitFor("On MacBook");
  for (const tab of ["Assistants", "Agents", "Skills", "Spaces"]) {
    expect([tab, app.shows(`text:${tab}`)]).toEqual([tab, true]);
  }
  // The title uses the same page-title role as the design system.
  expect(Number(app.spanStyle("Library").fontSize)).toBe(designTokens.typography.pageTitle.size);
  expect(String(app.spanStyle("Library").fontWeight)).toBe(designTokens.typography.pageTitle.weight);

  const scope = app.layout("library-scope-chip")!;
  const checkAction = (id: string) => {
    const action = app.layout(id)!;
    expect(Math.abs(action.x + action.width - scope.x - scope.width)).toBeLessThanOrEqual(1);
  };
  checkAction("assistants-new");

  await app.press("library-tab-agents");
  // The hosted scene keeps its toolbar and its one primary button, and drops its own title.
  await app.waitFor("New agent");
  checkAction("agents-create-bot");
  expect(app.shows("label:agents-search-input")).toBe(true);
  expect(app.texts()).not.toContain("Agents & Subagents");

  await app.press("library-tab-skills");
  await app.waitFor("label:skills-search-input");
  checkAction("skills-install-folder-toggle");

  await app.press("library-tab-spaces");
  await app.waitFor("label:spaces-view-library");
  const lastTab = app.layout("spaces-view-submissions")!;
  const refresh = app.layout("spaces-refresh")!;
  const gap = refresh.x - (lastTab.x + lastTab.width);
  expect(gap).toBeGreaterThanOrEqual(0);
  checkAction("spaces-import-package");
  expect(refresh.y).toBeLessThan(lastTab.y + lastTab.height);
  expect(app.viewStyle("spaces-import-package")!.backgroundColor).toBeTruthy();
  expect(app.shows("library-tab-routines")).toBe(false);
});

test("the scope chip lists runtime devices, disables offline ones and moves the device context", async () => {
  const { app, host } = await openLibrary();
  await app.waitFor("On MacBook");
  await app.press("library-scope-chip");
  await app.waitFor("linux-box");
  // Frontend phones and the cloud superagent node do not host a local library.
  expect(app.texts()).not.toContain("Pixel");
  expect(app.texts()).not.toContain("OpenBitFun Cloud");
  // Local desktop runtime (isClientDevice: true) stays listed so the user can return to it.
  expect(app.shows("label:library-scope-dev-a")).toBe(true);
  // An offline device is listed but cannot be chosen.
  expect(app.shows("text:win-pc")).toBe(true);
  expect(app.enabled("library-scope-dev-c")).toBe(false);
  expect(app.shows("library-scope-dev-c >> text:Offline")).toBe(false);
  await app.press("library-scope-dev-b");
  await app.waitFor("On linux-box");
  // The tab's reads now go to that device.
  await app.press("library-tab-agents");
  await app.waitUntil(() =>
    host.fleetCalls.some(call => call.target === "dev-b" && call.command === "get_available_modes"),
  );
  // Switching back to the local desktop while on Agents reactively reloads for dev-a.
  const devACallsBefore = host.fleetCalls.filter(
    call => call.target === "dev-a" && call.command === "get_available_modes",
  ).length;
  await app.press("library-scope-chip");
  await app.waitFor("label:library-scope-dev-a");
  await app.press("library-scope-dev-a");
  await app.waitFor("On MacBook");
  await app.waitUntil(
    () =>
      host.fleetCalls.filter(call => call.target === "dev-a" && call.command === "get_available_modes")
        .length > devACallsBefore,
  );
});

test("without the fleet layer the chip names this device and opens no menu", async () => {
  const { app } = await openLibrary(DESKTOP, { fleet: false });
  await app.waitFor("Library");
  await app.waitFor("This device");
  // A label, not a control: nothing to press, no other device named.
  expect(app.shows("label:library-scope-chip")).toBe(true);
  expect(app.shows("text:linux-box")).toBe(false);
});

test("Skill Groups reads and saves through the selected runtime and rejects unknown config versions", async () => {
  const groupPath = "app.user_skill_groups";
  const documents: Record<string, unknown> = {
    "dev-a": { version: 1, groups: [{ id: "local", name: "Local skills", skillKeys: [] }] },
  };
  const writes: Array<{ target: string; value: unknown }> = [];
  const host = fleetObpHost(createBackend(), {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" }, navigator: fleetNavigator(),
  });
  const send = host.handlers["openbitfun.obpSend"];
  host.handlers["openbitfun.obpSend"] = data => {
    const frame = JSON.parse((data as { frame: string }).frame);
    const request = frame.params?.args?.request;
    if (frame.params?.command !== "fleet_call" || request?.args?.request?.path !== groupPath) return send(data);
    const reply = (body: object) => [JSON.stringify({ jsonrpc: "2.0", id: frame.id, ...body })];
    if (request.command === "get_config") {
      return Object.hasOwn(documents, request.target)
        ? reply({ result: documents[request.target] })
        : reply({ error: { code: -32000, message: `Config path '${groupPath}' not found` } });
    }
    expect(request.command).toBe("set_config");
    const value = request.args.request.value;
    writes.push({ target: request.target, value });
    documents[request.target] = value;
    return reply({ result: null });
  };
  const app = await open(HARNESS, { ...DESKTOP, host: { handlers: host.handlers } });
  const switchDevice = async (id: string) => {
    await app.press("library-scope-chip");
    await app.press(`library-scope-${id}`);
  };
  await app.press("library-tab-skills");
  await app.press("skills-tab-groups");
  await app.waitFor("Local skills");
  await switchDevice("dev-b");
  await app.waitFor("No skill groups yet.");
  expect(app.shows("Local skills")).toBe(false);
  await app.press("skill-group-create");
  await app.type("skill-group-editor-name", "Remote skills");
  await app.press("skill-group-editor-save");
  await app.waitFor("Remote skills");
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ target: "dev-b", value: { version: 1 } });

  await switchDevice("dev-a");
  await app.waitFor("Local skills");
  expect(app.shows("Remote skills")).toBe(false);
  documents["dev-b"] = { version: 2, groups: [] };
  await switchDevice("dev-b");
  await app.waitFor("These groups use a newer format. Update OpenBitFun to edit them.");
  expect(app.enabled("skill-group-create")).toBe(false);
  expect(writes).toHaveLength(1);
});

test("on a phone the page keeps the tabs in a horizontal scroller and leaves the chip to the top bar", async () => {
  const { app } = await openLibrary(PHONE);
  await app.waitFor("library-tab-assistants");
  // The shell's phone top bar carries the title and the chip; the page draws neither.
  expect(app.shows("text:Library")).toBe(false);
  expect(app.shows("label:library-tabs-scroll")).toBe(true);
  expect(app.shows("label:library-scope-chip")).toBe(false);
});

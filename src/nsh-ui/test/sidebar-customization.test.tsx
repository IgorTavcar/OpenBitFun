import { expect, open, test } from "nsh/test";
import { SIDEBAR_PINS_STORAGE_KEY } from "../src/sidebarNavigationStore";
import { createBackend, fleetDeviceRow, fleetObpHost } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "windows" as const };
const WEB = { width: 1280, height: 800, platform: "macos" as const };
const PHONE = { width: 375, height: 812, platform: "macos" as const };

test("desktop Appearance customizes, reorders, empties, and restores top pinned sidebar items", async () => {
  const backend = createBackend();
  const app = await open("./fixtures/windowsCaptionApp.tsx", {
    ...DESKTOP,
    reducedMotion: true,
    host: { handlers: backend.handlers },
  });

  await app.waitFor("nav-overview");
  await app.waitFor("nav-task-board");
  expect(app.layout("nav-overview")!.y).toBeLessThan(app.layout("nav-task-board")!.y);

  // Open Appearance › Left sidebar.
  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  await app.waitFor("id:sidebar-nav-pinned-builtin.overview");
  await app.waitFor("id:sidebar-nav-pinned-builtin.task-board");
  expect(app.accessibility("sidebar-nav-reset")?.disabled).toBe(true);

  // Pin Skills, move it above Routines, and unpin Home.
  await app.press("sidebar-nav-add-builtin.skills");
  await app.waitFor("id:sidebar-nav-pinned-builtin.skills");
  await app.press("sidebar-nav-up-builtin.skills");
  await app.press("sidebar-nav-unpin-builtin.overview");

  const savedConfigs = () =>
    backend.calls
      .filter(call => call.action === "set_config"
        && (call.request as { path?: string }).path === "appearance.sidebar_pinned_items")
      .map(call => (call.request as { value?: unknown }).value);
  await app.waitUntil(() => savedConfigs().length >= 3);
  expect(savedConfigs().at(-1)).toEqual(["builtin.skills", "builtin.task-board"]);

  const stored = JSON.parse(app.storage()[SIDEBAR_PINS_STORAGE_KEY] ?? "{}") as { version?: number; pinnedIds?: string[] };
  expect(stored).toEqual({ version: 2, pinnedIds: ["builtin.skills", "builtin.task-board"] });

  // Return to the main sidebar and verify order and navigation.
  await app.press("Back");
  await app.waitFor("nav-skills");
  await app.waitFor("nav-task-board");
  expect(app.shows("nav-overview")).toBe(false);
  expect(app.layout("nav-skills")!.y).toBeLessThan(app.layout("nav-task-board")!.y);

  await app.press("nav-skills");
  await app.waitFor("library-tab-skills");
  expect(app.accessibility("nav-skills")?.selected).toBe(true);

  // Clear all pinned items and confirm Home remains reachable via global search.
  await app.press("id:workbench-scene-settings");
  await app.waitFor("sidebar-nav-unpin-builtin.skills");
  await app.press("sidebar-nav-unpin-builtin.skills");
  await app.press("sidebar-nav-unpin-builtin.task-board");
  await app.waitFor("text:No pinned navigation items. Use Search or add items below.");
  await app.waitUntil(() => Array.isArray(savedConfigs().at(-1)) && (savedConfigs().at(-1) as unknown[]).length === 0);

  await app.press("Back");
  await app.waitFor("global-search-trigger");
  expect(app.shows("id:sidebar-pinned-items")).toBe(false);

  await app.press("global-search-trigger");
  await app.type("global-search-input", ">home");
  await app.waitFor("id:global-search-item-command:overview");
  await app.press("id:global-search-item-command:overview");
  await app.waitFor("id:personal-overview");

  // Restore defaults writes the default array and restores Home + Routines.
  await app.press("id:workbench-scene-settings");
  await app.waitFor("sidebar-nav-reset");
  expect(app.accessibility("sidebar-nav-reset")?.disabled).toBe(false);
  await app.press("sidebar-nav-reset");
  await app.waitFor("id:sidebar-nav-pinned-builtin.overview");
  await app.waitFor("id:sidebar-nav-pinned-builtin.task-board");
  expect(app.accessibility("sidebar-nav-reset")?.disabled).toBe(true);
  await app.waitUntil(() => JSON.stringify(savedConfigs().at(-1)) === JSON.stringify(["builtin.overview", "builtin.task-board"]));

  await app.press("Back");
  await app.waitFor("nav-overview");
  await app.waitFor("nav-task-board");
});

test("exact pinned Library tabs take active highlight priority over the broad Library item", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", {
    ...WEB,
    storage: {
      [SIDEBAR_PINS_STORAGE_KEY]: JSON.stringify({ version: 2, pinnedIds: ["builtin.library", "builtin.skills"] }),
    },
    host: { handlers: backend.handlers },
  });

  await app.waitFor("nav-library");
  await app.waitFor("nav-skills");

  await app.press("nav-skills");
  await app.waitFor("library-tab-skills");
  expect(app.accessibility("nav-skills")?.selected).toBe(true);
  expect(app.accessibility("nav-library")?.selected).toBe(false);

  await app.press("library-tab-agents");
  await app.waitUntil(() => app.accessibility("nav-library")?.selected === true);
  expect(app.accessibility("nav-skills")?.selected).toBe(false);
});

test("right-clicking a pinned sidebar item offers Unpin and Customize left sidebar", async () => {
  const backend = createBackend();
  const app = await open("./fixtures/windowsCaptionApp.tsx", {
    ...DESKTOP,
    reducedMotion: true,
    host: { handlers: backend.handlers },
  });

  await app.waitFor("nav-task-board");
  await app.rightClick("nav-task-board");
  await app.waitFor("sidebar-context-customize-builtin.task-board");
  await app.press("sidebar-context-customize-builtin.task-board");
  await app.waitFor("id:sidebar-nav-pinned-builtin.task-board");

  await app.press("Back");
  await app.waitFor("nav-task-board");
  await app.rightClick("nav-task-board");
  await app.waitFor("sidebar-context-unpin-builtin.task-board");
  await app.press("sidebar-context-unpin-builtin.task-board");
  await app.waitUntil(() => !app.shows("nav-task-board"));
  expect(app.shows("nav-overview")).toBe(true);
});

test("legacy 1.x sidebar storage migrates with Home prepended and retired entries hidden", async () => {
  const backend = createBackend();
  const app = await open("./fixtures/windowsCaptionApp.tsx", {
    ...DESKTOP,
    reducedMotion: true,
    storage: {
      [SIDEBAR_PINS_STORAGE_KEY]: JSON.stringify({
        version: 1,
        pinnedIds: ["builtin.todos", "builtin.miniapps", "builtin.skills.installed", "builtin.external-import"],
      }),
    },
    host: { handlers: backend.handlers },
  });

  await app.waitFor("nav-overview");
  await app.waitFor("nav-task-board");
  await app.waitFor("nav-spaces");
  await app.waitFor("nav-skills");

  expect(app.layout("nav-overview")!.y).toBeLessThan(app.layout("nav-task-board")!.y);
  expect(app.layout("nav-task-board")!.y).toBeLessThan(app.layout("nav-spaces")!.y);
  expect(app.layout("nav-spaces")!.y).toBeLessThan(app.layout("nav-skills")!.y);
});

test("scheduled task aliases collapse at their first position, with one editable pin", async () => {
  const backend = createBackend();
  const app = await open("./fixtures/windowsCaptionApp.tsx", {
    ...DESKTOP, reducedMotion: true,
    storage: {
      [SIDEBAR_PINS_STORAGE_KEY]: JSON.stringify({
        version: 2, pinnedIds: ["builtin.routines", "builtin.skills", "builtin.task-board", "builtin.todos"],
      }),
    },
    host: { handlers: backend.handlers },
  });
  await app.waitFor("nav-task-board");
  expect(app.layout("nav-task-board")!.y).toBeLessThan(app.layout("nav-skills")!.y);
  expect(app.shows("nav-routines")).toBe(false);
  await app.press("nav-task-board");
  await app.waitFor("routines-toolbar");
  expect(app.accessibility("nav-task-board")?.selected).toBe(true);
  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  await app.waitFor("sidebar-nav-unpin-builtin.task-board");
  expect(app.shows("sidebar-nav-add-builtin.routines")).toBe(false);
  expect(app.shows("sidebar-nav-unpin-builtin.routines")).toBe(false);
  await app.press("sidebar-nav-up-builtin.skills");
  await app.waitUntil(() => {
    const pins = JSON.parse(app.storage()[SIDEBAR_PINS_STORAGE_KEY] ?? "{}").pinnedIds;
    return JSON.stringify(pins) === JSON.stringify(["builtin.skills", "builtin.task-board"]);
  });
});

test("unknown future IDs survive edits and newer schema versions stay read-only until reset", async () => {
  const backend = createBackend();
  const futurePayload = JSON.stringify({
    version: 2,
    pinnedIds: ["builtin.overview", "builtin.future-widget", "builtin.task-board"],
  });
  const app = await open("./fixtures/windowsCaptionApp.tsx", {
    ...DESKTOP,
    reducedMotion: true,
    storage: { [SIDEBAR_PINS_STORAGE_KEY]: futurePayload },
    host: { handlers: backend.handlers },
  });

  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  await app.waitFor("id:sidebar-nav-pinned-builtin.future-widget");
  await app.press("sidebar-nav-up-builtin.task-board");
  await app.waitUntil(() => {
    const saved = JSON.parse(app.storage()[SIDEBAR_PINS_STORAGE_KEY] ?? "{}") as { pinnedIds?: string[] };
    return JSON.stringify(saved.pinnedIds) === JSON.stringify(["builtin.overview", "builtin.task-board", "builtin.future-widget"]);
  });

  // A newer schema version keeps the stored record untouched and disables incremental edits until reset.
  const newerSchema = JSON.stringify({ version: 99, pinnedIds: ["builtin.overview"] });
  const futureApp = await open("./fixtures/windowsCaptionApp.tsx", {
    ...DESKTOP,
    reducedMotion: true,
    storage: { [SIDEBAR_PINS_STORAGE_KEY]: newerSchema },
    host: { handlers: createBackend().handlers },
  });
  await futureApp.press("Settings");
  await futureApp.press("nav-settings-page-appearance");
  await futureApp.waitFor("text:Saved navigation preferences could not be read by this version. They have been kept; restore defaults to replace them.");
  expect(futureApp.accessibility("sidebar-nav-unpin-builtin.overview")?.disabled).toBe(true);
  expect(futureApp.accessibility("sidebar-nav-add-builtin.skills")?.disabled).toBe(true);
  expect(futureApp.storage()[SIDEBAR_PINS_STORAGE_KEY]).toBe(newerSchema);

  await futureApp.press("sidebar-nav-reset");
  await futureApp.waitUntil(() => {
    const saved = JSON.parse(futureApp.storage()[SIDEBAR_PINS_STORAGE_KEY] ?? "{}") as { version?: number; pinnedIds?: string[] };
    return saved.version === 2 && JSON.stringify(saved.pinnedIds) === JSON.stringify(["builtin.overview", "builtin.task-board"]);
  });
  expect(futureApp.accessibility("sidebar-nav-unpin-builtin.overview")?.disabled).toBe(false);
});

test("sidebar pinned items write to the entry device and refresh on account://settings-applied", async () => {
  const backend = createBackend();
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: {
      revision: 1,
      full: true,
      removedDeviceIds: [],
      devices: [
        fleetDeviceRow("dev-a", "Workstation", [], { isClientDevice: true }),
        fleetDeviceRow("dev-b", "Laptop", []),
      ],
    },
  });
  const app = await open("./fixtures/obpApp.tsx", {
    ...WEB,
    host: { handlers: host.handlers },
  });

  await app.waitFor("nav-library");
  await app.press("Settings");
  await app.press("settings-scope-chip");
  await app.press("settings-scope-device-dev-b");
  await app.press("nav-settings-page-appearance");
  await app.waitFor("sidebar-nav-unpin-builtin.task-board");
  await app.press("sidebar-nav-unpin-builtin.task-board");

  const writes = () =>
    host.fleetCalls.filter(call => call.command === "set_config"
      && (call.args.request as { path?: string })?.path === "appearance.sidebar_pinned_items");
  await app.waitUntil(() => writes().length >= 1);
  expect(writes()[0]?.target).toBe("dev-a");
  expect((writes()[0]?.args.request as { value?: unknown }).value).toEqual(["builtin.library"]);

  // Simulate another device syncing a new layout via account://settings-applied.
  await backend.handlers["openbitfun.invoke"]({
    action: "set_config",
    request: { path: "appearance.sidebar_pinned_items", value: ["builtin.overview", "builtin.routines", "builtin.agents", "builtin.task-board"] },
  });
  await app.host.send("openbitfun.obpFrames", [
    JSON.stringify({
      jsonrpc: "2.0",
      method: "event",
      params: {
        seq: 1,
        origin: "dev-a",
        originInstance: "dev-a-1",
        event: "account://settings-applied",
        payload: { keys: ["appearance.sidebar_pinned_items"] },
      },
    }),
  ]);
  await app.waitFor("id:sidebar-nav-pinned-builtin.overview");
  await app.waitFor("id:sidebar-nav-pinned-builtin.agents");
  expect(app.shows("id:sidebar-nav-pinned-builtin.library")).toBe(false);
  expect(app.shows("id:sidebar-nav-pinned-builtin.routines")).toBe(false);
  expect(app.shows("id:sidebar-nav-pinned-builtin.task-board")).toBe(true);
  expect(app.layout("id:sidebar-nav-pinned-builtin.task-board")!.y).toBeLessThan(app.layout("id:sidebar-nav-pinned-builtin.agents")!.y);
});

test("phone compact Appearance omits the desktop left sidebar customization section", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", {
    ...PHONE,
    host: { handlers: backend.handlers },
  });

  await app.waitFor("phone-account");
  await app.press("phone-account");
  await app.press("settings-compact-page-appearance");
  await app.waitFor("appearance-follow-system");
  expect(app.shows("id:sidebar-nav-pinned-list")).toBe(false);
});

// The session tree (the sidebar on a wide window, the Sessions tab on a phone):
// every runtime device of the account → its workspaces → their sessions, with
// the backend's folding and roll-up, exceptions in words, a "Show more" that
// pages further sessions in from the owning device, and each device's own
// actions on its ⋯ (new workspace, terminal, SSH, settings, jobs sent from this
// computer, rename, copy id, remove). The All sessions and device pages are
// retired: what they offered lives here.

import { expect, open, test } from "nsh/test";
import { designTokens } from "../src/generated/designTokens";
import { layout, space } from "../src/theme";
import { createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow, showDevices } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };
const PHONE = { width: 375, height: 812, platform: "ios" as const };
const ENTRY = { protocol: 1, cursorState: {}, deviceId: "dev-a" };

function navigator(extraDevices: Array<Record<string, unknown>> = []) {
  return {
    revision: 2,
    full: true,
    removedDeviceIds: [],
    totals: { running: 1, waiting: 1, unread: 0 },
    devices: [
      fleetDeviceRow("dev-a", "MacBook", [
        {
          workspaceId: "workspace-1",
          name: "openbitfun",
          rootPath: "/repo",
          isHostCurrent: true,
          sessions: [
            { ...fleetSessionRow("dev-a", "workspace-1", "session-1", "Fix flaky test"), status: "running" },
            fleetSessionRow("dev-a", "workspace-1", "session-2", "Docs pass"),
            fleetSessionRow("dev-a", "workspace-1", "session-3", "Port the terminal"),
            fleetSessionRow("dev-a", "workspace-1", "session-4", "Bump deps"),
          ],
        },
      ], { isClientDevice: true }),
      fleetDeviceRow("dev-b", "linux-box", [
        {
          workspaceId: "workspace-2",
          name: "infra",
          rootPath: "/srv/infra",
          sessions: [{ ...fleetSessionRow("dev-b", "workspace-2", "session-5", "Build release"), needsAttention: true, status: "waiting" }],
        },
      ], { hostKind: "cli", ui: { rollup: "needs_you" } }),
      fleetDeviceRow("dev-c", "win-pc", [], { state: "update_required", stateReason: "Needs OpenBitFun 1.3 or later" }),
      ...extraDevices,
      fleetDeviceRow(
        "dev-d",
        "old-laptop",
        [
          {
            workspaceId: "workspace-offline",
            name: "offline-repo",
            rootPath: "/offline/repo",
            sessions: [fleetSessionRow("dev-d", "workspace-offline", "session-offline", "Cached offline thread")],
          },
        ],
        { state: "offline" },
      ),
      fleetDeviceRow("dev-e", "stale-box", [], { state: "stale" }),
      fleetDeviceRow("dev-f", "unreachable-box", [], { state: "unreachable" }),
    ],
  };
}

async function openFleet(nav = navigator(), viewport: Record<string, unknown> = DESKTOP) {
  const backend = createBackend();
  const host = fleetObpHost(backend, { fleet: ENTRY, navigator: nav });
  const app = await open("./fixtures/obpApp.tsx", { ...viewport, host: { handlers: host.handlers } });
  await showDevices(app);
  return { app, host, backend };
}

async function deviceMenu(app: Awaited<ReturnType<typeof open>>, deviceId: string) {
  await app.hover(`id:sidebar-device-row-${deviceId}`);
  await app.press(`sidebar-device-actions-${deviceId}`);
}

test("the sidebar lists reachable devices with their workspaces and sessions, omitting offline ones", async () => {
  const { app, host } = await openFleet();
  // This device is unfolded; another healthy device is too, with its sessions.
  await app.waitFor("id:sidebar-session-session-1");
  expect(app.shows("id:sidebar-session-session-5")).toBe(true);
  expect(app.shows("text:This device")).toBe(true);
  // An outdated device folds and says why in words; offline / stale / unreachable peers stay out of the sidebar.
  expect(app.shows("text:Update needed")).toBe(true);
  expect(app.shows("id:sidebar-device-row-dev-d")).toBe(false);
  expect(app.shows("id:sidebar-workspace-row-workspace-offline")).toBe(false);
  expect(app.shows("id:sidebar-device-row-dev-e")).toBe(false);
  expect(app.shows("id:sidebar-device-row-dev-f")).toBe(false);

  // Pressing a row of another device opens that session there.
  await app.press("id:sidebar-session-session-5");
  await app.waitUntil(() =>
    host.fleetCalls.some(call => call.target === "dev-b" && call.command === "get_session_transcript_view"),
  );
});

test("a peer update stays in the sidebar, including while the CLI reconnects", async () => {
  const nav = navigator();
  const device = nav.devices[1];
  const version = "2.0.0-beta.2";
  device.peerUpdate = { phase: "available", version };
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"]!;
  backend.handlers["openbitfun.invoke"] = (data: unknown) =>
    (data as { action?: string }).action === "fleet_update_peer" ? { ok: true } : baseInvoke(data);
  const host = fleetObpHost(backend, { fleet: ENTRY, navigator: nav });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await showDevices(app);
  await app.waitFor("id:sidebar-session-session-5");

  await app.waitFor("text:Update");
  const localCapsuleHeight = app.layout("id:sidebar-device-this-device-dev-a")?.height ?? 0;
  expect(localCapsuleHeight).toBeGreaterThan(0);
  expect(app.layout("id:sidebar-device-update-dev-b")?.height).toBe(localCapsuleHeight);
  await app.press("id:sidebar-device-update-dev-b");
  await app.waitUntil(() => host.calls.some(call => call.command === "fleet_update_peer"));
  expect(host.calls.find(call => call.command === "fleet_update_peer")?.args).toMatchObject({
    request: { deviceId: "dev-b", version },
  });
  expect(app.shows("id:sidebar-session-session-5")).toBe(true);

  const publish = (state: string, peerUpdate?: Record<string, unknown>) => {
    device.state = state;
    device.peerUpdate = peerUpdate;
    const revision = ++nav.revision;
    return app.host.send("openbitfun.obpFrames", [JSON.stringify({
      jsonrpc: "2.0",
      method: "event",
      params: { seq: revision, event: "fleet://index-changed", payload: { revision, deviceIds: ["dev-b"] } },
    })]);
  };
  await publish("online", { phase: "downloading", version, percent: 42 });
  await app.waitFor("id:sidebar-device-update-progress-dev-b");
  await app.waitFor("text:42%");
  expect(app.layout("id:sidebar-device-update-progress-dev-b")?.height).toBe(localCapsuleHeight);
  await publish("offline", { phase: "restarting", version });
  await app.waitFor("text:Restarting");
  expect(app.layout("id:sidebar-device-update-progress-dev-b")?.height).toBe(localCapsuleHeight);
  expect(app.shows("id:sidebar-device-row-dev-b")).toBe(true);
  expect(app.shows("id:sidebar-device-update-dev-b")).toBe(false);

  await publish("online");
  await app.waitUntil(() => !app.shows("text:Restarting"));
  expect(app.shows("id:sidebar-device-row-dev-b")).toBe(true);
  expect(app.shows("id:sidebar-device-update-dev-b")).toBe(false);
});

test("a peer menu checks that device even before it has offered an update", async () => {
  const nav = navigator();
  const peer = nav.devices[1];
  peer.actions = { checkUpdate: { allowed: true } };
  const version = "2.0.0-beta.12";
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"]!;
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    if ((data as { action?: string }).action === "fleet_check_peer_update") {
      return { ok: true, value: { currentVersion: "2.0.0-beta.11", latestVersion: version } };
    }
    return baseInvoke(data);
  };
  const host = fleetObpHost(backend, { fleet: ENTRY, navigator: nav });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await showDevices(app);
  expect(app.shows("id:sidebar-device-update-dev-b")).toBe(false);
  await deviceMenu(app, "dev-b");
  await app.press("device-check-update-dev-b");
  await app.waitUntil(() => host.calls.some(call => call.command === "fleet_check_peer_update"));
  expect(host.calls.find(call => call.command === "fleet_check_peer_update")?.args).toMatchObject({
    request: { deviceId: "dev-b" },
  });
  peer.peerUpdate = { phase: "available", version };
  const revision = ++nav.revision;
  await app.host.send("openbitfun.obpFrames", [JSON.stringify({
    jsonrpc: "2.0", method: "event",
    params: { seq: revision, event: "fleet://index-changed", payload: { revision, deviceIds: ["dev-b"] } },
  })]);
  await app.waitFor("id:sidebar-device-update-dev-b");
});

test("an unavailable fleet workspace stays visible, recovers, and can still be closed", async () => {
  const nav = navigator();
  const [workspace] = nav.devices[1].workspaces as Array<{ directoryUnavailable?: boolean }>;
  const host = fleetObpHost(createBackend(), { fleet: ENTRY, navigator: nav });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await showDevices(app);
  await app.waitFor("id:sidebar-session-session-5");
  const transcriptReads = () => host.fleetCalls.filter(call =>
    call.target === "dev-b" && call.command === "get_session_transcript_view").length;
  await app.press("id:sidebar-session-session-5");
  await app.waitUntil(() => transcriptReads() > 0);
  const row = "id:sidebar-workspace-row-workspace-2";
  const publish = (unavailable: boolean) => {
    workspace.directoryUnavailable = unavailable;
    const revision = ++nav.revision;
    return app.host.send("openbitfun.obpFrames", [JSON.stringify({
      jsonrpc: "2.0",
      method: "event",
      params: { seq: revision, event: "fleet://index-changed", payload: { revision, deviceIds: ["dev-b"] } },
    })]);
  };

  await publish(true);
  const unavailable = () => app.accessibility("sidebar-workspace-toggle-workspace-2")?.disabled === true;
  await app.waitUntil(unavailable);
  expect(app.shows("text:infra")).toBe(true);
  expect(app.shows(`${row} >> text:Folder unavailable`)).toBe(false);
  expect(app.shows("id:sidebar-session-session-5")).toBe(false);
  expect(app.shows("sidebar-new-session-workspace-2")).toBe(false);

  await publish(false);
  await app.waitFor("id:sidebar-session-session-5");
  const beforeReopen = transcriptReads();
  await app.press("id:sidebar-session-session-5");
  await app.waitUntil(() => transcriptReads() > beforeReopen);

  await publish(true);
  await app.waitUntil(unavailable);
  await app.press("sidebar-workspace-actions-workspace-2");
  await app.waitFor("workspace-menu-close-workspace-2");
  expect(app.shows("workspace-menu-new-session-workspace-2")).toBe(false);
  expect(app.shows("workspace-menu-new-terminal-workspace-2")).toBe(false);
  await app.press("workspace-menu-close-workspace-2");
  await app.waitUntil(() => host.fleetCalls.some(call =>
    call.target === "dev-b" && call.command === "close_workspace" &&
    (call.args.request as { workspaceId?: string })?.workspaceId === "workspace-2"));
});

test("when every other device is offline the sidebar collapses to this device's Workspaces header", async () => {
  const nav = {
    revision: 3,
    full: true,
    removedDeviceIds: [],
    totals: { running: 0, waiting: 0, unread: 0 },
    devices: [
      fleetDeviceRow(
        "dev-a",
        "MacBook",
        [
          {
            workspaceId: "workspace-1",
            name: "openbitfun",
            rootPath: "/repo",
            isHostCurrent: true,
            sessions: [fleetSessionRow("dev-a", "workspace-1", "session-1", "Local thread")],
          },
        ],
        { isClientDevice: true },
      ),
      fleetDeviceRow(
        "dev-d",
        "BOBPC",
        [
          {
            workspaceId: "workspace-offline",
            name: "offline-repo",
            rootPath: "/offline/repo",
            sessions: [fleetSessionRow("dev-d", "workspace-offline", "session-offline", "Old thread")],
          },
        ],
        { state: "offline" },
      ),
    ],
  };
  const { app } = await openFleet(nav);
  await app.waitFor("id:sidebar-session-session-1");
  expect(app.shows("text:Workspaces")).toBe(true);
  expect(app.shows("id:sidebar-device-row-dev-a")).toBe(false);
  expect(app.shows("id:sidebar-device-row-dev-d")).toBe(false);
  expect(app.shows("text:BOBPC")).toBe(false);
});

test("New session on a workspace starts it on the workspace's own device", async () => {
  const { app, host } = await openFleet();
  await app.waitFor("id:sidebar-workspace-row-workspace-2");
  await app.hover("id:sidebar-workspace-row-workspace-2");
  await app.press("sidebar-new-session-workspace-2");
  await app.waitUntil(() => host.fleetCalls.some(call => call.command === "create_session"));
  const created = host.fleetCalls.find(call => call.command === "create_session");
  expect(created?.target).toBe("dev-b");
  expect((created?.args.request as Record<string, unknown>).workspaceId).toBe("workspace-2");
});

test("Show more reveals the sessions already listed, then pages the rest in from the owning device", async () => {
  const listed = Array.from({ length: 6 }, (_, idx) => fleetSessionRow("dev-a", "ws-many", `s-${idx + 1}`, `Thread ${idx + 1}`));
  const nav = {
    revision: 4,
    full: true,
    removedDeviceIds: [],
    totals: { running: 0, waiting: 0, unread: 0 },
    devices: [
      fleetDeviceRow("dev-a", "mac-work", [
        { workspaceId: "ws-many", name: "OpenBitFun", rootPath: "/Users/me/OpenBitFun", isHostCurrent: true, sessions: listed, sessionTotal: 12 },
      ], { isClientDevice: true }),
    ],
  };
  const { app, host } = await openFleet(nav);
  await app.waitFor("id:sidebar-session-s-3");
  expect(app.shows("id:sidebar-session-s-4")).toBe(false);
  await app.waitFor("label:sidebar-show-more-ws-many >> text:Show more");

  // The first press shows what the navigator already listed, then asks the device for a page.
  await app.press("label:sidebar-show-more-ws-many");
  await app.waitFor("id:sidebar-session-s-6");
  await app.press("label:sidebar-show-more-ws-many");
  await app.waitUntil(() =>
    host.fleetCalls.some(call => call.target === "dev-a" && call.command === "list_persisted_sessions_page"),
  );

  // Folding the workspace resets it to its first three.
  await app.press("label:sidebar-workspace-toggle-ws-many");
  await app.waitUntil(() => !app.shows("id:sidebar-session-s-1"));
  await app.press("label:sidebar-workspace-toggle-ws-many");
  await app.waitFor("id:sidebar-session-s-3");
  expect(app.shows("id:sidebar-session-s-4")).toBe(false);
});

test("a session's device badge unfolds that device in the sidebar", async () => {
  const { app } = await openFleet();
  await app.press("id:sidebar-session-session-5");
  await app.waitFor("id:session-breadcrumb-device");
  // Fold linux-box, then ask for it from the session's header.
  await app.press("label:sidebar-device-toggle-dev-b");
  await app.waitUntil(() => app.accessibility("label:sidebar-device-toggle-dev-b")?.expanded === false);
  await app.press("id:session-breadcrumb-device");
  await app.waitUntil(() => app.accessibility("label:sidebar-device-toggle-dev-b")?.expanded === true);
});

test("a device's ⋯ opens Settings on that device", async () => {
  const { app, host } = await openFleet();
  await deviceMenu(app, "dev-b");
  await app.press("device-settings-dev-b");
  await app.waitUntil(() => host.fleetCalls.some(call => call.target === "dev-b"));
  await app.waitFor("text:Preferences");
});

test("a device's ⋯ removes it only after a confirmation", async () => {
  const { app, backend } = await openFleet();
  await deviceMenu(app, "dev-b");
  await app.press("device-menu-remove-dev-b");
  await app.waitFor("device-remove-confirm-dev-b");
  expect(backend.actions()).not.toContain("account_delete_device");
  await app.press("device-remove-confirm-dev-b");
  await app.waitUntil(() => backend.actions().includes("account_delete_device"));
});

test("Rename sets the account alias of the device and refreshes the sidebar name", async () => {
  const nav = navigator();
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
  const host = fleetObpHost(backend, { fleet: ENTRY, navigator: nav });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await showDevices(app);

  await deviceMenu(app, "dev-b");
  await app.press("device-menu-rename-dev-b");
  await app.waitFor("device-rename-field");
  await app.clear("device-rename-field");
  await app.type("device-rename-field", "gpu-box");
  await app.press("device-rename-save");
  await app.waitUntil(() => backend.calls.some(call => call.action === "account_update_device_alias"));
  expect(backend.calls.find(call => call.action === "account_update_device_alias")?.request).toMatchObject({
    device_id: "dev-b",
    device_alias: "gpu-box",
  });
  await app.waitFor("text:GPU-BOX");
});

test("Rename surfaces backend failures as a toast instead of failing silently", async () => {
  const nav = navigator();
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"]!;
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const req = (data ?? {}) as { action?: string };
    if (req.action === "account_update_device_alias") {
      return { ok: false, error: "directory unavailable" };
    }
    return baseInvoke(data);
  };
  const host = fleetObpHost(backend, { fleet: ENTRY, navigator: nav });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await showDevices(app);

  await deviceMenu(app, "dev-b");
  await app.press("device-menu-rename-dev-b");
  await app.waitFor("device-rename-field");
  await app.clear("device-rename-field");
  await app.type("device-rename-field", "gpu-box");
  await app.press("device-rename-save");
  await app.waitFor("text:directory unavailable");
});

test("an outdated device's ⋯ says what it needs", async () => {
  const { app } = await openFleet();
  await deviceMenu(app, "dev-c");
  await app.press("device-update-dev-c");
  await app.waitFor("device-update-dialog");
  await app.waitFor("text:Needs OpenBitFun 1.3 or later");
});

test("a detached job log recycles offscreen events without dropping the end of the page", async () => {
  const backend = createBackend({
    dispatchJob: {
      jobId: "long-job", sessionId: "session-7", state: "succeeded", promptPreview: "Nightly suite",
      workspacePath: "/srv/api", target: { kind: "ssh", connectionId: "conn-1", displayName: "build-box" },
    },
    dispatchPageSize: 300,
    dispatchEvents: Array.from({ length: 300 }, (_, i) => ({
      type: "jobState", state: i === 299 ? "succeeded" : "running", message: `event-${i}`,
    })),
  });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await showDevices(app);
  await app.press("sidebar-device-actions-local");
  await app.press("device-jobs-local");
  await app.waitFor("dispatch-observe-long-job");
  await app.press("dispatch-observe-long-job");
  const first = "text:running · event-0";
  const last = "text:succeeded · event-299";
  await app.waitFor(first);
  expect(app.shows(last)).toBe(false);
  await app.scroll(first, 10000);
  await app.waitFor(last);
  expect(app.shows(first)).toBe(false);
}, 45_000);

test("only this computer's ⋯ lists the jobs it sent; another device's does not", async () => {
  const backend = createBackend({
    dispatchJob: {
      jobId: "job-7",
      sessionId: "session-7",
      promptPreview: "Run the nightly suite",
      title: "Nightly suite",
      state: "running",
      workspacePath: "/srv/api",
      target: { kind: "ssh", connectionId: "conn-1", displayName: "build-box" },
    },
  });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await showDevices(app);
  await app.press("sidebar-device-actions-local");
  await app.press("device-jobs-local");
  await app.waitFor("device-jobs-sheet");
  await app.waitFor("text:Nightly suite");
  expect(app.shows("text:build-box · Working")).toBe(true);
  await app.press("dispatch-cancel-job-7");
  await app.waitUntil(() => backend.cancelledJobs.includes("job-7"));
  // The copy never names the mechanism.
  expect(app.texts().some(text => /dispatch|detached/i.test(text))).toBe(false);

  const { app: fleet } = await openFleet();
  await deviceMenu(fleet, "dev-b");
  expect(fleet.shows("device-jobs-dev-b")).toBe(false);
});

test("without the fleet layer the tree lists this machine's workspaces under one header", async () => {
  const backend = createBackend();
  const host = fleetObpHost(backend, { fleet: null });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await showDevices(app);
  await app.waitFor("label:sidebar-device-tree >> NSH skeleton");
  expect(host.fleetCalls.length).toBe(0);
  expect(app.shows("text:Workspaces")).toBe(true);
  expect(app.shows("sidebar-new-workspace")).toBe(true);
});

function localWorkspaceBackend() {
  return createBackend({
    openedWorkspaces: [
      { id: "a", name: "Project A", rootPath: "/a", workspaceKind: "local" },
      { id: "b", name: "Project B", rootPath: "/b", workspaceKind: "local" },
    ],
    currentWorkspaceId: "b",
    sessions: [
      { sessionId: "a1", workspaceId: "a", sessionName: "First A", messageCount: 1 },
      { sessionId: "b1", workspaceId: "b", sessionName: "First B", messageCount: 1 },
    ],
  });
}

async function openLocalWorkspaces(backend: ReturnType<typeof createBackend>) {
  const app = await open("../App.tsx", { ...DESKTOP, platform: "windows", host: { handlers: backend.handlers } });
  // Start in B so the sidebar has already read A's page before creation.
  await app.waitFor("id:sidebar-session-b1");
  await app.waitFor("id:sidebar-session-a1");
  await app.press("id:sidebar-session-a1");
  await app.hover("id:sidebar-workspace-row-a");
  return app;
}

test("without Fleet a new running session stays reachable after switching workspaces", async () => {
  const backend = localWorkspaceBackend();
  const app = await openLocalWorkspaces(backend);
  await app.press("sidebar-new-session-a");
  const row = "id:sidebar-session-session-new";
  await app.waitUntil(() => app.accessibility(row)?.selected === true);
  backend.setRunningTurn("session-new", "turn-new");
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-new", turnId: "turn-new", userInput: "Run tests" },
  });
  await app.waitFor(`${row} >> label:Working`);
  await app.press("id:sidebar-session-b1");
  await app.waitUntil(() => app.accessibility("id:sidebar-session-b1")?.selected === true);
  expect(app.shows("id:sidebar-session-a1")).toBe(true);
  expect(app.shows(`${row} >> label:Working`)).toBe(true);
  await app.press(row);
  await app.waitUntil(() => app.accessibility(row)?.selected === true);
});

test("a late session creation refreshes its original workspace without taking focus back", async () => {
  const backend = localWorkspaceBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  let markRequested!: () => void;
  const requested = new Promise<void>(resolve => { markRequested = resolve; });
  let finish!: () => void;
  backend.handlers["openbitfun.invoke"] = data => {
    if ((data as { action: string }).action !== "create_session") return invoke(data);
    return new Promise(resolve => {
      finish = () => resolve(invoke(data));
      markRequested();
    });
  };
  const app = await openLocalWorkspaces(backend);
  const creating = app.press("sidebar-new-session-a");
  await requested;
  await app.press("id:sidebar-session-b1");
  await app.waitUntil(() => app.accessibility("id:sidebar-session-b1")?.selected === true);
  finish();
  await creating;
  await app.waitFor("id:sidebar-session-session-new");
  expect(app.accessibility("id:sidebar-session-b1")?.selected).toBe(true);
});

test("a phone's Sessions tab is the same tree with touch-sized rows and its actions shown", async () => {
  const { app } = await openFleet(navigator(), PHONE);
  await app.waitFor("label:session-list-scene");
  await app.waitFor("id:sidebar-session-session-1");
  // No hover on a phone: the row actions are drawn already.
  expect(app.shows("sidebar-device-actions-dev-b")).toBe(true);
  expect(app.shows("sidebar-new-session-workspace-1")).toBe(true);
  const row = app.layout("id:sidebar-device-row-dev-b");
  expect(row?.height ?? 0).toBeGreaterThanOrEqual(44);
});

test("opening an unread CLI session clears the sidebar checkmark immediately and sends mark_session_seen with workspaceId", async () => {
  const futureActivityMs = Date.now() + 60_000; // simulate remote CLI host clock ahead of local clock
  const nav = {
    revision: 5,
    full: true,
    removedDeviceIds: [],
    totals: { running: 0, waiting: 0, unread: 1 },
    devices: [
      fleetDeviceRow(
        "dev-a",
        "MacBook",
        [
          {
            workspaceId: "workspace-1",
            name: "openbitfun",
            rootPath: "/repo",
            isHostCurrent: true,
            sessions: [fleetSessionRow("dev-a", "workspace-1", "session-1", "Local thread")],
          },
        ],
        { isClientDevice: true },
      ),
      fleetDeviceRow(
        "dev-ubuntu",
        "ubuntu",
        [
          {
            workspaceId: "ws-ubuntu-assistant",
            name: "小福",
            rootPath: "/home/u/.openbitfun/assistant",
            kind: "assistant",
            sessions: [
              {
                ...fleetSessionRow("dev-ubuntu", "ws-ubuntu-assistant", "session-greet", "问候", futureActivityMs),
                unread: true,
              },
            ],
          },
        ],
        { hostKind: "cli" },
      ),
    ],
  };
  const { app, host } = await openFleet(nav);
  await app.waitFor("id:sidebar-session-session-greet");
  // Unread completed session starts with the green "Done" checkmark.
  expect(app.shows("id:sidebar-session-session-greet >> label:Done")).toBe(true);

  await app.press("id:sidebar-session-session-greet");
  // Even before the peer's updated digest returns (and even with clock skew), the checkmark clears right away.
  await app.waitUntil(() => !app.shows("id:sidebar-session-session-greet >> label:Done"));
  await app.waitUntil(() =>
    host.fleetCalls.some(call => call.target === "dev-ubuntu" && call.command === "mark_session_seen"),
  );
  const seenCall = host.fleetCalls.find(call => call.target === "dev-ubuntu" && call.command === "mark_session_seen");
  expect((seenCall?.args.request as Record<string, unknown>)?.sessionId).toBe("session-greet");
  expect((seenCall?.args.request as Record<string, unknown>)?.workspaceId).toBe("ws-ubuntu-assistant");
  const reads = () => host.fleetCalls.filter(call => call.target === "dev-ubuntu" &&
    ["mark_session_seen", "get_session_transcript_view", "get_session_interaction_mailbox"].includes(call.command));
  const before = reads().length;
  await app.press("id:sidebar-session-session-greet");
  expect(reads()).toHaveLength(before);
});

test("a persisted failed fleet session renders as Failed rather than Needs you and clears once opened", async () => {
  const nav = {
    revision: 7,
    full: true,
    removedDeviceIds: [],
    totals: { running: 0, waiting: 0, unread: 1 },
    devices: [
      fleetDeviceRow(
        "dev-a",
        "MacBook",
        [
          {
            workspaceId: "workspace-1",
            name: "openbitfun",
            rootPath: "/repo",
            isHostCurrent: true,
            sessions: [fleetSessionRow("dev-a", "workspace-1", "session-1", "Local thread")],
          },
        ],
        { isClientDevice: true },
      ),
      fleetDeviceRow(
        "dev-ubuntu",
        "ubuntu",
        [
          {
            workspaceId: "ws-ubuntu",
            name: "api",
            rootPath: "/srv/api",
            sessions: [
              {
                ...fleetSessionRow("dev-ubuntu", "ws-ubuntu", "session-failed", "Broken deploy"),
                status: "idle",
                unread: true,
                failed: true,
                needsAttention: false,
              },
            ],
          },
        ],
        { hostKind: "cli" },
      ),
    ],
  };
  const { app } = await openFleet(nav);
  await app.waitFor("id:sidebar-session-session-failed >> label:Failed");
  expect(app.shows("id:sidebar-session-session-failed >> label:Needs you")).toBe(false);

  await app.press("id:sidebar-session-session-failed");
  await app.waitUntil(() => !app.shows("id:sidebar-session-session-failed >> label:Failed"));
});

test("sidebar account avatar centers on the workspace icon slot and username left-aligns with tree text", async () => {
  const { app } = await openFleet();
  await app.waitFor("id:sidebar-workspace-row-workspace-1");
  await app.waitFor("id:sidebar-session-session-1");
  await app.waitFor("id:sidebar-account-avatar");
  await app.waitFor("id:sidebar-account-label");

  const workspaceRow = app.layout("id:sidebar-workspace-row-workspace-1");
  const workspaceLabel = app.layout("id:sidebar-workspace-row-workspace-1 >> text:openbitfun");
  const sessionLabel = app.layout("id:sidebar-session-session-1 >> text:Fix flaky test");
  const avatar = app.layout("id:sidebar-account-avatar");
  const accountLabel = app.layout("id:sidebar-account-label");

  expect(workspaceRow).not.toBeNull();
  expect(workspaceLabel).not.toBeNull();
  expect(sessionLabel).not.toBeNull();
  expect(avatar).not.toBeNull();
  expect(accountLabel).not.toBeNull();

  const workspaceIconCenterX = workspaceRow!.x + designTokens.metrics.navigationPanel.iconSize / 2;
  const avatarCenterX = avatar!.x + avatar!.width / 2;
  expect(avatarCenterX).toBe(workspaceIconCenterX);
  expect(accountLabel!.x).toBe(workspaceLabel!.x);
  expect(accountLabel!.x).toBe(sessionLabel!.x);
});

test("this-device marker renders as an inverted pill capsule on the chrome surface", async () => {
  const { app } = await openFleet();
  await app.waitFor("id:sidebar-device-this-device-dev-a");

  const pillStyle = app.viewStyle("id:sidebar-device-this-device-dev-a");
  const textStyleVal = app.spanStyle("id:sidebar-device-this-device-dev-a >> text:This device");
  expect(pillStyle?.backgroundColor).toBeDefined();
  expect(textStyleVal.color).toBeDefined();
  expect(pillStyle?.backgroundColor).not.toBe(textStyleVal.color);
});

test("temporary dev route tag shows LAN/P2P/Relay and latency on the right side of peer device headers", async () => {
  const nav = navigator();
  nav.devices = nav.devices.map(device => {
    const id = (device as { deviceId?: string }).deviceId;
    if (id === "dev-a") return { ...device, route: { kind: "local" } };
    if (id === "dev-b") return { ...device, route: { kind: "direct_lan", latencyMs: 12 } };
    return device;
  });
  nav.devices.push({
    ...fleetDeviceRow(
      "dev-p2p",
      "studio",
      [{ workspaceId: "ws-p", name: "app", rootPath: "/app", isHostCurrent: true, sessions: [] }],
      { hostKind: "desktop" },
    ),
    route: { kind: "direct_ipv4", latencyMs: 34 },
  });
  nav.devices.push({
    ...fleetDeviceRow(
      "dev-relay",
      "ubuntu",
      [{ workspaceId: "ws-r", name: "srv", rootPath: "/srv", isHostCurrent: true, sessions: [] }],
      { hostKind: "cli" },
    ),
    route: { kind: "relayed_server", latencyMs: 48 },
  });
  const { app } = await openFleet(nav);
  await app.waitFor("id:sidebar-device-dev-route-dev-b");
  await app.waitFor("id:sidebar-device-dev-route-dev-p2p");
  await app.waitFor("id:sidebar-device-dev-route-dev-relay");

  expect(app.shows("id:sidebar-device-dev-route-dev-a")).toBe(false);
  expect(app.shows("text:LAN · 12ms")).toBe(true);
  expect(app.shows("text:P2P · 34ms")).toBe(true);
  expect(app.shows("text:Relay · 48ms")).toBe(true);

  const sectionBox = app.layout("label:sidebar-device-dev-relay");
  const nameBox = app.layout("id:sidebar-device-row-dev-relay >> text:UBUNTU");
  const routeBox = app.layout("id:sidebar-device-dev-route-dev-relay");
  expect(sectionBox).not.toBeNull();
  expect(nameBox).not.toBeNull();
  expect(routeBox).not.toBeNull();
  expect(routeBox!.x).toBeGreaterThan(nameBox!.x + nameBox!.width);
  expect(routeBox!.x + routeBox!.width).toBeLessThanOrEqual(sectionBox!.x + sectionBox!.width + 2);
  expect(Math.abs((routeBox!.y + routeBox!.height / 2) - (nameBox!.y + nameBox!.height / 2))).toBeLessThanOrEqual(4);
});

test("desktop sidebar buttons use compact nav item height with a 1px gap between adjacent buttons", async () => {
  const nav = {
    revision: 8,
    full: true,
    removedDeviceIds: [],
    totals: { running: 0, waiting: 0, unread: 0 },
    devices: [
      fleetDeviceRow(
        "dev-a",
        "MacBook",
        [
          {
            workspaceId: "ws-1",
            name: "Assistant",
            rootPath: "/assistant",
            kind: "assistant",
            isHostCurrent: true,
            sessions: [
              fleetSessionRow("dev-a", "ws-1", "s-1", "New session"),
              fleetSessionRow("dev-a", "ws-1", "s-2", "Second session"),
              fleetSessionRow("dev-a", "ws-1", "s-3", "Third session"),
              fleetSessionRow("dev-a", "ws-1", "s-4", "Fourth session"),
            ],
          },
          {
            workspaceId: "ws-empty",
            name: "Empty project",
            rootPath: "/empty",
            sessions: [],
          },
          {
            workspaceId: "ws-2",
            name: "OpenBitFun",
            rootPath: "/repo",
            sessions: [fleetSessionRow("dev-a", "ws-2", "s-5", "Repo thread")],
          },
        ],
        { isClientDevice: true },
      ),
      fleetDeviceRow("dev-b", "linux-box", [], { hostKind: "cli" }),
    ],
  };
  const { app } = await openFleet(nav);
  await app.waitFor("id:sidebar-session-s-5");
  await app.waitFor("label:sidebar-show-more-ws-1");

  const search = app.layout("label:global-search-trigger");
  const library = app.layout("label:nav-library");
  const deviceRow = app.layout("id:sidebar-device-row-dev-a");
  const ws1 = app.layout("id:sidebar-workspace-row-ws-1");
  const s1 = app.layout("id:sidebar-session-s-1");
  const s2 = app.layout("id:sidebar-session-s-2");
  const s3 = app.layout("id:sidebar-session-s-3");
  const showMore = app.layout("label:sidebar-show-more-ws-1");
  const wsEmpty = app.layout("id:sidebar-workspace-row-ws-empty");
  const ws2 = app.layout("id:sidebar-workspace-row-ws-2");
  const s5 = app.layout("id:sidebar-session-s-5");
  const account = app.layout("label:account-row");

  expect(search?.height).toBe(layout.navItemHeight + space.xs);
  const all = [library, deviceRow, ws1, s1, s2, s3, showMore, wsEmpty, ws2, s5, account];
  for (const box of all) {
    expect(box).not.toBeNull();
    expect(box!.height).toBe(layout.navItemHeight);
  }

  const gapBetween = (upper: NonNullable<typeof search>, lower: NonNullable<typeof search>) =>
    lower.y - (upper.y + upper.height);

  expect(gapBetween(search!, library!)).toBe(layout.navItemGap + space.sm);
  expect(gapBetween(deviceRow!, ws1!)).toBe(layout.navItemGap);
  expect(gapBetween(ws1!, s1!)).toBe(layout.navItemGap);
  expect(gapBetween(s1!, s2!)).toBe(layout.navItemGap);
  expect(gapBetween(s2!, s3!)).toBe(layout.navItemGap);
  expect(gapBetween(s3!, showMore!)).toBe(layout.navItemGap);
  expect(gapBetween(showMore!, wsEmpty!)).toBe(layout.navItemGap);
  expect(gapBetween(wsEmpty!, ws2!)).toBe(layout.navItemGap);
  expect(gapBetween(ws2!, s5!)).toBe(layout.navItemGap);
});

for (const legacy of [false, true]) {
  test(`assistant workspaces use the outline icon by default and honor chosen avatars over ${legacy ? "a legacy" : "the current"} fleet digest`, async () => {
    let avatar = legacy ? "robot-02" : "";
    const workspace = {
      workspaceId: "ws-asst",
      name: "哥伦比亚",
      rootPath: "/home/me/.openbitfun/assistants/columbia",
      kind: "assistant",
      iconGlyph: "pets",
      ...(legacy ? {} : { assistantAvatar: avatar }),
      sessions: [fleetSessionRow("dev-peer", "ws-asst", "s-asst-1", "Hello")],
    };
    const peer = fleetDeviceRow("dev-peer", "Peer", [workspace], { hostKind: "cli" });
    const nav = {
      revision: 10,
      full: true,
      removedDeviceIds: [],
      totals: { running: 0, waiting: 0, unread: 0 },
      devices: [fleetDeviceRow("dev-a", "MacBook", [], { isClientDevice: true }), peer],
    };
    const backend = createBackend();
    const baseInvoke = backend.handlers["openbitfun.invoke"]!;
    backend.handlers["openbitfun.invoke"] = (data: unknown) => {
      const req = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
      const identityRecord = () => ({ id: workspace.workspaceId, identity: { avatar, emoji: "🧭" } });
      if (req.action === "get_assistant_workspaces") return { ok: true, value: [identityRecord()] };
      if (req.action === "set_assistant_identity") {
        avatar = String(req.request?.avatar ?? "");
        if (!legacy) {
          const [row] = peer.workspaces as [Record<string, unknown>];
          row.assistantAvatar = avatar;
        }
        nav.revision += 1;
        return { ok: true, value: { workspace: identityRecord() } };
      }
      return baseInvoke(data);
    };
    const host = fleetObpHost(backend, { fleet: ENTRY, navigator: nav });
    const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
    await showDevices(app);
    const outline = "id:sidebar-workspace-icon-ws-asst-agent";
    const initial = legacy ? "id:sidebar-workspace-avatar-ws-asst-robot-02" : outline;
    await app.waitFor(initial);
    expect(app.shows("id:sidebar-workspace-avatar-ws-asst-joystick-ink-mint")).toBe(false);
    expect(app.layout(initial)?.width).toBe(space.lg);
    const catalogReads = host.fleetCalls.filter(call => call.command === "get_assistant_workspaces");
    expect(catalogReads.map(call => call.target)).toEqual(legacy ? ["dev-peer"] : []);

    await app.hover("id:sidebar-workspace-row-ws-asst");
    expect(app.shows(initial)).toBe(true);
    await app.press("sidebar-workspace-actions-ws-asst");
    await app.press("text:Change icon…");
    await app.waitFor("workspace-icon-avatar-robot-03");
    expect(app.shows("workspace-icon-glyph-pets")).toBe(false);
    await app.press("workspace-icon-avatar-robot-03");
    await app.press("workspace-icon-save");
    await app.waitFor("id:sidebar-workspace-avatar-ws-asst-robot-03");
    expect(app.shows(outline)).toBe(false);

    const setCall = host.fleetCalls.find(call => call.command === "set_assistant_identity");
    expect(setCall?.target).toBe("dev-peer");
    expect(setCall?.args.request).toEqual({ workspaceId: "ws-asst", avatar: "robot-03" });
    await app.hover("id:sidebar-workspace-row-ws-asst");
    await app.press("sidebar-workspace-actions-ws-asst");
    await app.press("text:Change icon…");
    await app.press("workspace-icon-avatar-joystick-ink-mint");
    await app.press("workspace-icon-save");
    await app.waitFor(outline);
    expect(app.shows("id:sidebar-workspace-avatar-ws-asst-robot-03")).toBe(false);
    expect(host.fleetCalls.some(call => ["get_workspace_icon", "set_workspace_icon"].includes(call.command))).toBe(false);
  });
}

test("sidebar session timestamps always render compact English units (1s/1m/1h/1d)", async () => {
  const now = Date.now();
  const nav = {
    revision: 12,
    full: true,
    removedDeviceIds: [],
    totals: { running: 0, waiting: 0, unread: 0 },
    devices: [
      fleetDeviceRow(
        "dev-a",
        "MacBook",
        [
          {
            workspaceId: "ws-1",
            name: "OpenBitFun",
            rootPath: "/repo",
            isHostCurrent: true,
            sessions: [
              fleetSessionRow("dev-a", "ws-1", "s-min", "Recent minutes", now - 19 * 60_000),
              fleetSessionRow("dev-a", "ws-1", "s-hour", "Recent hours", now - 16 * 3_600_000),
              fleetSessionRow("dev-a", "ws-1", "s-day", "Recent day", now - 86_400_000),
            ],
          },
        ],
        { isClientDevice: true },
      ),
    ],
  };
  const backend = createBackend({ configs: { app: { language: "zh-CN" } } });
  const host = fleetObpHost(backend, { fleet: ENTRY, navigator: nav });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await showDevices(app);
  await app.waitFor("text:工作区");
  await app.waitFor("text:19m");
  expect(app.shows("text:16h")).toBe(true);
  expect(app.shows("text:1d")).toBe(true);
  expect(app.texts().some(t => t.includes("分钟前") || t.includes("小时前") || t.includes("天前"))).toBe(false);

  const unselectedTitleStyle = app.spanStyle("id:sidebar-session-s-hour >> text:Recent hours");
  const unselectedAgeStyle = app.spanStyle("id:sidebar-session-age-s-hour >> text:16h");
  expect(unselectedAgeStyle.fontFamily).toBe(unselectedTitleStyle.fontFamily);
  expect(unselectedTitleStyle.fontWeight).toBe(400);
  expect(unselectedAgeStyle.fontWeight).toBe(400);

  const selectedAgeStyle = app.spanStyle("id:sidebar-session-age-s-min >> text:19m");
  expect(selectedAgeStyle.fontFamily).toBe(unselectedTitleStyle.fontFamily);
  expect(selectedAgeStyle.fontWeight).toBe(400);
});

test("leading active sessions stay visible past the 3-row preview and collapsed workspaces show their active mark", async () => {
  const nav = {
    revision: 13,
    full: true,
    removedDeviceIds: [],
    totals: { running: 3, waiting: 1, unread: 0 },
    devices: [
      fleetDeviceRow(
        "dev-a",
        "MacBook",
        [
          {
            workspaceId: "ws-active",
            name: "ActiveRepo",
            rootPath: "/repo/active",
            isHostCurrent: true,
            sessions: [
              { ...fleetSessionRow("dev-a", "ws-active", "s-wait", "Needs approval"), status: "waiting", needsAttention: true },
              { ...fleetSessionRow("dev-a", "ws-active", "s-run-1", "Build backend"), status: "running" },
              { ...fleetSessionRow("dev-a", "ws-active", "s-run-2", "Run tests"), status: "running" },
              { ...fleetSessionRow("dev-a", "ws-active", "s-run-3", "Lint workspace"), status: "running" },
              fleetSessionRow("dev-a", "ws-active", "s-idle-1", "Old idle thread"),
            ],
            sessionTotal: 5,
          },
        ],
        { isClientDevice: true },
      ),
    ],
  };
  const { app } = await openFleet(nav);
  await app.waitFor("id:sidebar-session-s-wait");
  // All 4 leading active sessions stay visible without clicking "Show more".
  expect(app.shows("id:sidebar-session-s-run-1")).toBe(true);
  expect(app.shows("id:sidebar-session-s-run-2")).toBe(true);
  expect(app.shows("id:sidebar-session-s-run-3")).toBe(true);
  // Idle rows beyond the active prefix stay behind "Show more".
  expect(app.shows("id:sidebar-session-s-idle-1")).toBe(false);
  expect(app.shows("label:sidebar-show-more-ws-active")).toBe(true);

  // Expanding does not draw a duplicate mark on the workspace row itself.
  expect(app.shows("id:sidebar-workspace-active-mark-ws-active")).toBe(false);

  // Folding the workspace surfaces the leading active mark on the workspace row once unhovered.
  await app.press("label:sidebar-workspace-toggle-ws-active");
  await app.waitUntil(() => !app.shows("id:sidebar-session-s-wait"));
  await app.hover("text:Workspaces");
  await app.waitFor("id:sidebar-workspace-active-mark-ws-active");
  expect(app.shows("label:sidebar-workspace-ws-active >> label:Needs you")).toBe(true);
});

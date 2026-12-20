import { expect, open, test } from "nsh/test";
import { createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow } from "./support";

const REVEAL = "Reveal in file manager";
const LINK = "text:build.log";
const PATH = "/repo/logs/build output.log";

async function openLinkMenu(scope: "local" | "peer" | "ssh" | "browser") {
  const owner = scope === "peer" ? "builder" : "entry";
  const workspace = {
    id: "workspace-1", name: "Project", rootPath: "/repo",
    workspaceKind: scope === "ssh" ? "remote_ssh" : "local",
  };
  const backend = createBackend({ openedWorkspaces: [workspace] });
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action } = data as { action: string };
    if (action === "fleet_attention") return { ok: true, value: { revision: 1, groups: [], badge: 0 } };
    if (action === "load_session_turns") {
      return { ok: true, value: [{
        id: "turn-1", userMessage: { content: "Show the build log." },
        modelRounds: [{ assistantMessage: { content: "Log: [build.log](logs/build%20output.log#L12)" } }],
      }] };
    }
    if (action === "resolve_file_open_action") {
      // A stale host decision must never authorize a local action on a remote path.
      return { ok: true, value: {
        action: "open_external", reason: "exceeds_inline_size_limit", category: "text_or_code",
        isRemoteWorkspace: false, sizeBytes: 25 * 1024 * 1024,
      } };
    }
    return invoke(data);
  };
  const rows = [{
    workspaceId: workspace.id, name: workspace.name, rootPath: workspace.rootPath, kind: workspace.workspaceKind,
    sessions: [fleetSessionRow(owner, workspace.id, "session-1", "Build")],
  }];
  const fleet = { protocol: 1, cursorState: {}, deviceId: "entry" };
  const host = fleetObpHost(backend, {
    fleet,
    navigator: {
      revision: 1, full: true, removedDeviceIds: [], totals: { running: 0, waiting: 0, unread: 0 },
      devices: [
        fleetDeviceRow("entry", "Desktop", owner === "entry" ? rows : [], { isClientDevice: true }),
        ...(owner === "builder" ? [fleetDeviceRow(owner, "Builder", rows)] : []),
      ],
    },
  });
  // Drive the native and browser shells against the same simulated fleet.
  let id = 0;
  host.handlers["openbitfun.wireReady"] = () => JSON.stringify({ version: "9.9.9", platform: "macos", dataDir: null, fleet });
  host.handlers["openbitfun.wireInvoke"] = data => {
    const { command, argsJson } = data as { command: string; argsJson: string };
    if (command === "fleet_events") return new Promise(() => undefined);
    if (command === "host_shell_attach" || command === "host_shell_respond") return "null";
    const params = { command, args: JSON.parse(argsJson) };
    const frame = JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "call", params });
    const replies = host.handlers["openbitfun.obpSend"]({ frame }) as string[];
    const reply = JSON.parse(replies[0]);
    if (reply.error) throw new Error(reply.error.message);
    return JSON.stringify(reply.result ?? null);
  };
  const browser = scope === "browser";
  const app = await open(browser ? "./fixtures/obpApp.tsx" : "./fixtures/nativeApp.tsx", {
    width: 1440, height: 900, platform: browser ? "web" : "macos", host: { handlers: host.handlers },
  });
  await app.press("id:sidebar-session-session-1");
  await app.waitFor(LINK);
  await app.rightClick(LINK);
  return { app, host, owner };
}

test("revealing a session link targets its local fleet workspace with the decoded path and no line suffix", async () => {
  const { app, host } = await openLinkMenu("local");
  await app.chooseMenuItem(REVEAL);
  await app.waitUntil(() => host.fleetCalls.some(call => call.command === "reveal_in_explorer"));
  expect(host.fleetCalls.filter(call => call.command === "reveal_in_explorer")).toEqual([
    { target: "entry", command: "reveal_in_explorer", args: { request: { workspaceId: "workspace-1", path: PATH } } },
  ]);
  expect(host.fleetCalls.some(call => call.command === "resolve_file_open_action")).toBe(false);
  expect(host.calls.some(call => call.command === "open_file_in_external_app")).toBe(false);
});

for (const [scope, locality, notice] of [
  ["peer", "remote_device", "build output.log is on Builder and cannot open in a local app here. Open it on that device or download it from the Files panel."],
  ["ssh", "local_desktop", "build output.log lives in a remote workspace and cannot open in a local app. Download it from the Files panel to open locally."],
  ["browser", "no_local_shell", "build output.log cannot open in a local app from this client. Open it in the desktop app on that device or download it from the Files panel."],
] as const) {
  test(`session links on ${scope} never offer or invoke local file actions`, async () => {
    const { app, host, owner } = await openLinkMenu(scope);
    // Browsers may leave right-click handling entirely to the platform.
    const labels = (app.menu() ?? []).map(item => item.label);
    if (scope !== "browser") expect(labels).toContain("Copy path");
    expect(labels).not.toContain(REVEAL);
    expect(labels).not.toContain("Open in default app");
    if (labels.length) await app.closeMenu();
    await app.press(LINK);
    await app.waitFor(notice);
    const resolve = host.fleetCalls.find(call => call.command === "resolve_file_open_action");
    expect(resolve?.target).toBe(owner);
    const request = resolve?.args.request as Record<string, unknown>;
    expect(request.clientLocality).toBe(locality);
    expect(request.path).toBe(PATH);
    expect(request.workspaceId).toBe("workspace-1");
    const commands = [...host.calls, ...host.fleetCalls].map(call => call.command);
    expect(commands).not.toContain("reveal_in_explorer");
    expect(commands).not.toContain("open_file_in_external_app");
    expect(commands).not.toContain("read_file_content");
  });
}

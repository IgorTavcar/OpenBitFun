// Multi-device UI/UX parity: host directory browsing on peer devices (New Workspace,
// Skills folder install, Diagnostics log browser, Memory folder browser, SSH transfer),
// per-device SSH profile management, connection status and port forwarding,
// peer session Markdown export download, browser/phone file upload via Picker,
// Windows/POSIX peer path helpers, and empty peer sidebar workspace creation.

import { Buffer } from "buffer";
import { expect, open, test } from "nsh/test";
import { getHostParentPath, joinHostPath, normalizeHostPath } from "../src/sshRemoteStore";
import {
  createBackend,
  fleetDeviceRow,
  fleetObpHost,
  fleetSessionRow,
  openToolScene,
  selectTreeWorkspace,
  showDevices,
  type Backend,
} from "./support";

async function openSkillsTab(app: Awaited<ReturnType<typeof open>>): Promise<void> {
  await app.press("nav-library");
  await app.waitFor("library-tab-skills");
  await app.press("library-tab-skills");
}

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };
const HARNESS = "./fixtures/obpApp.tsx";
const NATIVE_HARNESS = "./fixtures/nativeApp.tsx";

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function createPeerFleetNavigator(options: {
  peerWorkspaces?: Array<Record<string, unknown>>;
  peerHostKind?: "desktop" | "cli";
  peerCapabilities?: string[];
} = {}) {
  return {
    revision: 2,
    full: true,
    devices: [
      fleetDeviceRow(
        "dev-a",
        "MacBook",
        [
          {
            workspaceId: "workspace-1",
            name: "OpenBitFun",
            rootPath: "/repo",
            isHostCurrent: true,
            sessions: [fleetSessionRow("dev-a", "workspace-1", "session-1", "Local task")],
          },
        ],
        { isClientDevice: true },
      ),
      fleetDeviceRow(
        "dev-b",
        "Raing5Days_1",
        (options.peerWorkspaces ?? [
          {
            workspaceId: "ws-peer-1",
            name: "PeerRepo",
            rootPath: "/Users/raing/code/PeerRepo",
            isHostCurrent: true,
            sessions: [fleetSessionRow("dev-b", "ws-peer-1", "session-peer-1", "Peer task")],
          },
        ]) as Parameters<typeof fleetDeviceRow>[2],
        {
          hostKind: options.peerHostKind ?? "desktop",
          hostCapabilities: options.peerCapabilities ?? [
            "fleet_v1",
            "snapshot_storage_v1",
            "runtime_attachment_upload_v1",
          ],
        },
      ),
    ],
    removedDeviceIds: [],
    totals: { running: 0, waiting: 0, unread: 0 },
  };
}

/**
 * Wraps `fleetObpHost` over the native desktop JSON wire (`fixtures/nativeApp.tsx`),
 * so `windowShellId() === "nsh-desktop"` and `fileDownloadMode() === "backend"`.
 */
function nativeFleetWire(
  backend: Backend,
  navigator: ReturnType<typeof createPeerFleetNavigator>,
) {
  const obp = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator,
  });
  let reqId = 1;
  const localPickerCalls: unknown[] = [];
  const handlers: Record<string, (data: unknown) => unknown> = {
    "openbitfun.wireReady": () =>
      JSON.stringify({
        version: "9.9.9",
        platform: "macos",
        dataDir: "/tmp/openbitfun-test",
        fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
      }),
    "openbitfun.wirePickDirectory": (data: unknown) => {
      localPickerCalls.push(data);
      return JSON.stringify("/local/should-not-be-used");
    },
    "openbitfun.wirePickFileDialog": () => "null",
    "openbitfun.wireInvoke": (data: unknown) => {
      const { command, argsJson } = data as { command: string; argsJson: string };
      if (command === "host_shell_attach" || command === "host_shell_respond") return "null";
      if (command === "fleet_events") {
        return new Promise<string>(resolve => setTimeout(() => resolve(JSON.stringify({ events: [] })), 400));
      }
      const args = JSON.parse(argsJson) as Record<string, unknown>;
      const replies = obp.handlers["openbitfun.obpSend"]({
        frame: JSON.stringify({ jsonrpc: "2.0", id: reqId++, method: "call", params: { command, args } }),
      }) as string[];
      const reply = JSON.parse(replies[0] ?? "{}") as { result?: unknown; error?: { message?: string } };
      if (reply.error) throw new Error(reply.error.message ?? `${command} failed`);
      return JSON.stringify(reply.result ?? null);
    },
  };
  return { handlers, calls: obp.calls, fleetCalls: obp.fleetCalls, localPickerCalls };
}

test("host path helpers normalize, join, and traverse both POSIX and Windows peer paths", () => {
  expect(normalizeHostPath("C:/Users/Alice/Projects/")).toBe("C:\\Users\\Alice\\Projects");
  expect(normalizeHostPath("c:")).toBe("C:\\");
  expect(joinHostPath("C:\\Users\\Alice", "Projects")).toBe("C:\\Users\\Alice\\Projects");
  expect(joinHostPath("C:\\", "Dev")).toBe("C:\\Dev");
  expect(getHostParentPath("C:\\Users\\Alice\\Projects")).toBe("C:\\Users\\Alice");
  expect(getHostParentPath("C:\\Users")).toBe("C:\\");
  expect(getHostParentPath("C:\\")).toBeNull();
  expect(getHostParentPath("\\\\server\\share\\sub")).toBe("\\\\server\\share");
  expect(getHostParentPath("\\\\server\\share")).toBeNull();

  expect(normalizeHostPath("/Users/raing/code/")).toBe("/Users/raing/code");
  expect(joinHostPath("/Users/raing", "code")).toBe("/Users/raing/code");
  expect(getHostParentPath("/Users/raing/code")).toBe("/Users/raing");
  expect(getHostParentPath("/Users")).toBe("/");
  expect(getHostParentPath("/")).toBeNull();
});

test("New Workspace on a peer device shows Browse, navigates the peer filesystem, creates a folder, and opens it on the peer", async () => {
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"] as (data: unknown) => unknown;

  const fsEntries: Record<string, Array<{ path: string; name: string; isDirectory: boolean; size?: number }>> = {
    "/Users/raing": [
      { path: "/Users/raing/code", name: "code", isDirectory: true },
      { path: "/Users/raing/notes.txt", name: "notes.txt", isDirectory: false, size: 120 },
    ],
    "/Users/raing/code": [
      { path: "/Users/raing/code/app", name: "app", isDirectory: true },
    ],
    "/Users/raing/code/new-proj": [],
  };

  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = asRecord(data);
    const action = String(args.action ?? "");
    const request = asRecord(args.request);
    if (action === "get_system_info") {
      return { ok: true, value: { platform: "macos", arch: "aarch64", homeDir: "/Users/raing" }, transport: "dev" };
    }
    if (action === "get_directory_children") {
      const path = String(request.path ?? "");
      return { ok: true, value: fsEntries[path] ?? [], transport: "dev" };
    }
    if (action === "create_directory") {
      const path = String(request.path ?? "");
      fsEntries[path] = [];
      return { ok: true, value: null, transport: "dev" };
    }
    if (action === "open_workspace") {
      const path = String(request.path ?? "");
      return {
        ok: true,
        value: { id: "ws-peer-new", name: "new-proj", rootPath: path, workspaceKind: "normal" },
        transport: "dev",
      };
    }
    return baseInvoke(data);
  };

  const wire = nativeFleetWire(backend, createPeerFleetNavigator());
  const app = await open(NATIVE_HARNESS, { ...DESKTOP, host: { handlers: wire.handlers } });
  await app.waitFor("id:sidebar-device-row-dev-b");

  // Open New Workspace directly on peer Raing5Days_1.
  await app.hover("id:sidebar-device-row-dev-b");
  await app.waitFor("sidebar-new-workspace-dev-b");
  await app.press("sidebar-new-workspace-dev-b");
  await app.waitFor("new-workspace-modal");
  await app.waitFor("On Raing5Days_1");

  // The Browse button MUST be visible and enabled on a peer device.
  await app.waitFor("new-workspace-browse-local");
  expect(app.enabled("new-workspace-browse-local")).toBe(true);

  // Clicking Browse opens the in-app host directory browser targeting dev-b (never controller's native picker).
  await app.press("new-workspace-browse-local");
  await app.waitFor("remote-file-browser-modal");
  await app.waitFor("remote-entry-code");
  expect(wire.localPickerCalls).toHaveLength(0);
  expect(
    wire.fleetCalls.some(
      call =>
        call.target === "dev-b" &&
        call.command === "get_directory_children" &&
        asRecord(call.args.request).path === "/Users/raing" &&
        asRecord(call.args.request).remoteConnectionId === "",
    ),
  ).toBe(true);

  // Navigate into /Users/raing/code and create a new folder on dev-b.
  await app.press("remote-entry-code");
  await app.waitFor("remote-entry-app");
  await app.press("remote-browser-new-folder-toggle");
  await app.type("remote-browser-new-dir-name", "new-proj");
  await app.press("remote-browser-new-dir-create");
  await app.waitUntil(() =>
    wire.fleetCalls.some(
      call =>
        call.target === "dev-b" &&
        call.command === "create_directory" &&
        asRecord(call.args.request).path === "/Users/raing/code/new-proj" &&
        asRecord(call.args.request).remoteConnectionId === "",
    ),
  );

  // Select this folder -> fills New Workspace path input and closes the browser.
  await app.waitFor("/Users/raing/code/new-proj");
  await app.waitUntil(() => app.enabled("remote-browser-open"));
  await app.press("remote-browser-open");
  await app.waitFor("remote-file-browser-modal", { state: "gone" });
  expect(app.value("new-workspace-local-path")).toBe("/Users/raing/code/new-proj");

  // Confirm opens the workspace on dev-b.
  await app.press("new-workspace-confirm");
  await app.waitUntil(() =>
    wire.fleetCalls.some(
      call =>
        call.target === "dev-b" &&
        call.command === "open_workspace" &&
        asRecord(call.args.request).path === "/Users/raing/code/new-proj",
    ),
  );
});

test("New Workspace keeps the Docker picker and typed host path on the original peer if it disappears", async () => {
  const backend = createBackend();
  const navigator = createPeerFleetNavigator();
  const wire = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" }, navigator,
  });
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const action = asRecord(data).action;
    if (action === "ssh_list_docker_containers" || action === "open_workspace") {
      return wire.fleetCalls.at(-1)?.target === "dev-b"
        ? { ok: false, error: "Peer workspace unavailable" }
        : { ok: true, value: action === "open_workspace" ? { id: "local-workspace" } : [] };
    }
    return baseInvoke(data);
  };
  const app = await open(HARNESS, { ...DESKTOP, host: { handlers: wire.handlers } });
  await app.waitFor("id:sidebar-device-row-dev-b");
  await app.hover("id:sidebar-device-row-dev-b");
  await app.press("sidebar-new-workspace-dev-b");
  await app.waitFor("On Raing5Days_1");
  await app.type("new-workspace-local-path", "/srv/peer-project");
  navigator.devices.pop();
  navigator.revision++;
  await app.host.send("openbitfun.obpFrames", [JSON.stringify({
    jsonrpc: "2.0", method: "event",
    params: { seq: 1, event: "fleet://index-changed", payload: { revision: navigator.revision, deviceIds: ["dev-b"] } },
  })]);
  await app.waitFor("id:session-header >> text:Local task");
  await app.press("new-workspace-env-mode");
  await app.press("new-ws-env-container");
  await app.waitUntil(() => wire.fleetCalls.some(call => call.command === "ssh_list_docker_containers"));
  expect(wire.fleetCalls.find(call => call.command === "ssh_list_docker_containers")?.target).toBe("dev-b");
  await app.press("new-workspace-env-mode");
  await app.press("new-ws-env-system");
  await app.press("new-workspace-confirm");
  await app.waitFor("new-workspace-modal >> text:Peer workspace unavailable");
  expect(wire.fleetCalls.filter(call => call.command === "open_workspace")).toMatchObject([
    { target: "dev-b", args: { request: { path: "/srv/peer-project" } } },
  ]);
});

test("New Workspace browses Docker and creates a WSL project on the chosen peer, surfacing open failures in place", async () => {
  const backend = createBackend();
  const wire = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" }, navigator: createPeerFleetNavigator(),
  });
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const action = asRecord(data).action;
    const config = asRecord(asRecord(asRecord(data).raw).config);
    const peer = wire.fleetCalls.at(-1)?.target === "dev-b";
    switch (action) {
      case "ssh_list_saved_connections":
      case "ssh_list_config_hosts":
      case "remote_read_dir":
        return { ok: true, value: [] };
      case "ssh_list_wsl_distributions":
        return { ok: true, value: { supported: peer, distributions: peer ? ["Debian"] : [] } };
      case "ssh_list_docker_containers":
        return { ok: true, value: [{ name: peer ? "peer-app" : "local-app", image: "node", state: "running" }] };
      case "ssh_connect":
        return { ok: true, value: { success: true, connectionId: config.id, serverInfo: { homeDir: "/home/peer" } } };
      case "remote_create_dir":
        return { ok: true, value: null };
      case "open_remote_workspace":
        return { ok: false, error: "Peer workspace unavailable" };
    }
    return baseInvoke(data);
  };
  const app = await open(HARNESS, { ...DESKTOP, host: { handlers: wire.handlers } });
  await app.waitFor("id:sidebar-device-row-dev-b");
  await app.hover("id:sidebar-device-row-dev-b");
  await app.press("sidebar-new-workspace-dev-b");
  await app.press("new-workspace-env-mode");
  await app.press("new-ws-env-container");
  await app.press("new-workspace-env-select");
  await app.press("peer-app");
  await app.press("new-workspace-browse-remote");
  await app.waitFor("remote-file-browser-modal");
  await app.waitUntil(() => app.enabled("remote-browser-open"));
  await app.press("remote-browser-open");
  await app.press("new-workspace-env-mode");
  await app.press("new-ws-env-wsl");
  await app.press("new-workspace-env-select");
  await app.press("Debian");
  await app.type("new-workspace-name", "new-project");
  await app.press("new-workspace-confirm");
  await app.waitUntil(() => wire.fleetCalls.some(call => call.command === "open_remote_workspace"));
  expect(wire.fleetCalls.filter(call => call.command === "ssh_connect")).toMatchObject([
    { target: "dev-b", args: { config: { container: { name: "peer-app", local: true } } } },
    { target: "dev-b", args: { config: { wsl: { distribution: "Debian" } } } },
  ]);
  expect(wire.fleetCalls.find(call => call.command === "remote_read_dir")).toMatchObject({
    target: "dev-b", args: { connectionId: "docker-local-peer-app", path: "/home/peer" },
  });
  expect(wire.fleetCalls.find(call => call.command === "remote_create_dir")).toMatchObject({
    target: "dev-b", args: { connectionId: "wsl-Debian@", path: "/home/peer/OpenBitFun/Projects/new-project" },
  });
  expect(wire.fleetCalls.find(call => call.command === "open_remote_workspace")?.target).toBe("dev-b");
  expect(wire.fleetCalls.some(call => call.command === "open_workspace")).toBe(false);
  await app.waitFor("new-workspace-modal >> text:Peer workspace unavailable");
});

test("Skills folder install works on peer devices with in-app Browse and auto-validation", async () => {
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"] as (data: unknown) => unknown;
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = asRecord(data);
    const action = String(args.action ?? "");
    const request = asRecord(args.request);
    if (action === "get_system_info") {
      return { ok: true, value: { platform: "linux", arch: "x86_64", homeDir: "/home/raing" }, transport: "dev" };
    }
    if (action === "get_directory_children") {
      const path = String(request.path ?? "");
      if (path === "/home/raing") {
        return { ok: true, value: [{ path: "/home/raing/my-skill", name: "my-skill", isDirectory: true }], transport: "dev" };
      }
      return { ok: true, value: [{ path: "/home/raing/my-skill/SKILL.md", name: "SKILL.md", isDirectory: false }], transport: "dev" };
    }
    if (action === "get_skill_configs") {
      return { ok: true, value: { skills: [], diagnostics: [] }, transport: "dev" };
    }
    if (action === "get_global_skill_settings") {
      return { ok: true, value: { disabledSkills: [] }, transport: "dev" };
    }
    if (action === "validate_skill_path") {
      return { ok: true, value: { valid: true, name: "peer-skill", description: "Skill on peer" }, transport: "dev" };
    }
    if (action === "add_skill") {
      return { ok: true, value: "Installed", transport: "dev" };
    }
    return baseInvoke(data);
  };

  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: createPeerFleetNavigator(),
  });
  const app = await open(HARNESS, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.waitFor("nav-library");
  await showDevices(app);

  // Focus peer dev-b by opening its session, then open Library > Skills.
  await app.press("id:sidebar-session-session-peer-1");
  await openSkillsTab(app);
  await app.press("skills-install-folder-toggle");
  await app.waitFor("skills-folder-install-dialog");
  await app.waitFor("On Raing5Days_1");

  // Browse button is enabled on peer and auto-validates SKILL.md on dev-b.
  expect(app.enabled("skill-folder-browse")).toBe(true);
  await app.press("skill-folder-browse");
  await app.waitFor("remote-entry-my-skill");
  await app.press("remote-entry-my-skill");
  await app.waitFor("remote-entry-SKILL.md");
  await app.press("remote-browser-open");
  await app.waitFor("peer-skill");

  expect(host.fleetCalls.some(call => call.target === "dev-b" && call.command === "validate_skill_path")).toBe(true);
  expect(app.enabled("skill-folder-install")).toBe(true);
  await app.press("skill-folder-install");
  await app.waitUntil(() => host.fleetCalls.some(call => call.target === "dev-b" && call.command === "add_skill"));
});

test("Peer Markdown export renders on the owner and saves only on the controller", async () => {
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => asRecord(data).action === "render_session_markdown"
    ? { ok: true, value: "# Peer transcript\n", transport: "dev" } : baseInvoke(data);
  const wire = nativeFleetWire(backend, createPeerFleetNavigator());
  const dialogs: Array<Record<string, unknown>> = [];
  wire.handlers["openbitfun.wireSaveTextFile"] = data => {
    dialogs.push(asRecord(data));
    return "saved";
  };
  const app = await open(NATIVE_HARNESS, { ...DESKTOP, host: { handlers: wire.handlers } });
  await app.waitFor("id:sidebar-session-session-peer-1");
  await app.hover("id:sidebar-session-session-peer-1");
  await app.press("sidebar-session-actions-session-peer-1");
  await app.waitFor("session-menu-export-session-peer-1");
  await app.press("session-menu-export-session-peer-1");
  await app.waitUntil(() => dialogs.length === 1);
  expect(dialogs[0]).toMatchObject({ text: "# Peer transcript\n", mimeType: "text/markdown" });
  expect(wire.fleetCalls.some(call => call.target === "dev-b" && call.command === "render_session_markdown")).toBe(true);
  expect(wire.fleetCalls.some(call => ["export_session_transcript", "save_file_to_downloads", "reveal_in_explorer"].includes(call.command))).toBe(false);
});

test("Peer Diagnostics log folder opens read-only host browser and Export downloads bundle to controller", async () => {
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"] as (data: unknown) => unknown;
  const savedDownloads: Array<Record<string, unknown>> = [];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = asRecord(data);
    const action = String(args.action ?? "");
    const request = asRecord(args.request);
    if (action === "get_logging_info") {
      return {
        ok: true,
        value: {
          currentLevel: "info",
          effectiveLevel: "info",
          sessionLogDir: "/Users/raing/.openbitfun/logs/session-42",
          logFiles: ["app.log"],
        },
        transport: "dev",
      };
    }
    if (action === "get_directory_children") {
      return {
        ok: true,
        value: [{ path: "/Users/raing/.openbitfun/logs/session-42/app.log", name: "app.log", isDirectory: false, size: 512 }],
        transport: "dev",
      };
    }
    if (action === "export_diagnostics_bundle") {
      return { ok: true, value: { bundlePath: "/Users/raing/.openbitfun/logs/diag-42.zip" }, transport: "dev" };
    }
    if (action === "get_file_metadata") {
      return { ok: true, value: { size: 12, isDir: false }, transport: "dev" };
    }
    if (action === "read_file_content" && request.filePath === "/Users/raing/.openbitfun/logs/diag-42.zip") {
      return { ok: true, value: Buffer.from("PK\x03\x04diag").toString("base64"), transport: "dev" };
    }
    if (action === "save_file_to_downloads") {
      savedDownloads.push(request);
      return { ok: true, value: { savedPath: "/Users/mac/Downloads/diag-42.zip" }, transport: "dev" };
    }
    return baseInvoke(data);
  };

  const wire = nativeFleetWire(backend, createPeerFleetNavigator());
  const app = await open(NATIVE_HARNESS, { ...DESKTOP, host: { handlers: wire.handlers } });
  await app.waitFor("id:sidebar-session-session-peer-1");

  // Switch context to peer dev-b and open Settings > Diagnostics.
  await app.press("id:sidebar-session-session-peer-1");
  await app.press("Settings");
  await app.waitFor("nav-settings-page-diagnostics");
  await app.press("nav-settings-page-diagnostics");
  await app.waitFor("logging-open-folder");
  await app.waitFor("logging-copy-folder");

  // Clicking Browse opens the in-app read-only host browser (never mutating controls, never reveal_in_explorer).
  await app.press("logging-open-folder");
  await app.waitFor("remote-file-browser-modal");
  await app.waitFor("remote-entry-app.log");
  expect(app.shows("remote-browser-new-folder-toggle")).toBe(false);
  expect(app.shows("remote-browser-copy-path")).toBe(true);
  expect(wire.fleetCalls.some(call => call.command === "reveal_in_explorer")).toBe(false);
  await app.press("remote-browser-open");
  await app.waitFor("remote-file-browser-modal", { state: "gone" });

  // Clicking Export asks for confirmation, then downloads the zip bundle straight to the controller's Downloads folder.
  await app.press("logging-export");
  await app.waitFor("id:logging-export-confirm");
  await app.press("id:logging-export-confirm >> Export");
  await app.waitUntil(() => savedDownloads.length === 1);
  expect(savedDownloads[0]).toMatchObject({ fileName: "diag-42.zip" });
  expect(wire.fleetCalls.some(call => call.target === "dev-b" && call.command === "export_diagnostics_bundle")).toBe(true);
  expect(wire.fleetCalls.some(call => call.command === "reveal_in_explorer")).toBe(false);
});

function peerSshNavigator() {
  return createPeerFleetNavigator({
    peerWorkspaces: [
      {
        workspaceId: "ws-peer-ssh",
        name: "ProdBox",
        rootPath: "/srv/app",
        kind: "remote_ssh",
        sshHost: "prod.example",
        connectionId: "conn-ssh-1",
        isHostCurrent: true,
        sessions: [fleetSessionRow("dev-b", "ws-peer-ssh", "session-ssh-1", "SSH task")],
      },
    ],
  });
}

async function openPeerSshMenu(app: Awaited<ReturnType<typeof open>>) {
  await app.waitFor("id:sidebar-workspace-row-ws-peer-ssh");
  await app.hover("id:sidebar-workspace-row-ws-peer-ssh");
  await app.waitFor("sidebar-workspace-actions-ws-peer-ssh");
  await app.press("sidebar-workspace-actions-ws-peer-ssh");
  await app.waitFor("workspace-menu-ssh-ws-peer-ssh");
}

async function openSshFleet(options: { peerUnavailable?: boolean; delayLocalConfig?: boolean } = {}) {
  const backend = createBackend();
  const wire = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: peerSshNavigator(),
  });
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const action = asRecord(data).action;
    // fleetObpHost records the call just before dispatching it. Both hosts use the same connection id.
    const peer = wire.fleetCalls.at(-1)?.target === "dev-b";
    if (action === "ssh_list_saved_connections") {
      if (peer && options.peerUnavailable) return { ok: false, error: "Peer inventory unavailable" };
      return {
        ok: true,
        value: [{
          id: "conn-ssh-1",
          name: peer ? "Peer profile" : "Local profile",
          host: peer ? "prod.example" : "local.example",
          port: 22,
          username: "deploy",
          authType: { type: "Agent" },
        }],
      };
    }
    if (action === "device_records_overview") {
      return { ok: true, value: { sshNeedsSecrets: peer ? [{ id: "conn-ssh-1", missing: ["key"] }] : [] } };
    }
    if (action === "ssh_is_connected") return { ok: true, value: true };
    if (action === "ssh_get_config") return { ok: true, value: { found: false } };
    if (action === "ssh_get_server_info") return { ok: true, value: { homeDir: "/srv/app" } };
    if (action === "remote_read_dir") return { ok: true, value: [] };
    if (action === "open_remote_workspace") return { ok: true, value: { id: "ws-peer-ssh" } };
    if (action === "remote_open_workspace") return { ok: true, value: null };
    if (action === "remote_workspace_ensure_connected") {
      return { ok: true, value: { link: { connectionId: "conn-ssh-1", state: "connected", revision: 1 } } };
    }
    if (action === "ssh_save_connection" || action === "ssh_disconnect") return { ok: true, value: null };
    if (action === "ssh_list_config_hosts") {
      return { ok: true, value: [{ host: peer ? "peer-alias" : "local-alias" }] };
    }
    if (action === "ssh_list_port_forwards" || action === "ssh_list_remote_listening_ports") {
      return { ok: true, value: [] };
    }
    return baseInvoke(data);
  };
  const delayed: string[] = [];
  if (options.delayLocalConfig) {
    const send = wire.handlers["openbitfun.obpSend"];
    wire.handlers["openbitfun.obpSend"] = data => {
      const request = JSON.parse((data as { frame: string }).frame).params?.args?.request;
      const replies = send(data);
      if (request?.target !== "dev-a" || request.command !== "ssh_list_config_hosts") return replies;
      delayed.push(...replies as string[]);
      return [];
    };
  }
  const app = await open(HARNESS, { ...DESKTOP, host: { handlers: wire.handlers } });
  await app.waitFor("id:session-header >> text:Local task");
  const calls = (command: string) => wire.fleetCalls.filter(call => call.command === command);
  return { app, calls, delayed };
}

test("Manage SSH from a peer workspace reads and saves that device's profile without switching sessions", async () => {
  const { app, calls } = await openSshFleet();
  await openPeerSshMenu(app);
  await app.press("workspace-menu-ssh-ws-peer-ssh");
  await app.waitFor("ssh-saved-conn-ssh-1");
  await app.waitUntil(() => calls("ssh_is_connected").length > 0);
  for (const command of ["ssh_list_saved_connections", "ssh_list_config_hosts", "ssh_is_connected", "device_records_overview"]) {
    expect(calls(command).at(-1)).toMatchObject({ command, target: "dev-b" });
  }
  expect(app.shows("ssh-saved-conn-ssh-1 >> text:Peer profile")).toBe(true);
  expect(app.shows("Local profile")).toBe(false);
  expect(app.shows("On Raing5Days_1")).toBe(true);
  expect(app.shows("Needs a key on this device")).toBe(true);
  await app.press("ssh-saved-more-conn-ssh-1");
  await app.press("ssh-edit-conn-ssh-1");
  await app.waitFor("ssh-form-host");
  expect(app.value("ssh-form-host")).toBe("prod.example");
  await app.press("ssh-save-btn");
  await app.waitFor("Connection profile saved.");
  expect(calls("ssh_get_config").at(-1)).toMatchObject({ target: "dev-b", args: { host: "prod.example" } });
  expect(calls("ssh_save_connection")).toHaveLength(1);
  expect(calls("ssh_save_connection")[0]).toMatchObject({ target: "dev-b", args: { config: { host: "prod.example" } } });
  expect(calls("ssh_list_saved_connections").at(-1)?.target).toBe("dev-b");
  await app.press("modal-close");
  expect(app.shows("id:session-header >> text:Local task")).toBe(true);
});

test("A delayed SSH config response cannot replace the new device's host aliases", async () => {
  const { app, delayed } = await openSshFleet({ delayLocalConfig: true });
  await app.hover("id:sidebar-device-row-dev-a");
  await app.press("sidebar-device-actions-dev-a");
  await app.press("device-ssh-dev-a");
  await app.waitUntil(() => delayed.length > 0);
  await app.press("modal-close");
  await app.hover("id:sidebar-device-row-dev-b");
  await app.press("sidebar-device-actions-dev-b");
  await app.press("device-ssh-dev-b");
  await app.waitFor("ssh-saved-conn-ssh-1 >> text:Peer profile");
  await app.press("ssh-new-connection-btn");
  await app.waitFor("ssh-config-import");
  await app.host.send("openbitfun.obpFrames", delayed);
  await app.press("ssh-config-import");
  await app.waitFor("ssh-config-host-peer-alias");
  expect(app.shows("ssh-config-host-local-alias")).toBe(false);
  expect(app.shows("id:session-header >> text:Local task")).toBe(true);
});

test("An unavailable SSH peer never shows the previously loaded local profile", async () => {
  const { app, calls } = await openSshFleet({ peerUnavailable: true });
  await app.waitUntil(() => calls("ssh_list_saved_connections").some(call => call.target === "dev-a"));
  await openPeerSshMenu(app);
  await app.press("workspace-menu-ssh-ws-peer-ssh");
  await app.waitFor("Peer inventory unavailable");
  expect(app.shows("ssh-saved-conn-ssh-1")).toBe(false);
  expect(app.shows("Local profile")).toBe(false);
  expect(calls("ssh_list_saved_connections").at(-1)?.target).toBe("dev-b");
});

test("Browsing an SSH profile stays on its peer and only opening the folder changes the session", async () => {
  const { app, calls } = await openSshFleet();
  await openPeerSshMenu(app);
  await app.press("workspace-menu-ssh-ws-peer-ssh");
  await app.waitFor("ssh-browse-conn-ssh-1");
  await app.press("ssh-browse-conn-ssh-1");
  await app.waitFor("remote-file-browser-modal");
  await app.waitUntil(() => app.enabled("remote-browser-open"));
  expect(calls("ssh_get_server_info")[0]?.target).toBe("dev-b");
  expect(calls("remote_read_dir")[0]).toMatchObject({ target: "dev-b", args: { path: "/srv/app" } });
  expect(calls("remote_workspace_ensure_connected")).toHaveLength(0);
  await app.press("remote-browser-open");
  await app.waitFor("id:session-header >> text:SSH task");
  for (const command of ["open_remote_workspace", "remote_open_workspace", "remote_workspace_ensure_connected"]) {
    expect(calls(command)[0]).toMatchObject({ command, target: "dev-b" });
  }
  // A later revision from A belongs to a different link and must not hide B's failure.
  const linkEvent = (origin: string, revision: number, state: string) => JSON.stringify({
    jsonrpc: "2.0", method: "event", params: {
      origin, seq: 1, event: "remote://link-state",
      payload: { connectionId: "conn-ssh-1", state, revision },
    },
  });
  await app.host.send("openbitfun.obpFrames", [
    linkEvent("dev-a", 100, "connected"), linkEvent("dev-b", 2, "failed"),
  ]);
  await app.waitFor("remote-link-offline");
});

test("SSH status and disconnect on a peer workspace are isolated from a local connection with the same id", async () => {
  const { app, calls } = await openSshFleet();
  await app.hover("id:sidebar-device-row-dev-a");
  await app.press("sidebar-device-actions-dev-a");
  await app.press("device-ssh-dev-a");
  await app.waitFor("ssh-saved-conn-ssh-1 >> text:Local profile");
  await app.waitFor("ssh-saved-conn-ssh-1 >> text:Browse");
  await app.press("modal-close");
  await openPeerSshMenu(app);
  expect(app.shows("id:sidebar-workspace-row-ws-peer-ssh >> text:· Local profile")).toBe(false);
  expect(app.shows("Manage SSH connection…")).toBe(true);
  await app.press("workspace-menu-ssh-ws-peer-ssh");
  await app.waitFor("ssh-saved-conn-ssh-1 >> text:Peer profile");
  await app.waitFor("ssh-saved-conn-ssh-1 >> text:Browse");
  await app.press("modal-close");
  await openPeerSshMenu(app);
  await app.waitFor("Disconnect SSH");
  await app.press("workspace-menu-ssh-ws-peer-ssh");
  await app.waitUntil(() => calls("ssh_disconnect").length === 1);
  expect(calls("ssh_disconnect")[0]).toMatchObject({ target: "dev-b", args: { connectionId: "conn-ssh-1" } });
  expect(app.shows("id:session-header >> text:Local task")).toBe(true);
});

test("Port forwarding from an unselected peer workspace reads ports on its owner", async () => {
  const { app, calls } = await openSshFleet();
  await openPeerSshMenu(app);
  await app.press("workspace-menu-port-forward-ws-peer-ssh");
  await app.waitFor("port-forward-modal");
  for (const command of ["ssh_list_port_forwards", "ssh_list_remote_listening_ports"]) {
    expect(calls(command)[0]).toMatchObject({ command, target: "dev-b", args: { connectionId: "conn-ssh-1" } });
  }
  await app.press("modal-close");
  expect(app.shows("id:session-header >> text:Local task")).toBe(true);
});

test("Peer desktop SSH workspace exposes Upload/Download transfer with peer host directory browser", async () => {
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"] as (data: unknown) => unknown;
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = asRecord(data);
    const action = String(args.action ?? "");
    const request = asRecord(args.request);
    if (action === "get_system_info") {
      return { ok: true, value: { platform: "macos", arch: "aarch64", homeDir: "/Users/raing" }, transport: "dev" };
    }
    if (action === "get_directory_children") {
      return { ok: true, value: [{ path: "/Users/raing/dist", name: "dist", isDirectory: true }], transport: "dev" };
    }
    if (action === "remote_upload_from_local_path") {
      return { ok: true, value: null, transport: "dev" };
    }
    return baseInvoke(data);
  };

  const wire = nativeFleetWire(backend, peerSshNavigator());
  const app = await open(NATIVE_HARNESS, { ...DESKTOP, host: { handlers: wire.handlers } });
  await openPeerSshMenu(app);
  await app.waitFor("workspace-menu-upload-ws-peer-ssh");
  await app.press("workspace-menu-upload-ws-peer-ssh");
  await app.waitFor("workspace-transfer-modal");
  await app.waitFor("On Raing5Days_1");

  // Choose folder opens the peer's host directory browser instead of the controller's OS picker.
  await app.press("workspace-transfer-choose");
  await app.waitFor("remote-file-browser-modal");
  await app.waitFor("remote-entry-dist");
  expect(wire.localPickerCalls).toHaveLength(0);
  await app.press("remote-entry-dist");
  await app.waitFor("/Users/raing/dist");
  await app.waitUntil(() => app.enabled("remote-browser-open"));
  await app.press("remote-browser-open");
  await app.waitFor("remote-file-browser-modal", { state: "gone" });
  expect(app.value("workspace-transfer-local")).toBe("/Users/raing/dist");
});

test("Browser/OBP Files explorer uploads picked files to a peer workspace via workspace_file_upload", async () => {
  const uploaded: Array<Record<string, unknown>> = [];
  const backend = createBackend({
    files: [{ name: "README.md", path: "/Users/raing/code/PeerRepo/README.md", isDirectory: false }],
  });
  const baseInvoke = backend.handlers["openbitfun.invoke"] as (data: unknown) => unknown;
  const uploadTotals = new Map<string, number>();
  const uploadOffsets = new Map<string, number>();
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = asRecord(data);
    const action = String(args.action ?? "");
    const request = asRecord(args.request);
    if (action === "get_directory_children") {
      return {
        ok: true,
        value: [{ name: "README.md", path: "/Users/raing/code/PeerRepo/README.md", isDirectory: false }],
        transport: "dev",
      };
    }
    if (action === "workspace_file_upload") {
      uploaded.push(request);
      const transferId = String(request.transferId ?? "");
      const op = String(request.action ?? "");
      if (op === "begin") {
        const totalBytes = Number(request.totalBytes ?? 0);
        uploadTotals.set(transferId, totalBytes);
        uploadOffsets.set(transferId, 0);
        return { ok: true, value: { transferId, totalBytes, nextOffset: 0, completed: false }, transport: "dev" };
      }
      if (op === "append") {
        const totalBytes = uploadTotals.get(transferId) ?? 0;
        const chunkBytes = Buffer.from(String(request.contentBase64 ?? ""), "base64").byteLength;
        const nextOffset = (uploadOffsets.get(transferId) ?? 0) + chunkBytes;
        uploadOffsets.set(transferId, nextOffset);
        return { ok: true, value: { transferId, totalBytes, nextOffset, completed: false }, transport: "dev" };
      }
      if (op === "finish") {
        const totalBytes = uploadTotals.get(transferId) ?? 0;
        return { ok: true, value: { transferId, totalBytes, nextOffset: totalBytes, completed: true }, transport: "dev" };
      }
      const totalBytes = uploadTotals.get(transferId) ?? 0;
      const nextOffset = uploadOffsets.get(transferId) ?? 0;
      return { ok: true, value: { transferId, totalBytes, nextOffset, completed: false }, transport: "dev" };
    }
    return baseInvoke(data);
  };

  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: createPeerFleetNavigator(),
  });
  const app = await open(HARNESS, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.waitFor("nav-library");
  await showDevices(app);
  await selectTreeWorkspace(app, "ws-peer-1");
  await openToolScene(app, "files");
  await app.waitFor("Explorer");

  app.onPick(() => [{ name: "report.txt", data: new TextEncoder().encode("hello peer") }]);
  await app.press("file-actions-menu");
  await app.waitFor("Upload files");
  await app.press("Upload files");

  await app.waitUntil(() => uploaded.some(req => req.action === "finish"));
  expect(
    host.fleetCalls.some(
      call => call.target === "dev-b" && call.command === "workspace_file_upload",
    ),
  ).toBe(true);
});

test("Empty online peer device offers an inline New workspace row when expanded in the sidebar", async () => {
  const backend = createBackend();
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: createPeerFleetNavigator({ peerWorkspaces: [] }),
  });
  const app = await open(HARNESS, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.waitFor("nav-library");
  await showDevices(app);

  // Online peer devices start expanded and show an inline New workspace row when empty.
  await app.waitFor("sidebar-empty-new-workspace-dev-b");
  await app.press("sidebar-empty-new-workspace-dev-b");
  await app.waitFor("new-workspace-modal");
  await app.waitFor("On Raing5Days_1");
});

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

test("Native Desktop dropping/pasting files, folders, and images into a peer session stages via controller backend and preserves runtime URIs", async () => {
  const stagedCalls: Array<Record<string, unknown>> = [];
  const readRequests: Array<Record<string, unknown>> = [];
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"] as (data: unknown) => unknown;

  const stagedPdfUri = "openbitfun://runtime/ws-peer-1/attachments/up1/architecture.pdf";
  const stagedFolderUri = "openbitfun://runtime/ws-peer-1/attachments/up2/dataset";

  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = asRecord(data);
    const action = String(args.action ?? "");
    const request = asRecord(args.request);
    if (action === "stage_controller_attachments") {
      stagedCalls.push(request);
      return {
        ok: true,
        value: {
          images: [
            {
              sourcePath: "/Users/mac/Desktop/diagram.png",
              name: "diagram.png",
              mimeType: "image/png",
              fileSize: 68,
              width: 1,
              height: 1,
              dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}`,
            },
          ],
          files: [
            {
              sourcePath: "/Users/mac/Desktop/architecture.pdf",
              name: "architecture.pdf",
              path: stagedPdfUri,
              isDirectory: false,
              sizeBytes: 2048,
              staged: true,
            },
            {
              sourcePath: "/Users/mac/Desktop/dataset",
              name: "dataset",
              path: stagedFolderUri,
              isDirectory: true,
              sizeBytes: 4096,
              staged: true,
            },
          ],
          failed: [],
        },
        transport: "dev",
      };
    }
    if (action === "read_file_content") {
      readRequests.push(request);
      return { ok: true, value: "PDF bytes", transport: "dev" };
    }
    return baseInvoke(data);
  };

  const wire = nativeFleetWire(backend, createPeerFleetNavigator());
  const app = await open(NATIVE_HARNESS, { ...DESKTOP, host: { handlers: wire.handlers } });
  await app.waitFor("id:sidebar-session-session-peer-1");
  await app.press("id:sidebar-session-session-peer-1");
  await app.waitFor("composer");

  await app.paste("composer", {
    uris: [
      "file:///Users/mac/Desktop/architecture.pdf",
      "file:///Users/mac/Desktop/dataset",
      "file:///Users/mac/Desktop/diagram.png",
    ],
  });

  await app.waitUntil(() => stagedCalls.length === 1);
  // Staged through controller-local command (never forwarded via fleet_call).
  expect(wire.fleetCalls.some(call => call.command === "stage_controller_attachments")).toBe(false);
  expect(stagedCalls[0]).toMatchObject({
    workspaceId: "ws-peer-1",
    targetDeviceId: "dev-b",
    sourcePaths: [
      "/Users/mac/Desktop/architecture.pdf",
      "/Users/mac/Desktop/dataset",
      "/Users/mac/Desktop/diagram.png",
    ],
  });

  await app.type("composer", "Review these");
  await app.press("Send");

  await app.waitUntil(() =>
    wire.fleetCalls.some(call => call.target === "dev-b" && call.command === "submit_user_message"),
  );
  const submitCall = wire.fleetCalls.find(
    call => call.target === "dev-b" && call.command === "submit_user_message",
  )!;
  const req = asRecord(submitCall.args.request);
  expect(String(req.text)).toContain(`#file:${stagedPdfUri}`);
  expect(String(req.text)).toContain(`#dir:${stagedFolderUri}`);
  expect(String(req.text)).not.toContain("/Users/mac/Desktop/");
  expect(asRecord(req.userMessageMetadata).fileAttachments).toMatchObject([
    { name: "architecture.pdf", path: stagedPdfUri, isDirectory: false, sizeBytes: 2048 },
    { name: "dataset", path: stagedFolderUri, isDirectory: true, sizeBytes: 4096 },
  ]);
  const imgs = (req.attachments ?? []) as Array<Record<string, unknown>>;
  expect(imgs).toHaveLength(1);
  expect(imgs[0].data_url).toBe(`data:image/png;base64,${TINY_PNG_BASE64}`);
  expect(imgs[0].image_path).toBeUndefined();

  // Clicking the staged file chip opens the exact openbitfun://runtime URI on dev-b (never prefixed with workspace root).
  await app.waitFor("user-file-ref-architecture.pdf");
  await app.press("user-file-ref-architecture.pdf");
  await app.waitUntil(() => readRequests.some(r => r.filePath === stagedPdfUri));
  expect(
    wire.fleetCalls.some(
      call =>
        call.target === "dev-b" &&
        call.command === "read_file_content" &&
        asRecord(call.args.request).filePath === stagedPdfUri,
    ),
  ).toBe(true);
});

test("Native Attach files uses local paths without signing in or uploading", async () => {
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  const paths = ["/repo/design.pdf", "/tmp/budget.xlsx"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const { action } = asRecord(data);
    if (action === "account_status") return { ok: true, value: { logged_in: false, user_id: null } };
    if (action === "workspace_file_upload") return { ok: false, error: "Sign in to use workspace transfers" };
    if (action === "stage_controller_attachments") {
      return {
        ok: true,
        value: {
          files: [
            { name: "design.pdf", path: paths[0], relativePath: "design.pdf", isDirectory: false, sizeBytes: 2048 },
            { name: "budget.xlsx", path: paths[1], isDirectory: false, sizeBytes: 4096 },
          ],
          images: [], failed: [],
        },
      };
    }
    return baseInvoke(data);
  };
  const wire = nativeFleetWire(backend, createPeerFleetNavigator());
  const dialogs: unknown[] = [];
  wire.handlers["openbitfun.wirePickFileDialog"] = options => {
    dialogs.push(options);
    return JSON.stringify(paths);
  };
  const app = await open(NATIVE_HARNESS, { ...DESKTOP, host: { handlers: wire.handlers } });
  await app.waitFor("id:sidebar-session-session-1");
  await app.press("id:sidebar-session-session-1");
  await app.waitFor("composer-plus");
  await app.press("composer-plus");
  await app.waitFor("attach-file");
  await app.press("attach-file");
  await app.waitUntil(() => wire.calls.some(call => call.command === "stage_controller_attachments"));
  expect(dialogs).toMatchObject([{ mode: "open", multiple: true }]);
  expect(wire.calls.find(call => call.command === "stage_controller_attachments")!.args.request)
    .toEqual({ workspaceId: "workspace-1", sourcePaths: paths });
  expect([...wire.calls, ...wire.fleetCalls].some(call => call.command === "workspace_file_upload")).toBe(false);

  await app.type("composer", "Review both");
  await app.press("Send");
  await app.waitUntil(() => backend.actions().includes("submit_user_message"));
  const request = asRecord(backend.calls.find(call => call.action === "submit_user_message")?.request);
  expect(asRecord(request.userMessageMetadata).fileAttachments).toMatchObject([
    { name: "design.pdf", path: paths[0], relativePath: "design.pdf" },
    { name: "budget.xlsx", path: paths[1] },
  ]);
});

test("Native Attach files on a peer preserves upload sign-in errors even for small text files", async () => {
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  const error = "Sign in to use workspace transfers";
  backend.handlers["openbitfun.invoke"] = (data: unknown) =>
    asRecord(data).action === "workspace_file_upload" ? { ok: false, error } : baseInvoke(data);
  const wire = nativeFleetWire(backend, createPeerFleetNavigator());
  const app = await open(NATIVE_HARNESS, { ...DESKTOP, host: { handlers: wire.handlers } });
  await app.waitFor("id:sidebar-session-session-peer-1");
  await app.press("id:sidebar-session-session-peer-1");
  await app.waitFor("composer-plus");
  app.onPick(() => [{ name: "notes.txt", data: new TextEncoder().encode("hello") }]);
  await app.press("composer-plus");
  await app.waitFor("attach-file");
  await app.press("attach-file");
  await app.waitFor(error);
  expect(wire.fleetCalls.some(call => call.target === "dev-b" && call.command === "workspace_file_upload")).toBe(true);
  expect([...wire.calls, ...wire.fleetCalls].some(call =>
    call.command === "stage_controller_attachments" || call.command === "write_file_content",
  )).toBe(false);
});

test("Composer + Attach files on Browser/OBP uploads non-image files to peer runtime and keeps images inline", async () => {
  const uploaded: Array<Record<string, unknown>> = [];
  const uploadTotals = new Map<string, number>();
  const uploadOffsets = new Map<string, number>();
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"] as (data: unknown) => unknown;

  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = asRecord(data);
    const action = String(args.action ?? "");
    const request = asRecord(args.request);
    if (action === "workspace_file_upload") {
      uploaded.push(request);
      const transferId = String(request.transferId ?? "");
      const op = String(request.action ?? "");
      if (op === "begin") {
        const totalBytes = Number(request.totalBytes ?? 0);
        uploadTotals.set(transferId, totalBytes);
        uploadOffsets.set(transferId, 0);
        return { ok: true, value: { transferId, totalBytes, nextOffset: 0, completed: false }, transport: "dev" };
      }
      if (op === "append") {
        const totalBytes = uploadTotals.get(transferId) ?? 0;
        const chunkBytes = Buffer.from(String(request.contentBase64 ?? ""), "base64").byteLength;
        const nextOffset = (uploadOffsets.get(transferId) ?? 0) + chunkBytes;
        uploadOffsets.set(transferId, nextOffset);
        return { ok: true, value: { transferId, totalBytes, nextOffset, completed: false }, transport: "dev" };
      }
      if (op === "finish") {
        const totalBytes = uploadTotals.get(transferId) ?? 0;
        return { ok: true, value: { transferId, totalBytes, nextOffset: totalBytes, completed: true }, transport: "dev" };
      }
      return {
        ok: true,
        value: { transferId, totalBytes: uploadTotals.get(transferId) ?? 0, nextOffset: uploadOffsets.get(transferId) ?? 0, completed: false },
        transport: "dev",
      };
    }
    return baseInvoke(data);
  };

  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: createPeerFleetNavigator(),
  });
  const app = await open(HARNESS, { ...DESKTOP, host: { handlers: host.handlers } });
  await app.waitFor("nav-library");
  await showDevices(app);
  await app.press("id:sidebar-session-session-peer-1");
  await app.waitFor("composer-plus");

  const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x00, 0xff]);
  const pngBytes = Uint8Array.from(Buffer.from(TINY_PNG_BASE64, "base64"));
  app.onPick(() => [
    { name: "proposal.pdf", type: "application/pdf", data: pdfBytes },
    { name: "mockup.png", type: "image/png", data: pngBytes },
  ]);

  await app.press("composer-plus");
  await app.waitFor("attach-file");
  await app.press("attach-file");

  await app.waitUntil(() => uploaded.some(req => req.action === "finish"));
  const beginReq = uploaded.find(req => req.action === "begin")!;
  expect(String(beginReq.path)).toMatch(/^openbitfun:\/\/runtime\/ws-peer-1\/attachments\/[^/]+\/proposal\.pdf$/);
  expect(
    host.fleetCalls.some(call => call.target === "dev-b" && call.command === "workspace_file_upload"),
  ).toBe(true);

  await app.type("composer", "Summarize both");
  await app.press("Send");

  await app.waitUntil(() =>
    host.fleetCalls.some(call => call.target === "dev-b" && call.command === "submit_user_message"),
  );
  const submitReq = asRecord(
    host.fleetCalls.find(call => call.target === "dev-b" && call.command === "submit_user_message")!.args.request,
  );
  expect(String(submitReq.text)).toContain(`#file:${String(beginReq.path)}`);
  expect(asRecord(submitReq.userMessageMetadata).fileAttachments).toMatchObject([
    { name: "proposal.pdf", path: String(beginReq.path), isDirectory: false },
  ]);
  expect((submitReq.attachments as Array<Record<string, unknown>>)).toHaveLength(1);
});

test("Secondary split composer on a peer device stages pasted/dropped controller files through the same unified pipeline", async () => {
  const stagedCalls: Array<Record<string, unknown>> = [];
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"] as (data: unknown) => unknown;
  const stagedUri = "openbitfun://runtime/ws-peer-1/attachments/sec1/notes.md";

  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = asRecord(data);
    const action = String(args.action ?? "");
    const request = asRecord(args.request);
    if (action === "stage_controller_attachments") {
      stagedCalls.push(request);
      return {
        ok: true,
        value: {
          images: [],
          files: [
            {
              sourcePath: "/Users/mac/Desktop/notes.md",
              name: "notes.md",
              path: stagedUri,
              isDirectory: false,
              sizeBytes: 32,
              staged: true,
            },
          ],
          failed: [],
        },
        transport: "dev",
      };
    }
    return baseInvoke(data);
  };

  const wire = nativeFleetWire(backend, createPeerFleetNavigator());
  const app = await open(NATIVE_HARNESS, { ...DESKTOP, host: { handlers: wire.handlers } });
  await app.waitFor("id:sidebar-session-session-peer-1");

  // Open peer session in the secondary split pane while primary stays on local dev-a.
  await app.hover("id:sidebar-session-session-peer-1");
  await app.press("sidebar-session-actions-session-peer-1");
  await app.waitFor("session-menu-split-session-peer-1");
  await app.press("session-menu-split-session-peer-1");
  await app.waitFor("secondary-composer");

  await app.paste("secondary-composer", { uris: ["file:///Users/mac/Desktop/notes.md"] });
  await app.waitUntil(() => stagedCalls.length === 1);
  expect(stagedCalls[0]).toMatchObject({
    workspaceId: "ws-peer-1",
    targetDeviceId: "dev-b",
    sourcePaths: ["/Users/mac/Desktop/notes.md"],
  });

  await app.type("secondary-composer", "Check split file");
  await app.press("secondary-send-turn");
  await app.waitUntil(() =>
    wire.fleetCalls.some(call => call.target === "dev-b" && call.command === "submit_user_message"),
  );
  const submitReq = asRecord(
    wire.fleetCalls.find(call => call.target === "dev-b" && call.command === "submit_user_message")!.args.request,
  );
  expect(String(submitReq.text)).toContain(`#file:${stagedUri}`);
  expect(String(submitReq.text)).not.toContain("/Users/mac/Desktop/");
});

test("Files explorer Add to chat attaches a unified FileAttachment chip with canonical relative path", async () => {
  const backend = createBackend({
    files: [
      {
        name: "src",
        path: "/repo/src",
        isDirectory: true,
        children: [{ name: "login.ts", path: "/repo/src/login.ts", isDirectory: false }],
      },
    ],
    fileContent: { "/repo/src/login.ts": "export function login() {}" },
  });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openToolScene(app, "files");
  await app.waitFor("src");
  await app.press("src");
  await app.waitFor("login.ts");
  await app.press("login.ts");
  await app.press("file-actions-menu");
  await app.waitFor("Add to chat");
  await app.press("Add to chat");

  await app.press("id:sidebar-session-session-1 >> nth=0");
  await app.waitFor("composer");
  await app.type("composer", "Explain this");
  await app.press("Send");

  await app.waitUntil(() => backend.actions().includes("submit_user_message"));
  const submitted = asRecord(
    backend.calls.find(call => call.action === "submit_user_message")?.request,
  );
  expect(submitted.text).toBe("Explain this #file:src/login.ts");
  expect(asRecord(submitted.userMessageMetadata).fileAttachments).toMatchObject([
    {
      name: "login.ts",
      path: "/repo/src/login.ts",
      relativePath: "src/login.ts",
      isDirectory: false,
      source: "file",
    },
  ]);
});

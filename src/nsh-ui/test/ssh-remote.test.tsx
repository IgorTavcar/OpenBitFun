import { expect, open, test } from "nsh/test";
import {
  showDevices,
  openToolScene,
  type BackendOptions,
  createBackend,
  createDeviceBackend,
  fleetDeviceRow,
  fleetObpHost,
  fleetSessionRow,
  projectWorkspaceNavigator, selectTreeWorkspace } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };

interface RecordedInvoke {
  action: string;
  raw: boolean;
  payload: Record<string, unknown>;
}

interface MockSshBackendOptions extends BackendOptions {
  wslSupported?: boolean;
  wslDistributions?: string[];
  configHosts?: Array<{
    host: string;
    hostname?: string;
    user?: string;
    port?: number;
    identityFile?: string;
    proxyJump?: string;
  }>;
  conflictOwners?: Record<string, string>;
  failAuthOnFirstConnect?: boolean;
  dockerHostPassword?: string;
  failMissingRemoteOpenCommand?: boolean;
  movedPortAllocation?: Record<number, number>;
  /** A host that predates `remote_workspace_ensure_connected` (no backend link supervision). */
  noLinkSupervision?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function posixBasename(path: string): string {
  const cleaned = path.replace(/\/+$/, "");
  const idx = cleaned.lastIndexOf("/");
  return idx >= 0 ? cleaned.slice(idx + 1) || "/" : cleaned || "workspace";
}

function createSshBackend(options: MockSshBackendOptions = {}) {
  const base = createBackend(options);
  const originalInvoke = base.handlers["openbitfun.invoke"] as (data: unknown) => Promise<unknown>;

  const recordedCalls: RecordedInvoke[] = [];
  const localOpenCalls: Array<Record<string, unknown>> = [];

  const savedConnections: Array<Record<string, unknown>> = [
    {
      id: "conn-prod-1",
      name: "Prod App Box",
      host: "prod.example.com",
      port: 22,
      username: "deploy",
      authType: { type: "PrivateKey", keyPath: "~/.ssh/id_ed25519" },
      defaultWorkspace: "/home/deploy/apps",
      hasStoredPassword: false,
    },
    {
      id: "conn-staging-2",
      name: "Staging Box",
      host: "staging.example.com",
      port: 2222,
      username: "ubuntu",
      authType: { type: "Password" },
      hasStoredPassword: !options.dockerHostPassword,
    },
  ];

  const connectedIds = new Set<string>(["conn-prod-1"]);
  const configHosts = options.configHosts ?? [
    {
      host: "bastion-dev",
      hostname: "10.0.4.20",
      user: "devuser",
      port: 2200,
      identityFile: "~/.ssh/dev_ed25519",
      proxyJump: "jump.internal",
    },
  ];

  const remoteFs: Record<
    string,
    Array<{
      name: string;
      path: string;
      isDir: boolean;
      isSymlink?: boolean;
      size?: number;
      modifiedAt?: number;
    }>
  > = {
    "/home/deploy": [
      { name: "apps", path: "/home/deploy/apps", isDir: true, size: 0, modifiedAt: 1730000000 },
      { name: "README.md", path: "/home/deploy/README.md", isDir: false, size: 1280, modifiedAt: 1730000000 },
    ],
    "/home/deploy/apps": [
      { name: "openbitfun-api", path: "/home/deploy/apps/openbitfun-api", isDir: true, size: 0, modifiedAt: 1730000000 },
      { name: "notes.txt", path: "/home/deploy/apps/notes.txt", isDir: false, size: 420, modifiedAt: 1730000000 },
    ],
    "/home/deploy/apps/openbitfun-api": [
      { name: "src", path: "/home/deploy/apps/openbitfun-api/src", isDir: true, size: 0, modifiedAt: 1730000000 },
    ],
    "/": [
      { name: "home", path: "/home", isDir: true, size: 0, modifiedAt: 1730000000 },
      { name: "workspace", path: "/workspace", isDir: true, size: 0, modifiedAt: 1730000000 },
    ],
    "/workspace": [
      { name: "service", path: "/workspace/service", isDir: true, size: 0, modifiedAt: 1730000000 },
    ],
  };

  const portForwards: Array<Record<string, unknown>> = [
    {
      id: "pf-initial-1",
      connectionId: "conn-prod-1",
      localHost: "127.0.0.1",
      localPort: 8080,
      remoteHost: "127.0.0.1",
      remotePort: 8080,
      label: "API Gateway",
      description: "API Gateway",
      activeConnections: 1,
      exposeOnLan: false,
    },
  ];

  const listeningPorts = [
    { port: 3000, bindAddress: "0.0.0.0", process: "vite" },
    { port: 5432, bindAddress: "127.0.0.1", process: "postgres" },
  ];

  const remoteWorkspaces: Array<Record<string, unknown>> = [];
  const createdWorkspaces: Array<Record<string, unknown>> = [];
  const localDirs = new Set<string>(["/tmp/workspace-1", "/tmp/existing-project"]);
  const conflictOwners: Record<string, string> = { ...(options.conflictOwners ?? {}) };
  let firstConnectRejected = Boolean(options.failAuthOnFirstConnect);
  let linkRevision = 0;
  const linkRestores: string[] = [];
  const linkActivations: Array<{ connectionId: string; remotePath: string }> = [];
  let activeWorkspaceIdOverride: string | null = null;
  let seq = 1;

  base.handlers["openbitfun.invoke"] = async (data: unknown) => {
    const args = asRecord(data);
    const action = typeof args.action === "string" ? args.action : "";
    const hasRaw = Object.prototype.hasOwnProperty.call(args, "raw");
    const payload = asRecord(hasRaw ? args.raw : args.request);

    recordedCalls.push({ action, raw: hasRaw, payload });

    const ok = (value: unknown) => ({ ok: true, value, transport: "dev" });

    if (options.dockerHostPassword && ["ssh_list_docker_containers", "ssh_test_connection", "ssh_connect"].includes(action)) {
      const config = asRecord(payload.config);
      const password = asRecord(config.auth).password;
      if (config.container && !asRecord(config.container).local && password !== options.dockerHostPassword) {
        const error = password ? "Authentication failed" : "SSH password is required (no saved password for this connection)";
        return { ok: false, error, transport: "dev" };
      }
    }

    switch (action) {
      case "ssh_list_saved_connections":
        return ok([...savedConnections]);

      case "ssh_save_connection": {
        const cfg = asRecord(payload.config);
        const id = String(cfg.id || `conn-saved-${seq++}`);
        const entry = {
          id,
          name: String(cfg.name || `${cfg.username}@${cfg.host}`),
          host: String(cfg.host || "localhost"),
          port: Number(cfg.port || 22),
          username: String(cfg.username || "root"),
          authType: cfg.auth ?? cfg.authType ?? { type: "PrivateKey", keyPath: "~/.ssh/id_rsa" },
          defaultWorkspace: cfg.defaultWorkspace,
          wsl: cfg.wsl,
          container: cfg.container,
          proxyJump: cfg.proxyJump,
          hasStoredPassword: Boolean(asRecord(cfg.auth).password),
        };
        const existingIdx = savedConnections.findIndex(c => c.id === id);
        if (existingIdx >= 0) savedConnections[existingIdx] = entry;
        else savedConnections.unshift(entry);
        return ok(entry);
      }

      case "ssh_delete_connection": {
        const connectionId = String(payload.connectionId || "");
        const idx = savedConnections.findIndex(c => c.id === connectionId);
        if (idx >= 0) savedConnections.splice(idx, 1);
        connectedIds.delete(connectionId);
        return ok(null);
      }

      case "ssh_has_stored_password": {
        const connectionId = String(payload.connectionId || "");
        const found = savedConnections.find(c => c.id === connectionId);
        return ok(Boolean(found?.hasStoredPassword));
      }

      case "ssh_list_config_hosts":
        return ok(configHosts);

      case "ssh_get_config": {
        const host = String(payload.host || "");
        const found = configHosts.find(h => h.host === host);
        return ok(found ? { found: true, config: found } : { found: false });
      }

      case "ssh_list_wsl_distributions":
        return ok({
          supported: options.wslSupported ?? true,
          distributions: options.wslDistributions ?? ["Ubuntu-22.04", "Debian"],
        });

      case "ssh_list_docker_containers":
        return ok([
          {
            name: "api-dev",
            id: "c1234567890",
            image: "node:22-alpine",
            status: "Up 2 hours",
            state: "running",
          },
          {
            name: "worker-queue",
            id: "c9876543210",
            image: "rust:1.83",
            status: "Up 1 hour",
            state: "running",
          },
        ]);

      case "ssh_test_connection": {
        const cfg = asRecord(payload.config);
        return ok({
          success: true,
          latencyMs: 38,
          stages: [
            { id: "target", label: `${cfg.host || "host"}:${cfg.port || 22}`, success: true, latencyMs: 24 },
            ...(cfg.container
              ? [{ id: "container", label: String(asRecord(cfg.container).name || "container"), success: true }]
              : []),
            ...(cfg.wsl
              ? [{ id: "wsl", label: String(asRecord(cfg.wsl).distribution || "wsl"), success: true }]
              : []),
          ],
          serverInfo: {
            osType: "linux",
            hostname: String(cfg.host || "remote-box"),
            homeDir: cfg.container ? "/workspace" : "/home/deploy",
            arch: "x86_64",
          },
          resolvedContainerAccess: cfg.container ? "docker-exec" : undefined,
        });
      }

      case "ssh_connect": {
        const cfg = asRecord(payload.config);
        if (firstConnectRejected) {
          firstConnectRejected = false;
          return ok({
            success: false,
            error: "Authentication failed for deploy@prod.example.com",
          });
        }
        const cid = String(cfg.id || `conn-live-${seq++}`);
        connectedIds.add(cid);
        const existingIdx = savedConnections.findIndex(c => c.id === cid);
        const record = {
          id: cid,
          name: String(cfg.name || `${cfg.username}@${cfg.host}`),
          host: String(cfg.host || "localhost"),
          port: Number(cfg.port || 22),
          username: String(cfg.username || "deploy"),
          authType: cfg.auth ?? { type: "Password" },
          wsl: cfg.wsl,
          container: cfg.container,
          hasStoredPassword: Boolean(asRecord(cfg.auth).password),
        };
        if (existingIdx >= 0) savedConnections[existingIdx] = { ...savedConnections[existingIdx], ...record };
        else savedConnections.unshift(record);
        return ok({
          success: true,
          connectionId: cid,
          serverInfo: {
            osType: "linux",
            hostname: String(cfg.host || "remote-box"),
            homeDir: cfg.container ? "/workspace" : "/home/deploy",
            arch: "x86_64",
          },
        });
      }

      case "ssh_disconnect": {
        const cid = String(payload.connectionId || "");
        connectedIds.delete(cid);
        return ok(null);
      }

      case "ssh_is_connected":
        return ok(connectedIds.has(String(payload.connectionId || "")));

      case "ssh_get_server_info": {
        const cid = String(payload.connectionId || "");
        const conn = savedConnections.find(c => c.id === cid);
        return ok({
          osType: "linux",
          hostname: String(conn?.host || "remote-box"),
          homeDir: conn?.container ? "/workspace" : "/home/deploy",
          arch: "x86_64",
        });
      }

      case "remote_read_dir": {
        const dirPath = String(payload.path || "/home/deploy").replace(/\/+$/, "") || "/";
        return ok(remoteFs[dirPath] ?? []);
      }

      case "remote_exists": {
        const targetPath = String(payload.path || "");
        if (remoteFs[targetPath]) return ok(true);
        const parentIdx = targetPath.lastIndexOf("/");
        const parentDir = parentIdx > 0 ? targetPath.slice(0, parentIdx) : "/";
        const entries = remoteFs[parentDir] ?? [];
        return ok(entries.some(e => e.path === targetPath));
      }

      case "remote_create_dir": {
        const dirPath = String(payload.path || "");
        const parentIdx = dirPath.lastIndexOf("/");
        const parentDir = parentIdx > 0 ? dirPath.slice(0, parentIdx) : "/";
        const name = posixBasename(dirPath);
        remoteFs[parentDir] = [
          ...(remoteFs[parentDir] ?? []).filter(e => e.path !== dirPath),
          { name, path: dirPath, isDir: true, size: 0, modifiedAt: 1730000100 },
        ];
        if (!remoteFs[dirPath]) remoteFs[dirPath] = [];
        return ok(null);
      }

      case "remote_rename": {
        const oldPath = String(payload.oldPath || "");
        const newPath = String(payload.newPath || "");
        const parentIdx = oldPath.lastIndexOf("/");
        const parentDir = parentIdx > 0 ? oldPath.slice(0, parentIdx) : "/";
        const entries = remoteFs[parentDir] ?? [];
        const newName = posixBasename(newPath);
        remoteFs[parentDir] = entries.map(e =>
          e.path === oldPath ? { ...e, name: newName, path: newPath } : e,
        );
        if (remoteFs[oldPath]) {
          remoteFs[newPath] = remoteFs[oldPath];
          delete remoteFs[oldPath];
        }
        return ok(null);
      }

      case "remote_remove": {
        const targetPath = String(payload.path || "");
        const parentIdx = targetPath.lastIndexOf("/");
        const parentDir = parentIdx > 0 ? targetPath.slice(0, parentIdx) : "/";
        remoteFs[parentDir] = (remoteFs[parentDir] ?? []).filter(e => e.path !== targetPath);
        delete remoteFs[targetPath];
        return ok(null);
      }

      case "open_remote_workspace": {
        const remotePath = String(payload.remotePath || "");
        const connectionId = String(payload.connectionId || "");
        const connectionName = String(payload.connectionName || "Remote");
        const sshHost = typeof payload.sshHost === "string" ? payload.sshHost : "remote-box";
        const owner = conflictOwners[remotePath];
        if (owner && owner !== connectionId && payload.rebindConnection !== true) {
          throw new Error(
            `remote_workspace_connection_conflict: "${remotePath}" is bound to SSH connection ${owner}; close or rebind.`,
          );
        }
        delete conflictOwners[remotePath];
        const wsRecord = {
          id: `ws-remote-${seq++}`,
          name: posixBasename(remotePath),
          rootPath: remotePath,
          workspaceKind: "remote",
          connectionId,
          connectionName,
          sshHost,
        };
        const idx = remoteWorkspaces.findIndex(w => w.rootPath === remotePath);
        if (idx >= 0) remoteWorkspaces[idx] = wsRecord;
        else remoteWorkspaces.unshift(wsRecord);
        activeWorkspaceIdOverride = String(wsRecord.id);
        return ok(wsRecord);
      }

      // The backend's link supervisor, reduced: probe, restore from the saved
      // profile (vault password, key or agent), or say why it cannot.
      case "remote_workspace_ensure_connected": {
        if (options.noLinkSupervision) {
          throw new Error("the simulated backend has no answer for remote_workspace_ensure_connected");
        }
        const cid = String(payload.connectionId || "");
        linkRevision += 1;
        const link = (state: string, extra: Record<string, unknown> = {}) => ({
          connectionId: cid,
          state,
          revision: linkRevision,
          ...extra,
        });
        if (!connectedIds.has(cid)) {
          const saved = savedConnections.find(c => c.id === cid);
          if (!saved) {
            return ok({
              link: link("failed", {
                reason: "profile_missing",
                detail: "The saved connection for this workspace is missing on this host.",
              }),
              activated: false,
            });
          }
          const auth = asRecord(saved.authType);
          if (auth.type === "KeyboardInteractive" || (auth.type === "Password" && !saved.hasStoredPassword)) {
            return ok({ link: link("failed", { reason: "auth_required" }), activated: false });
          }
          connectedIds.add(cid);
          linkRestores.push(cid);
        }
        const activate = payload.activate !== false && typeof payload.remotePath === "string";
        if (activate) linkActivations.push({ connectionId: cid, remotePath: String(payload.remotePath) });
        return ok({ link: link("connected"), activated: activate });
      }

      case "remote_open_workspace": {
        if (options.failMissingRemoteOpenCommand) {
          throw new Error("Unknown command: remote_open_workspace");
        }
        return ok(null);
      }

      case "remote_close_workspace": {
        return ok(null);
      }

      case "remote_remove_workspace": {
        const targetPath = String(payload.remotePath || "");
        const idx = remoteWorkspaces.findIndex(w => w.rootPath === targetPath);
        if (idx >= 0) remoteWorkspaces.splice(idx, 1);
        return ok(null);
      }

      case "open_workspace": {
        localOpenCalls.push(payload);
        const wsPath = String(payload.path || "");
        const wsRecord = {
          id: `ws-local-${seq++}`,
          name: posixBasename(wsPath),
          rootPath: wsPath,
          workspaceKind: "normal",
        };
        createdWorkspaces.unshift(wsRecord);
        activeWorkspaceIdOverride = String(wsRecord.id);
        return ok(wsRecord);
      }

      case "create_directory": {
        const targetPath = String(payload.path || "");
        localDirs.add(targetPath);
        return ok(null);
      }

      case "create_assistant_workspace": {
        const wsRecord = {
          id: `ws-assistant-${seq++}`,
          name: "Personal Assistant",
          rootPath: `/srv/mock-openbitfun/assistants/assistant-${seq}`,
          workspaceKind: "assistant",
        };
        createdWorkspaces.unshift(wsRecord);
        activeWorkspaceIdOverride = String(wsRecord.id);
        return ok(wsRecord);
      }

      case "close_workspace": {
        const workspaceId = String(payload.workspaceId || "");
        for (const list of [remoteWorkspaces, createdWorkspaces]) {
          const idx = list.findIndex(w => w.id === workspaceId);
          if (idx >= 0) list.splice(idx, 1);
        }
        if (activeWorkspaceIdOverride === workspaceId) activeWorkspaceIdOverride = null;
        return ok(null);
      }

      case "get_opened_workspaces": {
        const baseRes = asRecord(await originalInvoke(data));
        const baseList = Array.isArray(baseRes.value) ? baseRes.value : [];
        return ok([...remoteWorkspaces, ...createdWorkspaces, ...baseList]);
      }

      // view models (wave 4): the host's navigator over this fixture's lists.
      case "get_workspace_navigator": {
        const read = async (command: string) =>
          asRecord(await base.handlers["openbitfun.invoke"]({ action: command, request: {} })).value;
        const current = asRecord(await originalInvoke({ action: "get_current_workspace", request: {} })).value;
        return ok(
          projectWorkspaceNavigator(
            await read("get_opened_workspaces"),
            await read("get_recent_workspaces"),
            activeWorkspaceIdOverride ?? (asRecord(current).id as string | undefined) ?? null,
            typeof payload.selectedId === "string" ? payload.selectedId : null,
          ),
        );
      }

      case "get_active_workspace": {
        const all = [...remoteWorkspaces, ...createdWorkspaces];
        if (activeWorkspaceIdOverride) {
          const hit = all.find(w => w.id === activeWorkspaceIdOverride);
          if (hit) return ok(hit);
        }
        return originalInvoke(data);
      }

      case "get_recent_workspaces": {
        const baseRes = asRecord(await originalInvoke(data));
        const baseList = Array.isArray(baseRes.value) ? baseRes.value : [];
        return ok([...createdWorkspaces, ...baseList]);
      }

      case "set_active_workspace": {
        const wid = String(payload.workspaceId || "");
        activeWorkspaceIdOverride = wid || null;
        const known = [...remoteWorkspaces, ...createdWorkspaces].find(w => w.id === wid);
        if (known) return ok(known);
        return originalInvoke(data);
      }

      case "get_system_info":
        return ok({ homeDir: "/tmp/mock-home", platform: "macos" });

      case "ssh_list_port_forwards": {
        const cid = payload.connectionId ? String(payload.connectionId) : null;
        const filtered = cid ? portForwards.filter(f => f.connectionId === cid) : portForwards;
        return ok([...filtered]);
      }

      case "ssh_list_remote_listening_ports":
        return ok([...listeningPorts]);

      case "ssh_start_port_forward": {
        const remotePort = Number(payload.remotePort);
        const requestedLocal =
          typeof payload.localPort === "number" && payload.localPort > 0
            ? payload.localPort
            : undefined;
        const movedPort =
          requestedLocal !== undefined && options.movedPortAllocation?.[requestedLocal]
            ? options.movedPortAllocation[requestedLocal]
            : undefined;
        const effectiveLocal = movedPort ?? requestedLocal ?? 42000 + seq;
        const record: Record<string, unknown> = {
          id: `pf-live-${seq++}`,
          connectionId: String(payload.connectionId || ""),
          localHost: payload.exposeOnLan ? "0.0.0.0" : "127.0.0.1",
          localPort: effectiveLocal,
          remoteHost: String(payload.remoteHost || "127.0.0.1"),
          remotePort,
          label: payload.label ?? payload.description,
          description: payload.description ?? payload.label,
          activeConnections: 0,
          exposeOnLan: payload.exposeOnLan === true,
          ...(movedPort !== undefined ? { requestedLocalPort: requestedLocal } : {}),
        };
        portForwards.unshift(record);
        return ok(record);
      }

      case "ssh_stop_port_forward": {
        const forwardId = String(payload.forwardId || "");
        const idx = portForwards.findIndex(f => f.id === forwardId);
        if (idx >= 0) portForwards.splice(idx, 1);
        return ok(null);
      }

      default:
        return originalInvoke(data);
    }
  };

  return {
    base,
    recordedCalls,
    localOpenCalls,
    linkRestores,
    linkActivations,
    connectedIds,
    callsFor(action: string) {
      return recordedCalls.filter(c => c.action === action);
    },
  };
}

async function openNewWorkspaceViaUi(app: Awaited<ReturnType<typeof open>>) {
  await showDevices(app);
  await app.press("sidebar-new-workspace");
  await app.waitFor("new-workspace-modal");
}

/** This device's ⋯ in the session tree › SSH connections. */
async function openSshModalViaUi(app: Awaited<ReturnType<typeof open>>) {
  await showDevices(app);
  await app.press("label:sidebar-device-actions-local");
  await app.press("device-ssh-local");
  await app.waitFor("ssh-connection-modal");
}

test("New Workspace modal creates Assistant and Local Project without mixing remote open", async () => {
  const ssh = createSshBackend();
  const app = await open("../App.tsx", {
    ...DESKTOP,
    host: { handlers: ssh.base.handlers },
  });

  await app.waitFor("nav-library");
  await openNewWorkspaceViaUi(app);

  // Assistant creation flow
  await app.press("new-workspace-choice-assistant");
  await app.waitUntil(() => ssh.callsFor("create_assistant_workspace").length === 1);
  expect(ssh.callsFor("create_assistant_workspace")[0]?.raw).toBe(false);
  expect(app.shows("new-workspace-modal")).toBe(false);

  // Local Project flow: the form opens directly; a typed path is the folder to open,
  // and the "new project" name field steps aside once a folder is given.
  await openNewWorkspaceViaUi(app);
  expect(app.shows("new-workspace-name")).toBe(true);
  await app.type("new-workspace-local-path", "/tmp/new-local-proj");
  expect(app.shows("new-workspace-name")).toBe(false);
  await app.press("new-workspace-confirm");

  await app.waitUntil(() => ssh.localOpenCalls.length === 1);
  expect(ssh.callsFor("open_workspace")[0]?.raw).toBe(false);
  expect(ssh.callsFor("open_workspace")[0]?.payload).toMatchObject({ path: "/tmp/new-local-proj" });

  // Local Project flow: empty folder name creates directory under ~/OpenBitFun/Projects
  await openNewWorkspaceViaUi(app);
  await app.type("new-workspace-name", "fresh-proj");
  await app.press("new-workspace-confirm");

  await app.waitUntil(() => ssh.localOpenCalls.length === 2);
  expect(ssh.callsFor("create_directory").some(c => c.raw === false)).toBe(true);
  expect(ssh.callsFor("open_workspace")[1]?.payload).toMatchObject({
    path: "/tmp/mock-home/OpenBitFun/Projects/fresh-proj",
  });
});

test("New Workspace opens the SSH form on mouse release over New Connection", async () => {
  const app = await open("../App.tsx", DESKTOP);
  await openNewWorkspaceViaUi(app);
  await app.press("new-workspace-location-other");
  await app.press("new-workspace-host-select");
  // On --target macos a stationary drag splits mouse down and up across frames.
  await app.drag("new-workspace-new-connection", { x: 0, y: 0 });
  await app.waitFor("ssh-form-host");
});

test("New Workspace remote SSH and Docker/WSL host selection opens via remote_open_workspace", async () => {
  const ssh = createSshBackend({ wslSupported: true, wslDistributions: ["Ubuntu-22.04"] });
  const app = await open("../App.tsx", {
    ...DESKTOP,
    host: { handlers: ssh.base.handlers },
  });

  await app.waitFor("nav-library");
  await openNewWorkspaceViaUi(app);

  // WSL environment on current host triggers ssh_list_wsl_distributions
  await app.press("new-workspace-env-mode");
  await app.press("WSL");
  await app.waitUntil(() => ssh.callsFor("ssh_list_wsl_distributions").length >= 1);
  expect(ssh.callsFor("ssh_list_wsl_distributions")[0]?.raw).toBe(true);

  // Switch to Remote
  await app.press("new-workspace-location-other");
  await app.press("new-workspace-host-select");
  await app.waitFor("new-ws-host-opt-conn-prod-1");
  await app.press("new-ws-host-opt-conn-prod-1");

  // Remote Docker discovery
  await app.press("new-workspace-env-mode");
  await app.press("new-ws-env-container");
  await app.waitUntil(() => ssh.callsFor("ssh_list_docker_containers").length >= 1);
  expect(ssh.callsFor("ssh_list_docker_containers")[0]?.raw).toBe(true);

  // Back to System (SSH), browse remote directory, confirm open
  await app.press("new-workspace-env-mode");
  await app.press("new-ws-env-system");
  await app.press("new-workspace-browse-remote");
  await app.waitFor("remote-file-browser-modal");
  await app.press("remote-entry-apps");
  await app.waitFor("remote-entry-openbitfun-api");
  await app.press("remote-browser-open");
  await app.waitFor("/home/deploy/apps");
  await app.press("new-workspace-confirm");

  await app.waitUntil(() => ssh.callsFor("remote_open_workspace").length === 1);
  expect(ssh.callsFor("remote_open_workspace")[0]).toMatchObject({
    raw: true,
    payload: { connectionId: "conn-prod-1", remotePath: "/home/deploy/apps" },
  });
  expect(ssh.callsFor("open_remote_workspace")[0]).toMatchObject({
    raw: false,
    payload: { connectionId: "conn-prod-1", remotePath: "/home/deploy/apps" },
  });
  expect(ssh.localOpenCalls).toHaveLength(0);
});

test("SSH Connection modal supports ~/.ssh/config import, ssh_get_config, test report, save, edit, and delete", async () => {
  const ssh = createSshBackend();
  const app = await open("../App.tsx", {
    ...DESKTOP,
    host: { handlers: ssh.base.handlers },
  });

  await app.waitFor("nav-library");
  await openSshModalViaUi(app);

  await app.waitFor("ssh-saved-conn-prod-1");
  expect(ssh.callsFor("ssh_list_saved_connections")[0]?.raw).toBe(true);
  expect(ssh.callsFor("ssh_list_config_hosts")[0]?.raw).toBe(true);

  // Switch to New Connection and import ~/.ssh/config entry
  await app.press("New Connection");
  await app.press("ssh-config-import");
  await app.waitFor("ssh-config-host-bastion-dev");
  await app.press("ssh-config-host-bastion-dev");
  expect(app.value("ssh-form-host")).toBe("bastion-dev");
  expect(app.value("ssh-form-username")).toBe("devuser");
  expect(app.value("ssh-form-port")).toBe("2200");

  // Typing host triggers debounced ssh_get_config positional call
  await app.type("ssh-form-host", "");
  await app.clear("ssh-form-host");
  await app.type("ssh-form-host", "bastion-dev");
  await app.wait(320);
  expect(ssh.callsFor("ssh_get_config").some(c => c.raw === true && c.payload.host === "bastion-dev")).toBe(true);

  // Run connection test
  await app.press("ssh-test-btn");
  await app.waitFor("Test Passed");
  expect(ssh.callsFor("ssh_test_connection")[0]?.raw).toBe(true);

  // Save new connection profile -> returns to Saved Connections view
  await app.press("ssh-save-btn");
  await app.waitFor("Connection profile saved.");
  expect(ssh.callsFor("ssh_save_connection")[0]?.raw).toBe(true);

  // Edit Staging Box (row ⋯ menu) -> calls ssh_has_stored_password
  await app.press("ssh-saved-more-conn-staging-2");
  await app.press("ssh-edit-conn-staging-2");
  await app.waitUntil(() => ssh.callsFor("ssh_has_stored_password").length >= 1);
  expect(ssh.callsFor("ssh_has_stored_password")[0]).toMatchObject({
    raw: true,
    payload: { connectionId: "conn-staging-2" },
  });

  // Delete Staging Box via in-place Cancel | Confirm
  await app.press("Saved Connections");
  await app.press("ssh-saved-more-conn-staging-2");
  await app.press("ssh-delete-conn-staging-2");
  await app.waitFor("ssh-delete-confirm-conn-staging-2");
  await app.press("ssh-delete-confirm-conn-staging-2");
  await app.waitUntil(() => ssh.callsFor("ssh_delete_connection").length === 1);
  expect(ssh.callsFor("ssh_delete_connection")[0]).toMatchObject({
    raw: true,
    payload: { connectionId: "conn-staging-2" },
  });
});

test("SSH Auth Prompt modal repairs password credentials after authentication rejection", async () => {
  const ssh = createSshBackend({ failAuthOnFirstConnect: true });
  const app = await open("../App.tsx", {
    ...DESKTOP,
    host: { handlers: ssh.base.handlers },
  });

  await app.waitFor("nav-library");
  await openSshModalViaUi(app);
  await app.waitFor("ssh-connect-conn-staging-2");
  await app.press("ssh-connect-conn-staging-2");

  // Opens Auth Prompt automatically on auth error
  await app.waitFor("ssh-auth-prompt-modal");
  expect(app.texts().some(text => text.includes("Authentication failed for deploy@prod.example.com"))).toBe(false);
  await app.type("ssh-auth-password", "super-secret-pass");
  await app.press("ssh-auth-submit");

  // Re-attempts ssh_connect and lands in Remote File Browser
  await app.waitFor("remote-file-browser-modal");
  expect(ssh.callsFor("ssh_connect")).toHaveLength(2);
  expect(ssh.callsFor("ssh_connect")[1]?.raw).toBe(true);
});

test("Remote Docker in New Workspace picks a newly connected SSH host without opening its filesystem", async () => {
  const ssh = createSshBackend({ conflictOwners: { "/workspace": "conn-staging-2" } });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: ssh.base.handlers } });
  await openNewWorkspaceViaUi(app);
  await app.press("new-workspace-location-other");
  await app.press("new-workspace-env-mode");
  await app.press("new-ws-env-container");
  await app.press("new-workspace-host-select");
  await app.press("new-workspace-new-connection");
  await app.waitFor("ssh-form-host");
  await app.type("ssh-form-host", "build.example");
  await app.type("ssh-form-username", "builder");
  await app.type("ssh-form-password", "fixture-password");
  await app.press("ssh-connect-btn");
  await app.waitUntil(() => ssh.callsFor("ssh_list_docker_containers").length > 0 || app.shows("remote-file-browser-modal"));
  expect(ssh.callsFor("remote_read_dir")).toHaveLength(0);
  expect(app.shows("remote-file-browser-modal")).toBe(false);
  expect(ssh.callsFor("ssh_list_docker_containers")[0]?.payload.config).toMatchObject({
    host: "build.example", username: "builder", container: { local: false },
  });
  await app.press("new-workspace-env-select");
  await app.press("api-dev");
  await app.press("new-workspace-browse-remote");
  await app.waitFor("remote-file-browser-modal");
  expect(ssh.callsFor("ssh_connect")).toHaveLength(2);
  expect(ssh.callsFor("ssh_connect")[1]?.payload.config).toMatchObject({
    host: "build.example", container: { name: "api-dev", local: false },
  });
  expect(ssh.callsFor("remote_read_dir")[0]?.payload.path).toBe("/workspace");
  await app.press("remote-browser-open");
  await app.press("new-workspace-confirm");
  await app.waitFor("new-workspace-modal >> text:Move Workspace");
  await app.press("new-workspace-modal >> text:Cancel");
  expect(ssh.callsFor("open_remote_workspace")).toHaveLength(1);
  expect(ssh.callsFor("remote_open_workspace")).toHaveLength(0);
  await app.press("new-workspace-confirm");
  await app.press("new-workspace-modal >> text:Move Workspace");
  await app.waitFor("new-workspace-modal", { state: "gone" });
  expect(ssh.callsFor("open_remote_workspace").at(-1)?.payload).toMatchObject({
    connectionId: asRecord(ssh.callsFor("ssh_connect")[1]?.payload.config).id,
    remotePath: "/workspace", rebindConnection: true,
  });
});

test("Remote Docker password in New Workspace discovers and opens a container on an SSH config host", async () => {
  const ssh = createSshBackend({
    configHosts: [{ host: "build", hostname: "build.example", port: 2202, proxyJump: "bastion" }],
    dockerHostPassword: "fixture-password",
  });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: ssh.base.handlers } });
  await openNewWorkspaceViaUi(app);
  await app.press("new-workspace-location-other");
  await app.press("new-workspace-host-select");
  await app.press("new-ws-host-opt-ssh-config-build");
  await app.press("new-workspace-env-mode");
  await app.press("new-ws-env-container");
  await app.waitUntil(() => ssh.callsFor("ssh_list_docker_containers").length === 1);
  await app.type("docker-host-username", "builder");
  await app.type("docker-host-password", "wrong-password");
  await app.submit("docker-host-password");
  await app.waitUntil(() => ssh.callsFor("ssh_list_docker_containers").length === 2);
  await app.clear("docker-host-password");
  await app.type("docker-host-password", "fixture-password");
  await app.press("new-workspace-discover-containers");
  await app.press("new-workspace-env-select");
  await app.press("new-ws-env-opt-ssh-builder@build.example#2202-container-api-dev");
  await app.press("new-workspace-browse-remote");
  await app.waitFor("remote-file-browser-modal");
  const endpoint = {
    host: "build.example", port: 2202, username: "builder", proxyJump: "bastion",
    auth: { type: "Password", password: "fixture-password" },
  };
  expect(ssh.callsFor("ssh_list_docker_containers").at(-1)?.payload.config).toMatchObject(endpoint);
  expect(ssh.callsFor("ssh_connect")).toHaveLength(1);
  expect(ssh.callsFor("ssh_connect")[0]?.payload.config).toMatchObject({
    ...endpoint, container: { name: "api-dev", local: false },
  });
  await app.press("remote-browser-open");
  await app.press("new-workspace-confirm");
  await app.waitUntil(() => ssh.callsFor("open_remote_workspace").length === 1);
  expect(ssh.localOpenCalls).toHaveLength(0);
});

test("Remote Docker password in the connection form is scoped to its SSH host and reaches test and connect", async () => {
  const ssh = createSshBackend({ dockerHostPassword: "fixture-password" });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: ssh.base.handlers } });
  await openSshModalViaUi(app);
  await app.press("Remote Docker");
  await app.press("ssh-remote-docker-host");
  await app.press("Staging Box");
  await app.type("docker-host-password", "discard-on-switch");
  await app.press("ssh-remote-docker-host");
  await app.press("Prod App Box");
  expect(asRecord(asRecord(ssh.callsFor("ssh_list_docker_containers").at(-1)?.payload.config).auth).password).toBe(undefined);
  await app.press("ssh-remote-docker-host");
  await app.press("Staging Box");
  expect(app.value("docker-host-password")).toBe("");
  await app.type("docker-host-password", "fixture-password");
  await app.press("ssh-discover-containers");
  await app.waitFor("ssh-discovered-container-select");
  await app.type("ssh-form-container-name", "api-dev");
  await app.press("ssh-test-btn");
  await app.waitFor("Test Passed");
  await app.press("ssh-connect-btn");
  await app.waitFor("remote-file-browser-modal");
  for (const action of ["ssh_test_connection", "ssh_connect"]) {
    expect(ssh.callsFor(action)[0]?.payload.config).toMatchObject({
      id: "conn-staging-2-container-api-dev", host: "staging.example.com",
      auth: { type: "Password", password: "fixture-password" },
      container: { name: "api-dev", local: false },
    });
  }
});

test("Remote File Browser recycles long directories and opens the filtered POSIX path", async () => {
  const ssh = createSshBackend();
  const invoke = ssh.base.handlers["openbitfun.invoke"];
  const entries = Array.from({ length: 300 }, (_, i) => ({
    name: `module-${1000 + i}`, path: `/home/deploy/module-${1000 + i}`, isDir: true,
  }));
  ssh.base.handlers["openbitfun.invoke"] = data => {
    const { action, raw } = asRecord(data);
    if (action === "remote_read_dir" && asRecord(raw).path === "/home/deploy") {
      return { ok: true, value: entries, transport: "dev" };
    }
    return invoke(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: ssh.base.handlers } });
  await app.waitFor("nav-library");
  await openSshModalViaUi(app);
  await app.press("ssh-browse-conn-prod-1");
  await app.waitFor("remote-entry-module-1000");
  expect(app.shows("remote-entry-module-1299")).toBe(false);
  await app.scroll("remote-entry-module-1000", 15000);
  await app.waitFor("remote-entry-module-1299");
  expect(app.shows("remote-entry-module-1000")).toBe(false);
  await app.type("remote-browser-filter", "module-1125");
  await app.press("remote-entry-module-1125");
  await app.waitUntil(() => ssh.callsFor("remote_read_dir").some(call => call.payload.path === "/home/deploy/module-1125"));
}, 30_000);

test("Remote File Browser handles POSIX navigation, mkdir, rename, delete, and rebind conflict", async () => {
  const ssh = createSshBackend({
    conflictOwners: { "/home/deploy/apps/openbitfun-api": "conn-staging-2" },
  });
  const invoke = ssh.base.handlers["openbitfun.invoke"];
  let deniedReads = 0;
  let denied = false;
  ssh.base.handlers["openbitfun.invoke"] = data => {
    if (denied && asRecord(data).action === "remote_read_dir") {
      deniedReads++;
      return { ok: false, error: "Directory access denied", transport: "dev" };
    }
    return invoke(data);
  };
  const app = await open("../App.tsx", {
    ...DESKTOP,
    host: { handlers: ssh.base.handlers },
  });

  await app.waitFor("nav-library");
  await openSshModalViaUi(app);
  await app.press("ssh-browse-conn-prod-1");
  await app.waitFor("remote-file-browser-modal");
  await app.waitFor("remote-entry-apps");

  expect(ssh.callsFor("ssh_get_server_info")[0]?.raw).toBe(true);
  expect(ssh.callsFor("remote_read_dir")[0]?.raw).toBe(true);
  denied = true;
  await app.press("remote-browser-refresh");
  await app.waitFor("text:Directory access denied");
  expect(deniedReads).toBe(1);
  denied = false;
  await app.press("remote-browser-refresh");
  await app.waitUntil(() => ssh.callsFor("remote_read_dir").length === 2);

  // Create new folder (navigates into new folder), then go up to parent via POSIX parent helper
  await app.press("remote-browser-new-folder-toggle");
  await app.type("remote-browser-new-dir-name", "scratch-dir");
  await app.press("remote-browser-new-dir-create");
  await app.waitFor("Directory is empty.");
  await app.press("remote-browser-up");
  await app.waitFor("remote-entry-scratch-dir");
  expect(ssh.callsFor("remote_exists").some(c => c.raw === true)).toBe(true);
  expect(ssh.callsFor("remote_create_dir")[0]).toMatchObject({
    raw: true,
    payload: { connectionId: "conn-prod-1", path: "/home/deploy/scratch-dir", recursive: true },
  });

  // Rename created folder (row context menu)
  await app.rightClick("remote-entry-scratch-dir");
  await app.waitFor("Rename");
  await app.press("Rename");
  await app.clear("remote-browser-rename-input");
  await app.type("remote-browser-rename-input", "renamed-dir");
  await app.press("remote-browser-rename-save");
  await app.waitFor("remote-entry-renamed-dir");
  expect(ssh.callsFor("remote_rename")[0]).toMatchObject({
    raw: true,
    payload: {
      connectionId: "conn-prod-1",
      oldPath: "/home/deploy/scratch-dir",
      newPath: "/home/deploy/renamed-dir",
    },
  });

  // Delete renamed folder -> in-place Cancel | Confirm calls positional remote_remove
  await app.rightClick("remote-entry-renamed-dir");
  await app.waitFor("Delete");
  await app.press("Delete");
  await app.waitFor("remote-delete-confirm-renamed-dir");
  await app.press("remote-delete-confirm-renamed-dir");
  await app.waitUntil(() => ssh.callsFor("remote_remove").length === 1);
  expect(ssh.callsFor("remote_remove")[0]).toMatchObject({
    raw: true,
    payload: {
      connectionId: "conn-prod-1",
      path: "/home/deploy/renamed-dir",
      recursive: true,
    },
  });

  // Navigate into conflicting workspace -> rebind confirmation -> Move Workspace
  await app.rightClick("remote-entry-README.md");
  await app.waitFor("Rename");
  await app.press("Rename");
  await app.waitFor("remote-browser-rename-input");
  await app.press("text:Cancel >> nth=0");

  await app.press("remote-entry-apps");
  await app.waitFor("remote-entry-openbitfun-api");
  await app.press("remote-entry-openbitfun-api");
  await app.waitFor("remote-entry-src");
  await app.press("remote-browser-open");

  await app.waitFor("Move Workspace");
  await app.press("Move Workspace");

  await app.waitUntil(() => ssh.callsFor("remote_open_workspace").length === 1);
  expect(ssh.callsFor("open_remote_workspace").at(-1)?.payload).toMatchObject({
    connectionId: "conn-prod-1",
    remotePath: "/home/deploy/apps/openbitfun-api",
    rebindConnection: true,
  });
  expect(ssh.localOpenCalls).toHaveLength(0);

  // Disconnect SSH & close the remote workspace from its row in All sessions › By device
  await showDevices(app);
  await app.waitFor("id:sidebar-workspace-row-ws-remote-1");
  await app.hover("id:sidebar-workspace-row-ws-remote-1");
  await app.press("sidebar-workspace-actions-ws-remote-1");
  await app.waitFor("Disconnect SSH");
  expect(app.shows("workspace-menu-reveal-ws-remote-1")).toBe(false);
  await app.press("Disconnect SSH");
  await app.waitUntil(() => ssh.callsFor("ssh_disconnect").length === 1);
  expect(ssh.callsFor("ssh_disconnect")[0]).toMatchObject({
    raw: true,
    payload: { connectionId: "conn-prod-1" },
  });

  await app.hover("id:sidebar-workspace-row-ws-remote-1");
  await app.press("sidebar-workspace-actions-ws-remote-1");
  await app.waitFor("Close workspace");
  await app.press("Close workspace");
  await app.waitUntil(() => ssh.callsFor("remote_close_workspace").length === 1);
  expect(ssh.callsFor("close_workspace")[0]).toMatchObject({
    raw: false,
    payload: { workspaceId: "ws-remote-1" },
  });
  expect(ssh.callsFor("remote_close_workspace")[0]?.raw).toBe(true);
});

test("port discovery reports unavailable lists in place and clears each after recovery", async () => {
  const ssh = createSshBackend();
  const invoke = ssh.base.handlers["openbitfun.invoke"];
  let offline = true;
  ssh.base.handlers["openbitfun.invoke"] = data => {
    const action = asRecord(data).action;
    if (offline && (action === "ssh_list_port_forwards" || action === "ssh_list_remote_listening_ports")) {
      return { ok: false, error: `Cannot read ${action}`, transport: "dev" };
    }
    return invoke(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: ssh.base.handlers } });
  await openSshModalViaUi(app);
  await app.press("ssh-saved-more-conn-prod-1");
  await app.press("ssh-pf-conn-prod-1");
  for (const action of ["ssh_list_port_forwards", "ssh_list_remote_listening_ports"]) {
    await app.waitFor(`text:Cannot read ${action}`);
    expect(app.shows(`toast-host >> text:Cannot read ${action}`)).toBe(false);
  }
  offline = false;
  await app.press("pf-detect-ports");
  await app.waitFor("pf-detected-3000");
  await app.waitUntil(() => app.texts().some(text => text.includes("API Gateway")));
  expect(app.texts().some(text => text.startsWith("Cannot read ssh_list_"))).toBe(false);
});

test("Port Forwarding modal detects listeners without auto-forwarding, normalizes 0.0.0.0, starts structured request, and stops tunnel", async () => {
  const ssh = createSshBackend({ movedPortAllocation: { 4000: 41234 } });
  const app = await open("../App.tsx", {
    ...DESKTOP,
    host: { handlers: ssh.base.handlers },
  });

  await app.waitFor("nav-library");
  await openSshModalViaUi(app);
  await app.press("ssh-saved-more-conn-prod-1");
  await app.press("ssh-pf-conn-prod-1");
  await app.waitFor("port-forward-modal");

  // Initial forwards listed, no auto-forwarding started
  await app.waitUntil(() => app.texts().some(t => t.includes("API Gateway")));
  expect(ssh.callsFor("ssh_list_port_forwards")[0]?.raw).toBe(true);
  expect(ssh.callsFor("ssh_list_remote_listening_ports").some(c => c.raw === true)).toBe(true);
  expect(ssh.callsFor("ssh_start_port_forward")).toHaveLength(0);

  // One-click forward detected 0.0.0.0:3000 -> normalized to 127.0.0.1 via structured { request }
  await app.waitFor("pf-detected-3000");
  await app.press("pf-detected-3000");
  await app.waitUntil(() => ssh.callsFor("ssh_start_port_forward").length === 1);
  expect(ssh.callsFor("ssh_start_port_forward")[0]).toMatchObject({
    raw: false,
    payload: {
      connectionId: "conn-prod-1",
      remoteHost: "127.0.0.1",
      remotePort: 3000,
    },
  });

  // Manual custom forward with busy local port shows moved note
  await app.type("pf-remote-port", "4000");
  await app.type("pf-local-port", "4000");
  await app.type("pf-description", "GraphQL");
  await app.press("pf-expose-lan");
  await app.press("pf-submit");
  await app.waitUntil(() => ssh.callsFor("ssh_start_port_forward").length === 2);
  expect(ssh.callsFor("ssh_start_port_forward")[1]).toMatchObject({
    raw: false,
    payload: {
      connectionId: "conn-prod-1",
      remoteHost: "127.0.0.1",
      remotePort: 4000,
      localPort: 4000,
      exposeOnLan: true,
      description: "GraphQL",
    },
  });
  await app.waitUntil(() =>
    app.texts().some(t => t.includes("Moved from :4000 to :41234")),
  );

  // Stop initial forward uses positional ssh_stop_port_forward
  await app.press("pf-stop-pf-initial-1");
  await app.waitUntil(() => ssh.callsFor("ssh_stop_port_forward").length === 1);
  expect(ssh.callsFor("ssh_stop_port_forward")[0]).toMatchObject({
    raw: true,
    payload: { forwardId: "pf-initial-1" },
  });
});

test("the remote browser tolerates a host lacking remote_open_workspace", async () => {
  const ssh = createSshBackend({ failMissingRemoteOpenCommand: true });
  const deviceBackend = createDeviceBackend();
  const baseInvoke = deviceBackend.handlers["openbitfun.invoke"] as (d: unknown) => Promise<unknown>;
  deviceBackend.handlers["openbitfun.invoke"] = async (data: unknown) => {
    const args = asRecord(data);
    const action = typeof args.action === "string" ? args.action : "";
    if (
      action.startsWith("ssh_") ||
      action.startsWith("remote_") ||
      action === "open_remote_workspace" ||
      action === "get_opened_workspaces" ||
      action === "get_workspace_navigator" ||
      action === "get_active_workspace"
    ) {
      return (ssh.base.handlers["openbitfun.invoke"] as (d: unknown) => Promise<unknown>)(data);
    }
    return baseInvoke(data);
  };

  const app = await open("../App.tsx", {
    ...DESKTOP,
    host: { handlers: deviceBackend.handlers },
  });

  await app.waitFor("nav-library");
  await openSshModalViaUi(app);
  await app.press("ssh-browse-conn-prod-1");
  await app.waitFor("remote-file-browser-modal");
  await app.press("remote-browser-open");

  // The host lacks remote_open_workspace, but open_remote_workspace succeeded -> closes browser cleanly
  await app.waitUntil(() => !app.shows("remote-file-browser-modal"));
  expect(ssh.callsFor("open_remote_workspace")).toHaveLength(1);
});

test("Switching from an edited SSH profile to Local Docker or WSL never overwrites the previous profile", async () => {
  const ssh = createSshBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: ssh.base.handlers } });
  await openSshModalViaUi(app);
  await app.press("ssh-saved-more-conn-staging-2");
  await app.press("ssh-edit-conn-staging-2");
  expect(app.value("ssh-form-name")).toBe("Staging Box");
  await app.press("Local Docker");
  await app.waitFor("ssh-discovered-container-select");
  await app.type("ssh-form-container-name", "api-dev");
  await app.press("ssh-save-btn");
  await app.waitFor("Connection profile saved.");
  expect(ssh.callsFor("ssh_save_connection")[0]?.payload.config).toMatchObject({
    id: "docker-local-api-dev", name: "api-dev", username: "docker", container: { name: "api-dev", local: true },
  });
  await app.press("ssh-saved-more-docker-local-api-dev");
  await app.press("ssh-edit-docker-local-api-dev");
  await app.press("WSL");
  await app.waitFor("Ubuntu-22.04");
  await app.press("ssh-save-btn");
  await app.waitUntil(() => ssh.callsFor("ssh_save_connection").length === 2);
  expect(ssh.callsFor("ssh_save_connection")[1]?.payload.config).toMatchObject({
    id: "wsl-Ubuntu-22.04@", name: "WSL · Ubuntu-22.04", wsl: { distribution: "Ubuntu-22.04" },
  });
});

test("Local Docker / WSL target discovery in the SSH Connection modal", async () => {
  const ssh = createSshBackend({ wslSupported: true, wslDistributions: ["Ubuntu-22.04"] });
  const app = await open("../App.tsx", {
    ...DESKTOP,
    host: { handlers: ssh.base.handlers },
  });

  await app.waitFor("nav-library");

  await openSshModalViaUi(app);
  await app.press("Local Docker");
  await app.waitUntil(() =>
    ssh.callsFor("ssh_list_docker_containers").some(c => c.raw === true),
  );
  await app.press("WSL");
  await app.waitUntil(() =>
    ssh.callsFor("ssh_list_wsl_distributions").some(c => c.raw === true),
  );
});

test("missing Docker and unavailable WSL are field hints in connection and workspace pickers", async () => {
  const ssh = createSshBackend({ wslSupported: false });
  const invoke = ssh.base.handlers["openbitfun.invoke"];
  let empty = false;
  ssh.base.handlers["openbitfun.invoke"] = data => {
    if (asRecord(data).action === "ssh_list_docker_containers") {
      return empty
        ? { ok: true, value: [], transport: "dev" }
        : { ok: false, error: "Failed to start local Docker executable 'docker'", transport: "dev" };
    }
    return invoke(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: ssh.base.handlers } });
  const hint = "Could not start docker. Check that Docker is installed and the CLI path is correct.";
  await openSshModalViaUi(app);
  await app.press("Local Docker");
  await app.waitFor(`text:${hint}`);
  expect(app.shows(`toast-host >> text:${hint}`)).toBe(false);
  empty = true;
  await app.press("ssh-discover-containers");
  await app.waitFor("text:No containers found.");
  expect(app.shows(`text:${hint}`)).toBe(false);
  expect(app.shows("toast-host >> text:No containers found.")).toBe(false);
  await app.press("WSL");
  const wslHint = "WSL is unavailable on this device. Select a Windows device or another workspace source.";
  await app.waitFor(`text:${wslHint}`);
  expect(app.shows(`toast-host >> text:${wslHint}`)).toBe(false);

  await app.keyboard.press("escape");
  await openNewWorkspaceViaUi(app);
  empty = false;
  await app.press("new-workspace-env-mode");
  await app.press("new-ws-env-container");
  await app.waitFor(`text:${hint}`);
  expect(app.shows(`toast-host >> text:${hint}`)).toBe(false);
  await app.press("new-workspace-env-mode");
  await app.press("new-ws-env-system");
  expect(app.shows(`text:${hint}`)).toBe(false);
});

test("a failed Local Docker connection reports the action error in the form", async () => {
  const ssh = createSshBackend();
  const invoke = ssh.base.handlers["openbitfun.invoke"];
  ssh.base.handlers["openbitfun.invoke"] = data => {
    const action = asRecord(data).action;
    if (action === "ssh_list_docker_containers") return { ok: true, value: [], transport: "dev" };
    if (action === "ssh_connect") {
      return { ok: true, value: { success: false, error: "Failed to start local Docker executable 'docker'" }, transport: "dev" };
    }
    return invoke(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: ssh.base.handlers } });
  await openSshModalViaUi(app);
  await app.press("Local Docker");
  await app.waitFor("text:No containers found.");
  await app.type("ssh-form-container-name", "dev-container");
  await app.press("ssh-connect-btn");
  const hint = "Could not start docker. Check that Docker is installed and the CLI path is correct.";
  await app.waitFor(`ssh-connection-modal >> text:${hint}`);
  expect(app.shows(`toast-host >> text:${hint}`)).toBe(false);
  expect(app.shows("text:No containers found.")).toBe(false);
});

test("Remote workspace activation asks the backend to restore a dropped link and marks an unrecoverable one offline", async () => {
  const opened = [
    { id: "workspace-1", name: "OpenBitFun", rootPath: "/repo", workspaceKind: "local" },
    { id: "ws-staging", name: "staging", rootPath: "/srv/staging", workspaceKind: "remote", connectionId: "conn-staging-2", sshHost: "staging.example.com" },
    { id: "ws-gone", name: "gone", rootPath: "/srv/gone", workspaceKind: "remote", connectionId: "conn-gone-9", sshHost: "gone.example.com" },
  ] as unknown as BackendOptions["openedWorkspaces"];
  const ssh = createSshBackend({ openedWorkspaces: opened });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: ssh.base.handlers } });

  await app.waitFor("nav-library");
  await openToolScene(app, "files");
  await app.waitFor("Explorer");

  // The staging link is down: activation hands it to the backend, which restores
  // it from the saved profile (vault password) and re-activates the workspace.
  // This surface reconnects and activates nothing itself (the saved-host list
  // still reads each host's status for its dot).
  await showDevices(app);
  await selectTreeWorkspace(app, "ws-staging");
  await openToolScene(app, "files");
  await app.waitUntil(() => ssh.linkRestores.includes("conn-staging-2"));
  expect(ssh.callsFor("remote_workspace_ensure_connected")[0]).toMatchObject({
    raw: false,
    payload: { connectionId: "conn-staging-2", remotePath: "/srv/staging", activate: true },
  });
  expect(ssh.linkActivations).toContainEqual({ connectionId: "conn-staging-2", remotePath: "/srv/staging" });
  expect(ssh.callsFor("ssh_connect")).toHaveLength(0);
  expect(ssh.callsFor("remote_open_workspace")).toHaveLength(0);
  expect(app.shows("remote-link-offline")).toBe(false);
  // The host has no watcher for a remote root: the explorer says so instead of pretending to be live.
  await app.waitFor("file-watch-unsupported");

  // A workspace whose saved connection is gone is marked offline, loudly, with a way to retry.
  await showDevices(app);
  await selectTreeWorkspace(app, "ws-gone");
  await openToolScene(app, "files");
  await app.waitFor("remote-link-offline");
  await app.waitFor("gone.example.com is offline");
  await app.waitFor("The saved connection for this workspace is missing on this host.");
  await app.waitFor("remote-link-reconnect");
  const before = ssh.callsFor("remote_workspace_ensure_connected").length;
  await app.press("remote-link-reconnect");
  await app.waitUntil(() => ssh.callsFor("remote_workspace_ensure_connected").length === before + 1);
});

test("Remote link state follows the backend's remote://link-state events and asks for credentials only when the host says so", async () => {
  const opened = [
    { id: "workspace-1", name: "OpenBitFun", rootPath: "/repo", workspaceKind: "local" },
    { id: "ws-prod", name: "prod", rootPath: "/home/deploy/apps", workspaceKind: "remote", connectionId: "conn-prod-1", sshHost: "prod.example.com" },
  ] as unknown as BackendOptions["openedWorkspaces"];
  const ssh = createSshBackend({ openedWorkspaces: opened });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: ssh.base.handlers } });

  await app.waitFor("nav-library");
  await openToolScene(app, "files");
  await app.waitFor("Explorer");
  await showDevices(app);
  await selectTreeWorkspace(app, "ws-prod");
  await openToolScene(app, "files");
  await app.waitUntil(() => ssh.callsFor("remote_workspace_ensure_connected").length === 1);
  expect(app.shows("remote-link-reconnecting")).toBe(false);

  // The backend's heartbeat lost the link and is restoring it: the banner shows its alias & attempt.
  const send = (payload: Record<string, unknown>) =>
    app.host.send("openbitfun.event", { event: "remote://link-state", payload });
  await send({ connectionId: "conn-prod-1", state: "reconnecting", attempt: 2, nextRetryMs: 10000, revision: 50 });
  await app.waitFor("remote-link-reconnecting");
  await app.waitFor("Reconnecting to Prod App Box (attempt 2)…");
  // An older event that arrives late does not move the banner back.
  await send({ connectionId: "conn-prod-1", state: "connected", revision: 10 });
  await app.waitFor("remote-link-reconnecting");

  // The host stopped: the server refused the stored key. Only now does this surface ask the user.
  await send({ connectionId: "conn-prod-1", state: "failed", reason: "auth_required", detail: "Authentication failed (publickey)", revision: 51 });
  await app.waitFor("remote-link-auth-required");
  await app.waitFor("Prod App Box needs your credentials to reconnect");

  // Restored: the banner goes away.
  await send({ connectionId: "conn-prod-1", state: "connected", revision: 52 });
  await app.waitUntil(() => !app.shows("remote-link-auth-required"));
});

// wave22-p5: upload/download only on an SSH workspace of this machine, and the workspace icon on any workspace.
test("an SSH workspace of this machine uploads and downloads through the backend; a local one offers neither", async () => {
  const opened = [
    { id: "workspace-1", name: "OpenBitFun", rootPath: "/repo", workspaceKind: "local" },
    { id: "ws-staging", name: "staging", rootPath: "/srv/staging", workspaceKind: "remote", connectionId: "conn-staging-2", sshHost: "staging.example.com" },
  ] as unknown as BackendOptions["openedWorkspaces"];
  const ssh = createSshBackend({ openedWorkspaces: opened });
  const inner = ssh.base.handlers["openbitfun.invoke"] as (data: unknown) => unknown;
  const sent: Array<{ action: string; payload: Record<string, unknown>; raw: boolean }> = [];
  ssh.base.handlers["openbitfun.invoke"] = async (data: unknown) => {
    const args = asRecord(data);
    const action = String(args.action ?? "");
    const raw = Object.prototype.hasOwnProperty.call(args, "raw");
    const payload = asRecord(raw ? args.raw : args.request);
    if (action === "remote_upload_from_local_path" || action === "remote_download_to_local_path") {
      sent.push({ action, payload, raw });
      if (payload.localPath === "/Users/me/stopped.txt") {
        return { ok: false, error: "Transfer cancelled", transport: "dev" };
      }
      return { ok: true, value: action === "remote_upload_from_local_path" ? { wasDirectory: false } : null, transport: "dev" };
    }
    return inner(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: ssh.base.handlers } });
  await app.waitFor("nav-library");

  await showDevices(app);
  await app.hover("id:sidebar-workspace-row-workspace-1");
  await app.press("sidebar-workspace-actions-workspace-1");
  await app.waitFor("Change icon…");
  expect(app.shows("text:Upload to workspace…")).toBe(false);
  expect(app.shows("text:Download from workspace…")).toBe(false);
  await app.keyboard.press("escape");

  await app.hover("id:sidebar-workspace-row-ws-staging");
  await app.press("sidebar-workspace-actions-ws-staging");
  await app.press("text:Upload to workspace…");
  await app.waitFor("workspace-transfer-modal");
  await app.type("workspace-transfer-local", "/Users/me/notes.md");
  await app.press("workspace-transfer-start");
  await app.waitUntil(() => sent.length === 1);
  expect(sent[0]?.raw).toBe(true);
  expect(sent[0]?.payload).toMatchObject({
    connectionId: "conn-staging-2",
    localPath: "/Users/me/notes.md",
    remotePath: "/srv/staging/notes.md",
  });
  expect(String(sent[0]?.payload.transferId)).toMatch(/^transfer-/);
  await app.waitFor("Uploaded notes.md");

  await app.hover("id:sidebar-workspace-row-ws-staging");
  await app.press("sidebar-workspace-actions-ws-staging");
  await app.press("text:Download from workspace…");
  await app.waitFor("workspace-transfer-modal");
  await app.clear("workspace-transfer-remote");
  await app.type("workspace-transfer-remote", "/srv/staging/logs");
  await app.type("workspace-transfer-local", "/Users/me/Downloads");
  await app.press("workspace-transfer-start");
  await app.waitUntil(() => sent.length === 2);
  expect(sent[1]?.payload).toMatchObject({
    connectionId: "conn-staging-2",
    remotePath: "/srv/staging/logs",
    localPath: "/Users/me/Downloads/logs",
  });

  await app.hover("id:sidebar-workspace-row-ws-staging");
  await app.press("sidebar-workspace-actions-ws-staging");
  await app.press("text:Upload to workspace…");
  await app.type("workspace-transfer-local", "/Users/me/stopped.txt");
  await app.press("workspace-transfer-start");
  await app.waitUntil(() => sent.length === 3 && !app.shows("workspace-transfer-modal"));
  expect(app.shows("text:Transfer cancelled")).toBe(false);
  expect(app.shows("text:Uploaded stopped.txt")).toBe(false);
});

test("the workspace icon offers the glyphs the device supports and saves against the revision it read", async () => {
  const ssh = createSshBackend();
  const inner = ssh.base.handlers["openbitfun.invoke"] as (data: unknown) => unknown;
  const sets: Array<Record<string, unknown>> = [];
  let supported = ["default", "code", "research"];
  ssh.base.handlers["openbitfun.invoke"] = async (data: unknown) => {
    const args = asRecord(data);
    const action = String(args.action ?? "");
    const request = asRecord(args.request);
    if (action === "get_workspace_icon") {
      return {
        ok: true,
        value: {
          workspaceId: request.workspaceId,
          icon: { version: 1, revision: 3, mode: "default", color: "blue", glyph: "default" },
          imageUnavailable: false,
          ...(supported.length ? { supportedGlyphs: supported } : {}),
        },
        transport: "dev",
      };
    }
    if (action === "set_workspace_icon") {
      sets.push(request);
      return { ok: true, value: { workspaceId: request.workspaceId, icon: { version: 1, revision: 4, mode: "default", color: "blue", glyph: "code" }, imageUnavailable: false }, transport: "dev" };
    }
    return inner(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: ssh.base.handlers } });
  await app.waitFor("nav-library");
  await showDevices(app);
  await app.hover("id:sidebar-workspace-row-workspace-1");
  await app.press("sidebar-workspace-actions-workspace-1");
  await app.press("text:Change icon…");
  await app.waitFor("workspace-icon-glyph-code");
  expect(app.shows("workspace-icon-glyph-music")).toBe(false);
  await app.press("workspace-icon-glyph-code");
  await app.press("workspace-icon-save");
  await app.waitUntil(() => sets.length === 1);
  expect(sets[0]).toMatchObject({
    workspaceId: "workspace-1",
    expectedRevision: 3,
    // Colors are not drawn: the record keeps the one it has.
    icon: { kind: "default", color: "blue", glyph: "code" },
  });

  // A device that offers no glyphs (an older one) says so instead of a picker.
  supported = [];
  await app.hover("id:sidebar-workspace-row-workspace-1");
  await app.press("sidebar-workspace-actions-workspace-1");
  await app.press("text:Change icon…");
  await app.waitFor("Update OpenBitFun on this device to choose an icon.");
  expect(app.shows("workspace-icon-glyph-code")).toBe(false);
});

// wave24-replica: a profile from the account that still needs its key here says so.
test("an account SSH profile without its key on this device says so", async () => {
  const ssh = createSshBackend({
    accountRecords: {
      attached: true,
      routinesElsewhere: [],
      mcpNeedsSecrets: [],
      sshNeedsSecrets: [{ id: "conn-prod-1", missing: ["key"] }],
    },
  });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: ssh.base.handlers } });
  await app.waitFor("nav-library");
  await openSshModalViaUi(app);
  await app.waitFor("label:ssh-needs-secret-conn-prod-1");
  expect(app.texts()).toContain("Needs a key on this device");
});

test("Fleet mode remote workspaces call remote_workspace_ensure_connected and surface offline banner in Sessions", async () => {
  const ssh = createSshBackend();
  const inner = ssh.base.handlers["openbitfun.invoke"] as (data: unknown) => unknown;
  const ensureCalls: Array<Record<string, unknown>> = [];
  ssh.base.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = asRecord(data);
    const action = String(args.action ?? "");
    const request = asRecord(args.request);
    if (action === "remote_workspace_ensure_connected") {
      ensureCalls.push(request);
      if (request.workspaceId === "ws-remote-offline") {
        return {
          ok: true,
          value: {
            link: {
              connectionId: "conn-offline-9",
              state: "failed",
              reason: "unreachable",
              detail: "Connection refused by 10.0.0.9",
              revision: 2,
            },
            activated: false,
          },
          transport: "dev",
        };
      }
      return {
        ok: true,
        value: {
          link: {
            connectionId: String(request.connectionId || "conn-prod-1"),
            state: "connected",
            revision: 1,
          },
          activated: true,
        },
        transport: "dev",
      };
    }
    return inner(data);
  };

  const nav = {
    revision: 5,
    full: true,
    removedDeviceIds: [],
    totals: { running: 0, waiting: 0, unread: 0 },
    devices: [
      fleetDeviceRow(
        "dev-a",
        "MacBook",
        [
          {
            workspaceId: "ws-local",
            name: "OpenBitFun",
            rootPath: "/Users/me/OpenBitFun",
            kind: "local",
            isHostCurrent: true,
            sessions: [fleetSessionRow("dev-a", "ws-local", "s-local", "Local thread")],
          },
          {
            workspaceId: "ws-remote",
            name: "repos",
            rootPath: "/root/repos",
            kind: "remote_ssh",
            sshHost: "190.92.203.184",
            connectionId: "ssh-root@190.92.203.184",
            connectionName: "Prod SSH",
            sessions: [fleetSessionRow("dev-a", "ws-remote", "s-remote", "Remote thread")],
          },
          {
            workspaceId: "ws-remote-offline",
            name: "offline-remote",
            rootPath: "/srv/offline",
            kind: "remote_ssh",
            sshHost: "10.0.0.9",
            connectionId: "conn-offline-9",
            sessions: [fleetSessionRow("dev-a", "ws-remote-offline", "s-offline", "Offline remote thread")],
          },
        ],
        { isClientDevice: true },
      ),
    ],
  };

  const host = fleetObpHost(ssh.base, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: nav,
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await app.waitFor("id:sidebar-session-s-remote");

  // Selecting a Fleet remote workspace activates it via remote_workspace_ensure_connected.
  await app.press("id:sidebar-session-s-remote");
  await app.waitUntil(() => ensureCalls.some(call => call.workspaceId === "ws-remote"));
  expect(ensureCalls.find(call => call.workspaceId === "ws-remote")).toMatchObject({
    workspaceId: "ws-remote",
    connectionId: "ssh-root@190.92.203.184",
    remotePath: "/root/repos",
    activate: true,
  });

  // Selecting an unreachable Fleet remote workspace surfaces the offline banner in SessionsScene.
  await app.press("id:sidebar-session-s-offline");
  await app.waitUntil(() => ensureCalls.some(call => call.workspaceId === "ws-remote-offline"));
  expect(ensureCalls.find(call => call.workspaceId === "ws-remote-offline")).toMatchObject({
    workspaceId: "ws-remote-offline",
    connectionId: "conn-offline-9",
    remotePath: "/srv/offline",
    activate: true,
  });
  await app.waitFor("remote-link-offline");
  await app.waitFor("Connection refused by 10.0.0.9");
});

test("SSH Connection modal promotes Alias field with ~/.ssh/config default, custom override, IP fallback, and friendly handshake disconnect errors", async () => {
  const ssh = createSshBackend();
  const inner = ssh.base.handlers["openbitfun.invoke"] as (data: unknown) => unknown;
  ssh.base.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = asRecord(data);
    if (String(args.action ?? "") === "ssh_connect") {
      return {
        ok: false,
        error: 'target root@190.92.203.184:58949 SSH handshake failed: HandlerError("Disconnect")',
        transport: "dev",
      };
    }
    return inner(data);
  };

  const app = await open("../App.tsx", {
    ...DESKTOP,
    host: { handlers: ssh.base.handlers },
  });

  await app.waitFor("nav-library");
  await openSshModalViaUi(app);
  await app.waitFor("ssh-saved-conn-prod-1");

  // 1. Handshake Disconnect error is localized into clear copy without leaking Rust HandlerError details.
  // A connected profile offers Reconnect from its ⋯ menu.
  await app.press("ssh-saved-more-conn-prod-1");
  await app.press("ssh-connect-conn-prod-1");
  await app.waitUntil(() =>
    app.texts().some(t => t.includes("190.92.203.184:58949") && t.includes("closed the SSH handshake")),
  );
  expect(app.texts().some(t => t.includes("HandlerError"))).toBe(false);

  // 2. Alias input is visible directly in New Connection without expanding Advanced Settings.
  await app.press("ssh-new-connection-btn");
  await app.waitFor("ssh-form-name");
  await app.press("ssh-config-import");
  await app.waitFor("ssh-config-host-bastion-dev");

  // Importing from ~/.ssh/config sets the default alias to the config Host name and lets the user override it.
  await app.press("ssh-config-host-bastion-dev");
  expect(app.value("ssh-form-name")).toBe("bastion-dev");
  await app.clear("ssh-form-name");
  await app.type("ssh-form-name", "Dev Bastion");
  await app.press("ssh-save-btn");
  await app.waitUntil(() => ssh.callsFor("ssh_save_connection").length === 1);
  expect(asRecord(ssh.callsFor("ssh_save_connection")[0]?.payload.config).name).toBe("Dev Bastion");

  // 3. Manual IP entry without custom alias defaults config.name to the IP (not user@ip).
  await app.press("ssh-new-connection-btn");
  await app.waitFor("ssh-form-name");
  expect(app.value("ssh-form-name")).toBe("");
  await app.type("ssh-form-host", "192.168.1.50");
  await app.type("ssh-form-username", "root");
  await app.type("ssh-form-password", "secret-pass");
  await app.press("ssh-save-btn");
  await app.waitUntil(() => ssh.callsFor("ssh_save_connection").length === 2);
  expect(asRecord(ssh.callsFor("ssh_save_connection")[1]?.payload.config).name).toBe("192.168.1.50");
});

test("Fleet mode displays remote workspace aliases instead of raw IPs and removes closed workspaces on refresh", async () => {
  const ssh = createSshBackend();
  const inner = ssh.base.handlers["openbitfun.invoke"] as (data: unknown) => unknown;

  const nav = {
    revision: 10,
    full: true,
    removedDeviceIds: [],
    totals: { running: 0, waiting: 0, unread: 0 },
    devices: [
      fleetDeviceRow(
        "dev-a",
        "MacBook",
        [
          {
            workspaceId: "ws-local",
            name: "OpenBitFun",
            rootPath: "/Users/me/OpenBitFun",
            kind: "local",
            isHostCurrent: true,
            sessions: [fleetSessionRow("dev-a", "ws-local", "s-local", "Local thread")],
          },
          {
            workspaceId: "ws-remote",
            name: "repos",
            rootPath: "/root/repos",
            kind: "remote_ssh",
            sshHost: "190.92.203.184",
            connectionId: "ssh-root@190.92.203.184",
            connectionName: "Prod GPU",
            sessions: [fleetSessionRow("dev-a", "ws-remote", "s-remote", "Remote thread")],
          },
        ],
        { isClientDevice: true },
      ),
    ],
  };

  ssh.base.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = asRecord(data);
    const action = String(args.action ?? "");
    const request = asRecord(args.request);
    if (action === "remote_workspace_ensure_connected" && request.workspaceId === "ws-remote") {
      return {
        ok: true,
        value: {
          link: {
            connectionId: "ssh-root@190.92.203.184",
            state: "failed",
            reason: "unreachable",
            detail: "Connection refused by host",
            revision: 3,
          },
          activated: false,
        },
        transport: "dev",
      };
    }
    if (action === "close_workspace") {
      const closedId = String(request.workspaceId ?? "");
      nav.revision += 1;
      const dev = nav.devices[0] as { workspaces: Array<{ workspaceId: string }> };
      dev.workspaces = dev.workspaces.filter(ws => ws.workspaceId !== closedId);
      // fleetObpHost consumes the reply synchronously.
      return { ok: true, value: null, transport: "dev" };
    }
    return inner(data);
  };

  const host = fleetObpHost(ssh.base, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: nav,
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await app.waitFor("id:sidebar-workspace-row-ws-remote");

  // Sidebar displays the connection alias ("Prod GPU") rather than raw IP ("190.92.203.184").
  expect(app.texts().some(t => t.includes("Prod GPU"))).toBe(true);
  expect(app.texts().some(t => t.includes("190.92.203.184"))).toBe(false);

  // Offline status banner and conversation header also display the alias rather than the raw IP.
  await app.press("id:sidebar-session-s-remote");
  await app.waitFor("remote-link-offline");
  await app.waitFor("Prod GPU is offline");
  expect(app.texts().some(t => t.includes("190.92.203.184"))).toBe(false);

  // Closing the remote workspace from its workspace menu calls close_workspace and refreshes Fleet navigator so it disappears from the sidebar immediately.
  await showDevices(app);
  await app.waitFor("id:sidebar-workspace-row-ws-remote");
  await app.hover("id:sidebar-workspace-row-ws-remote");
  await app.press("sidebar-workspace-actions-ws-remote");
  await app.waitFor("Close workspace");
  await app.press("Close workspace");
  await app.waitUntil(() => !app.shows("id:sidebar-workspace-row-ws-remote"));
  expect(host.fleetCalls.filter(call => call.command === "close_workspace")).toEqual([
    { target: "dev-a", command: "close_workspace", args: { request: { workspaceId: "ws-remote" } } },
  ]);
  expect(host.fleetCalls.some(call => call.command === "remote_close_workspace")).toBe(false);
});

test("Local workspaces carrying sshHost='localhost' from WorkspaceInfoDto are never treated as remote or offline", async () => {
  const opened = [
    {
      id: "local_abc",
      name: "sample-local",
      rootPath: "/Users/dev/sample-local",
      workspaceKind: "normal",
      sshHost: "localhost",
    },
  ] as unknown as BackendOptions["openedWorkspaces"];
  const ssh = createSshBackend({ openedWorkspaces: opened });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: ssh.base.handlers } });

  await app.waitFor("nav-library");
  await openToolScene(app, "files");
  await app.waitFor("Explorer");
  expect(ssh.callsFor("remote_workspace_ensure_connected")).toHaveLength(0);
  expect(app.shows("remote-link-offline")).toBe(false);
});

test("Workspace environments use the selected device's live Docker and WSL inventories, even with legacy profiles", async () => {
  const ssh = createSshBackend({ wslDistributions: ["Debian"] });
  const invoke = ssh.base.handlers["openbitfun.invoke"] as (data: unknown) => Promise<unknown>;
  const base = { host: "localhost", port: 22, username: "docker", authType: { type: "PrivateKey", keyPath: "" } };
  ssh.base.handlers["openbitfun.invoke"] = async data => {
    if (asRecord(data).action === "ssh_list_saved_connections") {
      return { ok: true, transport: "dev", value: [
        { ...base, id: "foreign", name: "Other PC", container: { name: "foreign", local: true } },
        { ...base, id: "here", name: "My API", container: { name: "api-dev", local: true } },
        { ...base, id: "old-wsl", name: "Other distro", wsl: { distribution: "Ubuntu" } },
        { ...base, id: "debian", name: "My Debian", wsl: { distribution: "Debian" } },
      ] };
    }
    return invoke(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: ssh.base.handlers } });
  await openNewWorkspaceViaUi(app);
  await app.press("new-workspace-env-mode");
  await app.press("new-ws-env-container");
  await app.press("new-workspace-env-select");
  await app.waitFor("new-ws-env-opt-here");
  expect(app.shows("new-ws-env-opt-foreign")).toBe(false);
  expect(app.shows("new-ws-env-opt-docker-local-api-dev")).toBe(false);
  await app.press("new-ws-env-opt-here");
  await app.press("new-workspace-env-mode");
  await app.press("new-ws-env-wsl");
  await app.press("new-workspace-env-select");
  await app.waitFor("new-ws-env-opt-debian");
  expect(app.shows("new-ws-env-opt-old-wsl")).toBe(false);
});

test("Workspace environments do not offer a cached Docker profile when the target has no Docker CLI", async () => {
  const ssh = createSshBackend();
  const invoke = ssh.base.handlers["openbitfun.invoke"] as (data: unknown) => Promise<unknown>;
  ssh.base.handlers["openbitfun.invoke"] = async data => {
    if (asRecord(data).action === "ssh_list_docker_containers") {
      return { ok: false, error: "Failed to start local Docker executable 'docker'", transport: "dev" };
    }
    if (asRecord(data).action === "ssh_list_saved_connections") {
      return { ok: true, transport: "dev", value: [{
        id: "stale", name: "Stale", host: "localhost", port: 22, username: "docker",
        authType: { type: "PrivateKey", keyPath: "" }, container: { name: "stale", local: true },
      }] };
    }
    return invoke(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: ssh.base.handlers } });
  await openNewWorkspaceViaUi(app);
  await app.press("new-workspace-env-mode");
  await app.press("new-ws-env-container");
  await app.waitFor("text:Could not start docker. Check that Docker is installed and the CLI path is correct.");
  await app.press("new-workspace-env-select");
  await app.waitFor("new-workspace-new-connection");
  expect(app.shows("new-ws-env-opt-stale")).toBe(false);
  expect(ssh.callsFor("ssh_connect")).toHaveLength(0);
});

test("Saved local environments remain editable but unavailable targets cannot connect on this device", async () => {
  const ssh = createSshBackend({ wslSupported: false });
  const invoke = ssh.base.handlers["openbitfun.invoke"] as (data: unknown) => Promise<unknown>;
  const base = { host: "localhost", port: 22, username: "docker", authType: { type: "PrivateKey", keyPath: "" } };
  ssh.base.handlers["openbitfun.invoke"] = async data => {
    if (asRecord(data).action === "ssh_list_saved_connections") {
      return { ok: true, transport: "dev", value: [
        { ...base, id: "missing", name: "Unavailable Docker", container: { name: "missing", local: true } },
        { ...base, id: "distro", name: "Unavailable WSL", wsl: { distribution: "Ubuntu" } },
      ] };
    }
    return invoke(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: ssh.base.handlers } });
  await openSshModalViaUi(app);
  for (const [tab, id] of [["Local Docker", "missing"], ["WSL", "distro"]]) {
    await app.press(tab);
    await app.waitFor(`ssh-connect-${id}`);
    await app.waitFor(`ssh-saved-${id} >> text:Unavailable`);
    expect(app.enabled(`ssh-connect-${id}`)).toBe(false);
    expect(ssh.callsFor("ssh_connect")).toHaveLength(0);
    expect(app.shows(`ssh-saved-more-${id}`)).toBe(true);
  }
});

test("Refreshing a Docker picker invalidates the prior selection and disables stopped containers", async () => {
  const ssh = createSshBackend();
  const invoke = ssh.base.handlers["openbitfun.invoke"] as (data: unknown) => Promise<unknown>;
  let running = true;
  ssh.base.handlers["openbitfun.invoke"] = async data => {
    if (asRecord(data).action === "ssh_list_docker_containers" && !running) {
      return { ok: true, transport: "dev", value: [
        { name: "api-dev", id: "c1234567890", image: "node:22-alpine", state: "exited" },
      ] };
    }
    return invoke(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: ssh.base.handlers } });
  await openNewWorkspaceViaUi(app);
  await app.press("new-workspace-env-mode");
  await app.press("new-ws-env-container");
  await app.press("new-workspace-env-select");
  await app.press("new-ws-env-opt-docker-local-api-dev");
  expect(app.enabled("new-workspace-browse-remote")).toBe(true);
  running = false;
  await app.press("new-workspace-discover-containers");
  expect(app.enabled("new-workspace-browse-remote")).toBe(false);
  await app.press("new-workspace-env-select");
  await app.waitFor("new-ws-env-opt-docker-local-api-dev");
  expect(app.enabled("new-ws-env-opt-docker-local-api-dev")).toBe(false);
});

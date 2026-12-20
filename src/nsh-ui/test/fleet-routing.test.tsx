// Fleet routing from the UI side: on a fleet entry every product command is
// addressed to a device (`fleet_call {target, command, args}`), the target
// coming from the caller, the owner of the id the command acts on, or the
// device context; the entry's own fleet verbs and controller-local commands
// stay plain; and an older backend (no `fleet` in its hello) keeps plain calls.

import { expect, open, test } from "nsh/test";
// `state.ts` and `sessionStatusStore.ts` import each other; the app loads the
// status store first, and so does this test.
import "../src/sessionStatusStore";
import type { BackendConnection, BackendEvent } from "../src/backendConnection";
import {
  entryDeviceId,
  fleetActive,
  installBackendConnection,
  invokeCommand,
  invokeLocalOwnerCommand,
  invokeRawCommand,
  listenEvent,
  type EventMeta,
} from "../src/bridge";
import { openFileExternally } from "../src/fileOpenAction";
import { pasteWorkspaceFiles } from "../src/api";
import { fleetNavigator, refreshFleetNavigator, resetFleetStore } from "../src/fleetStore";
import { loadModels as loadSettingsModels, modelDraft, openModelEditor, saveProviderModels, closeModelForm } from "../src/modelSettingsStore";
import { loadCompanionSettings, setCompanionEnabled } from "../src/companionStore";
import { keybindingOverrides, loadKeybindings, setShortcut } from "../src/shortcutsStore";
import type { FleetHelloAnswer, FleetNavigator } from "../src/fleetTypes";
import { fleetOwnerKeyOf, fleetRouteFor, isFleetPlainCommand } from "../src/peerRouting";
import { activeSessionKey, activeWorkspaceKey, deviceContext, selectSession, sessionKey } from "../src/state";
import { showAllSessions, createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };

const NAVIGATOR: FleetNavigator = {
  revision: 4,
  full: true,
  // The same workspace id on two devices stays two rows.
  devices: [
    fleetDeviceRow("dev-a", "Studio", [
      { workspaceId: "ws-1", name: "OpenBitFun", rootPath: "/repo", sessions: [fleetSessionRow("dev-a", "ws-1", "s-a1", "Plan the release")] },
    ]),
    fleetDeviceRow("dev-b", "builder", [
      { workspaceId: "ws-1", name: "OpenBitFun", rootPath: "/home/b/repo", sessions: [fleetSessionRow("dev-b", "ws-1", "s-b1", "Build on Linux")] },
    ]),
  ] as unknown as FleetNavigator["devices"],
  removedDeviceIds: [],
  totals: { running: 0, waiting: 0, unread: 0 },
};

interface FakeConnection extends BackendConnection {
  calls: Array<{ command: string; args: Record<string, unknown> | undefined }>;
  push(batch: BackendEvent[]): void;
}

/** A connected backend whose hello answered `fleet` (or, with `null`, did not). */
function fakeConnection(fleet: FleetHelloAnswer | null, navigator: FleetNavigator = NAVIGATOR): FakeConnection {
  const calls: FakeConnection["calls"] = [];
  const subscribers = new Set<(events: readonly BackendEvent[]) => void>();
  return {
    kind: "websocket",
    calls,
    async invoke(command, args) {
      calls.push({ command, args });
      if (command === "fleet_navigator") return navigator;
      if (command === "fleet_prompts") return { revision: 1, prompts: [] };
      return { ran: command };
    },
    subscribe(onEvents) {
      subscribers.add(onEvents);
      return () => subscribers.delete(onEvents);
    },
    ready: async () => ({ version: "9.9.9", platform: "linux", dataDir: null, ...(fleet ? { fleet } : {}) }),
    state: () => "connected",
    error: () => "",
    lastSeq: () => null,
    fleet: () => fleet,
    push(batch) {
      for (const subscriber of [...subscribers]) subscriber(batch);
    },
  };
}

const ENTRY: FleetHelloAnswer = { protocol: 1, cursorState: {}, deviceId: "dev-a" };

/** The last call that ran `command`, plain or wrapped in `fleet_call` (background reads interleave). */
function lastCall(connection: FakeConnection, command: string) {
  const matches = connection.calls.filter(
    call =>
      call.command === command ||
      (call.command === "fleet_call" &&
        (call.args as { request?: { command?: string } } | undefined)?.request?.command === command),
  );
  return matches[matches.length - 1]!;
}

const settle = () => new Promise(resolve => setTimeout(resolve, 30));

test("clipboard paths only reach the captured native controller while the destination addresses its peer", async () => {
  const native = { ...fakeConnection(ENTRY), kind: "native" as const };
  installBackendConnection(native);
  await pasteWorkspaceFiles(native, "ws-1", ["/controller/notes"], "/home/b/repo", {
    transfer: true, targetDeviceId: "dev-b",
  });
  expect(native.calls.find(call => call.command === "paste_controller_files")?.args).toEqual({
    request: { workspaceId: "ws-1", sourcePaths: ["/controller/notes"], targetDirectory: "/home/b/repo", targetDeviceId: "dev-b" },
  });
  expect(native.calls.some(call => call.command === "fleet_call")).toBe(false);
  const replacement = fakeConnection(ENTRY);
  installBackendConnection(replacement);
  let refused = false;
  try {
    await pasteWorkspaceFiles(native, "ws-1", ["/controller/notes"], "/repo", { transfer: false });
  } catch { refused = true; }
  expect(refused).toBe(true);
  expect(replacement.calls.some(call => JSON.stringify(call).includes("/controller/notes"))).toBe(false);
});

test("routing table: owner ids are read at the registry path; fleet verbs and controller-local commands stay plain", () => {
  expect(isFleetPlainCommand("fleet_navigator")).toBe(true);
  expect(isFleetPlainCommand("fleet_call")).toBe(true);
  expect(isFleetPlainCommand("account_status")).toBe(true);
  expect(isFleetPlainCommand("open_file_in_external_app")).toBe(true);
  expect(isFleetPlainCommand("reveal_session_storage_directory")).toBe(true);
  expect(isFleetPlainCommand("mesh_status")).toBe(true);
  expect(isFleetPlainCommand("paste_controller_files")).toBe(true);
  expect(fleetRouteFor("open_file_in_external_app", { request: { workspaceId: "ws-b", path: "/repo/a.xlsx" } }, {
    ownerOf: () => "dev-b",
    deviceContext: () => "dev-a",
  })).toBe(null);
  expect(fleetOwnerKeyOf("workspace_paste_target", { request: { workspaceId: "ws-b" } })).toEqual({
    entity: "workspace", id: "ws-b",
  });
  expect(isFleetPlainCommand("get_session_transcript_view")).toBe(false);
  expect(fleetOwnerKeyOf("get_session_transcript_view", { request: { session_id: "s-1" } })).toEqual({
    entity: "session",
    id: "s-1",
  });
  // Alias spelling (`camelCase` <-> `snake_case`) matches Rust's `owner_key_value`.
  expect(fleetOwnerKeyOf("get_session_transcript_view", { request: { sessionId: "s-alias" } })).toEqual({
    entity: "session",
    id: "s-alias",
  });
  expect(fleetOwnerKeyOf("get_session_transcript_view", { request: {} })).toBe(null);
  const context = { ownerOf: (_entity: string, id: string) => (id === "s-b1" ? "dev-b" : null), deviceContext: () => "dev-a" };
  // The owner of the session wins over the device context; an explicit target wins over both.
  expect(fleetRouteFor("get_session_transcript_view", { request: { session_id: "s-b1" } }, context)?.args).toEqual({
    request: { target: "dev-b", command: "get_session_transcript_view", args: { request: { session_id: "s-b1" } } },
  });
  expect(
    fleetRouteFor("get_session_transcript_view", { request: { session_id: "s-b1" } }, { ...context, target: "dev-c" })?.args,
  ).toMatchObject({ request: { target: "dev-c" } });
  expect(fleetRouteFor("get_config", { request: { path: "x" } }, context)?.args).toMatchObject({ request: { target: "dev-a" } });
  // No target known: the entry resolves or refuses (`fleet_target_required`).
  expect(fleetRouteFor("get_config", undefined, { ownerOf: () => null, deviceContext: () => null })?.args).toEqual({
    request: { command: "get_config", args: {} },
  });
  expect(fleetRouteFor("account_status", undefined, context)).toBe(null);
});

test("on a fleet entry the target comes from the device context, the owner, or the caller", async () => {
  const connection = fakeConnection(ENTRY);
  installBackendConnection(connection);
  await connection.ready();
  expect(fleetActive()).toBe(true);
  resetFleetStore();
  await refreshFleetNavigator({ full: true });
  expect(fleetNavigator()?.devices.map(device => device.deviceId)).toEqual(["dev-a", "dev-b"]);
  // The state module selected the entry's workspace on its own; let that finish.
  await settle();

  // Nothing selected: the entry itself is the context.
  activeWorkspaceKey.set(null);
  expect(deviceContext()).toBe("dev-a");
  await invokeCommand("get_config", { path: "ai.models" });
  expect(lastCall(connection, "get_config")).toEqual({
    command: "fleet_call",
    args: { request: { target: "dev-a", command: "get_config", args: { request: { path: "ai.models" } } } },
  });

  // Selecting a workspace on another device moves the context there.
  activeWorkspaceKey.set({ deviceId: "dev-b", workspaceId: "ws-1" });
  expect(deviceContext()).toBe("dev-b");
  await invokeCommand("get_config", { path: "ai.models" });
  expect(lastCall(connection, "get_config").args).toMatchObject({ request: { target: "dev-b", command: "get_config" } });
  // `ws-1` exists on both devices: the context's own row wins, never a guess.
  await invokeCommand("list_persisted_sessions_page", { workspace_id: "ws-1", limit: 50 });
  expect(lastCall(connection, "list_persisted_sessions_page").args).toMatchObject({
    request: { target: "dev-b", command: "list_persisted_sessions_page" },
  });
  // A session id names its owner, whatever the context is.
  await invokeCommand("get_session_transcript_view", { session_id: "s-a1", workspace_id: "ws-1" });
  expect(lastCall(connection, "get_session_transcript_view").args).toMatchObject({
    request: { target: "dev-a", command: "get_session_transcript_view", args: { request: { session_id: "s-a1" } } },
  });
  // An explicit target (a prompt answered on its origin) wins.
  await invokeRawCommand("submit_user_answers", { toolId: "t1", answers: { "0": "Yes" }, sessionId: "s-b1" }, { target: "dev-a" });
  expect(lastCall(connection, "submit_user_answers")).toEqual({
    command: "fleet_call",
    args: {
      request: {
        target: "dev-a",
        command: "submit_user_answers",
        args: { toolId: "t1", answers: { "0": "Yes" }, sessionId: "s-b1" },
      },
    },
  });
  // Per-device keys keep the two `ws-1` sessions apart.
  expect(sessionKey("s-b1", "dev-b")).toBe("dev-b/s-b1");
  activeWorkspaceKey.set(null);
});

test("adding a provider model targets its device and a stale draft cannot write to another device", async () => {
  const connection = fakeConnection(ENTRY);
  const invoke = connection.invoke.bind(connection);
  const view = {
    models: [{ id: "source", name: "Work", provider: "openai", model_name: "alpha", base_url: "https://example.test/v1", api_key: "fixture-only" }],
    providers: [{ sourceId: "source", name: "Work", modelIds: ["source"], enabledCount: 1 }],
  };
  connection.invoke = async (command, args) => {
    const reply = await invoke(command, args);
    const routed = (args?.request as { command?: string })?.command;
    if (routed === "get_ai_model_settings" || routed === "update_ai_model_provider") return view;
    return reply;
  };
  installBackendConnection(connection);
  await refreshFleetNavigator({ full: true });
  await settle();
  activeWorkspaceKey.set({ deviceId: "dev-b", workspaceId: "ws-1" });
  await loadSettingsModels();
  openModelEditor("source", "addModels", "Work");
  const draft = modelDraft();
  expect(await saveProviderModels(draft, [{ modelName: "beta" }])).toBe(true);
  expect(lastCall(connection, "update_ai_model_provider").args).toEqual({
    request: { target: "dev-b", command: "update_ai_model_provider", args: { request: {
      kind: "addModels", sourceId: "source", models: [{ modelName: "beta" }],
    } } },
  });
  activeWorkspaceKey.set({ deviceId: "dev-a", workspaceId: "ws-1" });
  expect(await saveProviderModels(draft, [{ modelName: "gamma" }])).toBe(false);
  expect(lastCall(connection, "update_ai_model_provider").args).toMatchObject({ request: { target: "dev-b" } });
  closeModelForm();
  activeWorkspaceKey.set(null);
});

test("opening a session in another workspace (a dispatch job's worktree) selects that workspace and reads its transcript there", async () => {
  const navigator: FleetNavigator = {
    ...NAVIGATOR,
    devices: [
      fleetDeviceRow("dev-a", "Studio", [
        { workspaceId: "ws-1", name: "repo", rootPath: "/repo", sessions: [fleetSessionRow("dev-a", "ws-1", "s-a1", "Plan the release")] },
        {
          workspaceId: "ws-job",
          name: "repo-54957b04",
          rootPath: "/worktrees/repo-54957b04",
          sessions: [fleetSessionRow("dev-a", "ws-job", "s-job", "Add NOTE.md")],
        },
      ]),
      fleetDeviceRow("dev-b", "builder", [
        { workspaceId: "ws-1", name: "repo", rootPath: "/home/b/repo", sessions: [fleetSessionRow("dev-b", "ws-1", "s-b1", "Build")] },
      ]),
    ] as unknown as FleetNavigator["devices"],
  };
  const connection = fakeConnection(ENTRY, navigator);
  installBackendConnection(connection);
  await connection.ready();
  resetFleetStore();
  await refreshFleetNavigator({ full: true });
  await settle();
  activeWorkspaceKey.set({ deviceId: "dev-b", workspaceId: "ws-1" });

  // A job card names only the session and its device.
  selectSession("s-job", "dev-a");
  expect(activeWorkspaceKey()).toEqual({ deviceId: "dev-a", workspaceId: "ws-job" });
  expect(activeSessionKey()).toBe("dev-a/s-job");
  await settle();
  expect(lastCall(connection, "get_session_transcript_view").args).toMatchObject({
    request: { target: "dev-a", args: { request: { session_id: "s-job", workspace_id: "ws-job" } } },
  });

  // A caller that knows the workspace (an All sessions row) names it.
  selectSession("s-a1", "dev-a", "ws-1");
  expect(activeWorkspaceKey()).toEqual({ deviceId: "dev-a", workspaceId: "ws-1" });
  await settle();
  expect(lastCall(connection, "get_session_transcript_view").args).toMatchObject({
    request: { args: { request: { session_id: "s-a1", workspace_id: "ws-1" } } },
  });
  activeWorkspaceKey.set(null);
});

test("controller-local commands and the entry's own fleet verbs go out plain", async () => {
  const connection = fakeConnection(ENTRY);
  installBackendConnection(connection);
  await connection.ready();
  await invokeCommand("account_status");
  expect(lastCall(connection, "account_status")).toEqual({ command: "account_status", args: undefined });
  await invokeCommand("fleet_navigator", { sinceRevision: 3 });
  expect(lastCall(connection, "fleet_navigator")).toEqual({ command: "fleet_navigator", args: { request: { sinceRevision: 3 } } });
  await invokeCommand("mesh_list_devices");
  expect(lastCall(connection, "mesh_list_devices").command).toBe("mesh_list_devices");
  // A file-manager action needs the owner's connection even on a local-only
  // fleet. Wrapping it as fleet_call downgrades it to account-device scope.
  for (const request of [
    { workspace_id: "ws-1" },
    { workspace_id: "ws-1", session_id: "s-a1" },
  ]) {
    await invokeCommand("reveal_session_storage_directory", request);
    expect(lastCall(connection, "reveal_session_storage_directory")).toEqual({
      command: "reveal_session_storage_directory",
      args: { request },
    });
  }
  const wrapped = connection.calls
    .filter(call => call.command === "fleet_call")
    .map(call => (call.args as { request: { command: string } }).request.command);
  expect(wrapped.filter(isFleetPlainCommand)).toEqual([]);
});

test("the first catalogue page cannot reopen a deleted session or drop a concurrently created one", async () => {
  const { loadSessions, removeSessionFromEvent, sessionTotal, sessions, upsertSessionFromEvent } = await import("../src/state");
  const connection = fakeConnection(null);
  const kept = { sessionId: "kept", sessionName: "Existing" };
  const created = { sessionId: "created", sessionName: "New" };
  const removed = { sessionId: "removed", sessionName: "Deleted" };
  let finish!: (value: unknown) => void;
  let reads = 0;
  connection.invoke = async command => {
    if (command !== "list_persisted_sessions_page") return null;
    if (++reads === 1) return new Promise(resolve => { finish = resolve; });
    return { sessions: [created, kept], totalTopLevelCount: 2 };
  };
  installBackendConnection(connection);
  await connection.ready();
  activeWorkspaceKey.set({ workspaceId: "ws", deviceId: "" });
  const loading = loadSessions({ autoSelect: false });
  await settle();
  removeSessionFromEvent(removed.sessionId, "");
  upsertSessionFromEvent(created);
  finish({ sessions: [removed, kept], totalTopLevelCount: 2 });
  await loading;
  expect(sessions().map(row => row.sessionId)).toEqual(["created", "kept"]);
  expect(sessionTotal()).toBe(2);
  expect(reads).toBe(2);
});

test("a delayed agent binding belongs to the original device after switching to a same-id session", async () => {
  const { chooseAgentMode } = await import("../src/agentModeStore");
  const { chosenAgentType, sessions, sessionAgentTypes } = await import("../src/state");
  const connection = fakeConnection(ENTRY);
  const invoke = connection.invoke.bind(connection);
  let accept!: () => void;
  let started!: () => void;
  const request = new Promise<void>(resolve => { started = resolve; });
  connection.invoke = (command, args) => {
    if ((args?.request as {command?: string})?.command === "update_session_mode") {
      started();
      return new Promise(resolve => { accept = () => resolve({}); });
    }
    return invoke(command, args);
  };
  installBackendConnection(connection);
  await connection.ready();
  await refreshFleetNavigator({full:true});
  await settle();
  function openCopy(deviceId: string) {
    selectSession("paired", deviceId, "ws-1", { freshlyCreated: true });
    sessions.set([{ sessionId: "paired", deviceId, sessionName: "Empty", workspaceId: "ws-1", messageCount: 0, agentType: "Standard" }]);
  }
  openCopy("dev-b");
  const change = chooseAgentMode("Plan");
  await request;
  openCopy("dev-a");
  chosenAgentType.set("Standard");
  accept();
  await change;
  expect(sessionAgentTypes()["dev-b/paired"]).toBe("Plan");
  expect(sessions()[0]?.agentType).toBe("Standard");
  expect(chosenAgentType()).toBe("Standard");
});

test("owner-scoped session actions and terminal history keep the target when ids repeat", async () => {
  const { startFleetStore } = await import("../src/fleetStore");
  const { archiveSessionRow, deleteSessionRow, renameSession, loadTurns, forkActiveSession, copyActiveSession, sessions } = await import("../src/state");
  const { resyncTerminal, terminalTabs } = await import("../src/terminalStore");
  const connection = fakeConnection(ENTRY);
  installBackendConnection(connection);
  await connection.ready();
  startFleetStore();
  await refreshFleetNavigator({ full: true });
  await settle();
  // The index lists this id on A. B's older row was loaded from its paged catalogue.
  selectSession("s-a1", "dev-b", "ws-1", { freshlyCreated: true });
  sessions.set([{ sessionId: "s-a1", sessionName: "Paged B copy", workspaceId: "ws-1", deviceId: "dev-b" }]);
  await loadTurns("s-a1");
  await renameSession("s-a1", "Renamed");
  await archiveSessionRow("s-a1", false);
  await forkActiveSession("turn-1");
  await copyActiveSession();
  await deleteSessionRow("s-a1");
  for (const command of ["delete_persisted_session", "get_session_transcript_view", "save_session_metadata", "unarchive_session", "fork_session", "copy_session"]) {
    expect(lastCall(connection, command)?.args).toMatchObject({ request: { target: "dev-b", command } });
  }
  // B remains in the foreground while A asks for its missing terminal output.
  terminalTabs.set(["dev-a", "dev-b"].map(deviceId => ({ id: "pty", deviceId, title: "shell", status: "running", buffer: "", named: false })));
  await resyncTerminal("pty", "dev-a");
  expect(lastCall(connection, "terminal_get_history")?.args).toMatchObject({ request: { target: "dev-a" } });
});

test("a peer deletion clears its split pane and preserves the same session id on the primary device", async () => {
  const { subscribeAgentEvents } = await import("../src/agentEvents");
  const { selectSecondarySession } = await import("../src/splitSessionStore");
  const { secondarySessionKey, sessions } = await import("../src/state");
  const { workbenchTabs } = await import("../src/workbenchTabStore");
  const connection = fakeConnection(ENTRY);
  installBackendConnection(connection);
  await connection.ready();
  await refreshFleetNavigator();
  subscribeAgentEvents();
  selectSession("twinned", "dev-a", "ws-1", { freshlyCreated: true });
  selectSecondarySession("twinned", "dev-b", "ws-1", { freshlyCreated: true });
  sessions.set([{ sessionId: "twinned", sessionName: "Primary copy" }]);
  workbenchTabs.set(["dev-a", "dev-b"].map(deviceId => ({
    id: `workbench-session-${deviceId}/twinned`, scene: "sessions", deviceId, sessionId: "twinned", title: deviceId,
  })));
  expect(secondarySessionKey()).toBe("dev-b/twinned");
  connection.push([{ event: "agentic://session-deleted", payload: { sessionId: "twinned" }, origin: "dev-b", seq: 1 }]);
  await settle();
  expect(secondarySessionKey()).toBe(null);
  expect(activeSessionKey()).toBe("dev-a/twinned");
  expect(workbenchTabs().map(tab => tab.id)).toEqual(["workbench-session-dev-a/twinned"]);
  expect(sessions().some(row => row.sessionId === "twinned")).toBe(true);
});

test("Browse files switches a pinned split explorer to the sidebar workspace's device", async () => {
  const { selectSecondarySession, closeSplitPane } = await import("../src/splitSessionStore");
  const { activeScene, auxPaneOpen, auxFileRequest, openInAuxPane } = await import("../src/state");
  const { toolDeviceId, toolWorkspaceRoot } = await import("../src/auxScope");
  const { workspaceMenuItems } = await import("../src/ui/workspaceActions");
  installBackendConnection(fakeConnection(ENTRY));
  await refreshFleetNavigator({ full: true });
  await settle();
  activeScene.set("sessions");
  selectSession("s-a1", "dev-a", "ws-1", { freshlyCreated: true });
  selectSecondarySession("s-b1", "dev-b", "ws-1", { freshlyCreated: true });
  openInAuxPane("files", "/home/b/repo/private.txt", 1);
  expect(toolDeviceId()).toBe("dev-b");
  const items = workspaceMenuItems({ deviceId: "dev-a", workspaceId: "ws-1", name: "OpenBitFun", rootPath: "/repo" });
  items.find(item => item.id === "workspace-browse-files-ws-1")!.onSelect!();
  expect(toolDeviceId()).toBe("dev-a");
  expect(toolWorkspaceRoot()).toBe("/repo");
  expect(auxFileRequest()).toBe(null);
  closeSplitPane();
  auxPaneOpen.set(false);
});

test("closing a peer SSH workspace selects the next peer workspace and preserves the entry's same-id split", async () => {
  const { selectSecondarySession, closeSplitPane } = await import("../src/splitSessionStore");
  const { secondarySessionKey } = await import("../src/state");
  const { closeWorkspaceRecord } = await import("../src/sshRemoteStore");
  const peer = NAVIGATOR.devices[1]!;
  const remote = { ...peer.workspaces[0]!, kind: "remote_ssh" as const, connectionId: "docker-example" };
  const next = { ...peer.workspaces[0]!, workspaceId: "next", sessions: [] };
  const navigator = { ...NAVIGATOR, devices: [NAVIGATOR.devices[0]!, { ...peer, workspaces: [remote, next] }] };
  const connection = fakeConnection(ENTRY, navigator);
  installBackendConnection(connection);
  await refreshFleetNavigator({ full: true });
  await settle();
  selectSession("s-b1", "dev-b", "ws-1", { freshlyCreated: true });
  selectSecondarySession("s-a1", "dev-a", "ws-1", { freshlyCreated: true });
  navigator.devices = [NAVIGATOR.devices[0]!, { ...peer, workspaces: [next] }];
  navigator.revision++;
  await closeWorkspaceRecord("ws-1");
  expect(lastCall(connection, "close_workspace").args).toMatchObject({ request: { target: "dev-b" } });
  expect(lastCall(connection, "remote_close_workspace")).toBe(undefined);
  expect(activeWorkspaceKey()).toEqual({ deviceId: "dev-b", workspaceId: "next" });
  expect(secondarySessionKey()).toBe("dev-a/s-a1");
  closeSplitPane();
});

test("a delayed peer rename or close cannot change the entry workspace with the same id", async () => {
  const { closeWorkspace, renameWorkspace, activeWorkspace } = await import("../src/state");
  const connection = fakeConnection(ENTRY);
  installBackendConnection(connection);
  await refreshFleetNavigator({ full: true });
  await settle();
  selectSession("s-b1", "dev-b", "ws-1", { freshlyCreated: true });
  const renaming = renameWorkspace("ws-1", "New peer name");
  selectSession("s-a1", "dev-a", "ws-1", { freshlyCreated: true });
  await renaming;
  expect(lastCall(connection, "update_workspace_info").args).toMatchObject({ request: { target: "dev-b" } });
  expect(activeWorkspace()?.name).toBe("OpenBitFun");

  selectSession("s-b1", "dev-b", "ws-1", { freshlyCreated: true });
  const closing = closeWorkspace("ws-1");
  selectSession("s-a1", "dev-a", "ws-1", { freshlyCreated: true });
  await closing;
  expect(lastCall(connection, "close_workspace").args).toMatchObject({ request: { target: "dev-b" } });
  expect(activeSessionKey()).toBe("dev-a/s-a1");
  expect(activeWorkspace()?.rootPath).toBe("/repo");
});

test("a terminal profile's startup command follows the shell when the device switches during creation", async () => {
  const { openProfile } = await import("../src/terminalStore");
  const connection = fakeConnection(ENTRY);
  const invoke = connection.invoke.bind(connection);
  connection.invoke = async (command, args) => {
    const result = await invoke(command, args);
    if ((args?.request as { command?: string })?.command === "terminal_create") {
      selectSession("s-a1", "dev-a", "ws-1", { freshlyCreated: true });
      return { id: "peer-shell" };
    }
    return result;
  };
  installBackendConnection(connection);
  await refreshFleetNavigator({ full: true });
  await settle();
  selectSession("s-b1", "dev-b", "ws-1", { freshlyCreated: true });
  await openProfile("ws-1", { name: "Profile", shellId: "", shellType: "Bash", startupCommand: "pwd" });
  expect(lastCall(connection, "terminal_create").args).toMatchObject({ request: { target: "dev-b" } });
  expect(activeSessionKey()).toBe("dev-a/s-a1");
  expect(lastCall(connection, "terminal_send_command").args).toMatchObject({
    request: { target: "dev-b", args: { request: { sessionId: "peer-shell", command: "pwd" } } },
  });
});

test("events carry their origin; the entry's untagged events are the entry's", async () => {
  const connection = fakeConnection(ENTRY);
  installBackendConnection(connection);
  await connection.ready();
  const seen: Array<{ payload: unknown; meta: EventMeta }> = [];
  const stop = listenEvent<unknown>("test://fleet-origin", (payload, meta) => seen.push({ payload, meta }));
  connection.push([
    { event: "test://fleet-origin", payload: { n: 1 }, seq: 7, origin: "dev-b", originInstance: "b-1" },
    { event: "test://fleet-origin", payload: { n: 2 }, seq: 9 },
  ]);
  stop();
  expect(seen).toEqual([
    { payload: { n: 1 }, meta: { origin: "dev-b", originInstance: "b-1", seq: 7 } },
    { payload: { n: 2 }, meta: { origin: "dev-a", originInstance: null, seq: 9 } },
  ]);
});

test("an older backend (no fleet in its hello) gets plain calls and single-device keys", async () => {
  const connection = fakeConnection(null);
  installBackendConnection(connection);
  await connection.ready();
  await settle();
  connection.calls.length = 0;
  expect(fleetActive()).toBe(false);
  expect(deviceContext()).toBe("");
  await invokeCommand("get_config", { path: "ai.models" });
  await invokeCommand("get_session_transcript_view", { session_id: "s-a1" });
  await invokeRawCommand("submit_user_answers", { toolId: "t1", answers: {}, sessionId: "s-a1" }, { target: "dev-b" });
  expect(connection.calls.some(call => call.command.startsWith("fleet_"))).toBe(false);
  expect(lastCall(connection, "get_config")).toEqual({ command: "get_config", args: { request: { path: "ai.models" } } });
  expect(lastCall(connection, "get_session_transcript_view").command).toBe("get_session_transcript_view");
  expect(lastCall(connection, "submit_user_answers")).toEqual({
    command: "submit_user_answers",
    args: { toolId: "t1", answers: {}, sessionId: "s-a1" },
  });
  const metas: EventMeta[] = [];
  const stop = listenEvent<unknown>("test://plain-origin", (_payload, meta) => metas.push(meta));
  connection.push([{ event: "test://plain-origin", payload: {}, seq: 3 }]);
  stop();
  expect(metas).toEqual([{ origin: "", originInstance: null, seq: 3 }]);
  expect(sessionKey("s-a1")).toBe("/s-a1");
});

test("the shared UI over a fleet entry addresses every product command and lists the context device's rows", async () => {
  const backend = createBackend();
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: {
      revision: 2,
      full: true,
      devices: [
        fleetDeviceRow("dev-a", "Studio", [
          {
            workspaceId: "workspace-1",
            name: "OpenBitFun",
            rootPath: "/repo",
            isHostCurrent: true,
            sessions: [fleetSessionRow("dev-a", "workspace-1", "session-1", "NSH skeleton")],
          },
        ]),
        fleetDeviceRow("dev-b", "builder", [
          {
            workspaceId: "workspace-1",
            name: "OpenBitFun",
            rootPath: "/home/b/repo",
            sessions: [fleetSessionRow("dev-b", "workspace-1", "session-b", "Build on Linux")],
          },
        ]),
      ],
      removedDeviceIds: [],
      totals: { running: 0, waiting: 0, unread: 0 },
    },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await showAllSessions(app, "NSH skeleton");
  await app.waitUntil(() => host.fleetCalls.length > 0);
  // The hello asked for the fleet layer with a (fresh) vector cursor.
  expect(host.hellos[0]?.fleet).toEqual({ protocol: 1, cursor: {} });
  expect(host.pageHostCalls).toEqual([]);
  // Every call is a fleet verb, a controller-local command, or a fleet_call.
  const plain = host.calls.filter(call => call.command !== "fleet_call").map(call => call.command);
  expect(plain.filter(command => !isFleetPlainCommand(command))).toEqual([]);
  // The context is the entry's own device: every addressed call names it.
  expect([...new Set(host.fleetCalls.map(call => call.target))]).toEqual(["dev-a"]);
  // The entry streams the context device in full (`fleet_subscribe`).
  const follows = host.calls.filter(call => call.command === "fleet_subscribe").map(call => call.args.request);
  expect(follows[follows.length - 1]).toEqual({ follow: { "dev-a": { all: true } } });
  // The other device's same-id workspace does not leak into this device's rows:
  // its session is listed once, as its own device's.
  // (Counted on the All sessions page; the sidebar's device tree lists it under its device too.)
  const texts = app.texts();
  const page = texts.slice(texts.lastIndexOf("By device") + 1);
  expect(page.filter(text => text === "Build on Linux").length).toBeLessThanOrEqual(1);
});

test("with Super Agent on, the entry streams the account's cloud node too, so its turns and job cards reach this client", async () => {
  const backend = createBackend();
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: {
      revision: 2,
      full: true,
      devices: [
        fleetDeviceRow("cloud-1", "OpenBitFun", [], { hostKind: "cloud", hostCapabilities: ["fleet_v1", "superagent_v1"] }),
        fleetDeviceRow("dev-a", "Studio", [
          {
            workspaceId: "workspace-1",
            name: "OpenBitFun",
            rootPath: "/repo",
            isHostCurrent: true,
            sessions: [fleetSessionRow("dev-a", "workspace-1", "session-1", "NSH skeleton")],
          },
        ]),
      ],
      removedDeviceIds: [],
      totals: { running: 0, waiting: 0, unread: 0 },
    },
  });
  const app = await open("./fixtures/obpAppSuperAgent.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await showAllSessions(app, "NSH skeleton");
  await app.waitUntil(() =>
    host.calls.some(
      call =>
        call.command === "fleet_subscribe" &&
        Boolean((call.args.request as { follow?: Record<string, unknown> } | undefined)?.follow?.["cloud-1"]),
    ),
  );
  const follows = host.calls.filter(call => call.command === "fleet_subscribe").map(call => call.args.request);
  expect(follows[follows.length - 1]).toEqual({ follow: { "dev-a": { all: true }, "cloud-1": { all: true } } });
});

test("with Super Agent gated off, the cloud node is not followed and no superagent command is sent", async () => {
  const backend = createBackend();
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: {
      revision: 2,
      full: true,
      devices: [
        fleetDeviceRow("cloud-1", "OpenBitFun", [], { hostKind: "cloud", hostCapabilities: ["fleet_v1", "superagent_v1"] }),
        fleetDeviceRow("dev-a", "Studio", [
          {
            workspaceId: "workspace-1",
            name: "OpenBitFun",
            rootPath: "/repo",
            isHostCurrent: true,
            sessions: [fleetSessionRow("dev-a", "workspace-1", "session-1", "NSH skeleton")],
          },
        ]),
      ],
      removedDeviceIds: [],
      totals: { running: 0, waiting: 0, unread: 0 },
    },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await showAllSessions(app, "NSH skeleton");
  await app.waitUntil(() => host.calls.some(call => call.command === "fleet_subscribe"));
  await app.wait(300);
  const follows = host.calls.filter(call => call.command === "fleet_subscribe").map(call => call.args.request);
  expect(follows[follows.length - 1]).toEqual({ follow: { "dev-a": { all: true } } });
  expect(host.fleetCalls.some(call => call.command.startsWith("superagent_"))).toBe(false);
  expect(host.calls.some(call => call.command.startsWith("superagent_"))).toBe(false);
});

test("the shared UI over an older entry sends no fleet_call and keeps today's lists", async () => {
  const backend = createBackend();
  const host = fleetObpHost(backend, { fleet: null });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await showAllSessions(app, "NSH skeleton");
  expect(host.calls.some(call => call.command === "fleet_call")).toBe(false);
  expect(host.calls.some(call => call.command === "fleet_navigator")).toBe(false);
  expect(host.calls.some(call => call.command === "get_workspace_navigator")).toBe(true);
});

test("local desktop companion and shortcut configs target entryDeviceId() even when deviceContext() is a remote peer", async () => {
  const calls: Array<{ command: string; args: Record<string, unknown> | undefined }> = [];
  let storedKeybindings: Record<string, unknown> = {
    __version__: 1,
    overrides: { "other.action": { key: "p", ctrl: true } },
  };
  const connection: BackendConnection = {
    kind: "websocket",
    async invoke(command, args) {
      calls.push({ command, args });
      if (command === "fleet_navigator") return NAVIGATOR;
      if (command === "fleet_prompts") return { revision: 1, prompts: [] };
      if (command === "fleet_call") {
        const inner = (args as { request: { command: string; args?: { request?: { path?: string; value?: unknown } } } }).request;
        if (inner.command === "get_config" && inner.args?.request?.path === "app.keybindings") {
          return JSON.parse(JSON.stringify(storedKeybindings));
        }
        if (inner.command === "set_config" && inner.args?.request?.path === "app.keybindings") {
          storedKeybindings = inner.args.request.value as Record<string, unknown>;
          return null;
        }
      }
      return null;
    },
    subscribe: () => () => undefined,
    ready: async () => ({ version: "2.0.0", platform: "macos", dataDir: null, fleet: ENTRY }),
    state: () => "connected",
    error: () => "",
    lastSeq: () => null,
    fleet: () => ENTRY,
  };
  installBackendConnection(connection);
  await connection.ready();
  resetFleetStore();
  await refreshFleetNavigator({ full: true });
  await settle();
  // Move device context to remote peer `dev-b` while local entry is `dev-a`.
  activeWorkspaceKey.set({ deviceId: "dev-b", workspaceId: "ws-1" });
  expect(deviceContext()).toBe("dev-b");
  calls.length = 0;

  await loadCompanionSettings();
  await setCompanionEnabled(false);
  await loadKeybindings();
  // Simulate a concurrent external write before saving a shortcut override.
  storedKeybindings = {
    __version__: 1,
    overrides: {
      "other.action": { key: "p", ctrl: true },
      "synced.external": { key: "y", ctrl: true },
    },
  };
  await setShortcut("panel.toggleLeft", "mod+shift+b");

  const configTargets = calls
    .filter(c => c.command === "fleet_call")
    .map(c => (c.args as { request: { target?: string; command: string } }).request)
    .filter(r => r.command === "get_config" || r.command === "set_config")
    .map(r => r.target);
  expect(configTargets.length).toBeGreaterThan(0);
  expect([...new Set(configTargets)]).toEqual(["dev-a"]);
  // Fresh merge preserved the concurrent `synced.external` override instead of writing a stale snapshot.
  expect((storedKeybindings.overrides as Record<string, unknown>)["synced.external"]).toEqual({ key: "y", ctrl: true });
  expect(keybindingOverrides()["panel.toggleLeft"]).toBe("mod+shift+b");
  activeWorkspaceKey.set(null);
});

test("native host reconciles entryDeviceId, active workspace, and cron routing when backend adopts an account device id after ready()", async () => {
  const initialFleet: FleetHelloAnswer = { protocol: 1, cursorState: {}, deviceId: "dev-initial" };
  let currentNav: FleetNavigator = {
    revision: 1,
    full: true,
    devices: [
      fleetDeviceRow(
        "dev-initial",
        "This Mac",
        [{ workspaceId: "ws-1", name: "OpenBitFun", rootPath: "/repo", sessions: [] }],
        { isClientDevice: true },
      ),
    ] as unknown as FleetNavigator["devices"],
    removedDeviceIds: [],
    totals: { running: 0, waiting: 0, unread: 0 },
  };
  const base = fakeConnection(initialFleet, currentNav);
  const native: FakeConnection = {
    ...base,
    kind: "native",
    async invoke(command, args) {
      if (command === "fleet_events") return new Promise(() => undefined);
      base.calls.push({ command, args });
      if (command === "fleet_navigator") return currentNav;
      if (command === "fleet_prompts") return { revision: 1, prompts: [] };
      return { ran: command };
    },
  };
  installBackendConnection(native);
  await native.ready();
  resetFleetStore();
  await refreshFleetNavigator({ full: true });
  await settle();

  expect(entryDeviceId()).toBe("dev-initial");
  activeWorkspaceKey.set({ deviceId: "dev-initial", workspaceId: "ws-1" });
  expect(deviceContext()).toBe("dev-initial");

  // Simulate startup account session adoption replacing the initial local device id.
  currentNav = {
    revision: 2,
    full: true,
    devices: [
      fleetDeviceRow(
        "dev-adopted",
        "This Mac",
        [{ workspaceId: "ws-1", name: "OpenBitFun", rootPath: "/repo", sessions: [] }],
        { isClientDevice: true },
      ),
    ] as unknown as FleetNavigator["devices"],
    removedDeviceIds: ["dev-initial"],
    totals: { running: 0, waiting: 0, unread: 0 },
  };
  await refreshFleetNavigator({ full: true });
  await settle();

  expect(entryDeviceId()).toBe("dev-adopted");
  expect(activeWorkspaceKey()).toEqual({ deviceId: "dev-adopted", workspaceId: "ws-1" });
  expect(deviceContext()).toBe("dev-adopted");

  await invokeCommand("list_cron_jobs", {});
  expect(lastCall(native, "list_cron_jobs").args).toEqual({
    request: { target: "dev-adopted", command: "list_cron_jobs", args: { request: {} } },
  });
  activeWorkspaceKey.set(null);
});

test("ACP settings ignore superseded list and document reads and save to the device that opened the editor", async () => {
  const { acpClients, acpJsonText, closeAcpJson, editAcpJson, loadAcpClients, openAcpJson, saveAcpJson } =
    await import("../src/acpStore");
  const { backendConnection } = await import("../src/bridge");
  const previous = backendConnection();
  const workspace = activeWorkspaceKey();
  const connection = fakeConnection(ENTRY);
  let listReads = 0;
  let documentReads = 0;
  let releaseList!: (value: unknown) => void;
  let releaseDocument!: (value: string) => void;
  const staleList = new Promise(resolve => { releaseList = resolve; });
  const staleDocument = new Promise<string>(resolve => { releaseDocument = resolve; });
  const writes: unknown[] = [];
  const empty = '{"acpClients":{}}';
  const baseInvoke = connection.invoke.bind(connection);
  connection.invoke = async (command, args) => {
    const call = args?.request as { target: string; command: string; args: unknown } | undefined;
    if (command !== "fleet_call") return baseInvoke(command, args);
    switch (call?.command) {
      case "get_acp_clients": return ++listReads === 1 ? staleList : [];
      case "load_acp_json_config": return ++documentReads === 1 ? staleDocument : empty;
      case "save_acp_json_config": writes.push(call); return null;
      default: return [];
    }
  };
  try {
    installBackendConnection(connection);
    await refreshFleetNavigator({ full: true });
    activeWorkspaceKey.set({ workspaceId: "ws-1", deviceId: "dev-b" });
    const olderList = loadAcpClients();
    await loadAcpClients();
    releaseList([{ id: "removed" }]);
    await olderList;
    expect(acpClients()).toEqual([]);

    expect(listReads).toBe(2);
    expect(deviceContext()).toBe("dev-b");
    const olderDocument = openAcpJson();
    closeAcpJson();
    await openAcpJson();
    expect(documentReads).toBe(2);
    expect(acpJsonText()).toBe(empty);
    const draft = '{"acpClients":{"example":{"command":"example"}}}';
    editAcpJson(draft);
    releaseDocument(empty);
    await olderDocument;
    expect(acpJsonText()).toBe(draft);
    activeWorkspaceKey.set({ workspaceId: "ws-1", deviceId: "dev-a" });
    expect(await saveAcpJson()).toBe(false);
    expect(writes).toEqual([]);
    activeWorkspaceKey.set({ workspaceId: "ws-1", deviceId: "dev-b" });
    expect(await saveAcpJson()).toBe(true);
    expect(writes).toEqual([{ target: "dev-b", command: "save_acp_json_config", args: { jsonConfig: draft } }]);
  } finally {
    closeAcpJson();
    activeWorkspaceKey.set(workspace);
    installBackendConnection(previous);
  }
});

test("native desktop with fleet active sends open_file_in_external_app and local-owner git_trust_repository plain instead of fleet_call", async () => {
  const { backendConnection } = await import("../src/bridge");
  const previous = backendConnection();
  const calls: Array<{ command: string; args: unknown }> = [];
  const nativeWithFleet: BackendConnection = {
    kind: "native",
    async invoke(command, args) {
      if (command === "fleet_events") return new Promise(() => undefined);
      calls.push({ command, args });
      if (command === "fleet_navigator") return NAVIGATOR;
      if (command === "fleet_prompts") return { revision: 1, prompts: [] };
      if (command === "fleet_call") {
        const inner = (args as { request?: { command?: string } } | undefined)?.request?.command;
        if (inner === "open_file_in_external_app" || inner === "git_trust_repository") {
          throw new Error(`forbidden_for_scope: command '${inner}' runs only for the backend owner on that machine`);
        }
        return { ok: true };
      }
      if (command === "open_file_in_external_app") {
        return { outcome: "opened_external", method: "open" };
      }
      if (command === "git_trust_repository") {
        return { state: "trusted" };
      }
      return null;
    },
    subscribe: () => () => undefined,
    ready: async () => ({ version: "2.0.0", platform: "macos", dataDir: null, fleet: ENTRY }),
    state: () => "connected",
    error: () => "",
    lastSeq: () => null,
    fleet: () => ENTRY,
  };

  try {
    installBackendConnection(nativeWithFleet);
    await nativeWithFleet.ready();
    expect(fleetActive()).toBe(true);
    resetFleetStore();
    await refreshFleetNavigator({ full: true });
    calls.length = 0;

    // Local desktop workspace: open_file_in_external_app stays plain (ControllerLocal) and succeeds.
    const opened = await openFileExternally({
      path: "/repo/reports/q4.xlsx",
      workspaceId: "ws-1",
      deviceId: "dev-a",
      isRemoteWorkspace: false,
    });
    expect(opened).toBe(true);
    expect(calls).toEqual([
      {
        command: "open_file_in_external_app",
        args: { request: { path: "/repo/reports/q4.xlsx", workspaceId: "ws-1" } },
      },
    ]);

    // Remote peer workspace: openFileExternally refuses locally without invoking backend.
    calls.length = 0;
    const remoteOpened = await openFileExternally({
      path: "/repo/reports/q4.xlsx",
      workspaceId: "ws-1",
      deviceId: "dev-b",
      isRemoteWorkspace: false,
    });
    expect(remoteOpened).toBe(false);
    expect(calls).toEqual([]);

    // Local desktop owner OperatorOnly call (`git_trust_repository`): goes plain on native transport.
    calls.length = 0;
    const trusted = await invokeLocalOwnerCommand<{ state: string }>("git_trust_repository", {
      workspaceId: "ws-1",
      repositoryPath: "/repo",
    });
    expect(trusted).toEqual({ state: "trusted" });
    expect(calls).toEqual([
      {
        command: "git_trust_repository",
        args: { request: { workspaceId: "ws-1", repositoryPath: "/repo" } },
      },
    ]);

    // Remote/websocket transport: invokeLocalOwnerCommand still routes via fleet_call so peer refuses explicitly.
    const wsCalls: Array<{ command: string; args: unknown }> = [];
    const remoteWs: BackendConnection = {
      ...nativeWithFleet,
      kind: "websocket",
      async invoke(command, args) {
        wsCalls.push({ command, args });
        return nativeWithFleet.invoke(command, args);
      },
    };
    installBackendConnection(remoteWs);
    await remoteWs.ready();
    wsCalls.length = 0;
    let refused = "";
    try {
      await invokeLocalOwnerCommand("git_trust_repository", {
        workspaceId: "ws-1",
        repositoryPath: "/repo",
      }, { target: "dev-b" });
    } catch (error) {
      refused = error instanceof Error ? error.message : String(error);
    }
    expect(refused).toContain("forbidden_for_scope:");
    expect(wsCalls[0]?.command).toBe("fleet_call");
  } finally {
    installBackendConnection(previous);
  }
});

test("an SSH dialog pinned to a peer cannot send commands to a replacement single-device backend", async () => {
  const { openSshConnectionModal, closeSshConnectionModal, connectionDockerScan, setSshTargetType } =
    await import("../src/sshRemoteStore");
  installBackendConnection(fakeConnection(ENTRY));
  await openSshConnectionModal(undefined, { deviceId: "dev-b" });
  const replacement = fakeConnection(null);
  installBackendConnection(replacement);
  try {
    setSshTargetType("localDocker");
    await settle();
    expect(replacement.calls.some(c => c.command === "ssh_list_docker_containers")).toBe(false);
    expect(connectionDockerScan.hint().length > 0).toBe(true);
  } finally {
    closeSshConnectionModal();
  }
});

test("a late port forward cannot clear the next device's draft or refresh its same-id connection", async () => {
  const ssh = await import("../src/sshRemoteStore");
  const connection = fakeConnection(ENTRY);
  const invoke = connection.invoke;
  let finish!: (answer: unknown) => void;
  const pending = new Promise(resolve => { finish = resolve; });
  connection.invoke = async (command, args) => {
    const response = await invoke(command, args);
    return (args?.request as { command?: string })?.command === "ssh_start_port_forward" ? pending : response;
  };
  installBackendConnection(connection);
  try {
    await ssh.openPortForwardModal("shared", "A", "dev-a");
    ssh.portForwardRemotePort.set("8080");
    const sent = ssh.submitPortForwardForm();
    expect(lastCall(connection, "ssh_start_port_forward").args).toMatchObject({ request: { target: "dev-a" } });
    ssh.closePortForwardModal();
    await ssh.openPortForwardModal("shared", "B", "dev-b");
    ssh.portForwardRemotePort.set("9090");
    const lastRead = lastCall(connection, "ssh_list_port_forwards");
    finish({ id: "tunnel-on-a" });
    await sent;
    expect(ssh.portForwardRemotePort()).toBe("9090");
    expect(lastCall(connection, "ssh_list_port_forwards")).toBe(lastRead);
  } finally {
    ssh.closePortForwardModal();
  }
});

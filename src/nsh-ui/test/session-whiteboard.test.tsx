import { expect, open, test } from "nsh/test";
import type { BackendConnection } from "../src/backendConnection";
import { backendConnection, installBackendConnection } from "../src/bridge";
import { refreshFleetNavigator } from "../src/fleetStore";
import { composerMessage } from "../src/attachmentStore";
import { primaryComposerDraft } from "../src/composerDraftStore";
import { contentHash } from "../src/fileStore";
import { activeSessionId, activeSessionDevice, activeWorkspaceKey, sessions, workspaces } from "../src/state";
import { closeSplitPane, openSplitPane } from "../src/splitSessionStore";
import { attachBoardSnapshot, boardDocument, SessionBoardFile, sessionBoardOwner, sessionsWithUnsavedBoards } from "../src/sessionWhiteboard";
import { createBackend, openSession, openSessionToolTab, fleetDeviceRow, fleetSessionRow } from "./support";
import { readBoardPreview } from "../src/ui/BoardProposalPreview";

test("the NSH proposal view toggles drawing scale and returns to the board on Escape", async () => {
  const app = await open("fixtures/boardProposalPreview.tsx", { width: 320, height: 240, platform: "macos" });
  const scale = "id:whiteboard-preview-scale";
  await app.waitFor(scale);
  expect(app.accessibility(scale)?.expanded).toBe(false);
  await app.press(scale);
  expect(app.accessibility(scale)?.expanded).toBe(true);
  await app.keyboard.press("escape");
  await app.waitFor("id:board-editor-restored");
  expect(app.shows("id:whiteboard-proposal-preview")).toBe(false);
});

test("a proposal preview allows an empty board and validates the editor's picture", () => {
  const preview = { id: "proposal", background: "white", picture: null };
  expect(readBoardPreview(preview)).toEqual(preview);
  for (const format of ["png", "svg+xml"]) {
    const drawing = { ...preview, picture: { src: "data:image/" + format + ";base64,YQ==", width: 120, height: 60 } };
    expect(readBoardPreview(drawing)).toEqual(drawing);
  }
  expect(readBoardPreview({ ...preview, picture: { src: "data:text/html,example", width: 100, height: 100 } })).toBe(null);
});

test("ordinary messages target their own whiteboard from either composer", async () => {
  const backend = createBackend();
  const app = await open("../WebApp.tsx", {
    width: 1600, height: 900, platform: "macos", host: { handlers: backend.handlers },
  });
  await openSession(app, "NSH skeleton");
  await app.press("session-split-toggle");
  await app.press("secondary-composer-plus");
  await app.press("secondary-composer-open-whiteboard");
  const text = "在白板上画当前项目的架构图";
  for (const [field, sessionId, visible] of [
    ["composer", "session-1", false], ["secondary-composer", "session-2", true],
  ] as const) {
    await app.type(field, text);
    await app.submit(field);
    await app.waitUntil(() => backend.calls.some(call => call.action === "submit_user_message" &&
      (call.request as {sessionId: string}).sessionId === sessionId));
    const request = backend.calls.filter(call => call.action === "submit_user_message").at(-1)!.request as {
      text: string; workspaceId: string; userMessageMetadata: { whiteboardContext: object };
    };
    expect(request.text).toBe(text);
    expect(request.userMessageMetadata.whiteboardContext).toEqual({
      sessionId, workspaceId: request.workspaceId, scope: "session", visible, reviewFormats: ["scene_patch_v1"],
    });
  }
});

for (const applied of [false, true]) test(`a drawing from chat offers preview and apply ${applied ? "after" : "before"} the first application`, async () => {
  const sessionId = "session-1";
  const turnId = "draw";
  const directory = "/repo/.openbitfun/whiteboards";
  const name = (await contentHash(sessionId)) + "-scene-review-" + (await contentHash(turnId)) + ".json";
  const review = { id: "b".repeat(64), sessionId, turnId, revisions: [],
    proposal: { summary: "Orchard architecture", scenePatch: { upsert: [{ id: "tree", type: "rectangle" }], delete: [] } } };
  const saved = directory + "/" + sessionId + ".excalidraw";
  const backend = createBackend({ fileContent: {
    [directory + "/" + name]: JSON.stringify(review),
    [saved]: JSON.stringify({ type:"excalidraw", version:2, elements:[], files:{}, openbitfunAppliedProposals:[review.id] }),
  } });
  const invoke = backend.handlers["openbitfun.invoke"]!;
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const { action, request } = data as { action: string; request: { path?: string; session_id?: string } };
    if (action === "load_session_turns" && request.session_id === sessionId) {
      return { ok: true, value: [{ turnId, status: "done", userMessage: { content: "Draw an architecture diagram on the board" },
        toolCalls: [{ id: "tool1", toolName: "create_diagram", status: "completed" }],
        assistantMessage: "Your diagram is ready" }] };
    }
    if (action === "check_path_exists") return { ok: true, value: request.path === directory || request.path === directory + "/" + name || (applied && request.path === saved) };
    if (action === "explorer_get_children" && request.path === directory) return { ok: true, value: [{ name, isDirectory: false, path: directory + "/" + name }] };
    return invoke(data);
  };
  const app = await open("../WebApp.tsx", { width: 1440, height: 900, platform: "macos", host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Preview on whiteboard");
  expect(app.shows("text:1 added")).toBe(true);
  expect(app.shows("Apply to whiteboard")).toBe(true);
  expect(app.shows("View whiteboard")).toBe(true);
  expect(app.shows("Applied to whiteboard")).toBe(false);
  await app.press(applied ? "Apply to whiteboard" : "Preview on whiteboard");
  await app.waitFor("id:whiteboard-actions-session-1");
});

test("the session toolbar opens its drawing inspector alongside the existing composer", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", {
    width: 1440,
    height: 900,
    platform: "macos",
    host: { handlers: backend.handlers },
  });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "My first idea");
  await openSessionToolTab(app, "whiteboard");
  await app.waitFor("Attach selection");
  expect(app.shows("Attach board")).toBe(true);
  expect(app.shows("id:session-whiteboard-pane >> text:NSH skeleton")).toBe(false);
  expect(app.value("composer")).toBe("My first idea");
  await app.press("id:session-tools-toggle");
  expect(app.shows("Attach selection")).toBe(false);
  expect(backend.actions().includes("submit_user_message")).toBe(false);
});

for (const mode of ["split", "overlay"] as const) test(`a whiteboard stays open through resizing and full width in ${mode} mode`, async () => {
  const path = "/repo/.openbitfun/whiteboards/session-1.excalidraw";
  const backend = createBackend({ fileContent: { [path]: drawing("My diagram") } });
  const invoke = backend.handlers["openbitfun.invoke"]!;
  const reads = () => backend.calls.filter(call =>
    call.action === "read_file_content" && (call.request as { filePath?: string }).filePath === path,
  ).length;
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const { action, request } = data as { action: string; request: { path?: string } };
    if (action === "check_path_exists" && request.path === path) {
      return { ok: true, value: true };
    }
    return invoke(data);
  };
  const app = await open("./fixtures/whiteboardLayoutApp.tsx", {
    width: 1440, height: 900, platform: "windows", host: { handlers: backend.handlers },
    storage: { "openbitfun:sessionPaneDisplayMode": mode },
  });
  const pane = "id:session-whiteboard-pane";
  const geometry = () => {
    const board = app.layout(pane)!;
    const header = app.layout("id:aux-pane-header")!;
    expect(Math.abs(board.x - header.x)).toBeLessThan(2);
    expect(Math.abs(board.y - header.y - header.height)).toBeLessThan(2);
    expect(Math.abs(board.width - header.width)).toBeLessThan(2);
    return board;
  };
  async function roundTrip(axis: "width" | "height") {
    const before = geometry();
    await app.press("aux-expand");
    expect(geometry()[axis]).toBeGreaterThan(before[axis]);
    expect(reads()).toBe(1);
    await app.press("aux-expand");
    expect(geometry()).toEqual(before);
    expect(reads()).toBe(1);
  }
  await openSession(app, "NSH skeleton");
  await openSessionToolTab(app, "whiteboard");
  await app.waitUntil(() => reads() === 1);
  const beforeDrag = geometry();
  await app.drag(mode === "split" ? "aux-split-handle-right" : "aux-overlay-split-handle-right", { x: -50 });
  expect(geometry().width).toBeGreaterThan(beforeDrag.width);
  await roundTrip("width");
  await app.press("aux-dock-toggle");
  await roundTrip("height");
  await app.press("aux-dock-toggle");
  await app.setViewport(1000, 800);
  if (mode === "split") await app.waitFor("aux-pane-sheet");
  await roundTrip("width");
  await app.press("id:whiteboard-reload");
  await app.waitUntil(() => reads() === 2);
});

function drawing(label: string) {
  return JSON.stringify({
    type: "excalidraw",
    version: 2,
    elements: [{ id: "a", type: "text", text: label, x: 0, y: 0 }],
    files: {},
  });
}

test("closing the middle FlowChat keeps its whiteboard open until another board is chosen", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", {
    width: 1600, height: 900, platform: "macos", host: { handlers: backend.handlers },
  });
  await openSession(app, "NSH skeleton");
  await app.press("id:session-split-toggle");
  await app.press("secondary-composer-plus");
  await app.press("secondary-composer-open-whiteboard");
  const boardShows = (sessionId: string) => app.shows("id:whiteboard-actions-" + sessionId);
  await app.waitFor("id:session-whiteboard-pane");
  expect(boardShows("session-2")).toBe(true);
  await app.press("primary-pane-focus");
  expect(boardShows("session-2")).toBe(true);
  await app.press("session-pane-close-1");
  expect(app.shows("secondary-composer")).toBe(false);
  expect(boardShows("session-2")).toBe(true);
  await app.press("composer-plus");
  await app.press("composer-open-whiteboard");
  expect(boardShows("session-1")).toBe(true);
  await app.press("id:session-split-toggle");
  await app.press("session-pane-close-0");
  expect(boardShows("session-1")).toBe(true);
  await openSessionToolTab(app, "whiteboard");
  expect(boardShows("session-1")).toBe(true);
  await app.press("composer-plus");
  await app.press("composer-open-whiteboard");
  expect(boardShows("session-2")).toBe(true);
  await openSession(app, "NSH skeleton");
  expect(boardShows("session-1")).toBe(true);
});
test("a workspace drawing, Agent edits and an attachment share the session's owning runtime", async () => {
  const original = backendConnection();
  const ownerId = "peer-session-runtime";
  const root = "/srv/project";
  const files = new Map<string, string>();
  let holdSnapshot: (() => void) | undefined;
  const wire: BackendConnection = {
    kind: "websocket",
    state: () => "connected",
    error: () => "",
    lastSeq: () => null,
    ready: async () => ({ version: null, platform: "linux", dataDir: null }),
    subscribe: () => () => {},
    fleet: () => ({ protocol: 1, deviceId: "entry", cursorState: {} }),
    async invoke(command, args) {
      const route = args?.request as {
        target: string;
        command: string;
        args: { request: Record<string, string> };
      };
      if (command === "fleet_navigator")
        return {
          revision: 1,
          full: true,
          removedDeviceIds: [],
          devices: [
            fleetDeviceRow(ownerId, "Runtime", [
              {
                workspaceId: "ws",
                name: "Project",
                rootPath: root,
                kind: "remote_ssh",
                sessions: ["first", "second"].map((id) => fleetSessionRow(ownerId, "ws", id, id)),
              },
            ]),
          ],
        };
      if (command !== "fleet_call") return null;
      if (
        ![
          "check_path_exists",
          "read_file_content",
          "write_file_content",
          "create_directory",
          "explorer_get_children",
        ].includes(route.command)
      )
        return null;
      expect(route.target).toBe(ownerId);
      const req = route.args.request;
      expect(req.workspaceId).toBe("ws");
      switch (route.command) {
        case "check_path_exists":
          return files.has(req.path);
        case "explorer_get_children":
          return [...files.keys()]
            .filter((path) => path.startsWith(req.path + "/"))
            .map((path) => ({
              path,
              name: path.slice(req.path.length + 1),
              isDirectory: false,
            }));
        case "create_directory":
          files.set(req.path, "");
          return null;
        case "read_file_content":
          return files.get(req.filePath);
        case "write_file_content": {
          const old = files.get(req.filePath);
          if (req.expectedHash !== (old === undefined ? "" : await contentHash(old)))
            throw new Error("FILE_CONFLICT");
          if (req.filePath.includes("-snapshot-") && !holdSnapshot)
            await new Promise<void>((resolve) => {
              holdSnapshot = resolve;
            });
          files.set(req.filePath, req.content);
          return null;
        }
        default:
          throw new Error("Unexpected request " + route.command);
      }
    },
  };
  installBackendConnection(wire);
  try {
    await refreshFleetNavigator();
    activeWorkspaceKey.set({ deviceId: ownerId, workspaceId: "ws" });
    workspaces.set([{ id: "ws", name: "Project", rootPath: root, workspaceKind: "remote" }]);
    sessions.set(
      ["first", "second"].map((id) => ({
        sessionId: id,
        sessionName: id,
        workspaceId: "ws",
        deviceId: ownerId,
      })),
    );
    activeSessionDevice.set(ownerId);
    activeSessionId.set("first");
    const owner = sessionBoardOwner()!;
    expect(owner.remote).toBe(true);
    const entry = boardDocument(owner);
    const doc = entry.doc;
    await doc.load();
    expect((await doc.readLibrary()).content).toBe(null);
    const libraryFile = JSON.stringify({type:"excalidrawlib",version:2,libraryItems:[]});
    await doc.writeLibrary(libraryFile,"");
    const otherBoard = new SessionBoardFile({...owner, sessionId:"second",file:"second.excalidraw"});
    const library = await otherBoard.readLibrary();
    expect(library.content).toBe(libraryFile);
    expect(library.revision).toBe(await contentHash(libraryFile));
    let libraryConflict = false;
    try { await otherBoard.writeLibrary("stale",""); } catch (e) { libraryConflict = String(e).includes("FILE_CONFLICT"); }
    expect(libraryConflict).toBe(true);
    expect((await doc.readLibrary()).content).toBe(libraryFile);
    doc.change(drawing("User draft"));
    expect(sessionsWithUnsavedBoards(ownerId, "ws")).toEqual(["first"]);
    expect(sessionsWithUnsavedBoards("other-device", "ws")).toEqual([]);
    await doc.save();
    expect(sessionsWithUnsavedBoards(ownerId, "ws")).toEqual([]);
    expect(files.get(doc.path)).toBe(drawing("User draft"));

    files.set(doc.path, drawing("Main Agent edit"));
    doc.change(drawing("Concurrent drawing"));
    let conflict = false;
    try {
      await doc.save();
    } catch {
      conflict = doc.state() === "conflict";
    }
    expect(conflict).toBe(true);
    await doc.recover();
    expect(doc.scene).toBe(drawing("Main Agent edit"));
    expect(
      [...files.entries()].some(
        ([path, raw]) => path.includes("-draft-") && raw === drawing("Concurrent drawing"),
      ),
    ).toBe(true);

    primaryComposerDraft.text.set("Explain this");
    expect(sessionBoardOwner()?.key).toBe(owner.key);
    const attachment = attachBoardSnapshot(
      doc,
      "selection",
      drawing("Selected"),
      "data:image/png;base64,iVBORw==",
    );
    await Promise.race([
      attachment,
      new Promise<void>((resolve, reject) => {
        const until = Date.now() + 1000;
        const poll = () =>
          holdSnapshot
            ? resolve()
            : Date.now() > until
              ? reject(new Error("Snapshot write did not start"))
              : setTimeout(poll, 1);
        poll();
      }),
    ]);
    activeSessionId.set("second");
    if (!holdSnapshot) throw new Error("Snapshot write was not queued");
    holdSnapshot();
    await attachment;
    expect(primaryComposerDraft.files().length).toBe(0);
    activeSessionId.set("first");
    expect(primaryComposerDraft.text()).toBe("Explain this");
    expect(primaryComposerDraft.images().length).toBe(1);
    const snapshot = primaryComposerDraft.files()[0]!;
    expect(files.get(snapshot.path)).toBe(drawing("Selected"));
    const boardContext = snapshot.whiteboardContext!;
    expect(boardContext.scope).toBe("selection");
    expect(boardContext.digest).toBe(await contentHash(drawing("Selected")));
    const metadata = composerMessage("Discuss", [snapshot], []).message.userMessageMetadata;
    expect(metadata && "whiteboardContext" in metadata && metadata.whiteboardContext).toEqual(boardContext);
    expect(composerMessage("Other", [], []).message.userMessageMetadata).toBe(undefined);
    const review = {
      id: "a".repeat(64),
      sessionId: "first",
      turnId: "test-turn",
      proposal: { summary: "Rename" },
      revisions: [],
    };
    const ownerHash = await contentHash("first");
    const filename = ownerHash + "-review-" + (await contentHash(review.turnId)) + ".json";
    files.set(doc.directory + "/" + filename, JSON.stringify(review));
    expect((await doc.reviewForTurn(review.turnId))?.id).toBe(review.id);
    expect((await doc.reviews()).map((r) => r.id)).toEqual([review.id]);
    expect(boardContext.reviewFormats).toEqual(["scene_patch_v1"]);
    const modern = { ...review, id: "b".repeat(64), turnId: "new-turn", proposal: { summary: "Edit", scenePatch: { upsert: [], fields: {}, delete: [], order: [], files: {} } } };
    const newName = ownerHash + "-scene-review-" + (await contentHash(modern.turnId)) + ".json";
    files.set(doc.directory + "/" + newName, JSON.stringify(modern));
    expect((await doc.reviewForTurn(modern.turnId))?.id).toBe(modern.id);
    expect((await doc.reviews()).map(r => r.id).sort()).toEqual([review.id, modern.id]);

    entry.release();
    activeSessionId.set("second");
    const other = new SessionBoardFile(sessionBoardOwner()!);
    expect(await other.reviewForTurn(review.turnId)).toBe(null);
    expect(await other.reviews()).toEqual([]);

    // A stroke pending autosave and an attachment made after closing the split
    // both belong to the document that was open in that split.
    activeSessionId.set("first");
    openSplitPane({ sessionId: "second", deviceId: ownerId, workspaceId: "ws" });
    const second = boardDocument(sessionBoardOwner()!);
    await second.doc.load();
    second.doc.change(drawing("Last stroke in the split"));
    closeSplitPane(1);
    expect(second.doc.dirty).toBe(true);
    await attachBoardSnapshot(second.doc, "board", second.doc.scene!, "");
    expect(files.get(second.doc.path)).toBe(drawing("Last stroke in the split"));
    expect(files.get(doc.path)).toBe(drawing("Main Agent edit"));
    expect(primaryComposerDraft.files()[0]?.whiteboardContext?.sessionId).toBe("first");
    second.release();
    activeSessionId.set("second");
    expect(primaryComposerDraft.files()[0]?.whiteboardContext?.sessionId).toBe("second");
    await other.load();
    expect(other.scene).toBe(drawing("Last stroke in the split"));

    expect(
      snapshot.path.startsWith(
        root + "/.openbitfun/whiteboards/" + (await contentHash("first")) + "-snapshot-",
      ),
    ).toBe(true);
  } finally {
    installBackendConnection(original);
  }
});

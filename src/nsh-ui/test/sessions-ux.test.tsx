import { expect, open, test } from "nsh/test";
import { markdownPreviewCut, markdownPreviewSlice } from "../src/format";
import { clearComposer, composerValue, createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow, openSession, showAllSessions } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };

function withCustomTurns(
  backend: ReturnType<typeof createBackend>,
  turnsBySession: Record<string, unknown[]>,
): void {
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const result = baseInvoke(data);
    const args = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
    const sessionId = typeof args.request?.session_id === "string" ? args.request.session_id : "";
    if (args.action === "load_session_turns" && sessionId && sessionId in turnsBySession) {
      return { ok: true, value: turnsBySession[sessionId], transport: "dev" };
    }
    return result;
  };
}

test("welcome empty state starter cards populate composer without auto-sending", async () => {
  const backend = createBackend({
    sessions: [
      {
        sessionId: "session-empty",
        sessionName: "Fresh studio",
        lastUpdated: 1763150000000,
        messageCount: 0,
        agentType: "Standard",
      },
    ],
  });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await openSession(app, "Fresh studio");
  await app.waitFor("How can I help today?");
  // Minimalist welcome screen: brand mark + prompt title only, no starter cards or extra subtitle copy.
  expect(app.shows("OpenBitFun")).toBe(true);
  expect(app.shows("starter-card-architecture")).toBe(false);
  expect(app.shows("starter-card-git-review")).toBe(false);
  expect(app.texts()).not.toContain("Summarize workspace architecture");

  await app.type("composer", "Review all uncommitted Git changes and highlight risks or missing tests.");
  await app.press("Send");
  expect(backend.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({
    sessionId: "session-empty",
    text: "Review all uncommitted Git changes and highlight risks or missing tests.",
    agentType: "Standard",
  });
});

test("welcome empty state also renders when no sessions exist yet", async () => {
  const backend = createBackend({ sessions: [] });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  // Create the first session from its workspace in the sidebar.
  await showAllSessions(app);
  await app.hover("id:sidebar-workspace-row-workspace-1");
  await app.press("sidebar-new-session-workspace-1");
  await app.waitFor("How can I help today?");
  expect(app.shows("OpenBitFun")).toBe(true);
  expect(app.shows("starter-card-plan-feature")).toBe(false);
  const welcome = app.layout("id:session-welcome")!;
  const composer = app.layout("id:chat-composer-surface")!;
  expect(welcome.y + welcome.height).toBeLessThanOrEqual(composer.y);
  await app.type("composer", "My first draft");
  expect(composerValue(app)).toBe("My first draft");
});

test("switching to a blank session keeps the welcome area visible while its transcript loads", async () => {
  const backend = createBackend({
    sessions: [
      { sessionId: "session-1", sessionName: "History", messageCount: 2, workspaceId: "workspace-1" },
      { sessionId: "session-empty", sessionName: "Empty session", messageCount: 0, workspaceId: "workspace-1" },
    ],
  });
  const invoke = backend.handlers["openbitfun.invoke"];
  const load = { release: null as (() => void) | null };
  let markLoaded!: () => void;
  const loadStarted = new Promise<void>(resolve => { markLoaded = resolve; });
  let holdTranscript = false;
  backend.handlers["openbitfun.invoke"] = data => {
    const call = data as { action?: string; request?: { session_id?: string } };
    if (!holdTranscript || call.action !== "get_session_transcript_view" || call.request?.session_id !== "session-empty") {
      return invoke(data);
    }
    holdTranscript = false;
    return new Promise(resolve => {
      load.release = () => resolve(invoke(data));
      markLoaded();
    });
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "History");
  await app.waitFor("Port the session list.");

  holdTranscript = true;
  const switchSession = app.press("id:sidebar-session-session-empty >> nth=0");
  let welcomeBounds;
  try {
    // Let press handle the held host call; a concurrent waitUntil can pick it
    // up and block on load.release, which only runs after the wait.
    await Promise.race([loadStarted, switchSession]);
    expect(load.release).not.toBeNull();
    await app.waitFor("text:Loading…");
    welcomeBounds = app.layout("id:session-welcome");
    expect(welcomeBounds).not.toBeNull();
    expect(app.shows("Port the session list.")).toBe(false);
  } finally {
    holdTranscript = false;
    load.release?.();
  }
  await switchSession;
  await app.waitFor("How can I help today?");
  expect(app.layout("id:session-welcome")).toEqual(welcomeBounds);
});

const previewPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgaPgPAAIDAYAkYfWXAAAAAElFTkSuQmCC";

function imageToolTurn(input: string, resolved?: string) {
  return {
    id: "image-turn", userMessage: { content: "Inspect the screenshot" },
    toolItems: [{ id: "view-image", toolName: "view_image", arguments: { path: input },
      result: resolved ? { path: resolved, summary: `Attached image: ${resolved}` } : "Image attached" }],
  };
}

for (const { name, root, input, resolved, expected } of [
  { name: "recorded Windows worktree path", root: "D:\\Work\\repo", input: "docs/images/找茬记录/shot.png",
    resolved: "D:\\Work\\task-tree\\docs\\images\\找茬记录\\shot.png", expected: "D:\\Work\\task-tree\\docs\\images\\找茬记录\\shot.png" },
  { name: "legacy relative path with a Windows drive root", root: "D:/Work/repo",
    input: "docs\\images/找茬记录/shot.png", expected: "D:/Work/repo/docs/images/找茬记录/shot.png", resolved: undefined },
  { name: "absolute UNC path outside the workspace", root: "D:\\Work\\repo",
    input: "\\\\server\\share\\references\\图.png", expected: "\\\\server\\share\\references\\图.png", resolved: undefined },
  { name: "legacy relative path on a Windows share", root: "\\\\server\\share\\repo",
    input: "docs/./找茬记录\\a#1%20.png", expected: "\\\\server\\share\\repo\\docs\\找茬记录\\a#1%20.png", resolved: undefined },
]) {
  test(`tool file preview opens the ${name}`, async () => {
    const backend = createBackend({
      openedWorkspaces: [{ id: "workspace-1", name: "Project", rootPath: root }],
      fileContent: { [expected]: previewPng },
    });
    withCustomTurns(backend, { "session-1": [imageToolTurn(input, resolved)] });
    const app = await open("../App.tsx", { ...DESKTOP, platform: "windows", host: { handlers: backend.handlers } });
    await openSession(app, "NSH skeleton");
    await app.press("label:explore-group-explore:tool:view-image");
    await app.rightClick("open-tool-file-view_image");
    await app.chooseMenuItem("Reveal in file manager");
    await app.waitUntil(() => backend.reveals.length === 1);
    expect(backend.reveals).toEqual([expected]);
    await app.press("open-tool-file-view_image");
    await app.waitUntil(() => backend.calls.some(call => call.action === "get_file_metadata"));
    expect(backend.calls.find(call => call.action === "get_file_metadata")?.request)
      .toMatchObject({ workspaceId: "workspace-1", path: expected });
    await app.waitFor("image-viewer-toolbar");
    expect(backend.calls.find(call => call.action === "read_file_content")?.request)
      .toMatchObject({ workspaceId: "workspace-1", filePath: expected, encoding: "base64" });
  });
}

test("tool file preview opens a glob match relative to the search directory", async () => {
  const name = "图#1%20.png";
  const full = `/repo/docs/images/${name}`;
  const backend = createBackend({ fileContent: { [full]: previewPng } });
  withCustomTurns(backend, { "session-1": [{ id: "glob-turn", userMessage: { content: "Find images" },
    toolItems: [{ id: "glob-call", toolName: "Glob", arguments: { path: "docs", pattern: "images/*.png" },
      result: { path: "/repo/docs", matches_relative_to: "/repo/docs/images", matches: [name] } }] }] });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("label:explore-group-explore:tool:glob-call");
  await app.press("tool-card-Glob");
  await app.rightClick(name);
  await app.chooseMenuItem("Reveal in file manager");
  await app.waitUntil(() => backend.reveals.length === 1);
  expect(backend.reveals).toEqual([full]);
  await app.press(name);
  await app.waitFor("image-viewer-toolbar");
  expect(backend.calls.find(call => call.action === "read_file_content")?.request)
    .toMatchObject({ workspaceId: "workspace-1", filePath: full });
});

test("tool file preview fetches a shortened result path before opening it", async () => {
  const relative = "docs/shot.png";
  const full = `/other-worktree/${"long-dir/".repeat(36)}${relative}`;
  const backend = createBackend({ fileContent: { [full]: previewPng } });
  const base = backend.handlers["openbitfun.invoke"];
  let fullReads = 0;
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action: string; request?: { tool_detail?: string } };
    if (action !== "get_session_transcript_view") return base(data);
    const summary = request?.tool_detail === "summary";
    if (!summary) fullReads++;
    return { ok: true, value: { sessionId: "session-1", mode: "full", turns: [{
      turnId: "image-turn", turnIndex: 0, kind: "user_dialog", status: "done", settled: true, startTimeMs: 1,
      user: { id: "u", text: "Inspect the screenshot", timestampMs: 1 },
      items: [{ kind: "tool", roundIndex: 0, tool: { id: "view-image", name: "view_image", status: "completed",
        input: { path: relative }, result: { path: summary ? full.slice(0, 256) + "\n…" : full }, detailOmitted: summary } }],
    }] } };
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("label:explore-group-explore:tool:view-image");
  expect(fullReads).toBe(0);
  await app.press("open-tool-file-view_image");
  await app.waitFor("image-viewer-toolbar");
  expect(fullReads).toBe(1);
  expect(backend.calls.find(call => call.action === "get_file_metadata")?.request)
    .toMatchObject({ workspaceId: "workspace-1", path: full });
});

async function openSplitWithRemoteSession(backend: ReturnType<typeof createBackend>) {
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: { revision: 1, full: true, removedDeviceIds: [], totals: { running: 0, waiting: 0, unread: 0 }, devices: [
      fleetDeviceRow("dev-a", "Controller", [{ workspaceId: "ws-a", name: "Controller project", rootPath: "/controller",
        sessions: [fleetSessionRow("dev-a", "ws-a", "s-a1", "Controller session")] }], { isClientDevice: true }),
      fleetDeviceRow("dev-b", "Owner", [{ workspaceId: "ws-b", name: "Project", rootPath: "/srv/repo", kind: "remote_ssh",
        sessions: [fleetSessionRow("dev-b", "ws-b", "s-b1", "Screenshot")] }], { hostKind: "cli", state: "online" }),
    ] },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, platform: "web", host: { handlers: host.handlers } });
  await app.press("id:sidebar-session-s-a1");
  await app.press("id:session-split-toggle");
  await app.waitFor("id:secondary-session-pane");
  await app.press("id:sidebar-session-s-b1");
  return { app, host };
}

test("an oversized media link uses the split session owner for both metadata and fallback", async () => {
  const backend = createBackend();
  const path = "/srv/repo/clips/demo.mp4";
  withCustomTurns(backend, { "s-b1": [{
    id: "media", userMessage: { content: "Show the video" },
    modelRounds: [{ assistantMessage: { content: '<video src="clips/demo.mp4"></video>' } }],
  }] });
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action } = data as { action: string };
    if (action === "get_file_metadata") return { ok: true, value: { size: 100 * 1024 * 1024 } };
    if (action === "resolve_file_open_action") {
      return { ok: true, value: { action: "unsupported", category: "media", reason: "remote_workspace_external_unavailable" } };
    }
    return invoke(data);
  };
  const { app, host } = await openSplitWithRemoteSession(backend);
  await app.press("id:secondary-session-pane >> label:doc-video-open");
  await app.waitUntil(() => host.fleetCalls.some(c => c.command === "resolve_file_open_action"));
  const calls = host.fleetCalls.filter(c => ["get_file_metadata", "resolve_file_open_action", "read_file_content"].includes(c.command));
  expect(calls.map(c => [c.command, c.target])).toEqual([["get_file_metadata", "dev-b"], ["resolve_file_open_action", "dev-b"]]);
  for (const call of calls) expect(call.args.request).toMatchObject({ workspaceId: "ws-b", path });
  expect(backend.reveals).toEqual([]);
});

test("tool file preview in a split session reads a relative POSIX filename on its fleet device", async () => {
  const input = "docs/找茬记录/a\\b#1%20.png";
  const path = `/srv/repo/${input}`;
  const backend = createBackend({ fileContent: { [path]: previewPng } });
  withCustomTurns(backend, { "s-b1": [imageToolTurn(input)] });
  const { app, host } = await openSplitWithRemoteSession(backend);
  await app.press("id:secondary-session-pane >> label:explore-group-explore:tool:view-image");
  await app.press("id:secondary-session-pane >> label:open-tool-file-view_image");
  await app.waitFor("image-viewer-toolbar");
  const reads = host.fleetCalls.filter(call => ["get_file_metadata", "read_file_content"].includes(call.command));
  expect(reads.map(call => [call.target, call.command, call.args.request])).toEqual([
    ["dev-b", "get_file_metadata", { workspaceId: "ws-b", path }],
    ["dev-b", "read_file_content", { workspaceId: "ws-b", filePath: path, encoding: "base64" }],
  ]);
});

test("tauri transcript progressively discloses thinking, compact tool strips, checklist, diff, aux file open, and live ambient status", async () => {
  const backend = createBackend({
    sessions: [
      {
        sessionId: "session-rich",
        sessionName: "Muse workflow",
        lastUpdated: 1763100000000,
        messageCount: 2,
        agentType: "Standard",
      },
    ],
  });
  withCustomTurns(backend, {
    "session-rich": [
      {
        id: "turn-rich-1",
        timestamp: 1763100000000,
        userMessage: { id: "u-1", content: "Inspect and update the pipeline." },
        modelRounds: [
          {
            modelName: "Primary model",
            durationMs: 1200,
            thinkingItems: [
              {
                id: "th-1",
                content: "Checking git status and cargo workspace before patching.",
                reasoningKind: "summary",
                isStreaming: false,
                isCollapsed: true,
                timestamp: 1,
              },
            ],
            assistantMessage: {
              id: "a-1",
              content: "Pipeline updated.\n\n- Verified tests\n- Applied patch",
              toolCalls: [
                {
                  toolName: "bash",
                  arguments: { command: "cargo test -p core" },
                },
                {
                  toolName: "todo_write",
                  arguments: {
                    todos: [
                      { content: "Analyze crate graph", status: "completed" },
                      { content: "Update pipeline", status: "completed" },
                    ],
                  },
                },
                {
                  toolName: "edit",
                  arguments: {
                    file_path: "main.rs",
                    old_string: "fn main() {\n    println!(\"hello\");\n}",
                    new_string: "fn main() {\n    println!(\"hello, world\");\n}",
                  },
                },
              ],
            },
          },
        ],
      },
    ],
  });

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "Muse workflow");
  await app.waitFor("Inspect and update the pipeline.");

  // Reasoning stays collapsed; all non-text tool calls fold into one collapsed process group.
  await app.waitFor("Thinking summary");
  expect(app.texts()).not.toContain("Checking git status and cargo workspace before patching.");
  await app.waitFor("label:explore-group-explore:tool:turn-rich-1-0-tool-0");
  expect(app.texts()).not.toContain("cargo test -p core");
  expect(app.texts()).not.toContain("main.rs");
  await app.waitFor("Primary model · 1s");

  // Expanding the process group reveals every tool step in chronological order.
  await app.press("label:explore-group-explore:tool:turn-rich-1-0-tool-0");
  await app.waitFor("id:tool-card >> text:Ran");
  await app.waitFor("id:tool-card >> label:tool-card-edit");
  await app.waitFor("id:tool-card >> label:tool-card-todo_write");

  await app.waitFor("cargo test -p core");
  await app.waitFor("Updated plan");
  await app.waitFor("Edited");
  await app.waitFor("main.rs");
  await app.waitFor("checklist 2/2");

  // Expanding thinking reveals the reasoning notes.
  await app.press("label:thinking-turn-rich-1|thinking|0");
  await app.waitFor("Checking git status and cargo workspace before patching.");

  // Expanding checklist displays visual progress and todo rows.
  await app.press("tool-card-todo_write");
  await app.waitFor("Analyze crate graph");
  await app.waitFor("Update pipeline");

  // Expanding edit tool card shows DiffView, and clicking Open in Files opens AuxPane Files workbench.
  await app.press("tool-card-edit");
  expect(app.texts().join("\n")).toContain("hello, world");
  expect(app.shows("open-tool-file-edit")).toBe(true);
  await app.press("open-tool-file-edit");
  await app.waitFor("Explorer");
  await app.waitFor("file-editor");
  expect(backend.calls.find(call => call.action === "read_file_content")?.request)
    .toMatchObject({ workspaceId: "workspace-1", filePath: "/repo/main.rs" });

  // Live streaming turn switches composer to Stop and renders live thinking block without a header status badge.
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-rich", turnId: "turn-live-tauri" },
  });
  await app.waitFor("label:Stop");
  expect(app.shows("label:session-status-working")).toBe(false);

  await app.host.send("openbitfun.event", {
    event: "agentic://text-chunk",
    payload: { sessionId: "session-rich", text: "Evaluating edge cases.", contentType: "thinking" },
  });
  await app.waitFor("Thinking…");
  // Live reasoning stays collapsed from the start so transcript height never jumps on settle.
  expect(app.texts().join("\n")).not.toContain("Evaluating edge cases.");
  await app.press("label:thinking-live-thinking");
  await app.waitFor("Evaluating edge cases.");
  await app.press("label:thinking-live-thinking");
  expect(app.texts().join("\n")).not.toContain("Evaluating edge cases.");

  await app.host.send("openbitfun.event", {
    event: "agentic://text-chunk",
    payload: { sessionId: "session-rich", delta: "All checks are green." },
  });
  await app.waitFor("All checks are green.");

  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-completed",
    payload: { sessionId: "session-rich", turnId: "turn-live-tauri" },
  });
  // The live reply stays until the host's durable fence says the turn is final
  // (transcript view, wave 4): completion is emitted before persistence.
  await app.waitFor("All checks are green.");
  await app.host.send("openbitfun.event", {
    event: "agentic://session-history-changed",
    payload: { sessionId: "session-rich", settledTurnId: "turn-live-tauri" },
  });
  await app.waitFor("Streaming response…", { state: "gone" });
});

test("conversation sub-header search, copy transcript, thread actions overlay, duplicate, and tab close glyph invariants", async () => {
  const backend = createBackend();
  withCustomTurns(backend, {
    "session-1": [
      {
        id: "turn-1",
        turnId: "turn-1",
        userMessage: { id: "user-1", content: "Port the session list." },
        modelRounds: [{ assistantMessage: { id: "a-1", content: "Done with the list." } }],
      },
      {
        id: "turn-2",
        turnId: "turn-2",
        userMessage: { id: "user-2", content: "Prepare fork point." },
        modelRounds: [{ assistantMessage: { id: "a-2", content: "Ready to fork." } }],
      },
    ],
  });
  let copied = "";
  const app = await open("../App.tsx", {
    ...DESKTOP,
    host: { handlers: backend.handlers },
    modules: {
      nsh: {
        "Clipboard.writeText": (value: string) => {
          copied = value;
        },
      },
    },
  });

  await openSession(app, "NSH skeleton");
  await app.waitFor("Ready to fork.");
  // Literal "×" is never rendered outside open tab close buttons inside thread actions overlay.
  expect(app.texts().filter(text => text === "×")).toHaveLength(0);

  // Transcript search filters and highlights matching turns (the header keeps
  // title + status + "…"; search and copy live in the "…" menu).
  await app.press("thread-actions-trigger");
  await app.press("transcript-search-toggle");
  await app.type("transcript-search-input", "fork");
  // Every occurrence counts, not every turn: turn 2's message and its answer both say it,
  // and next/previous step through them one by one.
  await app.waitFor("2 matches");
  await app.waitFor("1/2");
  await app.press("search-next");
  await app.waitFor("2/2");
  await app.press("search-next");
  await app.waitFor("1/2");
  // Typing more narrows it once the input settles; an emptied box drops the count at once.
  await app.type("transcript-search-input", "zzz-no-such-text");
  await app.waitFor("0 matches");
  await app.clear("transcript-search-input");
  await app.waitUntil(() => !app.shows("0 matches") && !app.shows("2 matches"));
  await app.press("close-transcript-search");

  // Copy transcript writes full user + assistant dialogue.
  await app.press("thread-actions-trigger");
  await app.press("copy-transcript");
  expect(copied).toContain("Port the session list.");
  expect(copied).toContain("Ready to fork.");

  // The header owns the split toggle. The thread menu keeps Duplicate as its copy action.
  await app.press("thread-actions-trigger");
  await app.waitFor("Duplicate");
  expect(app.texts()).not.toContain("Split view");
  expect(app.texts()).not.toContain("Open tabs");
  expect(app.texts()).not.toContain("Fork");
  expect(app.texts().filter(text => text === "×")).toHaveLength(0);

  await app.press("Duplicate");
  expect(backend.calls.find(call => call.action === "copy_session")?.request).toMatchObject({
    source_session_id: "session-1",
    workspace_id: "workspace-1",
  });
  expect(backend.calls.some(call => call.action === "fork_session")).toBe(false);
  await app.waitFor("NSH skeleton (copy)");
});

test("layered 3-band chat input dock supports attachments, agent selector, unified model/reasoning capsule, and quick actions", async () => {
  const backend = createBackend({
    sessions: [{ sessionId: "fresh", sessionName: "Fresh session", messageCount: 0 }],
  });
  const app = await open("../App.tsx", {
    ...DESKTOP,
    host: { handlers: backend.handlers },
    modules: {
      nsh: {
        "Clipboard.readImage": () => ({
          url: "file:///tmp/screenshot.png",
          size: { width: 800, height: 600 },
        }),
      },
    },
  });

  await openSession(app, "Fresh session");
  await app.waitFor("composer");

  // Clipboard paperclip button is retired; images attach via paste/drop/picker as compact
  // square thumbnails without filename labels and open a click-to-preview lightbox.
  expect(app.shows("Attach")).toBe(false);
  await app.paste("composer", { uris: ["file:///tmp/screenshot.png"] });
  await app.waitFor("attachment-preview-attachment-drop-1");
  expect(app.texts()).not.toContain("screenshot.png");
  expect(app.texts().filter(text => text === "×")).toHaveLength(0);
  await app.press("attachment-preview-attachment-drop-1");
  await app.waitFor("image-lightbox-dialog");
  await app.press("image-lightbox-close");
  await app.waitFor("image-lightbox-dialog", { state: "gone" });
  await app.press("remove-attachment-attachment-drop-1");
  expect(app.shows("attachment-preview-attachment-drop-1")).toBe(false);

  // Band 3 selectors open anchored Overlays cleanly; reasoning & context live in the model picker submenu.
  expect(app.shows("reasoning-picker")).toBe(false);
  await app.press("bot-capsule-trigger");
  await app.waitFor("text:Fast model");
  await app.hover("label:model-option-cfg-primary");
  await app.waitFor("id:model-config-side-panel");
  await app.waitFor("reasoning-option-high");
  await app.waitFor("context-option-300000");

  await app.press("agent-picker");
  expect(app.shows("id:model-config-side-panel")).toBe(false);
  await app.waitFor("agent-option-Standard");
  expect(app.shows("agent-option-Minimal")).toBe(true);
  expect(app.shows("agent-option-Ultimate")).toBe(true);
  expect(app.shows("agent-option-Creative")).toBe(true);
  expect(app.texts()).not.toContain("Agents");
  expect(app.texts()).not.toContain("The next turn in this session runs with your selected agent.");

  // Rarely used controls live in the composer's "+" menu.
  await app.press("composer-plus");
  await app.waitFor("attach-image-file");
  const plus = app.layout("composer-plus")!;
  const menuItem = app.layout("attach-image-file")!;
  expect(menuItem.x).toBeGreaterThanOrEqual(plus.x);
  expect(menuItem.x).toBeLessThanOrEqual(plus.x + plus.width);
  expect(menuItem.y + menuItem.height).toBeLessThan(plus.y);
  await app.press("Actions");
  await app.waitFor("Commit");
});

test("permission card and interactive question options answer blocking host interactions", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await openSession(app, "NSH skeleton");
  await app.waitFor("Wants to run");
  expect(app.texts()).toContain("cargo test -p openbitfun-desktop");

  await app.press("Allow once");
  expect(backend.calls.find(call => call.action === "respond_permission")?.request).toMatchObject({
    requestId: "perm-1",
    reply: "once",
  });
  expect(app.texts()).not.toContain("Wants to run");

  await app.host.send("openbitfun.event", {
    event: "backend-event-toolawaitinguserinput",
    payload: {
      toolId: "tool-tauri-q",
      sessionId: "session-1",
      questions: {
        questions: [
          {
            question: "Pick a target",
            header: "Target",
            multiSelect: false,
            options: [
              { label: "Desktop", description: "Local Tauri workspace" },
              { label: "Remote", description: "SSH host" },
            ],
          },
        ],
        responseHostNowMs: 1,
        responseDeadlineMs: 0,
      },
    },
  });
  await app.waitFor("Pick a target");
  await app.press("id:question-tool-tauri-q-0-Desktop");
  await app.press("Send answer");
  expect(backend.userAnswers).toEqual([
    { toolId: "tool-tauri-q", answers: { "0": "Desktop" }, sessionId: "session-1" },
  ]);
});

test("AskUser question drafts stay on their source device across a split and swap", async () => {
  const backend = createBackend();
  const questions = (name: string) => ({ questions: [
    { question: `${name} targets?`, header: "Targets", multiSelect: true,
      options: [{ label: `${name} standard`, description: "Known target" }, { label: "Other" }] },
    { question: `${name} release channel?`, header: "Channel", multiSelect: false,
      options: [{ label: `${name} Stable` }] },
  ] });
  const pending = new Map<string, ReturnType<typeof questions>>();
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const call = data as { action?: string; request?: { sessionId?: string }; raw?: { sessionId?: string } };
    if (call.action === "get_session_interaction_mailbox") {
      const sessionId = call.request?.sessionId ?? "";
      const payload = pending.get(sessionId);
      return { ok: true, value: { sessionId, userQuestions: { revision: 1,
        questions: payload ? [{ toolId: "shared-tool", questions: payload }] : [] } } };
    }
    if (call.action === "submit_user_answers") pending.delete(call.raw?.sessionId ?? "");
    return invoke(data);
  };
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: { revision: 1, full: true, removedDeviceIds: [], devices: [
      fleetDeviceRow("dev-a", "Entry", [{ workspaceId: "ws-a", name: "Entry project", rootPath: "/entry",
        sessions: [fleetSessionRow("dev-a", "ws-a", "s-a1", "Entry session")] }], { isClientDevice: true }),
      fleetDeviceRow("dev-b", "Owner", [{ workspaceId: "ws-b", name: "Owner project", rootPath: "/owner",
        sessions: [fleetSessionRow("dev-b", "ws-b", "s-b1", "Owner session")] }]),
    ] },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, platform: "web", host: { handlers: host.handlers } });
  await app.press("id:sidebar-session-s-a1");
  await app.press("id:session-split-toggle");
  await app.waitFor("id:secondary-session-pane");
  await app.press("id:sidebar-session-s-b1");
  const prompt = (deviceId: string, sessionId: string, name: string) => JSON.stringify({
    jsonrpc: "2.0", method: "event",
    params: { seq: 1, origin: deviceId, event: "backend-event-toolawaitinguserinput",
      payload: { toolId: "shared-tool", sessionId, questions: questions(name) } },
  });
  pending.set("s-a1", questions("Entry"));
  pending.set("s-b1", questions("Owner"));
  await app.host.send("openbitfun.obpFrames", [prompt("dev-a", "s-a1", "Entry"), prompt("dev-b", "s-b1", "Owner")]);
  const main = "id:primary-session-pane";
  const split = "id:secondary-session-pane";
  await app.waitFor(`${main} >> text:Entry targets?`);
  await app.waitFor(`${split} >> text:Owner targets?`);
  expect(app.shows(`${main} >> text:Owner targets?`)).toBe(false);
  expect(app.shows(`${split} >> text:Entry targets?`)).toBe(false);
  expect(app.enabled(`${split} >> id:question-next-shared-tool`)).toBe(false);

  await app.press(`${main} >> label:Entry standard`);
  await app.press(`${split} >> id:question-shared-tool-0-Other`);
  await app.press(`${split} >> id:question-shared-tool-0-other`);
  await app.type(`${split} >> id:question-shared-tool-0-text`, "  extra target  ");
  expect(app.shows(`${split} >> text:2 of 3 selected`)).toBe(true);
  await app.press(`${split} >> id:question-next-shared-tool`);
  await app.waitFor(`${split} >> text:Owner release channel?`);
  await app.press(`${split} >> id:question-prev-shared-tool`);
  expect(app.value(`${split} >> id:question-shared-tool-0-text`)).toBe("  extra target  ");
  expect(host.fleetCalls.filter(call => call.command === "start_user_question_interaction")).toEqual([
    { target: "dev-a", command: "start_user_question_interaction", args: { request: { sessionId: "s-a1", toolId: "shared-tool" } } },
    { target: "dev-b", command: "start_user_question_interaction", args: { request: { sessionId: "s-b1", toolId: "shared-tool" } } },
  ]);
  const sends = () => host.fleetCalls.filter(call => call.command === "submit_user_answers");
  expect(sends()).toEqual([]);

  await app.hover("id:split-divider-proximity-left");
  await app.press("split-divider-swap");
  await app.waitFor(`${main} >> text:Owner targets?`);
  expect(app.value(`${main} >> id:question-shared-tool-0-text`)).toBe("  extra target  ");
  await app.press(`${main} >> id:question-next-shared-tool`);
  await app.press(`${main} >> label:Owner Stable`);
  await app.press(`${main} >> id:question-send-shared-tool`);
  await app.waitUntil(() => sends().length === 1);
  expect(sends()[0]).toMatchObject({ target: "dev-b", args: {
    toolId: "shared-tool", sessionId: "s-b1", answers: { "0": ["Other", "extra target"], "1": "Owner Stable" },
  } });
  await app.press(`${split} >> id:question-next-shared-tool`);
  await app.press(`${split} >> label:Entry Stable`);
  await app.press(`${split} >> id:question-send-shared-tool`);
  await app.waitUntil(() => sends().length === 2);
  expect(sends()[1]).toMatchObject({ target: "dev-a", args: {
    toolId: "shared-tool", sessionId: "s-a1", answers: { "0": ["Entry standard"], "1": "Entry Stable" },
  } });
});

test("sessions scene repaints reactively across the shared dark and light palettes", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", {
    ...DESKTOP,
    host: { handlers: backend.handlers },
    colorScheme: "dark",
  });

  await openSession(app, "NSH skeleton");
  // The idle shortcut hint is gone (visual spec §5); a folded tool row's target is muted text too.
  await app.press("label:explore-group-explore:tool:turn-1-0-tool-0");
  await app.waitFor("NavPanel.tsx");
  expect(app.spanStyle("NavPanel.tsx").color).toBe("#858585ff");

  await app.press("Settings");
  // Settings opens on General; the scheme lives on the Appearance page.
  await app.press("nav-settings-page-appearance");
  await app.waitFor("appearance-follow-system");
  await app.press("appearance-follow-system");
  await app.waitFor("appearance-swatch-openbitfun-light");
  await app.press("appearance-swatch-openbitfun-light");
  // The persistent settings button returns the sidebar to the session tree.
  await app.press("Settings");
  await openSession(app, "NSH skeleton");
  await app.waitFor("NavPanel.tsx");
  expect(app.spanStyle("NavPanel.tsx").color).toBe("#6a6a6aff");
});

test("rename sends the whole session record the host deserializes", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("thread-actions-trigger");
  await app.press("Rename");
  expect(app.value("session-rename")).toBe("NSH skeleton");
  await app.clear("session-rename");
  await app.type("session-rename", "Renamed session");
  await app.press("Save");
  const request = backend.calls.find(call => call.action === "save_session_metadata")?.request as
    | { metadata: Record<string, unknown>; fields: string[] }
    | undefined;
  expect(request?.fields).toEqual(["sessionName"]);
  expect(request?.metadata).toMatchObject({
    sessionId: "session-1",
    sessionName: "Renamed session",
    agentType: "Standard",
    status: "active",
  });
  for (const field of ["modelName", "createdAt", "lastActiveAt", "turnCount", "messageCount", "toolCallCount"]) {
    expect(field in (request?.metadata ?? {})).toBe(true);
  }
  // Fields this surface adds while normalizing never reach the host record.
  expect("persistedStatus" in (request?.metadata ?? {})).toBe(false);
});

test("a persisted round keeps its order and every tool card shows its result", async () => {
  const backend = createBackend({
    sessions: [{ sessionId: "session-ordered", sessionName: "Ordered", lastUpdated: 1763100000000, messageCount: 2, agentType: "Standard" }],
  });
  withCustomTurns(backend, {
    "session-ordered": [
      {
        turnId: "turn-o-1",
        userMessage: { id: "u", content: "Run the suite." },
        status: "completed",
        modelRounds: [
          {
            id: "round-1",
            textItems: [
              { id: "t-1", content: "Let me run the tests.", orderIndex: 0 },
              { id: "t-2", content: "All tests passed.", orderIndex: 2 },
            ],
            toolItems: [
              {
                id: "tool-1",
                toolName: "ExecCommand",
                orderIndex: 1,
                toolCall: { id: "tool-1", input: { cmd: "cargo test -p core" } },
                toolResult: { success: true, result: { output: "test result: ok. 12 passed", exit_code: 0 } },
              },
              {
                id: "tool-2",
                toolName: "Read",
                orderIndex: 3,
                toolCall: { id: "tool-2", input: { file_path: "/repo/missing.rs" } },
                toolResult: { success: false, result: null, error: "No such file" },
              },
            ],
          },
        ],
      },
    ],
  });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "Ordered");
  await app.waitFor("All tests passed.");
  // Only plain text shows at top level; tool calls fold in their chronological positions.
  expect(app.texts()).not.toContain("cargo test -p core");
  expect(app.texts()).not.toContain("missing.rs");
  // Agent trial-and-error steps never surface alarming Failed badges on folded groups.
  expect(app.texts()).not.toContain("Failed");

  await app.press("label:explore-group-explore:tool:tool-1");
  await app.waitFor("cargo test -p core");
  const texts = app.texts();
  const before = texts.indexOf("Let me run the tests.");
  const command = texts.indexOf("cargo test -p core");
  const after = texts.indexOf("All tests passed.");
  expect(before).toBeGreaterThanOrEqual(0);
  expect(command).toBeGreaterThan(before);
  expect(after).toBeGreaterThan(command);
  // A successful exit code is a hover hint, not a mark on the row.
  expect(texts).not.toContain("exit 0");

  await app.press("tool-card-ExecCommand");
  await app.waitFor("test result: ok. 12 passed");
  expect(app.texts()).toContain("Output");

  // Expanding the group reveals the Read step and its diagnostic output neutrally without Failed/Error badges.
  await app.press("label:explore-group-explore:tool:tool-2");
  await app.waitFor("missing.rs");
  expect(app.texts()).not.toContain("Failed");
  await app.press("tool-card-Read");
  await app.waitFor("No such file");
  expect(app.texts()).toContain("Result");
  expect(app.texts()).not.toContain("Failed");
  expect(app.texts()).not.toContain("Error");
});

test("a live round cuts its text at each tool call and shows the tool's result", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Port the session list.");

  const send = (event: string, payload: Record<string, unknown>) =>
    app.host.send("openbitfun.event", { event, payload: { sessionId: "session-1", turnId: "turn-live", ...payload } });
  await send("agentic://dialog-turn-started", {});
  await send("agentic://text-chunk", { roundId: "r1", text: "First I check the build." });
  await send("agentic://tool-event", {
    roundId: "r1",
    toolEvent: { event_type: "Started", tool_id: "live-1", tool_name: "ExecCommand", params: { cmd: "cargo build" } },
  });
  await app.waitFor("label:explore-group-explore:tool:live-1");
  expect(app.texts()).toContain("Running a command…");
  await send("agentic://tool-event", {
    roundId: "r1",
    toolEvent: {
      event_type: "Completed",
      tool_id: "live-1",
      tool_name: "ExecCommand",
      result: { output: "Finished dev profile", exit_code: 0 },
      duration_ms: 1200,
    },
  });
  await send("agentic://text-chunk", { roundId: "r1", text: " The build is clean." });
  await app.waitFor("The build is clean.");
  expect(app.texts()).not.toContain("cargo build");
  await app.press("label:explore-group-explore:tool:live-1");
  await app.waitFor("cargo build");
  const texts = app.texts();
  expect(texts.indexOf("First I check the build.")).toBeLessThan(texts.indexOf("cargo build"));
  expect(texts.indexOf("cargo build")).toBeLessThan(texts.indexOf("The build is clean."));

  await app.press("tool-card-ExecCommand");
  await app.waitFor("Finished dev profile");

  await send("agentic://tool-event", {
    roundId: "r1",
    toolEvent: { event_type: "ConfirmationNeeded", tool_id: "live-2", tool_name: "CallDeferredTool",
      params: { tool_name: "Edit", args: { file_path: "/repo/live.ts", old_string: "before", new_string: "after" } } },
  });
  await app.waitFor("label:explore-group-explore:tool:live-2");
  await app.waitFor("Awaiting approval");
  await app.press("label:explore-group-explore:tool:live-2");
  await app.waitFor("id:tool-card >> label:tool-card-Edit");
  await send("agentic://tool-event", {
    roundId: "r1",
    toolEvent: { event_type: "Completed", tool_id: "live-2", tool_name: "CallDeferredTool", result: { changed: true } },
  });
  await app.waitFor("Awaiting approval", { state: "gone" });
  await app.waitFor("id:tool-card >> label:tool-card-Edit");
  expect(app.shows("label:tool-card-CallDeferredTool")).toBe(false);
});

test("a running turn keeps streaming while another session is open", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Port the session list.");

  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-1", turnId: "turn-bg", userInput: "Keep going" },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://text-chunk",
    payload: { sessionId: "session-1", turnId: "turn-bg", roundId: "r1", text: "Part one." },
  });
  await app.waitFor("Part one.");

  await openSession(app, "Terminal migration");
  await app.waitFor("Port the terminal.");
  expect(app.texts()).not.toContain("Part one.");
  // While the session is away its turn keeps arriving.
  await app.host.send("openbitfun.event", {
    event: "agentic://text-chunk",
    payload: { sessionId: "session-1", turnId: "turn-bg", roundId: "r1", text: " Part two." },
  });
  expect(app.texts().join("\n")).not.toContain("Part two.");

  await openSession(app, "NSH skeleton");
  await app.waitFor("Part one. Part two.");
  expect(app.texts()).toContain("Keep going");
});

test("a turn footer forks from that turn and opens the fork", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Port the session list.");
  await app.press("fork-turn-turn-1");
  expect(backend.calls.find(call => call.action === "fork_session")?.request).toMatchObject({
    source_session_id: "session-1",
    source_turn_id: "turn-1",
    workspace_id: "workspace-1",
  });
  // The fork the host answered with is the session now open.
  await app.waitFor("Fork of turn-1");
  await app.waitUntil(() =>
    backend.calls.some(call => call.action === "get_session_transcript_view" && (call.request as { session_id?: string })?.session_id === "session-fork"),
  );
});

test("a followed external session keeps the draft until the owner reports the viewed turn", async () => {
  const backend = createBackend({
    sessions: [{
      sessionId: "session-external",
      sessionName: "Imported Codex thread",
      lastUpdated: 1763100000000,
      messageCount: 2,
      agentType: "Standard",
      customMetadata: {
        importedFrom: "codex",
        externalHistoryPending: true,
        externalHistoryMode: "follow",
      },
    }],
  });
  withCustomTurns(backend, {
    "session-external": [{
      id: "external-turn-1",
      turnId: "external-turn-1",
      userMessage: { id: "external-user-1", content: "Inspect the repository." },
      modelRounds: [{ assistantMessage: { id: "external-assistant-1", content: "The repository is ready." } }],
    }],
  });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await openSession(app, "Imported Codex thread");
  await app.waitFor("The repository is ready.");
  await app.type("composer", "Continue from the imported history.");
  await app.press("Send");
  await app.waitFor("Open the source history before continuing.");
  expect(composerValue(app)).toBe("Continue from the imported history.");
  expect(backend.calls.some(call => call.action === "submit_user_message" || call.action === "fork_session")).toBe(false);
});

test("a browser composer honors the runtime's saved permission selector setting", async () => {
  const backend = createBackend();
  backend.handlers["openbitfun.invoke"]({
    action: "set_config",
    request: { path: "app.flow_chat.show_permission_mode_control", value: false },
  });
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: { revision: 1, full: true, removedDeviceIds: [], devices: [
      fleetDeviceRow("dev-a", "Runtime", [{ workspaceId: "workspace-1", name: "Project", rootPath: "/repo",
        sessions: [fleetSessionRow("dev-a", "workspace-1", "session-1", "NSH skeleton")] }], { isClientDevice: true }),
    ] },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, platform: "web", host: { handlers: host.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("composer");
  await app.waitUntil(() => host.fleetCalls.some(call => call.command === "get_permission_settings"));
  expect(app.shows("permission-mode-pill")).toBe(false);
  expect(app.shows("permission-mode-warning")).toBe(false);

  await app.press("Settings");
  await app.press("nav-settings-page-permissions");
  await app.waitFor("Composer switch off");
  await app.press("permission-mode-control");
  await app.waitFor("Composer switch on");
  await app.waitFor("text:Permission mode selector enabled in the composer.");
  await app.press("Settings");
  await openSession(app, "NSH skeleton");
  await app.waitFor("permission-mode-pill");
  await app.press("Settings");
  await app.press("nav-settings-page-permissions");
  await app.waitFor("Composer switch on");
  expect(app.shows("text:Permission mode selector enabled in the composer.")).toBe(false);
  expect(host.fleetCalls).toContainEqual({ target: "dev-a", command: "set_config", args: {
    request: { path: "app.flow_chat.show_permission_mode_control", value: true },
  } });
  expect(host.pageHostCalls).toEqual([]);
});

test("the permission pill writes the session's mode", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("composer-plus");

  // Permission mode is not duplicated inside the "+" menu.
  await app.press("composer-plus");
  await app.waitFor("attach-image-file");
  expect(app.texts()).not.toContain("Permission mode for this session");
  expect(app.shows("composer-plus-new-session")).toBe(true);
  await app.press("composer-plus");

  // Pressing the composer shield opens the popover right-aligned over itself, and the button icon follows the active mode.
  await app.waitFor("permission-mode-pill");
  expect(app.shows("id:permission-mode-icon-shield")).toBe(true);
  await app.press("permission-mode-pill");
  await app.waitFor("label:permission-mode-popover-end");
  const permBtn = app.layout("permission-mode-pill")!;
  const permPop = app.layout("id:permission-mode-surface")!;
  expect(Math.abs((permPop.x + permPop.width) - (permBtn.x + permBtn.width))).toBeLessThanOrEqual(1);
  expect(Math.abs((permPop.y + permPop.height) - (permBtn.y - 6))).toBeLessThanOrEqual(1);
  const fullAccessDescription = "Runs tools without asking, within the deny rules";
  expect(app.texts()).not.toContain(fullAccessDescription);
  await app.hover("permission-mode-full_access");
  await app.waitFor(fullAccessDescription);
  await app.press("permission-mode-full_access");
  expect(backend.calls.find(call => call.action === "update_session_permission_mode")?.request).toMatchObject({
    sessionId: "session-1",
    mode: "full_access",
    workspaceId: "workspace-1",
  });
  await app.waitFor("permission-mode-warning");
  expect(app.shows("id:permission-mode-icon-shield-alert")).toBe(true);

  // Toggling the warning button opens and closes right-aligned over itself, and switching across auto / ask updates the icon.
  await app.press("permission-mode-warning");
  await app.waitFor("label:permission-mode-popover-end");
  await app.press("permission-mode-warning");
  await app.waitFor("id:permission-mode-surface", { state: "gone" });

  await app.press("permission-mode-warning");
  await app.waitFor("label:permission-mode-popover-end");
  await app.press("permission-mode-auto");
  await app.waitFor("permission-mode-pill");
  expect(app.shows("id:permission-mode-icon-shield-check")).toBe(true);

  await app.press("permission-mode-pill");
  await app.waitFor("label:permission-mode-popover-end");
  await app.press("permission-mode-ask");
  await app.waitFor("permission-mode-pill");
  expect(app.shows("id:permission-mode-icon-shield")).toBe(true);
});

test("composer + menu creates a new session in the current workspace via the shared workspace handler", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("composer-plus");

  await app.press("composer-plus");
  await app.waitFor("composer-plus-new-session");
  await app.press("composer-plus-new-session");
  await app.waitUntil(() => backend.calls.some(call => call.action === "create_session"));
  expect(backend.calls.find(call => call.action === "create_session")?.request).toMatchObject({
    workspaceId: "workspace-1",
  });
  await app.waitFor("How can I help today?");
});

test("a user message rolls back without resending", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Add the plan and fix the imports.");
  await app.press("id:message-actions-turn-2");
  await app.press("Rollback to before this turn");
  await app.waitFor("Rollback to before turn 2?");
  const dialogTitle = app.layout("text:Rollback to before turn 2?")!;
  const confirmButton = app.layout("id:message-history-confirm")!;
  expect(dialogTitle.x).toBeGreaterThan(400);
  expect(dialogTitle.y).toBeGreaterThan(250);
  expect(confirmButton.x).toBeGreaterThan(400);
  expect(confirmButton.y).toBeGreaterThan(250);
  expect(app.shows("Undo all file modifications from that turn onwards")).toBe(true);
  expect(app.shows("Delete that turn and all following dialog records (irreversible)")).toBe(true);
  expect(app.shows("rerun-input")).toBe(false);
  expect(backend.actions()).not.toContain("rollback_session_to_turn");
  await app.press("id:message-history-cancel");
  expect(backend.actions()).not.toContain("rollback_session_to_turn");

  await app.press("id:message-actions-turn-2");
  await app.press("Rollback to before this turn");
  await app.press("id:message-history-confirm");
  await app.waitUntil(() => backend.actions().includes("rollback_session_to_turn"));
  expect(backend.calls.find(call => call.action === "rollback_session_to_turn")?.request).toMatchObject({
    sessionId: "session-1",
    targetTurnId: "turn-2",
    workspaceId: "workspace-1",
    requireIdle: true,
    expectedStorageTurnIndex: 1,
  });
  await app.waitUntil(() => composerValue(app) === "Add the plan and fix the imports.");
  expect(backend.actions()).not.toContain("submit_user_message");
});

test("rollback from a split pane reloads the owning device and restores only that pane's draft", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  let committed = false;
  backend.handlers["openbitfun.invoke"] = data => {
    const args = data as { action?: string; request?: Record<string, unknown> };
    if (args.action === "rollback_session_to_turn") {
      committed = true;
      return { ok: true, value: { status: "completed", composer: { kind: "replace", text: "Restore from the owner" } } };
    }
    if (args.action === "get_session_transcript_view" && args.request?.session_id === "remote-owner-session") {
      return { ok: true, value: {
        sessionId: "remote-owner-session", mode: "full", hasEarlier: false,
        turns: committed ? [] : [{
          turnId: "remote-turn-1", turnIndex: 0, kind: "user_dialog", status: "done", settled: true,
          user: { id: "remote-owner-user", text: "Remove only this turn", timestampMs: 1763150000000 },
          items: [], startTimeMs: 1763150000000, assistantTimestampMs: 1763150001000,
        }],
      } };
    }
    return invoke(data);
  };
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: { revision: 1, full: true, removedDeviceIds: [], devices: [
      fleetDeviceRow("dev-a", "Entry", [{ workspaceId: "workspace-1", name: "Entry project", rootPath: "/entry",
        sessions: [fleetSessionRow("dev-a", "workspace-1", "session-1", "Entry session")] }], { isClientDevice: true }),
      fleetDeviceRow("dev-b", "Owner", [{ workspaceId: "owner-workspace", name: "Owner project", rootPath: "/owner",
        sessions: [fleetSessionRow("dev-b", "owner-workspace", "remote-owner-session", "Owner session")] }]),
    ] },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, platform: "web", host: { handlers: host.handlers } });
  await app.press("id:sidebar-session-session-1");
  await app.type("composer", "Keep this primary draft.");
  await app.press("id:session-split-toggle");
  await app.waitFor("id:secondary-session-pane");
  await app.press("id:sidebar-session-remote-owner-session");
  await app.press("id:secondary-session-pane >> id:message-actions-remote-turn-1");
  await app.press("Rollback to before this turn");
  await app.press("id:message-history-confirm");
  await app.waitUntil(() => composerValue(app, "secondary-composer") === "Restore from the owner");
  expect(app.shows("Remove only this turn")).toBe(false);
  expect(composerValue(app)).toBe("Keep this primary draft.");
  expect(host.fleetCalls.find(call => call.command === "rollback_session_to_turn")).toMatchObject({
    target: "dev-b",
    args: { request: {
      sessionId: "remote-owner-session", targetTurnId: "remote-turn-1", workspaceId: "owner-workspace",
      expectedStorageTurnIndex: 0, requireIdle: true,
    } },
  });
});

test("a refused user-message rollback keeps the draft and reports the host error", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    if ((data as { action?: string }).action === "rollback_session_to_turn") {
      return { ok: false, error: "Rollback is unsupported for this remote workspace" };
    }
    return invoke(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "Keep this draft");
  await app.press("id:message-actions-turn-2");
  await app.press("Rollback to before this turn");
  await app.press("id:message-history-confirm");
  await app.waitFor("Rollback failed: Rollback is unsupported for this remote workspace");
  expect(composerValue(app)).toBe("Keep this draft");
  expect(app.shows("Add the plan and fix the imports.")).toBe(true);
  expect(backend.actions()).not.toContain("submit_user_message");
});

test("user-message rollback through the fleet runs on the session's device", async () => {
  const backend = createBackend();
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: {
      revision: 1, full: true, removedDeviceIds: [],
      totals: { running: 0, waiting: 0, unread: 0 },
      devices: [
        fleetDeviceRow("dev-b", "Linux builder", [{
          workspaceId: "workspace-1", name: "openbitfun", rootPath: "/srv/repo",
          sessions: [fleetSessionRow("dev-b", "workspace-1", "session-1", "NSH skeleton")],
        }], { hostKind: "cli" }),
      ],
    },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("id:message-actions-turn-2");
  await app.press("Rollback to before this turn");
  await app.press("id:message-history-confirm");
  await app.waitUntil(() => composerValue(app) === "Add the plan and fix the imports.");
  expect(host.fleetCalls.find(call => call.command === "rollback_session_to_turn")).toMatchObject({
    target: "dev-b",
    args: { request: { sessionId: "session-1", targetTurnId: "turn-2", workspaceId: "workspace-1", requireIdle: true } },
  });
  expect(backend.actions()).not.toContain("submit_user_message");
});

test("editing a user message rolls back to that turn and reruns it", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Add the plan and fix the imports.");
  await app.press("id:message-actions-turn-2");
  await app.press("Edit Message");
  await app.waitFor("id:user-message-edit");
  expect(app.shows("id:message-actions-turn-2")).toBe(false);
  expect(app.shows("id:user-message-surface-turn-2|user|Add the plan and fix the imports.")).toBe(false);
  expect(app.layout("id:user-message-edit")?.width).toBe(app.layout("id:chat-composer-surface")?.width);
  await app.waitFor("text:Add the plan and fix the imports.");
  await app.press("id:message-edit-save");
  await app.waitFor("id:user-message-edit", { state: "gone" });
  expect(backend.actions()).not.toContain("rollback_session_to_turn");

  await app.press("id:message-actions-turn-2");
  await app.press("Edit Message");
  await app.type("rerun-input", " Keep the plan short.");
  await app.keyboard.press("enter");
  await app.waitFor("Edit and rerun from turn 2?");
  expect(app.shows("Start a new turn with the edited message")).toBe(true);
  expect(backend.actions()).not.toContain("rollback_session_to_turn");
  await app.press("id:message-history-cancel");
  await app.waitFor("Edit and rerun from turn 2?", { state: "gone" });
  await app.waitFor("text:Add the plan and fix the imports. Keep the plan short.");
  expect(backend.actions()).not.toContain("rollback_session_to_turn");

  await app.press("id:message-edit-save");
  await app.press("id:message-history-confirm");
  expect(backend.calls.find(call => call.action === "rollback_session_to_turn")?.request).toMatchObject({
    sessionId: "session-1",
    targetTurnId: "turn-2",
    workspaceId: "workspace-1",
    requireIdle: true,
    expectedStorageTurnIndex: 1,
  });
  await app.waitUntil(() => backend.actions().includes("submit_user_message"));
  expect(backend.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({
    sessionId: "session-1",
    text: "Add the plan and fix the imports. Keep the plan short.",
  });
  expect(backend.actions().filter(action => action === "rollback_session_to_turn")).toHaveLength(1);
  expect(backend.actions().filter(action => action === "submit_user_message")).toHaveLength(1);
});

test("edit and rerun reloads the owner's history without sending when rollback needs recovery", async () => {
  const backend = createBackend();
  const base = backend.handlers["openbitfun.invoke"];
  let rollbackRequested = false;
  let reloaded = false;
  backend.handlers["openbitfun.invoke"] = data => {
    const action = (data as { action?: string }).action;
    if (action === "rollback_session_to_turn") {
      rollbackRequested = true;
      return { ok: true, value: { status: "recovery_required", reason: "snapshot recovery pending" } };
    }
    if (action === "get_session_transcript_view" && rollbackRequested) reloaded = true;
    return base(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("id:message-actions-turn-2");
  await app.press("Edit Message");
  await app.type("rerun-input", " Keep the plan short.");
  await app.press("id:message-edit-save");
  await app.press("id:message-history-confirm");
  await app.waitFor("Rollback requires recovery: snapshot recovery pending");
  expect(reloaded).toBe(true);
  expect(backend.actions()).not.toContain("submit_user_message");
  await app.waitFor("text:Add the plan and fix the imports. Keep the plan short.");
});

test("turn footers show reported cache tokens, including zero, and omit unavailable counts", async () => {
  const backend = createBackend();
  withCustomTurns(backend, {
    "session-1": [1200, 0, undefined].map((cachedTokens, index) => ({
      turnId: `turn-cache-${index}`,
      status: "completed",
      userMessage: { content: `Question ${index}` },
      modelRounds: [{ assistantMessage: { content: `Answer ${index}` } }],
      tokenUsage: { inputTokens: 9800, outputTokens: 73, totalTokens: 9873, cachedTokens },
    })),
  });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("label:turn-footer-turn-cache-0 >> text:9.8K in · 73 out · 1.2K cached");
  await app.waitFor("label:turn-footer-turn-cache-1 >> text:9.8K in · 73 out · 0 cached");
  await app.waitFor("label:turn-footer-turn-cache-2 >> text:9.8K in · 73 out");
});

test("the context ring restores the owner's reading and shows its details on hover", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const response = invoke(data) as { ok: boolean; value?: Record<string, unknown> };
    const { action } = data as { action?: string };
    if (action === "get_session_transcript_view" && response.ok) {
      return { ...response, value: { ...response.value, contextUsage: { used: 32000, max: null } } };
    }
    if (action === "get_session_model_target" && response.ok) {
      return { ...response, value: { ...response.value, contextWindowOverride: 128000 } };
    }
    return response;
  };
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "entry" },
    navigator: { revision: 1, full: true, removedDeviceIds: [], devices: [
      fleetDeviceRow("peer", "CLI host", [{
        workspaceId: "workspace-1", name: "openbitfun", rootPath: "/repo",
        sessions: [fleetSessionRow("peer", "workspace-1", "session-1", "NSH skeleton")],
      }], { hostKind: "cli" }),
    ] },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("context-usage");
  // Another device may publish a reading for the same session id.
  await app.host.send("openbitfun.obpFrames", [JSON.stringify({
    jsonrpc: "2.0", method: "event",
    params: { seq: 1, origin: "entry", event: "agentic://token-usage-updated",
      payload: { sessionId: "session-1", inputTokens: 42 } },
  })]);
  await app.hover("context-usage");
  await app.waitFor("32.0K of 128K tokens (25%)");
  expect(app.shows("Last reply: 300 tokens")).toBe(false);
  expect(app.shows("Cached: 1.2K tokens")).toBe(false);
  await app.hover("composer");
  await app.waitFor("32.0K of 128K tokens (25%)", { state: "gone" });
});

test("the context ring reports the window the host measured", async () => {
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  const usageRequests: unknown[] = [];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
    if (args.action === "get_session_usage_report") {
      usageRequests.push(args.request);
      return {
        ok: true,
        transport: "dev",
        value: {
          sessionId: "session-1",
          contextEstimate: {
            capturedAt: 1,
            composition: {
              systemPrompt: 400,
              rules: 100,
              toolDefinitions: 250,
              skills: 50,
              mcpTools: 0,
              subagentDefinitions: 0,
              summarizedConversation: 100,
              conversation: 300,
              contextWindow: 128000,
            },
          },
        },
      };
    }
    return baseInvoke(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Port the session list.");
  expect(app.shows("context-usage")).toBe(false);
  await app.host.send("openbitfun.event", {
    event: "agentic://token-usage-updated",
    payload: { sessionId: "session-1", turnId: "t", inputTokens: 1200, outputTokens: 300, maxContextTokens: 128000, isSubagent: false },
  });
  await app.waitFor("context-usage");
  await app.press("context-usage");
  await app.waitFor("1.2K of 128K tokens (1%)");
  await app.waitFor("id:context-breakdown-conversation");

  // Context popover anchors directly over the context ring button (not forced to the outer composer card).
  const ring = app.layout("context-usage")!;
  const popover = app.layout("id:context-usage-surface")!;
  expect(Math.abs((popover.x + popover.width) - (ring.x + ring.width))).toBeLessThanOrEqual(1);
  expect(Math.abs((popover.y + popover.height) - (ring.y - 6))).toBeLessThanOrEqual(1);

  // Composition breakdown reads the fast `contextOnly` estimate from the host and renders every non-zero segment.
  expect(usageRequests.at(-1)).toMatchObject({
    session_id: "session-1",
    workspace_id: "workspace-1",
    context_estimate: { includeContents: false, contextOnly: true },
  });
  expect(app.shows("id:context-breakdown-systemRules")).toBe(true);
  expect(app.shows("id:context-breakdown-toolsSkills")).toBe(true);
  expect(app.shows("id:context-breakdown-summary")).toBe(true);
  expect(app.shows("id:context-breakdown-conversation")).toBe(true);

  // Segments sit inside one unified capsule fill with a tight 1px hairline seam between adjacent slices.
  const meterFill = app.layout("id:context-usage-meter-fill")!;
  const segSys = app.layout("id:context-meter-seg-systemRules")!;
  const segTools = app.layout("id:context-meter-seg-toolsSkills")!;
  const segConv = app.layout("id:context-meter-seg-conversation")!;
  expect(Math.abs(segSys.x - meterFill.x)).toBeLessThanOrEqual(1);
  expect(Math.abs((segTools.x - (segSys.x + segSys.width)) - 1)).toBeLessThanOrEqual(0.5);
  expect(Math.abs((segConv.x + segConv.width) - (meterFill.x + meterFill.width))).toBeLessThanOrEqual(1);

  // Bidirectional hover cross-highlighting between breakdown rows and segmented capsule slices.
  await app.hover("id:context-breakdown-toolsSkills");
  expect(app.accessibility("id:context-breakdown-toolsSkills")?.selected).toBe(true);
  expect(app.accessibility("id:context-meter-seg-toolsSkills")?.selected).toBe(true);
  expect(app.accessibility("id:context-meter-seg-conversation")?.selected).toBe(false);

  await app.hover("id:context-meter-seg-conversation");
  expect(app.accessibility("id:context-meter-seg-conversation")?.selected).toBe(true);
  expect(app.accessibility("id:context-breakdown-conversation")?.selected).toBe(true);
  expect(app.accessibility("id:context-breakdown-toolsSkills")?.selected).toBe(false);

  await app.hover("id:context-compact-button");
  expect(app.accessibility("id:context-breakdown-conversation")?.selected).toBe(false);
  expect(app.accessibility("id:context-meter-seg-conversation")?.selected).toBe(false);

  // Manual compaction button runs the shared host `compact` command and dismisses the popover.
  await app.waitFor("id:context-compact-button");
  await app.press("id:context-compact-button");
  await app.waitFor("id:context-usage-surface", { state: "gone" });
  expect(backend.calls.find(call => call.action === "execute_session_command")?.request).toMatchObject({
    sessionId: "session-1",
    id: "compact",
    workspaceId: "workspace-1",
  });
});

test("a split child restores its own context usage and keeps live updates in its narrow menu", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const response = invoke(data) as { ok: boolean; value?: Record<string, unknown> };
    const { action, request } = data as { action?: string; request?: { session_id?: string } };
    if (action !== "get_session_transcript_view" || !response.ok) return response;
    const used = request?.session_id === "session-2" ? 16_000 : 32_000;
    return { ...response, value: { ...response.value, contextUsage: { used, max: 128_000 } } };
  };
  const app = await open("../App.tsx", { ...DESKTOP, width: 1600, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("id:session-split-toggle");
  await app.waitFor("secondary-context-usage");
  await app.hover("secondary-context-usage");
  await app.waitFor("16.0K of 128K tokens (13%)");
  await app.host.send("openbitfun.event", {
    event: "agentic://token-usage-updated",
    payload: { sessionId: "session-2", inputTokens: 64_000, maxContextTokens: 128_000, isSubagent: true },
  });
  await app.waitFor("64.0K of 128K tokens (50%)");
  await app.hover("context-usage");
  await app.waitFor("32.0K of 128K tokens (25%)");
  await app.drag("session-split-handle", { x: 350 });
  await app.waitFor("secondary-context-usage", { state: "gone" });
  await app.press("secondary-composer-plus");
  await app.press("secondary-context-usage");
  await app.waitFor("64.0K of 128K tokens (50%)");
});

test("slash commands run the host command instead of sending a turn", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Port the session list.");

  // The menu is the host's list, the one the IM bots offer too.
  await app.waitUntil(() => backend.actions().includes("list_session_commands"));
  await app.type("composer", "/co");
  await app.waitFor("slash-command-compact");
  await app.press("slash-command-compact");
  expect(backend.calls.find(call => call.action === "execute_session_command")?.request).toMatchObject({
    sessionId: "session-1",
    id: "compact",
    workspaceId: "workspace-1",
  });
  expect(composerValue(app)).toBe("");

  await app.type("composer", "/prune 1");
  await app.submit("composer");
  await app.waitFor("Recent turns kept: 1. Earlier user messages kept: 2. Images replaced: 3.");
  expect(backend.calls.filter(call => call.action === "execute_session_command").at(-1)?.request)
    .toMatchObject({ sessionId: "session-1", id: "prune", arg: "1" });
  await app.type("composer", "/reload skills");
  await app.submit("composer");
  const reload = backend.calls.filter(call => call.action === "execute_session_command").at(-1);
  expect(reload?.request).toMatchObject({ sessionId: "session-1", id: "reload", arg: "skills" });
  await app.type("composer", "/init");
  await app.submit("composer");
  await app.waitFor("Writing AGENTS.md");
  expect(backend.calls.filter(call => call.action === "execute_session_command").at(-1)?.request)
    .toMatchObject({ sessionId: "session-1", id: "init", workspaceId: "workspace-1" });
  expect(backend.actions()).not.toContain("submit_user_message");
  // The per-command host calls the composer used to choose itself are gone.
  expect(backend.actions()).not.toContain("compact_session");
  expect(backend.actions()).not.toContain("reload_session_context");
});

test("a host without session commands says so instead of listing a client copy", async () => {
  const backend = createBackend();
  const handlers = {
    ...backend.handlers,
    "openbitfun.invoke": (data: unknown) => {
      const action = (data as { action?: string })?.action;
      if (action === "list_session_commands" || action === "execute_session_command") {
        return { ok: false, error: `Command not found: ${action}` };
      }
      return backend.handlers["openbitfun.invoke"]!(data);
    },
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Port the session list.");
  await app.type("composer", "/");
  await app.waitFor("Update OpenBitFun on the session’s device to use this command.");
  expect(app.shows("slash-command-compact")).toBe(false);
  await app.type("composer", "prune 0");
  await app.submit("composer");
  expect(backend.actions()).not.toContain("submit_user_message");
});

test("the host decides whether a mid-turn message steers or queues", async () => {
  const backend = createBackend({ hostQueue: true });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Port the session list.");

  backend.setRunningTurn("session-1", "turn-9");
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-1", turnId: "turn-9" },
  });
  await app.waitFor("Queue follow-up…");
  // Empty composer during a running turn shows Stop, not Send.
  expect(app.shows("Stop")).toBe(true);
  expect(app.shows("Send")).toBe(false);

  // Typing replaces Stop with the normal Send button (no extra Steer / Queue pills).
  await app.type("composer", "Then the docs");
  expect(app.shows("Send")).toBe(true);
  expect(app.shows("Stop")).toBe(false);
  expect(app.texts()).not.toContain("Steer");
  expect(app.texts()).not.toContain("Queue");

  // Default policy is `queue`; the composer sends without an override and the host queues it.
  await app.press("Send");
  await app.waitFor("Then the docs");
  expect(backend.userMessages[0]).toMatchObject({ sessionId: "session-1", outcome: "queued", text: "Then the docs" });
  const queued = backend.calls.find(call => call.action === "submit_user_message")?.request as Record<string, unknown>;
  expect(queued).toMatchObject({ sessionId: "session-1", text: "Then the docs", workspaceId: "workspace-1" });
  expect(queued.sendDuringTurn).toBeUndefined();
  expect(composerValue(app)).toBe("");
  // After sending clears the composer, the Stop button returns while the turn is still running.
  expect(app.shows("Stop")).toBe(true);
  // No client-side queue copy and no client steering call.
  expect(backend.actions()).not.toContain("steer_dialog_turn");
  expect(app.storage()["openbitfun.nsh.pending-queue.v1"]).toBeUndefined();
});

test("each running split composer shows the send policy of its own device", async () => {
  const host = fleetObpHost(createBackend(), {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: { revision: 1, full: true, removedDeviceIds: [], devices: [
      fleetDeviceRow("dev-a", "Entry", [{ workspaceId: "ws-a", name: "Entry project", rootPath: "/entry",
        sessions: [fleetSessionRow("dev-a", "ws-a", "s-a1", "Entry session")] }], { isClientDevice: true }),
      fleetDeviceRow("dev-b", "Peer", [{ workspaceId: "ws-b", name: "Peer project", rootPath: "/peer",
        sessions: [fleetSessionRow("dev-b", "ws-b", "s-b1", "Peer session")] }]),
    ] },
  });
  const send = host.handlers["openbitfun.obpSend"];
  const policies: Record<string, string> = { "dev-a": "immediate", "dev-b": "queue" };
  host.handlers["openbitfun.obpSend"] = data => {
    const reply = send!(data);
    const frame = JSON.parse((data as { frame: string }).frame);
    const request = frame.params?.args?.request;
    if (request?.command !== "get_config" || request.args?.request?.path !== "app.flow_chat.send_during_turn") return reply;
    return [JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: policies[request.target] })];
  };
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await app.press("id:sidebar-session-s-a1");
  await app.press("id:session-split-toggle");
  await app.press("id:sidebar-session-s-b1");
  await app.waitFor("id:secondary-composer-draft");
  const running = (origin: string, sessionId: string) => JSON.stringify({
    jsonrpc: "2.0", method: "event",
    params: { seq: 1, origin, event: "agentic://dialog-turn-started", payload: { sessionId, turnId: "turn-1" } },
  });
  await app.host.send("openbitfun.obpFrames", [running("dev-a", "s-a1"), running("dev-b", "s-b1")]);
  await app.waitFor("id:primary-session-pane >> label:Steer this session");
  await app.waitFor("id:secondary-session-pane >> label:Queue follow-up…");

  await app.hover("id:split-divider-proximity-left");
  await app.press("split-divider-swap");
  await app.waitFor("id:primary-session-pane >> label:Queue follow-up…");
  await app.waitFor("id:secondary-session-pane >> label:Steer this session");

  policies["dev-a"] = "queue";
  await app.host.send("openbitfun.obpFrames", [JSON.stringify({
    jsonrpc: "2.0", method: "event",
    params: { seq: 2, origin: "dev-a", event: "agentic://openbitfun-control-applied",
      payload: { capabilityId: "setting.application.input", optionId: "send-during-turn" } },
  })]);
  await app.waitFor("id:secondary-session-pane >> label:Queue follow-up…");
});

test("stop goes through the host's stop, which picks interrupt or cancel", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Port the session list.");
  backend.setRunningTurn("session-1", "turn-9");
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-1", turnId: "turn-9" },
  });
  await app.waitFor("Queue follow-up…");
  await app.press("Stop");
  await app.waitUntil(() => backend.actions().includes("stop_dialog_turn"));
  expect(backend.calls.find(call => call.action === "stop_dialog_turn")?.request).toMatchObject({
    sessionId: "session-1",
    dialogTurnId: "turn-9",
  });
  expect(backend.actions()).not.toContain("interrupt_dialog_turn");
  expect(backend.actions()).not.toContain("cancel_dialog_turn");
});

test("unread marks are owned by the host and acknowledged without local storage", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", {
    ...DESKTOP,
    host: { handlers: backend.handlers },
  });
  await openSession(app, "NSH skeleton");
  await app.waitUntil(() => backend.seenMarks.some(mark => mark.sessionId === "session-1"));
  expect(backend.calls.find(call => call.action === "mark_session_seen")?.request).toMatchObject({
    sessionId: "session-1",
    workspaceId: "workspace-1",
  });
  expect(app.storage()["openbitfun.nsh.session-seen.v1"]).toBeUndefined();
});

test("a long history opens on its newest turns and loads earlier ones on request", async () => {
  const allTurns = Array.from({ length: 24 }, (_, index) => ({
    turnId: `turn-${index + 1}`,
    turnIndex: index,
    kind: "user_dialog",
    status: "done",
    settled: true,
    user: { id: `u-${index}`, text: `Question ${index + 1}`, timestampMs: 1_763_100_000_000 + index * 1000 },
    items: [{ kind: "text", id: `t-${index}`, roundIndex: 0, text: `Answer ${index + 1}` }],
    startTimeMs: 1_763_100_000_000 + index * 1000,
    assistantTimestampMs: 1_763_100_000_500 + index * 1000,
  }));
  const backend = createBackend({
    sessions: [
      { sessionId: "session-long", sessionName: "Long history", lastUpdated: 1763100000000, messageCount: 48, turnCount: 24, agentType: "Standard" } as never,
    ],
  });
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  const transcriptCalls: Array<Record<string, unknown>> = [];
  backend.handlers["openbitfun.invoke"] = (payload: unknown) => {
    const args = payload as { action?: string; request?: Record<string, unknown> };
    if (args.action === "get_session_transcript_view" && args.request?.session_id === "session-long") {
      const req = args.request ?? {};
      transcriptCalls.push({ ...req });
      const limit = typeof req.limit === "number" && req.limit > 0 ? req.limit : allTurns.length;
      const before = typeof req.before_turn_index === "number" ? req.before_turn_index : undefined;
      if (before !== undefined) {
        const eligible = allTurns.filter(t => t.turnIndex < before);
        const start = Math.max(0, eligible.length - limit);
        return {
          ok: true,
          value: {
            sessionId: "session-long",
            mode: "before",
            turns: eligible.slice(start),
            hasEarlier: start > 0,
          },
          transport: "dev",
        };
      }
      const start = Math.max(0, allTurns.length - limit);
      const slice = allTurns.slice(start);
      const last = slice[slice.length - 1];
      return {
        ok: true,
        value: {
          sessionId: "session-long",
          mode: "full",
          turns: slice,
          cursor: last ? `tv1:${last.turnIndex}:fake:${last.turnId}` : undefined,
          hasEarlier: start > 0,
        },
        transport: "dev",
      };
    }
    return baseInvoke(payload);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "Long history");
  // Instant Stage 1 paint opens on the newest 2 turns without loading all 24.
  await app.waitFor("Answer 24");
  expect(transcriptCalls[0]).toMatchObject({ session_id: "session-long", limit: 2 });
  // Stage 2 idle backfill pulls earlier turns incrementally via before_turn_index.
  // Wait for both automatic pages and the idle button before requesting a manual
  // page; the first request can be observed while backfill is still in flight.
  await app.waitUntil(() =>
    transcriptCalls.filter(call => typeof call.before_turn_index === "number").length >= 2
      && app.enabled("load-earlier-turns"),
  );
  const beforeCount = transcriptCalls.filter(call => typeof call.before_turn_index === "number").length;
  await app.press("load-earlier-turns");
  await app.waitUntil(() =>
    transcriptCalls.filter(call => typeof call.before_turn_index === "number").length > beforeCount,
  );
  // Earlier turns prepend without jumping the viewport away from Answer 24,
  // and the jump rail reflects the loaded turns (folding earliest turns when > 20)
  // so jumping to the earliest turn reveals Answer 5 cleanly.
  expect(app.texts().join("\n")).toContain("Answer 24");
  await app.waitFor("turn-jump-20");
  if (app.shows("turn-jump-group-1-5")) {
    await app.press("turn-jump-group-1-5");
    await app.waitFor("turn-jump-item-1");
    await app.press("turn-jump-item-1");
  } else {
    await app.press("turn-jump-1");
  }
  await app.waitFor("Answer 5");
  // Never re-fetched a full 24-turn window.
  expect(transcriptCalls.every(call => Number(call.limit ?? 0) <= 10)).toBe(true);
});

test("an approval can be rejected with a reason the agent receives", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Wants to run");
  await app.press("reject-with-reason-perm-1");
  await app.type("reject-reason-perm-1", "Use the dry-run flag first");
  await app.press("Reject with reason");
  expect(backend.calls.find(call => call.action === "respond_permission")?.request).toMatchObject({
    requestId: "perm-1",
    reply: "reject",
    feedback: "Use the dry-run flag first",
  });
  await app.waitFor("Wants to run", { state: "gone" });
});

test("a 200-turn transcript with tool output renders, and a 2,000-chunk stream completes", async () => {
  const bigOutput = Array.from({ length: 120 }, (_, line) => `line ${line} of a long build log`).join("\n");
  const hugeReply = Array.from({ length: 600 }, (_, line) => `Paragraph ${line}: the long reply keeps going.\n`).join("\n");
  const turns = Array.from({ length: 200 }, (_, index) => ({
    turnId: `perf-${index + 1}`,
    userMessage: { id: `u-${index}`, content: `Question ${index + 1}` },
    status: "completed",
    modelRounds: [
      {
        id: `round-${index}`,
        textItems: [
          { id: `t-${index}-a`, content: `Looking at step ${index + 1}.`, orderIndex: 0 },
          { id: `t-${index}-b`, content: index === 199 ? hugeReply : `Answer ${index + 1}`, orderIndex: 2 },
        ],
        toolItems: [
          {
            id: `tool-${index}`,
            toolName: "ExecCommand",
            orderIndex: 1,
            toolCall: { id: `tool-${index}`, input: { cmd: `cargo test --step ${index + 1}` } },
            toolResult: { success: true, result: { output: `${bigOutput}\nstep ${index + 1} done`, exit_code: 0 } },
          },
        ],
      },
    ],
  }));
  const backend = createBackend({
    sessions: [
      { sessionId: "session-perf", sessionName: "Long day", lastUpdated: 1763100000000, messageCount: 400, turnCount: 200, agentType: "Standard" } as never,
    ],
  });
  withCustomTurns(backend, { "session-perf": turns });
  // A manual clock: every host event resolves once the app is quiet, and with the
  // system clock each wait would also sit out real idle time; this one measures
  // the app's own work per chunk.
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers }, clock: {} });

  await openSession(app, "Long day");
  const started = Date.now();
  // List virtualization opens directly at the newest turn without mounting all 200 turns.
  await app.waitFor("Paragraph 0: the long reply keeps going.", { timeout: 20_000 });
  const renderMs = Date.now() - started;
  expect(renderMs).toBeLessThan(20_000);
  // Early offscreen turns and collapsed tool output stay unmounted at the bottom.
  expect(app.texts().join("\n")).not.toContain("Question 1");
  expect(app.texts().join("\n")).not.toContain("step 1 done");
  // The oversized reply opens as a preview and lays out the rest on request.
  expect(app.texts().join("\n")).toContain("Paragraph 0:");
  expect(app.texts().join("\n")).not.toContain("Paragraph 599:");
  const fullReply = app.texts().find(text => text.startsWith("Show the full reply"));
  expect(fullReply).toBeTruthy();
  await app.press(fullReply!);
  await app.waitFor("Paragraph 599: the long reply keeps going.");

  // Jumping to Turn 1 through the folded [1–100] rail bucket mounts it on demand;
  // its settled tool card stays collapsed until pressed.
  await app.press("turn-jump-group-1-100");
  await app.waitFor("turn-jump-item-1");
  await app.press("turn-jump-item-1");
  await app.waitFor("Question 1");
  const outputShown = () => app.texts().some(text => text.includes("step 1 done"));
  expect(outputShown()).toBe(false);
  await app.press("label:explore-group-explore:tool:tool-0");
  await app.press("tool-card-ExecCommand >> nth=0");
  await app.waitUntil(outputShown);

  // Return to the bottom for the live stream, then confirm the settled card's open state
  // survives both virtualization unmount/remount and post-turn history reload.
  await app.press("Latest");
  await app.waitFor("Paragraph 599: the long reply keeps going.");

  const send = (event: string, payload: Record<string, unknown>) =>
    app.host.send("openbitfun.event", { event, payload: { sessionId: "session-perf", turnId: "perf-live", ...payload } });
  await send("agentic://dialog-turn-started", { userInput: "Stream a lot" });
  const streamStarted = Date.now();
  for (let chunk = 0; chunk < 2000; chunk += 1) {
    await send("agentic://text-chunk", { roundId: "r-live", text: chunk === 1999 ? " stream-finished." : `w${chunk} ` });
  }
  await app.waitUntil(() => app.texts().some(text => text.includes("stream-finished.")), { timeout: 20_000 });
  // About a millisecond per chunk headless with 200 settled turns in the list:
  // settled rows stay virtualized and are not evaluated again while the live reply grows.
  expect(Date.now() - streamStarted).toBeLessThan(30_000);
  await send("agentic://dialog-turn-completed", {});
  // The host's durable fence settles the turn (transcript view, wave 4).
  await send("agentic://session-history-changed", { settledTurnId: "perf-live" });
  await app.waitFor("Streaming response…", { state: "gone", timeout: 10_000 });
  // Jumping back to Turn 1 confirms the settled card the reader opened stays open across reload.
  await app.press("turn-jump-group-1-100");
  await app.waitFor("turn-jump-item-1");
  await app.press("turn-jump-item-1");
  await app.waitUntil(outputShown);
}, 120_000);

test("a narrow chat runs full width with the composer controls in its + menu", async () => {
  const backend = createBackend({
    sessions: [{ sessionId: "fresh", sessionName: "Fresh session", messageCount: 0 }],
  });
  const app = await open("../App.tsx", { ...DESKTOP, width: 1440, host: { handlers: backend.handlers } });
  await openSession(app, "Fresh session");
  await app.waitFor("agent-picker");
  expect(app.shows("Attach")).toBe(false);
  expect(app.shows("agent-picker")).toBe(true);

  await app.setViewport(480, 900);
  await app.waitFor("agent-picker", { state: "gone" });
  expect(app.shows("agent-picker")).toBe(false);
  expect(app.shows("composer-plus")).toBe(true);
  // On a narrow/mobile column the model selector and permission shield stay directly outside the "+" menu.
  expect(app.shows("bot-capsule-trigger")).toBe(true);
  expect(app.shows("permission-mode-pill")).toBe(true);
  expect(app.shows("reasoning-picker")).toBe(false);
  expect(app.shows("Send")).toBe(true);
  expect(app.shows("thread-actions-trigger")).toBe(true);

  // The "+" menu holds image picker, reference, new session, and agent controls (not duplicate permission or model/reasoning).
  await app.press("composer-plus");
  await app.waitFor("attach-image-file");
  expect(app.shows("Attach")).toBe(false);
  expect(app.shows("Reference")).toBe(true);
  expect(app.shows("composer-plus-new-session")).toBe(true);
  expect(app.texts()).not.toContain("Permission mode for this session");
  await app.press("agent-picker");
  await app.waitFor("agent-option-Standard");

  // A first turn started by another client arrives while the picker is open:
  // the list stays inspectable, but mode rows immediately become non-switchable,
  // and the "+" menu trigger stays enabled so the user can still inspect the list.
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "fresh", turnId: "first-turn", userInput: "Hello" },
  });
  await app.waitUntil(() => !app.enabled("agent-option-Minimal"));
  expect(app.enabled("agent-option-Standard")).toBe(false);
  await app.keyboard.press("escape");
  await app.waitFor("agent-option-Standard", { state: "gone" });
  await app.press("composer-plus");
  await app.waitFor("agent-picker");
  expect(app.enabled("agent-picker")).toBe(true);
  await app.press("agent-picker");
  await app.waitFor("agent-option-Minimal");
  expect(app.enabled("agent-option-Minimal")).toBe(false);
  await app.keyboard.press("escape");
  await app.waitFor("agent-option-Minimal", { state: "gone" });

  // Back to a wide window, the row shows its controls again.
  await app.setViewport(1440, 900);
  await app.waitFor("agent-picker");
});

test("long model names stay capped near 20 characters and never overlap the left + button on narrow composers", async () => {
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  const longModelName = "DeepSeek-V4.1-Flash-1017-Extended";
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const result = baseInvoke(data) as { ok?: boolean; value?: { models?: Array<Record<string, unknown>> } } | undefined;
    const args = (data ?? {}) as { action?: string };
    if (args.action === "get_ai_model_catalog" && result?.ok && result.value) {
      return {
        ...result,
        value: {
          ...result.value,
          models: (result.value.models ?? []).map((entry, index) =>
            index === 0 ? { ...entry, label: longModelName, name: longModelName } : entry,
          ),
        },
      };
    }
    return result;
  };

  const app = await open("../App.tsx", { ...DESKTOP, width: 1440, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor(`label:bot-capsule-trigger >> text:${longModelName}`);

  for (const width of [375, 390, 480]) {
    await app.setViewport(width, 844);
    await app.waitFor("agent-picker", { state: "gone" });
    const plus = app.layout("composer-plus")!;
    const model = app.layout("bot-capsule-trigger")!;
    expect(model.width).toBeLessThanOrEqual(196);
    expect(model.x).toBeGreaterThanOrEqual(plus.x + plus.width);
  }
});

// transcript view (wave 4)
test("an older host without the transcript view says so instead of projecting turns itself", async () => {
  const backend = createBackend({ transcriptViewUnsupported: true });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("transcript-host-update");
  expect(app.texts().join("\n")).toContain("This device cannot show the conversation");
  // No client-side projection of the raw records, and no welcome screen either.
  expect(app.texts()).not.toContain("Port the session list.");
  expect(app.texts()).not.toContain("How can I help today?");
  expect(backend.actions()).toContain("get_session_transcript_view");
});

test("a live turn gives way when the host's view reports it settled, and re-reads ask only for what changed", async () => {
  const backend = createBackend();
  const persisted: Array<Record<string, unknown>> = [
    {
      id: "turn-1",
      turnIndex: 0,
      status: "completed",
      userMessage: { id: "user-1", content: "Port the session list." },
      modelRounds: [{ textItems: [{ id: "t-1", content: "Rendered with a virtualized list." }] }],
    },
  ];
  withCustomTurns(backend, { "session-1": persisted });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Rendered with a virtualized list.");

  const send = (event: string, payload: Record<string, unknown>) =>
    app.host.send("openbitfun.event", { event, payload: { sessionId: "session-1", turnId: "turn-2", ...payload } });
  await send("agentic://dialog-turn-started", { userInput: "Keep going." });
  await send("agentic://text-chunk", { roundId: "r-2", text: "Live answer." });
  await app.waitFor("Live answer.");

  // The host persisted the turn's shell when it started; completion comes
  // before the final record, so the live reply must stay.
  persisted.push({
    id: "turn-2",
    turnIndex: 1,
    status: "inProgress",
    userMessage: { id: "user-2", content: "Keep going." },
    modelRounds: [],
  });
  await send("agentic://dialog-turn-completed", {});
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(app.texts()).toContain("Live answer.");

  persisted[1] = {
    ...persisted[1],
    status: "completed",
    modelRounds: [{ textItems: [{ id: "t-2", content: "Persisted answer." }] }],
  };
  await send("agentic://session-history-changed", { settledTurnId: "turn-2" });
  await app.waitFor("Persisted answer.");
  await app.waitFor("Live answer.", { state: "gone" });
  expect(app.texts()).toContain("Rendered with a virtualized list.");

  const viewReads = backend.calls
    .filter(call => call.action === "get_session_transcript_view")
    .map(call => call.request as { cursor?: string });
  expect(viewReads.length).toBeGreaterThanOrEqual(3);
  // After the first full read every re-read names the last settled turn.
  expect(viewReads[viewReads.length - 1].cursor ?? "").toContain("tv1:0:");
});

test("first /model opens above the composer without first pressing the model selector", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "/model");
  await app.submit("composer");
  await app.waitFor("id:model-picker");

  const trigger = app.layout("bot-capsule-trigger")!;
  const picker = app.layout("id:model-picker")!;
  expect(Math.abs(picker.x - trigger.x)).toBeLessThan(2);
  expect(picker.y + picker.height).toBeLessThanOrEqual(trigger.y);
  expect(trigger.y - (picker.y + picker.height)).toBeLessThan(16);
  expect(composerValue(app)).toBe("");
  expect(backend.actions()).not.toContain("submit_user_message");

  await app.keyboard.press("escape");
  await app.waitFor("id:model-picker", { state: "gone" });
  // A query with no unique match uses the same anchor.
  await app.type("composer", "/model missing-model");
  await app.submit("composer");
  await app.waitFor("id:model-picker");
  expect(Math.abs(app.layout("id:model-picker")!.x - trigger.x)).toBeLessThan(2);

  // The query pre-fills search inside the picker. Escape clears search first, then closes it.
  expect(app.value("model-picker-search")).toBe("missing-model");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.value("model-picker-search") === "");
  await app.wait(200);
  await app.keyboard.press("escape");
  await app.waitFor("id:model-picker", { state: "gone" });
  await openSession(app, "Terminal migration");
  await app.type("composer", "/model");
  await app.submit("composer");
  await app.waitFor("id:model-picker");
  expect(Math.abs(app.layout("id:model-picker")!.x - app.layout("bot-capsule-trigger")!.x)).toBeLessThan(2);
  await app.keyboard.press("escape");
  await app.waitFor("id:model-picker", { state: "gone" });
  // Narrow composers keep the model pill inline and anchor the picker to it.
  await app.setViewport(520, 900);
  expect(app.shows("bot-capsule-trigger")).toBe(true);
  await app.type("composer", "/model");
  await app.submit("composer");
  await app.waitFor("id:model-picker");
  const compactTrigger = app.layout("bot-capsule-trigger")!;
  const compactPicker = app.layout("id:model-picker")!;
  expect(compactPicker.y + compactPicker.height).toBeLessThanOrEqual(compactTrigger.y);
  expect(compactTrigger.y - (compactPicker.y + compactPicker.height)).toBeLessThan(16);
});

test("/model switches models locally, bare /goal & /btw open dialogs, and visualize/Skill cards render cleanly", async () => {
  const backend = createBackend();
  const nativeFigureSource =
    '<figure data-openbitfun-visualize><figcaption>P99 Latency</figcaption><script type="application/json">{"version":1,"kind":"line","columns":["Region","Milliseconds"],"rows":[["us-east",120],["eu-west",95],["ap-south",140]],"followUp":"Explain the slowest region."}</script></figure>';
  const nativeOpenUiSource =
    `<figure data-openbitfun-visualize><figcaption>Native architecture</figcaption><script type="application/json" data-openbitfun-openui>${JSON.stringify({
      kind: "openui-lang",
      content: 'root = Col([Title("Native architecture", "md"), Button("Explain", @ToAssistant("Explain the architecture"))])',
    })}</script></figure>`;
  withCustomTurns(backend, {
    "session-1": [
      {
        id: "turn-vis",
        turnIndex: 0,
        status: "completed",
        userMessage: { id: "u-vis", content: "Plot latency" },
        publishedFigures: [
          {
            uri: "openbitfun://current-session/artifacts/visualizations/v2/p99-latency.html",
            title: "P99 Latency",
            source: nativeFigureSource,
            contentBytes: nativeFigureSource.length,
          },
          {
            uri: "openbitfun://current-session/artifacts/visualizations/v2/native-architecture.html",
            title: "Native architecture",
            source: nativeOpenUiSource,
            contentBytes: nativeOpenUiSource.length,
          },
        ],
        modelRounds: [
          {
            toolItems: [
              {
                id: "tool-skill-1",
                toolName: "Skill",
                toolCall: { input: { command: "visualize" } },
                toolResult: { result: "Loaded visualize skill", success: true },
              },
            ],
            textItems: [
              {
                id: "txt-vis",
                content:
                  'Latency summary:\n\uE200visualize\uE202{"path":"openbitfun://current-session/artifacts/visualizations/v2/p99-latency.html","title":"P99 Latency"}\uE201',
              },
            ],
          },
        ],
      },
    ],
  });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Latency summary:");

  // Raw Private-Use visualize marker must never appear in transcript prose.
  const allText = app.texts().join("\n");
  expect(allText).not.toContain("\uE200visualize");
  expect(allText).not.toContain("openbitfun://current-session/artifacts/visualizations/v2/p99-latency.html\uE201");
  await app.waitFor("P99 Latency");
  expect(app.shows("text:P99 Latency")).toBe(true);
  await app.waitFor("Native architecture");
  expect(app.shows("label:genui-button-Explain")).toBe(true);

  // Skill({ command: "visualize" }) folds as a step (never misclassified as shell "Ran")
  // and renders as Skills card when expanded.
  expect(app.shows("text:Ran")).toBe(false);
  await app.press("label:explore-group-explore:tool:tool-skill-1");
  expect(app.shows("text:Skills")).toBe(true);
  expect(app.shows("text:visualize")).toBe(true);
  expect(app.shows("text:Ran")).toBe(false);

  // `/model` opens picker without sending literal text to the AI.
  await app.type("composer", "/model");
  await app.waitFor("slash-command-model");
  await app.submit("composer");
  expect(composerValue(app)).toBe("");
  expect(backend.actions()).not.toContain("submit_user_message");

  // Bare `/goal` and `/btw` do not fall through as literal prompts.
  await app.type("composer", "/goal");
  await app.submit("composer");
  expect(composerValue(app)).toBe("");
  await app.type("composer", "/btw");
  await app.submit("composer");
  expect(composerValue(app)).toBe("");
  expect(backend.actions()).not.toContain("submit_user_message");
});

test("an ambiguous model command opens the same picker with its search already filled", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.type("composer", "/model openai");
  await app.submit("composer");
  await app.waitFor("model-picker-search");
  expect(app.value("model-picker-search")).toBe("openai");
  expect(backend.actions()).not.toContain("update_session_model");
  expect(backend.actions()).not.toContain("submit_user_message");
});

test("visualize native figure paths render layers, variants, data views, maps and native HTML recovery", async () => {
  const backend = createBackend();
  const figure = (slug: string, title: string, source: string) => ({
    uri: `openbitfun://current-session/artifacts/visualizations/v2/${slug}.html`,
    title,
    source,
  });
  const layers = '<figure data-openbitfun-visualize><figcaption>Layers</figcaption><script type="application/json">{"version":2,"kind":"layers","description":"Downward dependencies","layers":[{"name":"Runtime","summary":"Executes turns","path":"src/execution","modules":["agent-runtime","tool-execution"]},{"name":"Contracts","summary":"Stable facts","path":"src/contracts","modules":["events","runtime-ports"]}]}</script></figure>';
  const tabs = '<figure data-openbitfun-visualize><figcaption>Modes</figcaption><script type="application/json">{"version":2,"kind":"tabs","panels":[{"title":"Runtime","variants":[{"label":"Local","steps":["Host","Runtime"],"detail":"Runs in process."},{"label":"Remote","steps":["Client","Fleet","Runtime"],"detail":"Routes to the owner device."}]}]}</script></figure>';
  const table = '<figure data-openbitfun-visualize><figcaption>Table</figcaption><script type="application/json">{"version":1,"kind":"table","columns":["Name","Count"],"rows":[["sessions",3],["turns",8]]}</script></figure>';
  const calendar = '<figure data-openbitfun-visualize><figcaption>Schedule</figcaption><script type="application/json">{"version":2,"kind":"calendar","anchor":"2026-12-01","timeZone":"Asia/Shanghai","events":[{"title":"Native review","start":"2026-12-01T10:00","end":"2026-12-01T11:00"}]}</script></figure>';
  const map = `<figure data-openbitfun-visualize><figcaption>Route</figcaption><script type="application/json" data-openbitfun-openui>${JSON.stringify({
    kind: "openui-lang",
    content: 'root = Map([MapMarker("Start", 31.2, 121.4), MapMarker("Finish", 31.3, 121.5)], true, null, 220, "Shanghai")',
  })}</script></figure>`;
  const html = '<figure data-openbitfun-visualize><figcaption>HTML fallback</figcaption><div>browser document</div></figure>';
  withCustomTurns(backend, {
    "session-1": [
      {
        id: "turn-native-paths",
        turnIndex: 0,
        status: "completed",
        userMessage: { id: "u-native-paths", content: "Show every native path" },
        publishedFigures: [
          figure("layers", "Layers", layers),
          figure("tabs", "Modes", tabs),
          figure("table", "Table", table),
          figure("calendar", "Schedule", calendar),
          figure("map", "Route", map),
          figure("html", "HTML fallback", html),
        ],
        modelRounds: [{ textItems: [{ id: "native-path-text", content: "Every native path is represented." }] }],
      },
    ],
  });
  const app = await open("../App.tsx", { width: 1440, height: 900, platform: "macos", host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Layers");
  const text = app.texts().join("\n");
  expect(text).toContain("agent-runtime");
  expect(text).toContain("Remote");
  expect(text).toContain("Runs in process.");
  expect(text).toContain("sessions");
  expect(text).toContain("Native review");
  expect(text).toContain("Start");
  expect(text).toContain("Finish");
  expect(text).toContain("browser document");
  expect(app.shows("Regenerate native figure")).toBe(true);
  expect(app.shows("WebView")).toBe(false);
  await app.press("Remote");
  await app.waitFor("Routes to the owner device.");
  await app.press("Contracts");
  await app.waitFor("Stable facts");
  expect(app.texts().join("\n")).toContain("events");
  expect(app.texts().join("\n")).toContain("runtime-ports");
});

test("native visualize figures hydrate their sealed source from a summary transcript", async () => {
  const backend = createBackend();
  const uri = "openbitfun://current-session/artifacts/visualizations/v2/commit-history.html";
  const source = '<figure data-openbitfun-visualize><figcaption>Commit history</figcaption><script type="application/json">{"version":1,"kind":"line","columns":["Month","Commits"],"rows":[["Jan",12],["Feb",18]]}</script></figure>';
  withCustomTurns(backend, {
    "session-1": [{
      id: "turn-hydrate",
      turnIndex: 0,
      status: "completed",
      userMessage: { id: "u-hydrate", content: "Show commit history" },
      publishedFigures: [{ uri, title: "Commit history", contentBytes: source.length }],
      modelRounds: [{ textItems: [{ id: "txt-hydrate", content: `Summary\n\n\`\`\`\nvisualize${JSON.stringify({ path: uri })}\n\`\`\`` }] }],
    }],
  });
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const result = baseInvoke(data) as { ok?: boolean; value?: { turns?: Array<Record<string, unknown>> } };
    const args = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
    const figureSource = (args.request?.figure_source ?? args.request?.figureSource) as Record<string, unknown> | undefined;
    if (args.action !== "get_session_transcript_view" || !result.ok || !figureSource) return result;
    const turns = result.value?.turns ?? [];
    return {
      ...result,
      value: {
        ...result.value,
        turns: turns.map(turn => ({
          ...turn,
          publishedFigures: (turn.publishedFigures as Array<Record<string, unknown>> ?? []).map(figure =>
            figure.uri === uri ? { ...figure, source } : figure,
          ),
        })),
      },
    };
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Commit history");
  expect(app.shows("text:Jan")).toBe(true);
  expect(backend.calls.some(call => call.action === "get_session_transcript_view" &&
    Boolean((call.request as Record<string, unknown>)?.figure_source))).toBe(true);
});

test("assistant workspace exposes only Claw, hides composer mode picker, and does not pollute project defaults", async () => {
  const backend = createBackend({
    openedWorkspaces: [
      { id: "workspace-1", name: "OpenBitFun", rootPath: "/repo", workspaceKind: "local" },
      { id: "asst-1", name: "Muse", rootPath: "/assistants/muse", workspaceKind: "assistant" },
    ],
    sessions: [
      {
        sessionId: "proj-session",
        sessionName: "Project thread",
        lastUpdated: 1763100000000,
        messageCount: 1,
        agentType: "Creative",
        workspaceId: "workspace-1",
      },
    ],
    configs: {
      "app.flow_chat": { default_mode_strategy: "follow_last", last_mode_id: "Creative" },
    },
  });

  // Verify the backend catalog contract directly for assistant vs project workspaces.
  const assistantCatalog = (
    backend.handlers["openbitfun.invoke"]({
      action: "get_session_mode_catalog",
      request: { workspaceId: "asst-1", workspacePath: "/assistants/muse" },
    }) as { ok: boolean; value: { defaultModeId: string; entries: Array<{ id: string }> } }
  ).value;
  expect(assistantCatalog.defaultModeId).toBe("Claw");
  expect(assistantCatalog.entries.map(entry => entry.id)).toEqual(["Claw"]);

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  // Start in the project workspace on Creative.
  await openSession(app, "Project thread");
  await app.waitFor("label:agent-picker >> text:Creative");

  // Switch to the assistant workspace and create a new session from All sessions › By device.
  await showAllSessions(app, "Project thread");
  await app.hover("id:sidebar-workspace-row-asst-1");
  await app.press("sidebar-new-session-asst-1");
  await app.waitUntil(() =>
    backend.calls.some(
      call => call.action === "create_session" && (call.request as Record<string, unknown>)?.workspaceId === "asst-1",
    ),
  );
  const assistantCreate = backend.calls.find(
    call => call.action === "create_session" && (call.request as Record<string, unknown>)?.workspaceId === "asst-1",
  );
  expect(assistantCreate?.request).toMatchObject({
    workspaceId: "asst-1",
    agentType: "Claw",
  });

  // Assistant workspaces hide the composer mode selector completely.
  await app.waitFor("agent-picker", { state: "gone" });
  expect(app.shows("agent-picker")).toBe(false);
  expect(app.shows("agent-option-Standard")).toBe(false);
  expect(app.shows("agent-option-Ultimate")).toBe(false);
  expect(app.shows("agent-option-Creative")).toBe(false);
  expect(app.texts()).not.toContain("Profiles");

  // Switching back to the project workspace and starting a new session keeps Creative (not Claw).
  await showAllSessions(app);
  await app.hover("id:sidebar-workspace-row-workspace-1");
  await app.press("sidebar-new-session-workspace-1");
  await app.waitUntil(() =>
    backend.calls.some(
      call =>
        call.action === "create_session" && (call.request as Record<string, unknown>)?.workspaceId === "workspace-1",
    ),
  );
  const projectCreate = backend.calls.find(
    call =>
      call.action === "create_session" && (call.request as Record<string, unknown>)?.workspaceId === "workspace-1",
  );
  expect(projectCreate?.request).toMatchObject({
    workspaceId: "workspace-1",
    agentType: "Creative",
  });
  await app.waitFor("label:agent-picker >> text:Creative");

  // Re-open the assistant session on a compact viewport: the `+` menu omits the mode picker completely.
  await showAllSessions(app);
  await app.hover("id:sidebar-workspace-row-asst-1");
  await app.press("sidebar-new-session-asst-1");
  await app.waitFor("agent-picker", { state: "gone" });
  await app.setViewport(480, 900);
  await app.waitFor("composer-plus");
  await app.press("composer-plus");
  await app.waitFor("attach-image-file");
  expect(app.shows("agent-picker")).toBe(false);
});

test("creating a session from the sidebar assistant `+` clears stale project mode choices and hides the mode picker", async () => {
  const backend = createBackend({
    openedWorkspaces: [
      { id: "workspace-1", name: "openbitfun", rootPath: "/Users/me/openbitfun", workspaceKind: "local" },
      { id: "asst-1", name: "Muse", rootPath: "/assistants/muse", workspaceKind: "assistant" },
    ],
    sessions: [
      {
        sessionId: "proj-session",
        sessionName: "Project thread",
        lastUpdated: 1763100000000,
        messageCount: 0,
        agentType: "Creative",
        workspaceId: "workspace-1",
      },
    ],
  });

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "Project thread");
  await app.waitFor("label:agent-picker >> text:Creative");

  // Starting a new session from the sidebar `+` icon on Muse switches workspace,
  // clears stale project modes, creates a Claw session, and hides the mode picker.
  await app.hover("sidebar-workspace-toggle-asst-1");
  await app.press("sidebar-new-session-asst-1");
  await app.waitUntil(() =>
    backend.calls.some(
      call => call.action === "create_session" && (call.request as Record<string, unknown>)?.workspaceId === "asst-1",
    ),
  );
  const created = backend.calls.find(
    call => call.action === "create_session" && (call.request as Record<string, unknown>)?.workspaceId === "asst-1",
  );
  expect(created?.request).toMatchObject({ workspaceId: "asst-1", agentType: "Claw" });
  await app.waitFor("agent-picker", { state: "gone" });
  expect(app.shows("agent-picker")).toBe(false);
  expect(app.shows("agent-option-Standard")).toBe(false);
  expect(app.shows("agent-option-Creative")).toBe(false);
});

test("split pane opens a read-only mode list for its own session and hides it for assistant sessions", async () => {
  const backend = createBackend({
    openedWorkspaces: [
      { id: "workspace-1", name: "openbitfun", rootPath: "/Users/me/openbitfun", workspaceKind: "local" },
      { id: "asst-1", name: "Muse", rootPath: "/assistants/muse", workspaceKind: "assistant" },
    ],
    sessions: [
      {
        sessionId: "proj-fresh",
        sessionName: "Fresh project thread",
        lastUpdated: 1763200000000,
        messageCount: 0,
        agentType: "Standard",
        workspaceId: "workspace-1",
      },
      {
        sessionId: "proj-started",
        sessionName: "Started project thread",
        lastUpdated: 1763150000000,
        messageCount: 2,
        agentType: "Ultimate",
        workspaceId: "workspace-1",
      },
      {
        sessionId: "asst-session-1",
        sessionName: "Assistant chat",
        lastUpdated: 1763100000000,
        messageCount: 1,
        agentType: "Claw",
        workspaceId: "asst-1",
      },
    ],
  });

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "Fresh project thread");
  await app.waitFor("label:agent-picker >> text:Standard");

  // Open split view: Pane 1 loads "Started project thread" (Ultimate).
  await app.press("id:session-split-toggle");
  await app.waitFor("id:secondary-session-pane");
  await app.waitFor("label:secondary-agent-picker >> text:Ultimate");
  expect(app.enabled("secondary-agent-picker")).toBe(true);

  // Clicking Pane 1's mode trigger opens a read-only list highlighting Ultimate,
  // even while Pane 0 is an unstarted session, without allowing mode switches.
  await app.press("secondary-agent-picker");
  await app.waitFor("agent-option-Ultimate");
  expect(app.shows("✓ Ultimate")).toBe(true);
  expect(app.enabled("agent-option-Minimal")).toBe(false);
  expect(app.enabled("agent-option-Standard")).toBe(false);
  expect(app.enabled("agent-option-Ultimate")).toBe(false);
  expect(app.enabled("agent-option-Creative")).toBe(false);
  expect(backend.sessionModeWrites).toHaveLength(0);
  await app.keyboard.press("escape");
  await app.waitFor("agent-option-Ultimate", { state: "gone" });

  // Opening an assistant session in Pane 1 hides secondary-agent-picker completely.
  await app.hover("id:sidebar-session-asst-session-1");
  await app.press("sidebar-session-actions-asst-session-1");
  await app.waitFor("Open in split view");
  await app.press("Open in split view");
  await app.waitFor("secondary-agent-picker", { state: "gone" });
  expect(app.shows("secondary-agent-picker")).toBe(false);
  expect(app.shows("label:agent-picker >> text:Standard")).toBe(true);
});

test("a restored primary selector with no configured primary prompts for a model", async () => {
  const base = createBackend();
  const invoke = base.handlers["openbitfun.invoke"];
  base.handlers["openbitfun.invoke"] = data => {
    const { action } = data as { action?: string };
    if (action === "get_session_model_target") return {
      ok: true, transport: "dev", value: { selection: { kind: "model", model_ref: "primary" } },
    };
    if (action === "get_ai_model_catalog") return {
      ok: true, transport: "dev", value: {
        models: [{ id: "other", model_name: "other-model", name: "Other model", enabled: true }],
        default_models: { primary: null }, mode_default_model_id: "other",
      },
    };
    return invoke(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: base.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("bot-capsule-trigger");
  await app.waitFor("label:model-option-other");
  await app.waitFor("label:bot-capsule-trigger >> text:Choose a model");
  await app.press("model-option-other");
  await app.waitFor("label:bot-capsule-trigger >> text:Other model");
});

test("composer syncs session model from get_session_model_target, omits open skeleton, and hides redundant running hint", async () => {
  const base = createBackend({
    sessions: [
      {
        sessionId: "sess-1",
        sessionName: "Model sync check",
        lastUpdated: 1763100000000,
        messageCount: 1,
        agentType: "Standard",
        workspaceId: "workspace-1",
      },
    ],
    sessionReasoningPreset: "high",
    configs: {
      "ai.models": [
        {
          id: "cfg-primary",
          name: "Primary model",
          provider: "openai",
          model_name: "gpt-4.1-mini",
          base_url: "https://api.openai.com/v1",
          enabled: true,
          capabilities: ["text_chat"],
        },
        {
          id: "cfg-fast",
          name: "Fast model",
          provider: "openai",
          model_name: "fast-small",
          base_url: "https://api.openai.com/v1",
          enabled: true,
          capabilities: ["text_chat"],
        },
      ],
    },
  });
  // Simulate a fleet session whose summary omits `modelName`, while the host's
  // authoritative `get_session_model_target` reports `fast-small` (not primary `gpt-4.1-mini`).
  const handlers: Record<string, (data: unknown) => unknown> = {
    ...base.handlers,
    "openbitfun.invoke": (data: unknown) => {
      const call = data as { action?: string; request?: Record<string, unknown> };
      if (call?.action === "get_session_model_target") {
        base.calls.push({ action: "get_session_model_target", request: call.request, raw: false });
        return {
          ok: true,
          value: {
            sessionId: "sess-1",
            selection: { kind: "model", model_ref: "fast-small" },
            reasoningPreset: "high",
            contextWindowOverride: 128_000,
          },
        };
      }
      return base.handlers["openbitfun.invoke"](data);
    },
  };

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers } });
  await openSession(app, "Model sync check");

  // No transcript loading skeleton appears when opening a session.
  expect(app.shows("transcript-loading")).toBe(false);

  // Composer must reflect the session's authoritative bound model (`Fast model`) and its reasoning (`High`),
  // with no standalone reasoning button.
  await app.waitFor("label:bot-capsule-trigger >> text:Fast model");
  await app.waitFor("label:bot-capsule-trigger >> text:High");
  expect(app.shows("reasoning-picker")).toBe(false);

  // Changing reasoning from inside the model picker sends the session's real model (`cfg-fast`), never `cfg-primary`.
  await app.press("bot-capsule-trigger");
  await app.waitFor("label:model-option-cfg-fast");
  await app.press("label:model-option-cfg-fast");
  await app.waitFor("id:model-config-side-panel");
  await app.waitFor("reasoning-option-low");
  await app.press("reasoning-option-low");
  await app.waitUntil(() =>
    base.calls.some(
      call =>
        call.action === "update_session_model" &&
        (call.request as { reasoningPreset?: string | null })?.reasoningPreset === "low",
    ),
  );
  const write = base.calls
    .filter(call => call.action === "update_session_model")
    .pop();
  expect(write?.request).toMatchObject({
    sessionId: "sess-1",
    modelName: "cfg-fast",
    reasoningPreset: "low",
    contextWindowOverride: 128_000,
  });
  expect(app.accessibility("context-option-128000")?.selected).toBe(true);
  await app.hover("label:model-option-cfg-primary");
  await app.waitFor("id:model-config-side-panel >> text:Primary model");
  expect(app.accessibility("context-option-128000")?.selected).toBe(false);
  await app.keyboard.press("escape");
  await app.waitFor("id:model-picker", { state: "gone" });

  // While a turn is running, the redundant footer caption ("Steering the running turn")
  // is not rendered underneath the composer.
  base.setRunningTurn("sess-1", "turn-live");
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "sess-1", turnId: "turn-live", userInput: "checking" },
  });
  await app.waitFor("Stop");
  expect(app.texts()).not.toContain("Steering the running turn");
  expect(app.texts()).not.toContain("Queued until the turn finishes");
});

test("the model menu keeps reasoning selected until its device accepts the new preset", async () => {
  const backend = createBackend({ sessionReasoningPreset: "high" });
  const invoke = backend.handlers["openbitfun.invoke"];
  const requests: Array<Record<string, unknown> | undefined> = [];
  let respond: ((reply: unknown) => void) | undefined;
  let onRequest: (() => void) | undefined;
  backend.handlers["openbitfun.invoke"] = data => {
    const call = data as { action?: string; request?: Record<string, unknown> };
    if (call.action !== "update_session_model") return invoke(data);
    requests.push(call.request);
    return new Promise(resolve => {
      respond = resolve;
      onRequest?.();
      onRequest = undefined;
    });
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("label:bot-capsule-trigger >> text:High");
  await app.press("bot-capsule-trigger");
  await app.waitFor("label:model-option-cfg-primary");
  await app.hover("label:model-option-cfg-primary");
  await app.waitFor("id:model-config-side-panel");
  await app.waitFor("reasoning-option-low");
  expect(String(app.accessibility("reasoning-option-high")?.pressed)).toBe("true");

  const firstStarted = new Promise<void>(resolve => { onRequest = resolve; });
  const first = app.press("reasoning-option-low");
  await Promise.race([firstStarted, first]);
  expect(requests.length).toBe(1);
  await app.waitUntil(() => app.enabled("reasoning-option-low") === false);
  expect(String(app.accessibility("reasoning-option-high")?.pressed)).toBe("true");
  respond?.({ ok: false, error: "The model setting could not be saved" });
  await first;
  await app.waitFor("The model setting could not be saved");
  expect(app.enabled("reasoning-option-low")).toBe(true);
  expect(String(app.accessibility("reasoning-option-high")?.pressed)).toBe("true");

  const retryStarted = new Promise<void>(resolve => { onRequest = resolve; });
  const retry = app.press("reasoning-option-low");
  await Promise.race([retryStarted, retry]);
  expect(requests.length).toBe(2);
  respond?.({ ok: true, value: null });
  await retry;
  await app.waitFor("label:bot-capsule-trigger >> text:Low");
  expect(requests).toMatchObject([
    { sessionId: "session-1", workspaceId: "workspace-1", reasoningPreset: "low" },
    { sessionId: "session-1", workspaceId: "workspace-1", reasoningPreset: "low" },
  ]);
});

test("the model menu validates and restores custom session context length per model", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("bot-capsule-trigger");
  await app.waitFor("label:model-option-cfg-primary");
  await app.hover("label:model-option-cfg-primary");
  await app.waitFor("id:model-config-side-panel");
  await app.press("context-option-custom");
  await app.waitFor("context-custom-input");
  await app.type("context-custom-input", "3000");
  await app.press("context-custom-apply");
  await app.waitFor("text:Enter 4K – 10M tokens (e.g. 400K)");
  expect(backend.calls.filter(call => call.action === "update_session_model")).toHaveLength(0);

  await app.clear("context-custom-input");
  await app.type("context-custom-input", "64000");
  await app.press("context-custom-apply");
  await app.waitUntil(() =>
    backend.calls.some(
      call =>
        call.action === "update_session_model" &&
        (call.request as { contextWindowOverride?: number })?.contextWindowOverride === 64_000,
    ),
  );
  await app.waitFor("id:model-config-side-panel >> text:64K");
  expect(app.shows("label:bot-capsule-trigger >> text:64K")).toBe(false);

  // Previewing a different model must not carry over or write the custom length.
  const writes = () => backend.calls.filter(call => call.action === "update_session_model");
  const beforeHover = writes().length;
  await app.hover("label:model-option-cfg-fast");
  await app.waitFor("id:model-config-side-panel >> text:Fast model");
  expect(app.accessibility("context-option-300000")?.selected).toBe(true);
  expect(writes()).toHaveLength(beforeHover);

  await app.press("label:model-option-cfg-fast");
  await app.waitFor("label:bot-capsule-trigger >> text:Fast model");
  expect(writes().at(-1)?.request).toMatchObject({ modelName: "cfg-fast", contextWindowOverride: 300_000 });
  await app.press("context-option-500000");
  await app.waitUntil(() => app.accessibility("context-option-500000")?.selected === true);
  await app.hover("label:model-option-cfg-primary");
  await app.waitFor("id:model-config-side-panel >> text:64K");
  await app.press("label:model-option-cfg-primary");
  await app.waitFor("label:bot-capsule-trigger >> text:Primary model");
  expect(writes().at(-1)?.request).toMatchObject({ modelName: "cfg-primary", contextWindowOverride: 64_000 });
  await app.hover("label:model-option-cfg-fast");
  await app.waitFor("id:model-config-side-panel >> text:Fast model");
  expect(app.accessibility("context-option-500000")?.selected).toBe(true);
});

test("hovering model picker rows keeps the list width and position steady across desktop widths", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("bot-capsule-trigger");
  await app.waitFor("id:model-picker");
  await app.waitFor("label:model-option-cfg-primary");

  const assertNoOverlap = (list: { x: number; width: number }, side: { x: number; width: number }) => {
    const onRight = side.x >= list.x + list.width - 0.5;
    const onLeft = side.x + side.width <= list.x + 0.5;
    expect(onRight || onLeft).toBe(true);
  };

  // Wide desktop: list adapts snugly to its catalog (tighter than the 348px ceiling) and stays steady on hover.
  const before = app.layout("id:model-picker")!;
  expect(before.width).toBeGreaterThanOrEqual(248);
  expect(before.width).toBeLessThan(310);

  await app.hover("label:model-option-cfg-primary");
  await app.waitFor("id:model-config-side-panel");
  const duringPrimary = app.layout("id:model-picker")!;
  const sidePrimary = app.layout("id:model-config-side-panel")!;
  expect(Math.abs(duringPrimary.width - before.width)).toBeLessThan(0.5);
  expect(Math.abs(duringPrimary.x - before.x)).toBeLessThan(0.5);
  expect(Math.abs(duringPrimary.y - before.y)).toBeLessThan(0.5);
  expect(sidePrimary.width).toBeLessThanOrEqual(264);
  expect(sidePrimary.width).toBeGreaterThanOrEqual(200);
  expect(app.shows("model-config-close")).toBe(false);
  assertNoOverlap(duringPrimary, sidePrimary);

  await app.hover("label:model-option-cfg-fast");
  await app.waitFor("id:model-config-side-panel >> text:Fast model");
  const duringFast = app.layout("id:model-picker")!;
  expect(Math.abs(duringFast.width - before.width)).toBeLessThan(0.5);
  expect(Math.abs(duringFast.x - before.x)).toBeLessThan(0.5);

  // Interacting inside the nested submenu overlay must not dismiss the picker.
  await app.press("context-option-500000");
  await app.waitUntil(() =>
    backend.calls.some(
      call =>
        call.action === "update_session_model" &&
        (call.request as { contextWindowOverride?: number })?.contextWindowOverride === 500_000,
    ),
  );
  expect(app.shows("id:model-picker")).toBe(true);

  // Close and reopen on a tighter desktop viewport where the submenu may need to flip to the left.
  await app.keyboard.press("escape");
  await app.waitFor("id:model-picker", { state: "gone" });
  await app.setViewport(900, 820);
  await app.press("bot-capsule-trigger");
  await app.waitFor("id:model-picker");
  await app.waitFor("label:model-option-cfg-primary");

  const narrowBefore = app.layout("id:model-picker")!;
  expect(Math.abs(narrowBefore.width - before.width)).toBeLessThan(1);

  await app.hover("label:model-option-cfg-primary");
  await app.waitFor("id:model-config-side-panel");
  const narrowDuring = app.layout("id:model-picker")!;
  const narrowSide = app.layout("id:model-config-side-panel")!;
  expect(Math.abs(narrowDuring.width - narrowBefore.width)).toBeLessThan(0.5);
  expect(Math.abs(narrowDuring.x - narrowBefore.x)).toBeLessThan(0.5);
  expect(Math.abs(narrowDuring.y - narrowBefore.y)).toBeLessThan(0.5);
  expect(narrowSide.x).toBeGreaterThanOrEqual(0);
  expect(narrowSide.x + narrowSide.width).toBeLessThanOrEqual(900);
  assertNoOverlap(narrowDuring, narrowSide);

  // Unhovering closes the hover submenu without shifting or resizing the list.
  await app.hover("composer");
  await app.waitFor("id:model-config-side-panel", { state: "gone" });
  const narrowAfter = app.layout("id:model-picker")!;
  expect(Math.abs(narrowAfter.width - narrowBefore.width)).toBeLessThan(0.5);
  expect(Math.abs(narrowAfter.x - narrowBefore.x)).toBeLessThan(0.5);
});

test("the bottom model in a long picker opens settings within horizontal reach", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  const models = Array.from({ length: 7 }, (_, index) => ({
    id: `model-${index}`, name: `Model ${index}`, model_name: `model-${index}`,
    enabled: true, provider: "openai", capabilities: ["text_chat"],
  }));
  backend.handlers["openbitfun.invoke"] = data => {
    if ((data as { action?: string }).action === "get_ai_model_catalog") {
      return { ok: true, transport: "dev", value: { models, default_models: { primary: models[0].id } } };
    }
    return invoke(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, width: 900, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("bot-capsule-trigger");
  const lastRow = "label:model-option-model-6";
  await app.waitFor(lastRow);
  await app.hover("label:model-option-model-0");
  await app.waitFor("id:model-config-side-panel >> text:Model 0");
  await app.hover(lastRow);
  await app.waitFor("id:model-config-side-panel >> text:Model 6");

  const row = app.layout(lastRow)!;
  const middleY = row.y + row.height / 2;
  const panel = app.layout("id:model-config-side-panel")!;
  expect(panel.y).toBeLessThanOrEqual(middleY);
  expect(panel.y + panel.height).toBeGreaterThan(middleY);
  await app.hover("id:model-config-side-panel");
  await app.wait(300);
  expect(app.shows("id:model-config-side-panel >> text:Model 6")).toBe(true);
});

test("left-side turn jump rail previews a turn on hover and jumps on press", async () => {
  const turns = Array.from({ length: 12 }, (_, index) => ({
    turnId: `turn-${index + 1}`,
    turnIndex: index,
    userMessage: {
      id: `u-${index + 1}`,
      content:
        index === 0
          ? "First question about architecture"
          : `Follow-up question number ${index + 1} covering deployment details`,
      timestamp: 1763100000000 + index * 60000,
    },
    modelRounds: [
      {
        id: `r-${index + 1}`,
        textItems: [
          {
            id: `t-${index + 1}`,
            content:
              index === 0
                ? "Here is the architecture overview.\n\nEach layer keeps dependencies pointed downward so hosts stay thin."
                : `Detailed answer for turn ${index + 1}.\n\nParagraph one explains the state machine.\n\nParagraph two documents recovery and verification steps.`,
          },
        ],
      },
    ],
  }));
  const backend = createBackend({
    sessions: [
      {
        sessionId: "multi-turn",
        sessionName: "Multi turn thread",
        lastUpdated: 1763100720000,
        messageCount: turns.length * 2,
        agentType: "Standard",
        workspaceId: "workspace-1",
      },
    ],
  });
  withCustomTurns(backend, { "multi-turn": turns });

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "Multi turn thread");
  await app.waitFor("turn-jump-rail");
  expect(app.shows("turn-jump-1")).toBe(true);
  expect(app.shows("turn-jump-12")).toBe(true);

  await app.hover("turn-jump-1");
  await app.waitFor("turn-jump-preview");
  expect(app.shows("label:turn-jump-preview >> text:First question about architecture")).toBe(true);
  expect(
    app.shows(
      "label:turn-jump-preview >> text:Here is the architecture overview. Each layer keeps dependencies pointed downward so hosts stay thin.",
    ),
  ).toBe(true);
  expect(app.shows("label:turn-jump-preview >> text:1 of 12")).toBe(true);

  // Clicking jumps back to turn 1 and reveals the "Latest" pill since the thread overflows.
  await app.press("turn-jump-1");
  await app.waitFor("Latest");
});

test("consecutive live explore rounds fold directly into one collapsed group without expand-then-collapse", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Port the session list.");

  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-1", turnId: "turn-explore-live" },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://tool-event",
    payload: {
      sessionId: "session-1",
      turnId: "turn-explore-live",
      roundId: "r-explore-1",
      toolEvent: { event_type: "Started", tool_id: "read-1", tool_name: "Read", params: { file_path: "/repo/a.ts" } },
    },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://tool-event",
    payload: {
      sessionId: "session-1",
      turnId: "turn-explore-live",
      roundId: "r-explore-1",
      toolEvent: { event_type: "Completed", tool_id: "read-1", tool_name: "Read", result: { content: "a" } },
    },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://tool-event",
    payload: {
      sessionId: "session-1",
      turnId: "turn-explore-live",
      roundId: "r-explore-2",
      toolEvent: { event_type: "Started", tool_id: "read-2", tool_name: "Read", params: { file_path: "/repo/b.ts" } },
    },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://tool-event",
    payload: {
      sessionId: "session-1",
      turnId: "turn-explore-live",
      roundId: "r-explore-2",
      toolEvent: { event_type: "Completed", tool_id: "read-2", tool_name: "Read", result: { content: "b" } },
    },
  });

  // The two finished reads share a collapsed group.
  await app.waitFor("label:explore-group-explore:tool:read-1");
  expect(app.texts().join("")).toContain("2 files");
  expect(app.texts().join("\n")).not.toContain("a.ts");
  expect(app.texts().join("\n")).not.toContain("b.ts");

  // A third read keeps the same card key and disclosure.
  await app.host.send("openbitfun.event", {
    event: "agentic://tool-event",
    payload: {
      sessionId: "session-1",
      turnId: "turn-explore-live",
      roundId: "r-explore-3",
      toolEvent: { event_type: "Started", tool_id: "read-3", tool_name: "Read", params: { file_path: "/repo/c.ts" } },
    },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://tool-event",
    payload: {
      sessionId: "session-1",
      turnId: "turn-explore-live",
      roundId: "r-explore-3",
      toolEvent: { event_type: "Completed", tool_id: "read-3", tool_name: "Read", result: { content: "c" } },
    },
  });
  await app.waitFor("label:explore-group-explore:tool:read-1");
  expect(app.texts().join("")).toContain("3 files");
  expect(app.texts().join("\n")).not.toContain("c.ts");

  await app.press("label:explore-group-explore:tool:read-1");
  await app.waitFor("a.ts");
  await app.waitFor("b.ts");
  await app.waitFor("c.ts");
});

test("composer clears immediately on submit before the host RPC resolves and restores on failure", async () => {
  let resolveSend!: (value: unknown) => void;
  let markSubmitted!: () => void;
  const submitted = new Promise<void>(resolve => { markSubmitted = resolve; });
  let shouldFail = false;
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = (data ?? {}) as { action?: string };
    if (args.action === "submit_user_message") {
      return new Promise(resolve => {
        resolveSend = resolve;
        markSubmitted();
      });
    }
    return baseInvoke(data);
  };

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("composer");

  // Send while backend RPC is still pending: composer text clears synchronously (0ms).
  await app.type("composer", "Instant clear test");
  const pressPromise = app.press("Send");
  await Promise.race([submitted, pressPromise]);
  await app.waitUntil(() => composerValue(app) === "");
  expect(app.texts()).toContain("Instant clear test");

  // If the RPC fails, the draft is restored so the user never loses what they typed.
  expect(typeof resolveSend).toBe("function");
  shouldFail = true;
  resolveSend({ ok: false, error: "network timeout" });
  await pressPromise;
  await app.waitUntil(() => composerValue(app) === "Instant clear test");
  expect(shouldFail).toBe(true);
});

test("image attachments render immediately in live bubbles and persist across retry, edit-and-rerun, and queue edit without noisy paste toasts", async () => {
  const sampleDataUrl =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const backend = createBackend({
    hostQueue: true,
    fileContent: { "/tmp/pasted-shot.png": sampleDataUrl.split(",")[1]! },
    sessions: [
      {
        sessionId: "session-img",
        sessionName: "Image lifecycle",
        lastUpdated: 1763150000000,
        messageCount: 4,
        agentType: "Standard",
      },
    ],
  });
  withCustomTurns(backend, {
    "session-img": [
      {
        id: "turn-failed-img",
        timestamp: 1763150000000,
        status: "error",
        error: "provider timeout",
        errorDetail: { providerCode: "FIXTURE_TIMEOUT" },
        userMessage: {
          id: "u-img-1",
          content: "Check this screenshot",
          metadata: {
            images: [{ name: "bug.png", data_url: sampleDataUrl }],
          },
        },
        modelRounds: [],
      },
      {
        id: "turn-completed-img",
        timestamp: 1763150001000,
        status: "completed",
        userMessage: {
          id: "u-img-2",
          content: "Document this screenshot",
          metadata: { images: [{ name: "review.png", data_url: sampleDataUrl }] },
        },
        modelRounds: [],
      },
    ],
  });

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await openSession(app, "Image lifecycle");
  await app.waitFor("Check this screenshot");
  await app.waitFor("user-image-bug.png");
  await app.waitFor("id:turn-notice-turn-failed-img");
  const notice = app.layout("id:turn-notice-turn-failed-img")!;
  const composer = app.layout("id:chat-composer-surface")!;
  expect(notice.x).toBe(composer.x);
  expect(notice.width).toBe(composer.width);
  expect(app.texts().join(" ")).not.toContain("FIXTURE_TIMEOUT");
  await app.press("id:turn-notice-turn-failed-img-details");
  await app.waitUntil(() => app.texts().some(text => text.includes("FIXTURE_TIMEOUT")));
  await app.press("id:turn-notice-turn-failed-img-details");
  await app.waitUntil(() => !app.texts().some(text => text.includes("FIXTURE_TIMEOUT")));

  // 1. Retry preserves the failed turn's image attachments in submit_user_message
  //    AND displays the image immediately in the live pending UserBubble.
  await app.press("retry-turn-turn-failed-img");
  await app.waitUntil(() =>
    backend.calls.some(
      call =>
        call.action === "submit_user_message" &&
        (call.request as Record<string, unknown>)?.text === "Check this screenshot",
    ),
  );
  const retryCall = backend.calls.find(
    call =>
      call.action === "submit_user_message" &&
      (call.request as Record<string, unknown>)?.text === "Check this screenshot",
  );
  const retryContexts = (retryCall?.request as Record<string, unknown>)?.attachments as
    | Array<Record<string, unknown>>
    | undefined;
  expect(retryContexts).toHaveLength(1);
  expect(retryContexts?.[0]).toMatchObject({
    image_name: "bug.png",
    data_url: sampleDataUrl,
  });

  // 2. While that turn is running, attaching an image produces no toast, shows a real
  //    thumbnail for local paths, queueing keeps the image badge, and clicking Edit
  //    restores BOTH text and image attachment to composer.
  backend.setRunningTurn("session-img", "turn-retry");
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-img", turnId: "turn-retry", userInput: "Check this screenshot" },
  });
  await app.waitFor("Stop");

  await app.paste("composer", { uris: ["file:///tmp/pasted-shot.png"] });
  const previewSelector = "id:chat-composer-surface >> id:attachment-image-preview";
  await app.waitFor(previewSelector);
  const pastedPreview = app.accessibility(previewSelector)?.label;
  expect(pastedPreview).toMatch(/^attachment-preview-attachment-drop-\d+$/u);
  expect(app.texts()).not.toContain("pasted-shot.png");
  expect(app.texts().join("\n")).not.toContain("from clipboard");
  expect(app.texts().join("\n")).not.toContain("Attached 1 image");

  await app.type("composer", "Queued follow-up with image");
  await app.press("Send");
  await app.waitFor("Queued follow-up with image");
  await app.waitFor("queued-panel");

  // Edit the queued message: composer gets both the text AND the image thumbnail back.
  await app.press("label:queued-panel >> label:Edit");
  await app.waitUntil(() => composerValue(app) === "Queued follow-up with image");
  await app.waitUntil(() => app.accessibility(previewSelector)?.label === pastedPreview);

  // Settle the running turn so we can test live UserBubble image + Edit & Rerun.
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-cancelled",
    payload: { sessionId: "session-img", turnId: "turn-retry" },
  });
  backend.setRunningTurn("session-img", null);
  await app.waitUntil(() => app.shows("Send"));

  // Sending from composer with an image displays the image in the live UserBubble immediately.
  await app.press("Send");
  await app.waitFor("user-image-pasted-shot.png");
  const liveRequest = backend.calls.filter(call => call.action === "submit_user_message").at(-1)?.request as { turnId: string };
  expect(liveRequest).toMatchObject({
    text: "Queued follow-up with image",
    attachments: [{ image_name: "pasted-shot.png", image_path: "/tmp/pasted-shot.png" }],
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-cancelled",
    payload: { sessionId: "session-img", turnId: liveRequest.turnId },
  });
  backend.setRunningTurn("session-img", null);
  await app.waitFor("Stop", { state: "gone" });
  await app.waitFor("user-image-pasted-shot.png", { state: "gone" });

  // 3. Only the completed message can be edited. Its image remains visible and is resent after rollback.
  expect(app.shows("id:message-actions-turn-failed-img")).toBe(false);
  await app.press("id:message-actions-turn-completed-img");
  await app.press("Edit Message");
  await app.waitFor("user-image-review.png");
  await app.type("rerun-input", " in the guide");
  const prevSubmitCount = backend.calls.filter(c => c.action === "submit_user_message").length;
  await app.press("id:message-edit-save");
  await app.press("id:message-history-confirm");
  await app.waitUntil(
    () => backend.calls.filter(c => c.action === "submit_user_message").length > prevSubmitCount,
  );
  const rerunCalls = backend.calls.filter(c => c.action === "submit_user_message");
  const rerunContexts = (rerunCalls[rerunCalls.length - 1]?.request as Record<string, unknown>)
    ?.attachments as Array<Record<string, unknown>> | undefined;
  expect(rerunContexts).toHaveLength(1);
  expect(rerunContexts?.[0]).toMatchObject({
    image_name: "review.png",
    data_url: sampleDataUrl,
  });
});

test("AskUserQuestion renders countdown until user interacts and disappears immediately on stop or tool termination", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Message");

  // Start a live turn and emit an AskUserQuestion with a 180s host deadline.
  backend.setRunningTurn("session-1", "turn-q-live");
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-1", turnId: "turn-q-live", userInput: "Ask me something" },
  });
  await app.waitFor("Stop");

  await app.host.send("openbitfun.event", {
    event: "backend-event-toolawaitinguserinput",
    payload: {
      toolId: "tool-q-countdown",
      sessionId: "session-1",
      questions: {
        questions: [
          {
            question: "Pick deployment mode",
            header: "Deploy",
            multiSelect: false,
            options: [
              { label: "Canary", description: "Roll out gradually" },
              { label: "Full", description: "Ship everywhere" },
            ],
          },
        ],
        responseHostNowMs: 10_000,
        responseDeadlineMs: 190_000,
      },
    },
  });

  await app.waitFor("Pick deployment mode");
  // Countdown badge and auto-proceed hint are visible, and host timeout has NOT been cancelled yet.
  expect(app.shows("id:question-countdown-tool-q-countdown")).toBe(true);
  expect(backend.questionStarts).toEqual([]);

  // Selecting an option notifies the host to pause auto-proceed and hides the countdown.
  await app.press("id:question-countdown-tool-q-countdown");
  expect(backend.questionStarts).toEqual([{ sessionId: "session-1", toolId: "tool-q-countdown" }]);
  expect(app.shows("id:question-countdown-tool-q-countdown")).toBe(false);
  await app.press("id:question-tool-q-countdown-0-Canary");
  expect(backend.questionStarts).toHaveLength(1);

  // Clicking Stop clears BOTH pending AskUserQuestion AND pending PermissionCard immediately.
  await app.host.send("openbitfun.event", {
    event: "permission://event",
    payload: {
      event: "asked",
      request: {
        requestId: "perm-stop-test",
        action: "run_command",
        resources: ["rm -rf /tmp/demo"],
        sessionId: "session-1",
        agentId: "Standard",
      },
    },
  });
  await app.waitFor("allow-once-perm-stop-test");

  await app.press("Stop");
  await app.waitFor("Pick deployment mode", { state: "gone" });
  await app.waitFor("allow-once-perm-stop-test", { state: "gone" });
  expect(app.texts()).not.toContain("The agent needs an answer");

  // A terminal tool event for an AskUserQuestion also clears its card immediately.
  await app.host.send("openbitfun.event", {
    event: "backend-event-toolawaitinguserinput",
    payload: {
      toolId: "tool-q-cancelled",
      sessionId: "session-1",
      questions: {
        questions: [
          {
            question: "Confirm cleanup?",
            header: "Cleanup",
            multiSelect: false,
            options: [{ label: "Yes", description: "" }],
          },
        ],
        responseHostNowMs: 10_000,
        responseDeadlineMs: 190_000,
      },
    },
  });
  await app.waitFor("Confirm cleanup?");
  await app.host.send("openbitfun.event", {
    event: "agentic://tool-event",
    payload: {
      sessionId: "session-1",
      turnId: "turn-q-live",
      toolEvent: {
        event_type: "Cancelled",
        tool_id: "tool-q-cancelled",
        tool_name: "AskUserQuestion",
      },
    },
  });
  await app.waitFor("Confirm cleanup?", { state: "gone" });
});

test("prompt suggestion hydrates from persisted transcript view after restart, updates live, accepts on click, and clears on dismiss or new turn", async () => {
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  let persistedSuggestion: { sourceTurnId: string; suggestion: string } | undefined = {
    sourceTurnId: "turn-2",
    suggestion: "Run the focused unit tests next",
  };
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const res = baseInvoke(data) as { ok?: boolean; value?: Record<string, unknown> };
    const args = (data ?? {}) as { action?: string };
    if (args.action === "get_session_transcript_view" && res?.ok && res.value && persistedSuggestion) {
      return {
        ...res,
        value: {
          ...res.value,
          promptSuggestion: persistedSuggestion,
        },
      };
    }
    return res;
  };

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Add the plan and fix the imports.");

  // 1. Restored suggestions have one icon aligned with the first line and the send control.
  await app.waitFor("accept-prompt-suggestion");
  expect(app.shows("dismiss-prompt-suggestion")).toBe(false);
  expect(app.shows("label:accept-prompt-suggestion >> text:Tab")).toBe(false);
  const arrow = app.layout("accept-prompt-suggestion")!;
  const editor = app.layout("composer-editor")!;
  const send = app.layout("Send")!;
  const card = app.layout("id:chat-composer-surface")!;
  expect(arrow.width).toBe(arrow.height);
  expect(Math.abs(arrow.y + arrow.height / 2 - editor.y - editor.height / 2)).toBeLessThanOrEqual(1);
  expect(Math.abs(arrow.x + arrow.width / 2 - send.x - send.width / 2)).toBeLessThanOrEqual(1);
  expect(card.height).toBeLessThanOrEqual(96);

  // Accepting a one-line suggestion keeps the card in place.
  await app.press("accept-prompt-suggestion");
  await app.waitUntil(() => composerValue(app) === "Run the focused unit tests next");
  expect(app.shows("accept-prompt-suggestion")).toBe(false);
  expect(app.layout("id:chat-composer-surface")).toEqual(card);

  await clearComposer(app);
  await app.waitUntil(() => composerValue(app) === "");
  await app.waitFor("accept-prompt-suggestion");

  // A stale sourceTurnId does NOT show.
  await app.host.send("openbitfun.event", {
    event: "agentic://prompt-suggestion",
    payload: {
      sessionId: "session-1",
      sourceTurnId: "turn-1",
      suggestion: "Stale suggestion from earlier turn",
    },
  });
  expect(app.shows("accept-prompt-suggestion")).toBe(false);

  // 2. Live `agentic://prompt-suggestion` for the latest completed turn appears, hides once user starts typing,
  // accepts on Tab or ArrowRight while focused, and returns if the accepted text is deleted.
  persistedSuggestion = undefined;
  await app.host.send("openbitfun.event", {
    event: "agentic://prompt-suggestion",
    payload: {
      sessionId: "session-1",
      sourceTurnId: "turn-2",
      suggestion: "Summarize the diff for review",
    },
  });
  await app.waitFor("accept-prompt-suggestion");
  await app.type("composer", "Manual draft");
  await app.waitFor("accept-prompt-suggestion", { state: "gone" });
  await clearComposer(app);
  await app.waitFor("accept-prompt-suggestion");

  await app.keyboard.press("tab");
  await app.waitUntil(() => composerValue(app) === "Summarize the diff for review");
  expect(app.shows("accept-prompt-suggestion")).toBe(false);

  // Deleting the Tab-accepted text restores the suggestion and allows accepting via Tab/ArrowRight again.
  await clearComposer(app);
  await app.waitUntil(() => composerValue(app) === "");
  await app.waitFor("accept-prompt-suggestion");
  await app.keyboard.press("right");
  await app.waitUntil(() => composerValue(app) === "Summarize the diff for review");
  expect(app.shows("accept-prompt-suggestion")).toBe(false);
  await clearComposer(app);
  await app.waitFor("accept-prompt-suggestion");

  // 3. Starting a new turn clears any active suggestion immediately.
  await app.host.send("openbitfun.event", {
    event: "agentic://prompt-suggestion",
    payload: {
      sessionId: "session-1",
      sourceTurnId: "turn-2",
      suggestion: "Commit the verified changes",
    },
  });
  await app.waitFor("accept-prompt-suggestion");
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-1", turnId: "turn-3", userInput: "Do something else" },
  });
  await app.waitFor("accept-prompt-suggestion", { state: "gone" });

  // 4. The same arrow stays compact on narrow screens.
  persistedSuggestion = {
    sourceTurnId: "turn-2",
    suggestion: "Run the focused unit tests next",
  };
  const compactApp = await open("../App.tsx", {
    width: 640,
    height: 820,
    platform: "macos" as const,
    host: { handlers: backend.handlers },
  });
  await openSession(compactApp, "NSH skeleton");
  await compactApp.waitFor("accept-prompt-suggestion");
  expect(compactApp.shows("label:accept-prompt-suggestion >> text:Tab")).toBe(false);
  const compactArrow = compactApp.layout("accept-prompt-suggestion")!;
  expect(compactArrow.height).toBeLessThan(32);
  expect(compactArrow.width).toBe(compactArrow.height);
});

test("per-turn snapshot file changes start collapsed, expand on click, and open the diff review modal", async () => {
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"]!;
  const diffRequests: Record<string, unknown>[] = [];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const req = data as { action?: string; request?: Record<string, unknown> };
    if (req.action === "get_operation_diff") {
      diffRequests.push(req.request ?? {});
      return {
        ok: true,
        value: {
          filePath: String(req.request?.filePath ?? ""),
          originalContent: "const a = 1;\n",
          modifiedContent: "const a = 1;\nconst b = 2;\n",
        },
      };
    }
    const res = baseInvoke(data) as { ok?: boolean; value?: Record<string, unknown> };
    if (req.action === "get_session_transcript_view" && res?.ok && res.value && Array.isArray(res.value.turns)) {
      const turns = res.value.turns.map((turn: Record<string, unknown>) =>
        turn.turnId === "turn-2"
          ? {
              ...turn,
              fileChanges: [
                {
                  filePath: "/repo/src/nsh-ui/src/agentEvents.ts",
                  linesAdded: 5,
                  linesRemoved: 1,
                  changeKind: "modify",
                  operationId: "op-1",
                },
                {
                  filePath: "/repo/src/nsh-ui/src/state.ts",
                  linesAdded: 11,
                  linesRemoved: 4,
                  changeKind: "modify",
                  operationId: "op-2",
                },
              ],
            }
          : turn,
      );
      return {
        ...res,
        value: {
          ...res.value,
          turns,
        },
      };
    }
    return res;
  };

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Add the plan and fix the imports.");

  // Turn 1 has no fileChanges -> no card rendered. Turn 2 has 2 fileChanges -> collapsed by default.
  expect(app.shows("turn-changes-card-turn-1")).toBe(false);
  await app.waitFor("turn-changes-card-turn-2");
  expect(app.texts()).toContain("2 files changed");
  expect(app.texts()).toContain("+16");
  expect(app.texts()).toContain("-5");
  expect(app.shows("turn-change-file-turn-2-agentEvents.ts")).toBe(false);

  // Desktop review bar and review button stay compact with uniform inset around the button
  // and align pixel-for-pixel with the composer column even when TurnJumpRail is visible.
  await app.waitFor("turn-jump-rail");
  const desktopCard = app.layout("turn-changes-card-turn-2")!;
  const desktopReviewBtn = app.layout("turn-changes-review-turn-2")!;
  const desktopComposer = app.layout("id:chat-composer-surface")!;
  expect(desktopCard.x).toBe(desktopComposer.x);
  expect(desktopCard.width).toBe(desktopComposer.width);
  expect(desktopCard.height).toBeLessThanOrEqual(40);
  expect(desktopReviewBtn.height).toBeLessThanOrEqual(26);
  const desktopTopInset = desktopReviewBtn.y - desktopCard.y;
  const desktopBottomInset = desktopCard.y + desktopCard.height - (desktopReviewBtn.y + desktopReviewBtn.height);
  const desktopRightInset = desktopCard.x + desktopCard.width - (desktopReviewBtn.x + desktopReviewBtn.width);
  expect(Math.abs(desktopTopInset - desktopRightInset)).toBeLessThanOrEqual(1);
  expect(Math.abs(desktopBottomInset - desktopRightInset)).toBeLessThanOrEqual(1);

  // FlowChat metadata actions use the main 28px hit target and tight spacing.
  const desktopCopy = app.layout("copy-answer-turn-2")!;
  const desktopFork = app.layout("fork-turn-turn-2")!;
  expect(desktopCopy.width).toBe(28);
  expect(desktopCopy.height).toBe(28);
  expect(desktopFork.width).toBe(28);
  expect(desktopFork.x - (desktopCopy.x + desktopCopy.width)).toBeLessThanOrEqual(2);

  // Narrow desktop viewport (rail visible, pane narrower than contentWidth + 2 * railPad) stays aligned too.
  await app.setViewport(820, 900);
  await app.waitUntil(() => {
    const card = app.layout("turn-changes-card-turn-2");
    const composer = app.layout("id:chat-composer-surface");
    return Boolean(card && composer && card.x === composer.x && card.width === composer.width);
  });
  await app.setViewport(1440, 900);

  // Clicking header expands per-file rows.
  await app.press("turn-changes-toggle-turn-2");
  await app.waitFor("turn-change-file-turn-2-agentEvents.ts");
  expect(app.shows("turn-change-file-turn-2-state.ts")).toBe(true);

  // Clicking a file row opens the diff review modal and requests operation diff.
  await app.press("turn-change-file-turn-2-agentEvents.ts");
  await app.waitFor("turn-changes-review-modal");
  await app.waitFor("const b = 2;");
  expect(diffRequests[0]).toMatchObject({
    sessionId: "session-1",
    filePath: "/repo/src/nsh-ui/src/agentEvents.ts",
    operationId: "op-1",
  });

  // The review bar stays compact. Its footer actions have independent touch targets.
  const compactApp = await open("../App.tsx", {
    width: 640,
    height: 820,
    platform: "macos" as const,
    host: { handlers: backend.handlers },
  });
  await openSession(compactApp, "NSH skeleton");
  await compactApp.waitFor("turn-changes-card-turn-2");
  const compactCard = compactApp.layout("turn-changes-card-turn-2")!;
  const compactReviewBtn = compactApp.layout("turn-changes-review-turn-2")!;
  const compactComposer = compactApp.layout("id:chat-composer-surface")!;
  expect(compactCard.x).toBe(compactComposer.x);
  expect(compactCard.width).toBe(compactComposer.width);
  expect(compactCard.height).toBeLessThanOrEqual(40);
  expect(compactReviewBtn.height).toBeLessThanOrEqual(26);
  const compactCopy = compactApp.layout("copy-answer-turn-2")!;
  const compactFork = compactApp.layout("fork-turn-turn-2")!;
  for (const action of [compactCopy, compactFork]) {
    expect(action.width).toBe(44);
    expect(action.height).toBe(44);
  }
  const actionGap = compactFork.x - (compactCopy.x + compactCopy.width);
  expect(actionGap).toBeGreaterThanOrEqual(0);
  expect(actionGap).toBeLessThanOrEqual(2);
});

test("welcome page hides the composer and session actions until a session opens", async () => {
  const backend = createBackend({ sessions: [] });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.waitFor("id:session-welcome");

  // No session is selected yet: composer dock and its disabled caption must not clutter the welcome screen.
  expect(app.shows("composer")).toBe(false);
  expect(app.shows("thread-actions-trigger")).toBe(false);
  expect(app.shows("agent-picker")).toBe(false);
  expect(app.shows("bot-capsule-trigger")).toBe(false);
  expect(app.texts()).not.toContain("No session selected");

  // Creating a session immediately mounts the composer dock on the fresh empty session.
  await app.hover("sidebar-workspace-row-workspace-1");
  await app.press("sidebar-new-session-workspace-1");
  await app.waitFor("composer");
  expect(app.shows("thread-actions-trigger")).toBe(true);
  expect(app.shows("agent-picker")).toBe(true);
  expect(app.shows("bot-capsule-trigger")).toBe(true);
});

test("returning to a session paints the tail it was left with and reloads it from the host", async () => {
  const backend = createBackend();
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  let holdSession1Reload = false;
  const reloadGate: { release: (() => void) | null } = { release: null };
  let markReloadStarted!: () => void;
  const reloadStarted = new Promise<void>(resolve => { markReloadStarted = resolve; });
  let delayedResponse: unknown = null;
  let heldRequest: { session_id?: string; cursor?: string } | undefined;

  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = (data ?? {}) as { action?: string; request?: { session_id?: string; cursor?: string } };
    if (args.action === "get_session_transcript_view" && args.request?.session_id === "session-1" && holdSession1Reload) {
      holdSession1Reload = false;
      heldRequest = args.request;
      delayedResponse = baseInvoke(data);
      return new Promise(resolve => {
        reloadGate.release = () => resolve(delayedResponse);
        markReloadStarted();
      });
    }
    return baseInvoke(data);
  };

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Port the session list.");

  // Switch to a second session: session-1's turns are released but for the tail its return paints first.
  await openSession(app, "Terminal migration");
  await app.waitFor("Port the terminal.");

  // Returning to session-1 shows that tail at once, without an empty view, while the host's answer is out.
  holdSession1Reload = true;
  const switchPromise = app.press("id:sidebar-session-session-1 >> nth=0");
  // Let press handle the held reload; a concurrent waitUntil can pick it up
  // and block on reloadGate.release, which only runs after the wait.
  await Promise.race([reloadStarted, switchPromise]);
  expect(reloadGate.release).not.toBeNull();
  await app.waitUntil(() => app.texts().includes("Add the plan and fix the imports."));
  expect(app.texts()).not.toContain("How can I help today?");
  expect(app.texts()).not.toContain("Port the terminal.");

  // The host's answer is the truth: it is a whole read and it replaces the tail.
  expect(heldRequest?.cursor).toBe(undefined);
  const answer = delayedResponse as { value: { turns: Array<{ user: { text: string; displayText?: string } }> } };
  answer.value.turns[answer.value.turns.length - 1]!.user = {
    ...answer.value.turns[answer.value.turns.length - 1]!.user,
    text: "Rewritten elsewhere.",
    displayText: "Rewritten elsewhere.",
  };
  reloadGate.release?.();
  await switchPromise;
  await app.waitFor("Port the session list.");
  await app.waitFor("Rewritten elsewhere.");
  expect(app.texts()).not.toContain("Add the plan and fix the imports.");
});

test("a single heavy turn with hundreds of items virtualizes its cells and halts auto-backfill", async () => {
  const makeHeavyTurn = (turnIndex: number, itemCount: number) => ({
    turnId: `heavy-turn-${turnIndex}`,
    turnIndex,
    kind: "user_dialog",
    status: "completed",
    settled: true,
    user: { id: `u-${turnIndex}`, text: `Heavy prompt ${turnIndex}`, timestampMs: 1763100000000 + turnIndex * 1000 },
    items: [
      ...Array.from({ length: itemCount }, (_, i) =>
        i % 2 === 0
          ? {
              kind: "tool" as const,
              id: `t-${turnIndex}-${i}`,
              roundIndex: 0,
              tool: {
                id: `t-${turnIndex}-${i}`,
                name: "ExecCommand",
                status: "completed",
                startMs: 1763100000000 + i,
                inputPreview: `step-${turnIndex}-${i}`,
                input: { cmd: `echo step-${turnIndex}-${i}`, payload: "x".repeat(2048) },
                result: { output: `output-${turnIndex}-${i}: ${"y".repeat(2048)}`, exit_code: 0 },
                success: true,
              },
            }
          : {
              kind: "text" as const,
              id: `note-${turnIndex}-${i}`,
              roundIndex: 0,
              text: `Progress note step-${turnIndex}-${i}`,
            },
      ),
      {
        kind: "text" as const,
        id: `final-${turnIndex}`,
        roundIndex: 0,
        text: `Heavy conclusion ${turnIndex}`,
      },
    ],
    startTimeMs: 1763100000000 + turnIndex * 1000,
    assistantTimestampMs: 1763100000500 + turnIndex * 1000,
  });

  const allTurns = [
    makeHeavyTurn(0, 20),
    makeHeavyTurn(1, 20),
    makeHeavyTurn(2, 20),
    makeHeavyTurn(3, 20),
    makeHeavyTurn(4, 240),
    makeHeavyTurn(5, 240),
  ];
  const backend = createBackend({
    sessions: [
      {
        sessionId: "session-heavy",
        sessionName: "Heavy agent turn",
        lastUpdated: 1763100006000,
        messageCount: 12,
        turnCount: allTurns.length,
        agentType: "Standard",
      } as never,
    ],
  });
  const transcriptCalls: Array<Record<string, unknown>> = [];
  const baseInvoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (payload: unknown) => {
    const args = (payload ?? {}) as { action?: string; request?: Record<string, unknown> };
    if (args.action === "get_session_transcript_view" && args.request?.session_id === "session-heavy") {
      transcriptCalls.push({ ...(args.request ?? {}) });
      const limit = Math.max(1, Number(args.request?.limit ?? 10));
      const before = typeof args.request?.before_turn_index === "number" ? args.request.before_turn_index : undefined;
      if (before !== undefined) {
        const end = Math.min(allTurns.length, Math.max(0, before));
        const start = Math.max(0, end - limit);
        return {
          ok: true,
          value: { sessionId: "session-heavy", mode: "before", turns: allTurns.slice(start, end), hasEarlier: start > 0 },
          transport: "dev",
        };
      }
      const cursor = typeof args.request?.cursor === "string" ? args.request.cursor : undefined;
      const latestTurn = allTurns[allTurns.length - 1]!;
      if (cursor && cursor === `tv1:${latestTurn.turnIndex}:fake:${latestTurn.turnId}`) {
        return {
          ok: true,
          value: {
            sessionId: "session-heavy",
            mode: "after",
            keptThroughIndex: latestTurn.turnIndex,
            turns: [],
            cursor,
            hasEarlier: true,
          },
          transport: "dev",
        };
      }
      const start = Math.max(0, allTurns.length - limit);
      const slice = allTurns.slice(start);
      const last = slice[slice.length - 1];
      return {
        ok: true,
        value: {
          sessionId: "session-heavy",
          mode: "full",
          turns: slice,
          cursor: last ? `tv1:${last.turnIndex}:fake:${last.turnId}` : undefined,
          hasEarlier: start > 0,
        },
        transport: "dev",
      };
    }
    return baseInvoke(payload);
  };

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "Heavy agent turn");
  await app.waitFor("Heavy conclusion 5");

  // Block-level virtualization keeps the top items of the 240-item turn unmounted while at the bottom.
  const screenText = app.texts().join("\n");
  expect(screenText).toContain("Heavy conclusion 5");
  expect(screenText).not.toContain("step-5-0");
  expect(screenText).not.toContain("Heavy prompt 4");

  // Stage 1 already exceeded INITIAL_BACKFILL_MAX_ITEMS (482 > 120), so auto-backfill must not fire.
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(transcriptCalls.filter(call => typeof call.before_turn_index === "number")).toHaveLength(0);

  // Jumping to the top of the loaded tail triggers upward paging (`onLoadMoreAtStart`)
  // using the smaller adaptive batch size (4, not 10) for heavy turns.
  await app.press("turn-jump-1");
  await app.waitUntil(() => transcriptCalls.some(call => typeof call.before_turn_index === "number"));
  const beforeCall = transcriptCalls.find(call => typeof call.before_turn_index === "number");
  expect(beforeCall).toMatchObject({ before_turn_index: 4, limit: 4 });
  await app.waitFor("turn-jump-6");
});

test("markdownPreviewCut and markdownPreviewSlice bound oversized fenced code blocks cleanly", () => {
  const singleFence = "```rust\n" + Array.from({ length: 400 }, (_, i) => `let line_${i} = ${i};`).join("\n") + "\n```";
  const cut = markdownPreviewCut(singleFence);
  expect(cut).toBeGreaterThan(0);
  expect(cut).toBeLessThan(singleFence.length);
  expect(cut).toBeLessThanOrEqual(4_000);
  const preview = markdownPreviewSlice(singleFence, cut);
  // Preview closes the open fence so the Markdown renderer does not ingest an unterminated code block.
  const fenceCount = (preview.match(/^```/gm) ?? []).length;
  expect(fenceCount % 2).toBe(0);
});

test("interleaved thinking and non-explore commands fold both live and settled without double spinners", async () => {
  const { turnItems } = await import("../src/format");
  // Unit check: every non-text run between plain text folds into one group,
  // including failed calls and single tools, so only plain text renders outside a fold.
  const foldedTurn = {
    turnId: "turn-fold-unit",
    user: { id: "u-fold", text: "Check build" },
    items: [
      { kind: "thinking", id: "th-1", text: "Check git status first" },
      { kind: "tool", id: "t-1", tool: { id: "t-1", name: "ExecCommand", status: "completed", input: { command: "git status" } } },
      { kind: "thinking", id: "th-2", text: "Run build next" },
      { kind: "tool", id: "t-2", tool: { id: "t-2", name: "ExecCommand", status: "completed", input: { command: "cargo check" } } },
      { kind: "tool", id: "t-fail", tool: { id: "t-fail", name: "ExecCommand", status: "error", error: "exit 1", input: { command: "false" } } },
      { kind: "text", id: "txt-1", text: "Found a failure." },
      { kind: "tool", id: "t-single", tool: { id: "t-single", name: "Read", status: "completed", input: { file_path: "/repo/a.rs" } } },
    ],
  };
  const projected = turnItems(foldedTurn);
  expect(projected.map(i => i.kind)).toEqual(["explore", "text", "explore"]);
  const group = projected[0]!;
  expect(group.kind).toBe("explore");
  if (group.kind === "explore") {
    expect(group.items.map(i => i.kind)).toEqual(["thinking", "tool", "thinking", "tool", "tool"]);
    expect(group.calls.map(c => c.id)).toEqual(["t-1", "t-2", "t-fail"]);
    expect(group.key).toBe("explore:tool:t-1");
  }
  const tailGroup = projected[2]!;
  expect(tailGroup.kind).toBe("explore");
  if (tailGroup.kind === "explore") {
    expect(tailGroup.calls.map(c => c.id)).toEqual(["t-single"]);
  }

  // Live streaming UI check: thinking + ExecCommand across rounds folds live into one row
  // (including the active command), and expanding reveals every Thinking and ExecCommand step.
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("Port the session list.");

  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-1", turnId: "turn-fold-live", userInput: "Inspect memory usage" },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://text-chunk",
    payload: { sessionId: "session-1", turnId: "turn-fold-live", roundId: "r-1", contentType: "thinking", text: "Inspecting PID first." },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://tool-event",
    payload: {
      sessionId: "session-1",
      turnId: "turn-fold-live",
      roundId: "r-1",
      toolEvent: {
        event_type: "Started",
        tool_id: "cmd-1",
        tool_name: "ExecCommand",
        params: { command: "ps aux" },
      },
    },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://tool-event",
    payload: {
      sessionId: "session-1",
      turnId: "turn-fold-live",
      roundId: "r-1",
      toolEvent: {
        event_type: "Completed",
        tool_id: "cmd-1",
        tool_name: "ExecCommand",
        result: { output: "pid 123" },
      },
    },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://text-chunk",
    payload: { sessionId: "session-1", turnId: "turn-fold-live", roundId: "r-2", contentType: "thinking", text: "Now checking footprint." },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://tool-event",
    payload: {
      sessionId: "session-1",
      turnId: "turn-fold-live",
      roundId: "r-2",
      toolEvent: {
        event_type: "Started",
        tool_id: "cmd-2",
        tool_name: "ExecCommand",
        params: { command: "footprint -p 123", activity_label: "Checking memory usage" },
      },
    },
  });

  // The group shows the current activity without exposing commands or reasoning.
  await app.waitFor("label:explore-group-explore:tool:cmd-1 >> text:Checking memory usage");
  expect(app.texts()).not.toContain("Thinking…");
  expect(app.texts().join("")).not.toContain("2 commands");
  expect(app.texts().join("")).not.toContain("Now checking footprint.");
  expect(app.texts().join("\n")).not.toContain("ps aux");
  expect(app.texts().join("\n")).not.toContain("footprint -p 123");
  expect(app.shows("label:turn-waiting-indicator")).toBe(false);

  // Both thoughts have settled when the second command starts.
  await app.press("label:explore-group-explore:tool:cmd-1");
  await app.waitFor("ps aux");
  await app.waitFor("footprint -p 123");
  expect(app.texts()).not.toContain("Thinking…");

  // Once cmd-2 finishes, the group settles immediately to "Ran 2 commands" (never lingering in "Running"
  // or "Thinking…" while session-1 awaits approval) and keeps the expanded rail open.
  await app.host.send("openbitfun.event", {
    event: "agentic://tool-event",
    payload: {
      sessionId: "session-1",
      turnId: "turn-fold-live",
      roundId: "r-2",
      toolEvent: {
        event_type: "Completed",
        tool_id: "cmd-2",
        tool_name: "ExecCommand",
        result: { output: "42 MB" },
      },
    },
  });
  await app.waitUntil(() => app.texts().includes("Ran") && !app.texts().includes("Thinking…"));
  expect(app.texts().join("")).toContain("2 commands");
  expect(app.texts()).not.toContain("Thinking…");
});

test("sending a message immediately shows a waiting indicator until streaming starts and between tool rounds", async () => {
  const backend = createBackend({
    sessions: [
      {
        sessionId: "session-wait",
        sessionName: "Wait flow",
        lastUpdated: 1763150000000,
        messageCount: 0,
        agentType: "Standard",
      },
    ],
  });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "Wait flow");
  await app.waitFor("How can I help today?");

  // Frame-0 feedback right after pressing Send (before turn-started or any model chunks arrive).
  await app.type("composer", "Explain the boot flow");
  await app.press("Send");
  await app.waitFor("Explain the boot flow");
  await app.waitFor("label:turn-waiting-indicator");
  expect(app.texts()).toContain("Waiting");
  expect(app.texts()).not.toContain("Thinking…");

  // Still visible after dialog-turn-started while awaiting first token (TTFT).
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-wait", turnId: "turn-wait-1", userInput: "Explain the boot flow" },
  });
  await app.waitFor("label:turn-waiting-indicator");
  expect(app.texts()).toContain("Waiting");
  expect(app.texts()).not.toContain("Thinking…");

  // Hides once a tool starts running inside the folded group, and the folded group absorbs
  // inter-round waiting in place with zero vertical bounce.
  await app.host.send("openbitfun.event", {
    event: "agentic://tool-event",
    payload: {
      sessionId: "session-wait",
      turnId: "turn-wait-1",
      roundId: "r-1",
      toolEvent: {
        event_type: "Started",
        tool_id: "read-1",
        tool_name: "Read",
        params: { file_path: "src/main.rs" },
      },
    },
  });
  await app.waitFor("label:explore-group-explore:tool:read-1");
  await app.waitUntil(() => !app.shows("label:turn-waiting-indicator"));
  // An older runtime without a caption still names the operation and file.
  expect(app.texts()).toContain("Reading main.rs");
  expect(app.texts()).not.toContain("Exploring");

  await app.host.send("openbitfun.event", {
    event: "agentic://tool-event",
    payload: {
      sessionId: "session-wait",
      turnId: "turn-wait-1",
      roundId: "r-1",
      toolEvent: {
        event_type: "Completed",
        tool_id: "read-1",
        tool_name: "Read",
        result: { content: "fn main() {}" },
      },
    },
  });
  await app.waitUntil(() => app.texts().includes("Reviewing the results…"));
  expect(app.shows("label:turn-waiting-indicator")).toBe(false);

  // Pauses while waiting on a user permission prompt, then resumes when resolved.
  await app.host.send("openbitfun.event", {
    event: "permission://event",
    payload: {
      event: "asked",
      request: {
        requestId: "perm-wait-1",
        action: "run_command",
        resources: ["cargo check"],
        sessionId: "session-wait",
        agentId: "Standard",
      },
    },
  });
  await app.waitFor("allow-once-perm-wait-1");
  await app.waitUntil(() => !app.texts().includes("Reviewing the results…"));
  expect(app.shows("label:turn-waiting-indicator")).toBe(false);

  await app.press("allow-once-perm-wait-1");
  await app.waitFor("allow-once-perm-wait-1", { state: "gone" });
  await app.waitUntil(() => app.texts().includes("Reviewing the results…"));

  // Settles cleanly as soon as assistant text begins streaming in the next round.
  await app.host.send("openbitfun.event", {
    event: "agentic://text-chunk",
    payload: { sessionId: "session-wait", turnId: "turn-wait-1", roundId: "r-2", contentType: "text", text: "Boot starts in main." },
  });
  await app.waitFor("Boot starts in main.");
  await app.waitUntil(() => !app.texts().includes("Reviewing the results…"));
  expect(app.texts()).toContain("Explored");
  expect(app.shows("label:turn-waiting-indicator")).toBe(false);

  // Stays hidden once the turn completes.
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-completed",
    payload: { sessionId: "session-wait", turnId: "turn-wait-1" },
  });
  await app.waitUntil(() => !app.shows("label:turn-waiting-indicator"));
});

test("multi-command live turn stays in one steady folded row without leaking tools or double spinners", async () => {
  const backend = createBackend({
    sessions: [
      {
        sessionId: "session-multi-cmd",
        sessionName: "Multi cmd",
        lastUpdated: 1763150000000,
        messageCount: 0,
        agentType: "Standard",
      },
    ],
  });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "Multi cmd");
  await app.waitFor("How can I help today?");

  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-multi-cmd", turnId: "turn-multi-1", userInput: "Summarize git changes" },
  });
  await app.waitFor("label:turn-waiting-indicator");
  const initialRow = app.layout("label:turn-waiting-indicator");
  expect(initialRow).not.toBeNull();

  const group = "label:explore-group-explore:tool:c1";
  const steps = [
    ["git status", "Checking the working tree"],
    ["git log -n 5", "Reviewing recent changes"],
    ["git diff --stat", "Identifying affected files"],
  ];
  for (let index = 0; index < steps.length; index++) {
    const [command, activity_label] = steps[index]!;
    const tool = { tool_id: `c${index + 1}`, tool_name: "ExecCommand" };
    const emit = (event_type: string, fields: Record<string, unknown>) => app.host.send("openbitfun.event", {
      event: "agentic://tool-event",
      payload: {
        sessionId: "session-multi-cmd",
        turnId: "turn-multi-1",
        roundId: `r-${index + 1}`,
        toolEvent: { ...tool, event_type, ...fields },
      },
    });
    await emit("Started", { params: { command, activity_label } });
    await app.waitFor(`${group} >> text:${activity_label}`);
    expect(app.shows("label:turn-waiting-indicator")).toBe(false);
    expect(app.texts()).not.toContain("Thinking…");
    expect(app.texts().join("")).not.toContain(`${index + 1} command`);
    expect(app.texts().join("")).not.toContain(command);
    expect(app.layout(group)?.y).toBe(initialRow?.y);

    await emit("Progress", { message: "private command output" });
    expect(app.texts().join("")).not.toContain("private command output");
    await emit("Completed", { result: { output: "done" } });
    // The named task stays readable between rounds even for instant calls.
    expect(app.texts()).toContain(activity_label);
    expect(app.shows("label:turn-waiting-indicator")).toBe(false);
    expect(app.layout(group)?.y).toBe(initialRow?.y);
  }

  // Answer text takes the next row cleanly while the folded row settles to "Ran 3 commands".
  await app.host.send("openbitfun.event", {
    event: "agentic://text-chunk",
    payload: {
      sessionId: "session-multi-cmd",
      turnId: "turn-multi-1",
      roundId: "r-4",
      contentType: "text",
      text: "Here are the 5 commits from this week.",
    },
  });
  await app.waitFor("Here are the 5 commits from this week.");
  await app.waitUntil(() => !app.texts().includes("Identifying affected files"));
  expect(app.texts()).toContain("Ran");
  expect(app.texts().join("")).toContain("3 commands");
  expect(app.shows("label:turn-waiting-indicator")).toBe(false);
});

test("only plain text renders outside folds: OpenBitFunControl, failed tools, thinking, and commands fold uniformly both live and settled", async () => {
  const backend = createBackend({
    sessions: [
      {
        sessionId: "session-strict-fold",
        sessionName: "Strict fold",
        lastUpdated: 1763150000000,
        messageCount: 0,
        agentType: "Standard",
      },
    ],
  });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "Strict fold");
  await app.waitFor("How can I help today?");

  const send = (event: string, payload: Record<string, unknown>) =>
    app.host.send("openbitfun.event", {
      event,
      payload: { sessionId: "session-strict-fold", turnId: "turn-strict-1", ...payload },
    });

  await send("agentic://dialog-turn-started", { userInput: "Inspect remote repos" });
  // Phase 1 (before first plain text): list + failed execute + execute + thinking.
  await send("agentic://tool-event", {
    roundId: "r-1",
    toolEvent: { event_type: "Started", tool_id: "obf-1", tool_name: "OpenBitFunControl", params: { action: "list" } },
  });
  await send("agentic://tool-event", {
    roundId: "r-1",
    toolEvent: { event_type: "Completed", tool_id: "obf-1", tool_name: "OpenBitFunControl", result: { ok: true } },
  });
  await send("agentic://tool-event", {
    roundId: "r-1",
    toolEvent: {
      event_type: "Started",
      tool_id: "obf-2",
      tool_name: "OpenBitFunControl",
      params: { action: "execute", arguments: { localPath: "/tmp/try1" } },
    },
  });
  await send("agentic://tool-event", {
    roundId: "r-1",
    toolEvent: { event_type: "Failed", tool_id: "obf-2", tool_name: "OpenBitFunControl", error: "root path mismatch" },
  });
  await send("agentic://tool-event", {
    roundId: "r-1",
    toolEvent: {
      event_type: "Started",
      tool_id: "obf-3",
      tool_name: "OpenBitFunControl",
      params: { action: "execute", arguments: { localPath: "/tmp/try2" } },
    },
  });
  await send("agentic://tool-event", {
    roundId: "r-1",
    toolEvent: { event_type: "Completed", tool_id: "obf-3", tool_name: "OpenBitFunControl", result: { ok: true } },
  });
  await send("agentic://text-chunk", { roundId: "r-2", contentType: "thinking", text: "Pull root is /root." });
  // Plain text between non-text phases.
  await send("agentic://text-chunk", { roundId: "r-2", contentType: "text", text: "Adjusting pull root to /root." });

  // Phase 2 (after plain text): execute + bash + failed execute + thinking + execute.
  await send("agentic://tool-event", {
    roundId: "r-3",
    toolEvent: { event_type: "Started", tool_id: "obf-4", tool_name: "OpenBitFunControl", params: { action: "execute" } },
  });
  await send("agentic://tool-event", {
    roundId: "r-3",
    toolEvent: { event_type: "Completed", tool_id: "obf-4", tool_name: "OpenBitFunControl", result: { ok: true } },
  });
  await send("agentic://tool-event", {
    roundId: "r-3",
    toolEvent: { event_type: "Started", tool_id: "bash-1", tool_name: "ExecCommand", params: { command: "cat /tmp/head" } },
  });
  await send("agentic://tool-event", {
    roundId: "r-3",
    toolEvent: { event_type: "Completed", tool_id: "bash-1", tool_name: "ExecCommand", result: { output: "not found", exit_code: 1 } },
  });
  await send("agentic://tool-event", {
    roundId: "r-3",
    toolEvent: { event_type: "Started", tool_id: "obf-5", tool_name: "OpenBitFunControl", params: { action: "execute" } },
  });
  await send("agentic://tool-event", {
    roundId: "r-3",
    toolEvent: { event_type: "Failed", tool_id: "obf-5", tool_name: "OpenBitFunControl", error: "missing ref" },
  });
  await send("agentic://text-chunk", { roundId: "r-4", contentType: "thinking", text: "Checking packed refs." });
  await send("agentic://tool-event", {
    roundId: "r-4",
    toolEvent: { event_type: "Started", tool_id: "obf-6", tool_name: "OpenBitFunControl", params: { action: "execute" } },
  });
  await send("agentic://tool-event", {
    roundId: "r-4",
    toolEvent: { event_type: "Completed", tool_id: "obf-6", tool_name: "OpenBitFunControl", result: { ok: true } },
  });

  // Only the plain text is displayed directly; all phase-1 and phase-2 non-text steps fold into 2 groups.
  await app.waitFor("Adjusting pull root to /root.");
  await app.waitFor("label:explore-group-explore:tool:obf-1");
  await app.waitFor("label:explore-group-explore:tool:obf-4");
  const collapsedText = app.texts().join("\n");
  expect(collapsedText).not.toContain("OpenBitFunControl");
  expect(collapsedText).not.toContain("cat /tmp/head");
  expect(collapsedText).not.toContain("Pull root is /root.");
  expect(collapsedText).not.toContain("Checking packed refs.");
  // Failed intermediate tools and non-zero command exits never display Failed/Error/exit badges.
  expect(app.texts()).not.toContain("Failed");
  expect(app.texts()).not.toContain("Error");
  expect(app.texts()).not.toContain("exit 1");
  expect(app.shows("label:tool-card-OpenBitFunControl")).toBe(false);
  expect(app.shows("label:tool-card-ExecCommand")).toBe(false);

  // Expanding Phase 1 reveals all 3 OpenBitFunControl steps and the thinking block neutrally.
  await app.press("label:explore-group-explore:tool:obf-1");
  await app.waitFor("label:tool-card-OpenBitFunControl >> nth=2");
  expect(app.texts().join("\n")).not.toContain('{"action":"execute"');
  expect(app.texts()).not.toContain("Failed");
  expect(app.texts()).not.toContain("Error");

  // Expanding the retried step still preserves its output neutrally under Result without Error/Failed badges.
  await app.press("label:tool-card-OpenBitFunControl >> nth=1");
  await app.waitFor("root path mismatch");
  expect(app.texts()).toContain("Result");
  expect(app.texts()).not.toContain("Failed");
  expect(app.texts()).not.toContain("Error");

  // Expanding Phase 2 reveals both OpenBitFunControl calls, the non-zero command, and the thinking block without error tags.
  await app.press("label:explore-group-explore:tool:obf-4");
  await app.waitFor("cat /tmp/head");
  expect(app.texts()).not.toContain("Failed");
  expect(app.texts()).not.toContain("Error");
  expect(app.texts()).not.toContain("exit 1");
});

test("session actions menu matches sidebar session row height and composer mode/model chips omit redundant hover tooltips", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("agent-picker");
  await app.waitFor("bot-capsule-trigger");

  // Hovering the visible mode and model chips must not echo "Agent: ..." or "Model: ..." tooltips.
  await app.hover("agent-picker");
  await app.wait(600);
  expect(app.texts().some(text => /^Agent:/i.test(text))).toBe(false);

  await app.hover("bot-capsule-trigger");
  await app.wait(600);
  expect(app.texts().some(text => /^Model:/i.test(text))).toBe(false);

  // Every row in the session header ⋯ popover matches the height of a session row in the sidebar.
  const sessionRow = app.layout("id:sidebar-session-session-1 >> nth=0");
  expect(sessionRow?.height).toBeGreaterThan(0);

  await app.press("thread-actions-trigger");
  await app.waitFor("session-delete-trigger");
  expect(app.layout("session-menu-copy-id-session-1")?.height).toBe(sessionRow?.height);
  expect(app.layout("session-menu-export-session-1")?.height).toBe(sessionRow?.height);
  expect(app.layout("session-menu-storage-session-1")?.height).toBe(sessionRow?.height);
  expect(app.layout("session-delete-trigger")?.height).toBe(sessionRow?.height);

  await app.press("session-delete-trigger");
  await app.waitFor("session-delete-inline-confirm");
  expect(app.layout("session-delete-inline-confirm")?.height).toBe(sessionRow?.height);
});

test("workspace plus reopens the owner's blank session and preserves an unsent draft", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  const requests: { preferredSessionId?: string; excludedSessionIds: string[] }[] = [];
  backend.handlers["openbitfun.invoke"] = data => {
    const call = data as { action: string; request?: { reuseBlank?: typeof requests[number] } };
    if (call.action === "create_session" && call.request?.reuseBlank) {
      requests.push(call.request.reuseBlank);
      if (requests.length === 2) {
        return { ok: true, value: { sessionId: "session-new", sessionName: "New session", agentType: "Standard", reused: true } };
      }
    }
    return invoke(data);
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  const plus = async () => {
    await app.hover("id:sidebar-workspace-row-workspace-1");
    await app.press("sidebar-new-session-workspace-1");
  };
  await plus();
  await app.waitFor("How can I help today?");
  const start = backend.calls.length;
  await plus();
  await app.waitUntil(() => backend.calls.slice(start).some(call =>
    call.action === "get_session_transcript_view" && (call.request as { session_id?: string }).session_id === "session-new"));
  expect(requests[1]).toEqual({ preferredSessionId: "session-new", excludedSessionIds: [] });

  await app.type("composer", "Keep this draft");
  await plus();
  await app.waitFor("id:sidebar-session-session-new-2");
  expect(requests[2].excludedSessionIds).toContain("session-new");
  await app.press("id:sidebar-session-session-new");
  await app.waitUntil(() => composerValue(app) === "Keep this draft");
});

test("workspace plus in a split pane reuses a session on the selected fleet device", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => (data as { action?: string }).action === "create_session"
    ? { ok: true, value: { sessionId: "peer-blank", sessionName: "Peer blank", agentType: "Standard", reused: true } }
    : invoke(data);
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: { revision: 1, full: true, removedDeviceIds: [], devices: [
      fleetDeviceRow("dev-a", "Entry", [{ workspaceId: "ws-a", name: "Entry project", rootPath: "/entry",
        sessions: [fleetSessionRow("dev-a", "ws-a", "s-a", "Entry session")] }], { isClientDevice: true }),
      fleetDeviceRow("dev-b", "Owner", [{ workspaceId: "ws-b", name: "Peer project", rootPath: "/peer",
        kind: "remote_ssh", connectionId: "ssh-peer", sessions: [fleetSessionRow("dev-b", "ws-b", "peer-blank", "Peer blank")] }]),
    ] },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, platform: "web", host: { handlers: host.handlers } });
  await app.press("id:sidebar-session-s-a");
  await app.type("composer", "Draft on entry");
  await app.press("id:session-split-toggle");
  await app.waitFor("id:secondary-session-pane");
  await app.press("id:sidebar-session-peer-blank");
  const start = host.fleetCalls.length;
  await app.hover("id:sidebar-workspace-row-ws-b");
  await app.press("sidebar-new-session-ws-b");
  await app.waitUntil(() => host.fleetCalls.slice(start).some(call =>
    call.command === "get_session_transcript_view" && call.target === "dev-b"));
  expect(host.fleetCalls.slice(start).find(call => call.command === "create_session")).toMatchObject({
    target: "dev-b", args: { request: { workspaceId: "ws-b", workspacePath: "/peer",
      reuseBlank: { preferredSessionId: "peer-blank", excludedSessionIds: [] } } },
  });
  expect(host.pageHostCalls).toEqual([]);
});

test("creating a session on the active workspace reuses cached default mode and skips empty-session open RPCs", async () => {
  const backend = createBackend();
  const gate: { release?: () => void } = {};
  let markHeld!: () => void;
  const catalogueHeld = new Promise<void>(resolve => { markHeld = resolve; });
  let holdCatalogue = false;
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const answer = invoke(data);
    if (holdCatalogue && (data as { action?: string }).action === "list_persisted_sessions_page") {
      holdCatalogue = false;
      return new Promise(resolve => {
        gate.release = () => resolve(answer);
        markHeld();
      });
    }
    return answer;
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor("label:agent-picker >> text:Standard");

  const startIndex = backend.calls.length;
  holdCatalogue = true;
  await app.hover("id:sidebar-workspace-row-workspace-1");
  const click = app.press("sidebar-new-session-workspace-1");
  try {
    await Promise.race([catalogueHeld, click]);
    expect(Boolean(gate.release)).toBe(true);
    await app.waitUntil(() => app.shows("How can I help today?"));
  } finally {
    holdCatalogue = false;
    gate.release?.();
  }
  await click;

  const callsAfter = backend.calls.slice(startIndex);
  const createIdx = callsAfter.findIndex(call => call.action === "create_session");
  expect(createIdx).toBeGreaterThanOrEqual(0);
  // Cached default mode for the active workspace: no blocking mode-catalog RPC before create_session.
  const catalogBeforeCreate = callsAfter
    .slice(0, createIdx)
    .filter(call => call.action === "get_session_mode_catalog");
  expect(catalogBeforeCreate).toEqual([]);

  // Freshly created empty sessions skip redundant transcript, mailbox, and unread-receipt RPCs.
  const newSessionId = "session-new";
  expect(
    callsAfter.some(
      call =>
        call.action === "get_session_transcript_view" &&
        (call.request as { session_id?: string })?.session_id === newSessionId,
    ),
  ).toBe(false);
  expect(
    callsAfter.some(
      call =>
        call.action === "mark_session_seen" &&
        (call.request as { sessionId?: string })?.sessionId === newSessionId,
    ),
  ).toBe(false);
  expect(
    callsAfter.some(
      call =>
        call.action === "get_session_interaction_mailbox" &&
        (call.request as { sessionId?: string })?.sessionId === newSessionId,
    ),
  ).toBe(false);
});

test("live actions replace the mixed counters and only use complete, top-level captions", async () => {
  const sessionId = "session-activity";
  const backend = createBackend({
    sessions: [{ sessionId, sessionName: "Live activity", messageCount: 0, workspaceId: "workspace-1" }],
  });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "Live activity");
  const turn = { sessionId, turnId: "turn-activity", roundId: "r1" };
  backend.setRunningTurn(sessionId, turn.turnId);
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started", payload: { ...turn, userInput: "Inspect and run" },
  });
  const send = (event_type: string, tool_id: string, tool_name: string, params?: unknown) =>
    app.host.send("openbitfun.event", {
      event: "agentic://tool-event",
      payload: { ...turn, toolEvent: { event_type, tool_id, tool_name, params } },
    });
  const group = "label:explore-group-explore:tool:read-1";
  await send("Started", "read-1", "Read", { file_path: "/repo/a.ts" });
  await app.waitFor(`${group} >> text:Reading a.ts`);
  const before = app.layout(group);
  await send("EarlyDetected", "grep-1", "Grep");
  await send("ParamsPartial", "grep-1", "Grep", '{"activity_label":"Finding');
  expect(app.texts()).toContain("Reading a.ts");
  await send("ParamsPartial", "grep-1", "Grep", ' callers", "pattern": "foo"}');
  await app.waitFor(`${group} >> text:Finding callers`);
  for (const event of ["Queued", "Waiting", "Started"]) {
    await send(event, "grep-1", "Grep");
    expect(app.texts()).toContain("Finding callers");
  }
  await send("Completed", "grep-1", "Grep");
  await app.waitFor(`${group} >> text:Reading a.ts`);
  await send("Completed", "read-1", "Read");
  const beforePartial = app.texts();
  await send("ParamsPartial", "exec-1", "ExecCommand", '{"activity_label":"Checking');
  expect(app.texts()).toEqual(beforePartial);
  expect(app.texts()).not.toContain("Checking");
  await send("ParamsPartial", "exec-1", "ExecCommand", '  the\\nlogin flow", "cmd": "secret');
  await app.waitFor(`${group} >> text:Checking the login flow`);
  await send("Started", "exec-1", "ExecCommand", {
    cmd: "secret", activity_label: "Checking the login flow", nested: { activity_label: "Wrong" },
  });
  expect(app.texts()).toContain("Checking the login flow");
  const text = app.texts().join("");
  for (const hidden of ["secret", "Wrong", "1 file", "1 search", "1 command"]) expect(text).not.toContain(hidden);
  expect(app.layout(group)?.height).toBe(before?.height);
  expect(app.layout(group)?.y).toBe(before?.y);

  await send("ParamsPartial", "write-1", "Write", '{"nested":{"activity_label":"Not a caption"}');
  expect(app.texts()).toContain("Checking the login flow");
  expect(app.texts().join("")).not.toContain("Not a caption");
  await send("ConfirmationNeeded", "write-1", "Write", { file_path: "/repo/b.ts" });
  await app.waitFor(`${group} >> text:Awaiting approval`);
  await send("Completed", "exec-1", "ExecCommand");
  await app.waitFor(`${group} >> text:Awaiting approval`);
  expect(app.texts()).not.toContain("Checking the login flow");
});

test("live captions skip transient updates and short returns to an older parallel command", async () => {
  const sessionId = "session-activity-timing";
  const backend = createBackend({
    sessions: [{ sessionId, sessionName: "Timed activity", messageCount: 0, workspaceId: "workspace-1" }],
  });
  // The web host exercises the real caption timers, including with reduced motion.
  const app = await open("../App.tsx", {
    ...DESKTOP, platform: "web", reducedMotion: true, clock: {}, host: { handlers: backend.handlers },
  });
  await openSession(app, "Timed activity");
  const turn = { sessionId, turnId: "turn-timing", roundId: "r1" };
  backend.setRunningTurn(sessionId, turn.turnId);
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started", payload: { ...turn, userInput: "Summarize today's commits" },
  });
  const send = (event_type: string, tool_id: string, params?: unknown) =>
    app.host.send("openbitfun.event", {
      event: "agentic://tool-event",
      payload: { ...turn, toolEvent: { event_type, tool_id, tool_name: "ExecCommand", params } },
    });
  const clock = app.clock!;
  await send("EarlyDetected", "a");
  await app.waitFor("label:explore-group-explore:tool:a");
  clock.pause();
  await clock.fastForward(150);
  expect(app.texts()).not.toContain("Thinking…");
  const first = "Reviewing today's commits";
  const second = "Checking the branch";
  await send("Started", "a", { activity_label: first });
  expect(app.texts()).toContain(first);
  await clock.fastForward(500);
  await send("ParamsPartial", "b", '{"activity_label":"Checking the branch",');
  await clock.fastForward(500);
  expect(app.texts()).toContain(first);
  await send("Queued", "b");
  await clock.fastForward(600);
  expect(app.texts()).toContain(second);
  await send("Started", "b", { activity_label: second });
  await clock.fastForward(1600);
  await send("Completed", "b");
  await clock.fastForward(700);
  expect(app.texts()).toContain(second);
  await send("Completed", "a");
  await send("EarlyDetected", "c");
  await clock.fastForward(1500);
  expect(app.texts()).toContain(second);
  await send("Started", "c", { activity_label: "Comparing file changes" });
  await clock.fastForward(80);
  await send("Started", "d", { activity_label: "Checking pull requests" });
  expect(app.texts()).not.toContain("Comparing file changes");
  await clock.fastForward(300);
  expect(app.texts()).toContain("Checking pull requests");
  await send("Completed", "d");
  await clock.fastForward(1800);
  // When a parallel task really does continue, its activity becomes relevant again.
  expect(app.texts()).toContain("Comparing file changes");
  await send("Completed", "c");
  await clock.fastForward(2000);
  expect(app.texts()).toContain("Comparing file changes");
  expect(app.texts()).not.toContain("Checking pull requests");
  await send("Started", "e", { activity_label: "Do not replay after approval" });
  await send("ConfirmationNeeded", "e");
  await clock.fastForward(2000);
  expect(app.texts()).toContain("Awaiting approval");
  expect(app.texts()).not.toContain("Do not replay after approval");
  clock.resume();
});

test("remote activity stays in its own pane and fast updates settle on the latest goal", async () => {
  const backend = createBackend();
  const { app } = await openSplitWithRemoteSession(backend);
  await app.waitFor("id:secondary-composer-draft");
  const sessionId = "s-b1";
  const turnId = "peer-turn";
  backend.setRunningTurn(sessionId, turnId);
  let seq = 0;
  const send = (event: string, fields: Record<string, unknown>) => app.host.send("openbitfun.obpFrames", [JSON.stringify({
    jsonrpc: "2.0", method: "event",
    params: { seq: ++seq, origin: "dev-b", event, payload: { sessionId, turnId, roundId: "r1", ...fields } },
  })]);
  const read = (id: string, activity_label?: string) => send("agentic://tool-event", {
    toolEvent: { event_type: "Started", tool_id: id, tool_name: "Read",
      params: { file_path: `/srv/repo/${id}.ts`, activity_label } },
  });
  await send("agentic://dialog-turn-started", { userInput: "Check login" });
  await read("route");
  await app.waitFor("id:secondary-session-pane >> text:Reading route.ts");
  await read("auth", "Checking authentication");
  await read("guard", "Inspecting navigation");
  await read("logout", "Checking session expiry");
  await app.waitFor("id:secondary-session-pane >> text:Checking session expiry");
  await app.waitFor("Checking authentication", { state: "gone" });
  expect(app.texts()).not.toContain("Inspecting navigation");
  expect(app.shows("id:primary-session-pane >> text:Checking session expiry")).toBe(false);
  expect(app.texts().join("")).not.toContain("/srv/repo/");
});

test("composer endActions keep uniform optical spacing across model pill, shield, context ring, and submit button", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.host.send("openbitfun.event", {
    event: "agentic://token-usage-updated",
    payload: { sessionId: "session-1", turnId: "t", inputTokens: 1200, outputTokens: 300, maxContextTokens: 128000, isSubagent: false },
  });
  await app.waitFor("context-usage");

  const leftCapsule = app.layout("id:composer-left-capsule")!;
  const rightCapsule = app.layout("id:composer-right-capsule")!;
  const actionCapsule = app.layout("id:composer-action-capsule")!;
  const plus = app.layout("composer-plus")!;
  const agent = app.layout("agent-picker")!;
  const model = app.layout("bot-capsule-trigger")!;
  const ring = app.layout("context-usage")!;
  const shield = app.layout("permission-mode-pill")!;
  const submit = app.layout("Send")!;

  expect(leftCapsule).not.toBeNull();
  expect(rightCapsule).not.toBeNull();
  expect(actionCapsule).not.toBeNull();
  expect(plus).not.toBeNull();
  expect(agent).not.toBeNull();
  expect(model).not.toBeNull();
  expect(ring).not.toBeNull();
  expect(shield).not.toBeNull();
  expect(submit).not.toBeNull();

  // All three outer capsules share the exact 34px height; every embedded control shares the 26px concentric track.
  for (const cap of [leftCapsule, rightCapsule, actionCapsule]) {
    expect(Math.abs(cap.height - 34)).toBeLessThanOrEqual(1);
    expect(Math.abs((cap.y + cap.height / 2) - (actionCapsule.y + actionCapsule.height / 2))).toBeLessThanOrEqual(1);
  }
  for (const box of [plus, agent, model, ring, shield, submit]) {
    expect(Math.abs(box.height - 26)).toBeLessThanOrEqual(1);
    expect(Math.abs((box.y + box.height / 2) - (submit.y + submit.height / 2))).toBeLessThanOrEqual(1);
  }
  for (const circle of [plus, ring, shield, submit]) {
    expect(Math.abs(circle.width - 26)).toBeLessThanOrEqual(1);
  }

  // Concentric 4px inset on top, bottom, left, and right edges of all three capsules (outer r=17, inner r=13).
  expect(Math.abs((plus.y - leftCapsule.y) - 4)).toBeLessThanOrEqual(1);
  expect(Math.abs(((leftCapsule.y + leftCapsule.height) - (plus.y + plus.height)) - 4)).toBeLessThanOrEqual(1);
  expect(Math.abs((plus.x - leftCapsule.x) - 4)).toBeLessThanOrEqual(1);
  expect(Math.abs(((leftCapsule.x + leftCapsule.width) - (agent.x + agent.width)) - 4)).toBeLessThanOrEqual(1);

  expect(Math.abs((model.y - rightCapsule.y) - 4)).toBeLessThanOrEqual(1);
  expect(Math.abs(((rightCapsule.y + rightCapsule.height) - (model.y + model.height)) - 4)).toBeLessThanOrEqual(1);
  expect(Math.abs((model.x - rightCapsule.x) - 4)).toBeLessThanOrEqual(1);
  expect(Math.abs(((rightCapsule.x + rightCapsule.width) - (ring.x + ring.width)) - 4)).toBeLessThanOrEqual(1);

  expect(Math.abs((shield.y - actionCapsule.y) - 4)).toBeLessThanOrEqual(1);
  expect(Math.abs(((actionCapsule.y + actionCapsule.height) - (submit.y + submit.height)) - 4)).toBeLessThanOrEqual(1);
  expect(Math.abs((shield.x - actionCapsule.x) - 4)).toBeLessThanOrEqual(1);
  expect(Math.abs(((actionCapsule.x + actionCapsule.width) - (submit.x + submit.width)) - 4)).toBeLessThanOrEqual(1);

  // Left capsule separates `+` and agent by 9px (4+1+4); engine capsule separates model and ring by 9px;
  // action capsule sits 6px to the right and pairs permission shield right next to submit (4px gap).
  const plusToAgent = agent.x - (plus.x + plus.width);
  const modelToRing = ring.x - (model.x + model.width);
  const engineToAction = actionCapsule.x - (rightCapsule.x + rightCapsule.width);
  const shieldToSubmit = submit.x - (shield.x + shield.width);
  expect(Math.abs(plusToAgent - 9)).toBeLessThanOrEqual(1);
  expect(Math.abs(modelToRing - 9)).toBeLessThanOrEqual(1);
  expect(Math.abs(engineToAction - 6)).toBeLessThanOrEqual(1);
  expect(Math.abs(shieldToSubmit - 4)).toBeLessThanOrEqual(1);

  // Adjacent capsule dividers hide while either neighboring control is hovered, and stay visible for non-adjacent hovers.
  expect(app.viewStyle("id:composer-left-divider")?.opacity).toBe(1);
  expect(app.viewStyle("id:composer-right-divider")?.opacity).toBe(1);

  await app.hover("composer-plus");
  await app.waitUntil(() => app.viewStyle("id:composer-left-divider")?.opacity === 0);
  expect(app.viewStyle("id:composer-right-divider")?.opacity).toBe(1);

  await app.hover("agent-picker");
  await app.waitUntil(() => app.viewStyle("id:composer-left-divider")?.opacity === 0);
  expect(app.viewStyle("id:composer-right-divider")?.opacity).toBe(1);

  await app.hover("bot-capsule-trigger");
  await app.waitUntil(() => app.viewStyle("id:composer-right-divider")?.opacity === 0);
  await app.waitUntil(() => app.viewStyle("id:composer-left-divider")?.opacity === 1);

  await app.hover("context-usage");
  await app.waitUntil(() => app.viewStyle("id:composer-right-divider")?.opacity === 0);
  await app.waitFor("id:context-usage-pill-label");
  expect(app.shows("label:context-usage >> text:128K")).toBe(true);
  const expandedRing = app.layout("context-usage")!;
  const expandedPill = app.layout("id:context-usage-pill")!;
  const expandedFill = app.layout("id:context-usage-pill-fill")!;
  expect(expandedRing.width).toBeGreaterThan(36);
  expect(Math.abs(expandedRing.height - 26)).toBeLessThanOrEqual(1);
  expect(Math.abs(expandedPill.height - 20)).toBeLessThanOrEqual(1);
  expect(Math.abs((expandedPill.y + expandedPill.height / 2) - (expandedRing.y + expandedRing.height / 2))).toBeLessThanOrEqual(1);
  expect(Math.abs((expandedRing.x + expandedRing.width) - (ring.x + ring.width))).toBeLessThanOrEqual(1);
  expect(expandedFill.width).toBeGreaterThan(0);
  expect(expandedFill.width).toBeLessThan(expandedPill.width);
  expect(Math.abs(expandedFill.height - expandedPill.height)).toBeLessThanOrEqual(1);

  await app.hover("permission-mode-pill");
  await app.waitUntil(() => app.viewStyle("id:composer-right-divider")?.opacity === 1);
  await app.waitFor("id:context-usage-pill-label", { state: "gone" });
  expect(Math.abs(app.layout("context-usage")!.width - 26)).toBeLessThanOrEqual(1);
});

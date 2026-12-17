import { expect, open, test } from "nsh/test";
import {
  formatBucket,
  formatCompactDuration,
  formatCompactRelativeTime,
  formatDate,
  formatDuration,
  formatMonthYear,
  formatPlural,
  formatRelativeTime,
  formatTimestamp,
  weekdayShortLabels,
} from "./src/format";
import {
  SUPPORTED_LOCALES,
  currentLocale,
  normalizeLocale,
  onAppLocalePersisted,
  setAppLocale,
  syncLocaleFromHost,
  tr,
  trForLocale,
} from "./src/i18n";
import { enUSMessages } from "./src/locales/en-US";
import { zhCNMessages } from "./src/locales/zh-CN";
import { zhTWMessages } from "./src/locales/zh-TW";
import { clearComposer, composerValue, showDevices,
  type BackendOptions,
  DEFAULT_USAGE,
  createBackend,
  createDeviceBackend,
  fixtureUsageActivity,
  openSession,
  openSessionRow,
  openToolScene,
  showAllSessions,
} from "./test/support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };

test("shell and sessions come from the host", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.waitFor("nav-library");
  // The streamlined sidebar keeps Search at top, Library directly below, this
  // device's workspace/session tree, and the account row at bottom.
  expect(app.shows("nav-openbitfun")).toBe(false);
  expect(app.shows("nav-new-session")).toBe(false);
  expect(app.shows("nav-inbox")).toBe(false);
  expect(app.shows("nav-all-sessions")).toBe(false);
  expect(app.shows("global-search-trigger")).toBe(true);
  expect(app.shows("nav-library")).toBe(true);
  expect(app.shows("sidebar-device-tree")).toBe(true);
  await app.waitFor("id:sidebar-session-session-1");
  await showAllSessions(app, "NSH skeleton");

  // The catalog is requested for the workspace the host reported.
  const listCall = backend.calls.find(call => call.action === "list_persisted_sessions_page");
  expect(listCall?.request).toMatchObject({ workspace_id: "workspace-1", limit: 50 });
});

test("the sidebar divider spans the content between the shortcuts and workspaces with equal insets", async () => {
  const backend = createBackend();
  backend.handlers["openbitfun.windowChrome"] = () => ({
    ok: true,
    value: { native: true, platform: "macos", overlayTrafficLights: true },
  });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.waitFor("id:sidebar-workspace-row-workspace-1");
  await app.hover("id:sidebar-workspace-row-workspace-1");
  await app.waitFor("sidebar-workspace-actions-workspace-1");

  const sidebar = app.layout("id:docked-sidebar")!;
  const taskBoard = app.layout("nav-task-board")!;
  const divider = app.layout("id:sidebar-library-divider")!;
  const workspaces = app.layout("sidebar-device-tree >> text:Workspaces")!;
  const workspaceActions = app.layout("sidebar-workspace-actions-workspace-1")!;
  const leftGap = divider.x - sidebar.x;
  const rightGap = sidebar.x + sidebar.width - (divider.x + divider.width);
  expect(leftGap).toBeGreaterThan(0);
  expect(leftGap).toBe(rightGap);
  expect(divider.y).toBeGreaterThan(taskBoard.y + taskBoard.height);
  expect(divider.y + divider.height).toBeLessThan(workspaces.y);
  expect(divider.x).toBeLessThanOrEqual(workspaces.x);
  expect(divider.x + divider.width).toBeGreaterThanOrEqual(workspaceActions.x + workspaceActions.width);
});

test("sessions open side by side in split view without hidden background tabs", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.waitFor("Port the session list.");

  // The header owns the split toggle in both single and split views.
  await app.press("thread-actions-trigger");
  expect(app.texts()).not.toContain("Open tabs");
  await app.waitFor("session-delete-trigger");
  expect(app.texts()).not.toContain("Split view");
  await app.keyboard.press("escape");
  await app.press("id:session-split-toggle");

  // Both sessions render simultaneously side by side with independent transcripts.
  await app.waitFor("id:secondary-session-pane");
  await app.waitFor("Port the terminal.");
  expect(app.texts()).toContain("Port the session list.");
  expect(app.texts()).toContain("Port the terminal.");

  await app.press("thread-actions-trigger");
  await app.waitFor("session-delete-trigger");
  expect(app.texts()).not.toContain("Close split");
  await app.keyboard.press("escape");
  await app.press("secondary-thread-actions-trigger");
  await app.waitFor("secondary-swap-panes");
  expect(app.texts()).not.toContain("Close split");
  await app.keyboard.press("escape");

  // Closing the secondary pane returns cleanly to single-pane mode and releases its transcript.
  await app.press("session-pane-close-1");
  await app.waitFor("id:secondary-session-pane", { state: "gone" });
  expect(app.texts()).toContain("Port the session list.");
  expect(app.texts()).not.toContain("Port the terminal.");
});

test("archived sessions are their own list and can be restored", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "NSH skeleton");
  // Archived rows stay out of All sessions; Settings › Archived sessions lists them.
  expect(app.texts()).not.toContain("Old experiment");
  await app.press("Settings");
  await app.press("Archived sessions");
  await app.waitFor("label:settings-archived");
  await app.waitFor("Old experiment");
  await app.press("label:settings-archived-restore-session-3");
  await app.waitUntil(() => backend.actions().includes("unarchive_session"));
  await showAllSessions(app, "Old experiment");
});

test("selecting a session loads its turns", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "Terminal migration");
  await openSessionRow(app, "Terminal migration >> nth=0");
  await app.waitFor("Port the terminal.");
  expect(backend.actions()).toContain("get_session_transcript_view");
  expect(app.texts()).toContain("Port the terminal.");
});

test("deleting a session drops its row and the catalog count with it", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "NSH skeleton");

  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.press("thread-actions-trigger");
  await app.press("session-delete-trigger");
  await app.waitFor("session-delete-confirm");
  await app.press("session-delete-confirm");

  expect(backend.calls.find(call => call.action === "delete_persisted_session")?.request).toMatchObject({
    session_id: "session-1",
    workspace_id: "workspace-1",
  });
  // The row leaves its workspace in the session tree with it.
  await showAllSessions(app, "Terminal migration");
  await app.waitUntil(() => !app.shows("label:sidebar-workspace-workspace-1 >> NSH skeleton"));
});

test("session header actions archive, rename and send a turn", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  expect(app.shows("id:session-header >> text:/")).toBe(true);

  await app.press("thread-actions-trigger");
  await app.press("Rename");
  expect(app.value("session-rename")).toBe("NSH skeleton");
  await app.clear("session-rename");
  await app.type("session-rename", "Renamed session");
  await app.press("Save");
  expect(backend.calls.find(call => call.action === "save_session_metadata")?.request).toMatchObject({
    fields: ["sessionName"],
    workspace_id: "workspace-1",
    metadata: { sessionId: "session-1", sessionName: "Renamed session" },
  });

  await app.type("composer", "Continue the migration");
  await app.press("Send");
  // Every send is the host's `submit_user_message`, addressed to the session's
  // own workspace; the host decides whether it starts, steers or queues.
  expect(backend.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({
    sessionId: "session-1",
    text: "Continue the migration",
    agentType: "Standard",
    workspaceId: "workspace-1",
  });
  expect(backend.userMessages[0]).toMatchObject({ outcome: "started" });

  await app.press("thread-actions-trigger");
  await app.press("Archive");
  expect(backend.calls.find(call => call.action === "archive_session")?.request).toMatchObject({
    session_id: "session-1",
    workspace_id: "workspace-1",
  });
});

test("each session row states what that session is doing", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "NSH skeleton");
  // Neither session was opened here: session-2 holds an unread result and
  // session-1 also awaits approval, so each row carries its one mark.
  await app.waitFor("label:Done");
  await app.waitFor("label:Needs you");

  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.waitFor("Port the session list.");

  // A turn in another session marks that row without touching this transcript.
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-2", turnId: "turn-2" },
  });
  expect(app.texts()).toContain("Port the session list.");
  await showAllSessions(app);
  await app.waitFor("label:Working");

  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-completed",
    payload: { sessionId: "session-2", turnId: "turn-2" },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-failed",
    payload: { sessionId: "session-2", turnId: "turn-3", reason: "provider refused" },
  });
  await app.waitFor("label:Failed");
  expect(app.shows("label:Working")).toBe(false);
});

test("settings switches the scheme it draws and remembers the choice", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", {
    ...DESKTOP,
    host: { handlers: backend.handlers },
    // The host's own appearance is dark; the app follows it until asked not to.
    colorScheme: "dark",
  });

  await showAllSessions(app, "NSH skeleton");
  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  await app.waitFor("Showing the dark scheme");
  expect(app.spanStyle("Showing the dark scheme").color).toBe("#b0b0b0ff");
  // Follow system starts ON and hides the theme gallery until turned off.
  expect(app.shows("appearance-swatch-openbitfun-light")).toBe(false);

  await app.press("appearance-follow-system");
  await app.waitFor("appearance-swatch-openbitfun-light");
  await app.press("appearance-swatch-openbitfun-light");
  await app.waitFor("Showing the light scheme");
  // The choice survives a restart of the surface.
  expect(app.storage()["openbitfun.nsh.appearance.v1"]).toBe("light");
  expect(app.storage()["openbitfun.nsh.appearance-id.v1"]).toBe("openbitfun-light");
  // Config row descriptions use the active scheme's secondary content token.
  expect(app.spanStyle("Showing the light scheme").color).toBe("#00000099");

  await app.press("appearance-follow-system");
  await app.waitFor("Showing the dark scheme");
  expect(app.shows("appearance-swatch-openbitfun-light")).toBe(false);
  expect(app.storage()["openbitfun.nsh.appearance.v1"]).toBe("system");
});

test("a message sent while a turn runs steers that turn instead of starting another", async () => {
  const backend = createBackend({
    configs: { "app.flow_chat.send_during_turn": "immediate" },
  });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.waitFor("Message");

  // The host reports the turn it started; it is the host that addresses it.
  backend.setRunningTurn("session-1", "turn-9");
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-1", turnId: "turn-9" },
  });
  await app.waitFor("Steer this session");

  await app.type("composer", "Also check the tests");
  await app.press("Send");

  await app.waitUntil(() => backend.userMessages.length === 1);
  // The stored policy (`immediate`) is applied by the host, not by this surface.
  expect(backend.userMessages[0]).toMatchObject({
    sessionId: "session-1",
    text: "Also check the tests",
    outcome: "steered",
    turnId: "turn-9",
  });
  // Steering lands in the turn that is already running, not in a second one,
  // and this surface no longer picks the steer command itself.
  expect(backend.actions()).not.toContain("steer_dialog_turn");
  expect(backend.actions()).not.toContain("start_dialog_turn");
});

/**
 * Waits for a command to reach the backend. Handlers that fire off a follow-up
 * command have no visible text of their own to wait for.
 */
async function waitForCalls(
  backend: ReturnType<typeof createBackend>,
  action: string,
  count = 1,
): Promise<Array<{ action: string; request: unknown }>> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const calls = backend.calls.filter(call => call.action === action);
    if (calls.length >= count) return calls;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`${action} never reached the host`);
}

test("a queued message waits in the host queue; this window never drains it", async () => {
  const backend = createBackend({ hostQueue: true });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.waitFor("Message");

  backend.setRunningTurn("session-1", "turn-9");
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-1", turnId: "turn-9" },
  });
  await app.waitFor("Queue follow-up…");

  await app.type("composer", "Then look at the docs");
  await app.press("Send");
  await app.waitFor("Queued 1");
  // Queueing is not steering, and nothing is kept in this surface's storage.
  expect(backend.userMessages[0]).toMatchObject({ outcome: "queued", text: "Then look at the docs" });
  expect(backend.actions()).not.toContain("steer_dialog_turn");
  expect(app.storage()["openbitfun.nsh.pending-queue.v1"]).toBeUndefined();

  backend.setRunningTurn("session-1", null);
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-completed",
    payload: { sessionId: "session-1", turnId: "turn-9" },
  });
  // The host drains its queue; this window only re-reads the rows.
  const lists = await waitForCalls(backend, "manage_dialog_queue", 2);
  expect(lists.every(call => (call.request as { action?: string })?.action === "list")).toBe(true);
  expect(backend.actions()).not.toContain("start_dialog_turn");

  // Once the queued turn actually starts, it leaves the queue immediately even if the
  // host snapshot had not yet marked it started before dialog-turn-started fired.
  const queuedTurnId = backend.userMessages[0].turnId;
  backend.setRunningTurn("session-1", queuedTurnId);
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-1", turnId: queuedTurnId, userInput: "Then look at the docs" },
  });
  await app.waitUntil(() => !app.shows("queued-panel"));
});

test("a host with a dialog queue keeps the message and promotes it on request", async () => {
  const backend = createBackend({ hostQueue: true });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.waitFor("Message");

  backend.setRunningTurn("session-1", "turn-9");
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-1", turnId: "turn-9" },
  });
  await app.waitFor("Queue follow-up…");

  await app.type("composer", "Hold this until the turn ends");
  await app.press("Send");
  await app.waitFor("Queued 1");

  // The host owns the row: the default setting (`queue`) queues the message
  // without sending an explicit per-message override from the composer.
  const submit = backend.calls.find(call => call.action === "submit_user_message");
  expect(submit?.request).toMatchObject({
    sessionId: "session-1",
    text: "Hold this until the turn ends",
    agentType: "Standard",
  });
  expect((submit?.request as Record<string, unknown>)?.sendDuringTurn).toBeUndefined();
  // Nothing reaches the running turn until the host promotes it.
  expect(backend.actions()).not.toContain("steer_dialog_turn");
  // A host queue is not a local list, so nothing is written to local storage.
  expect(app.storage()["openbitfun.nsh.pending-queue.v1"]).toBeUndefined();

  await app.press("Send now");
  const promote = backend.calls.find(call =>
    call.action === "manage_dialog_queue" && (call.request as { action?: string })?.action === "promote");
  expect(promote?.request).toMatchObject({ sessionId: "session-1" });
  // A promoted row has left the queue, so the panel stops listing it.
  expect(app.texts()).not.toContain("Hold this until the turn ends");
});

test("a host queue reorders its own rows against the revision it just read", async () => {
  const backend = createBackend({ hostQueue: true });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.waitFor("Message");

  backend.setRunningTurn("session-1", "turn-9");
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-1", turnId: "turn-9" },
  });
  await app.waitFor("Queue follow-up…");

  await app.type("composer", "First on the queue");
  await app.press("Send");
  await app.waitFor("Queued 1");
  await app.type("composer", "Second on the queue");
  await app.press("Send");
  await app.waitFor("Queued 2");

  // The first row moves to the end: "before nothing" is how the host spells last.
  await app.press("Down >> nth=0");

  const submits = backend.userMessages.filter(message => message.outcome === "queued").map(message => message.turnId);
  expect(submits).toHaveLength(2);
  // The host, not this surface, moved it: one reorder naming the revision the
  // fresh snapshot reported, which is the count of every mutation so far.
  expect(backend.queueReorders).toHaveLength(1);
  expect(backend.queueReorders[0]).toMatchObject({
    turnId: submits[0],
    beforeTurnId: null,
    expectedRevision: 2,
  });
  const texts = app.texts();
  expect(texts.indexOf("Second on the queue")).toBeLessThan(texts.indexOf("First on the queue"));
});

test("a queued row the host is holding back says why", async () => {
  const options: BackendOptions = { hostQueue: true, hostQueueBlocked: {} };
  const backend = createBackend(options);
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.waitFor("Message");

  backend.setRunningTurn("session-1", "turn-9");
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-1", turnId: "turn-9" },
  });
  await app.waitFor("Queue follow-up…");

  await app.type("composer", "Blocked by the host");
  await app.press("Send");
  await app.waitFor("Queued 1");

  const turnId = backend.userMessages.find(message => message.outcome === "queued")?.turnId ?? "";
  expect(turnId).not.toBe("");
  // The host starts holding the row back; the next snapshot says so.
  options.hostQueueBlocked![turnId] = "the workspace folder is not readable";

  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-completed",
    payload: { sessionId: "session-1", turnId: "turn-9" },
  });

  await app.waitFor("Blocked");
  await app.waitFor("Waiting: the workspace folder is not readable");
});

test("editing or cancelling a queued message never wipes the currently running turn's user bubble or stream", async () => {
  const backend = createBackend({ hostQueue: true });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.waitFor("Message");

  // Turn A is actively running with its user bubble and streamed response on screen.
  backend.setRunningTurn("session-1", "turn-active");
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-1", turnId: "turn-active", userInput: "Search the web for this" },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://text-chunk",
    payload: { sessionId: "session-1", turnId: "turn-active", roundId: "r1", text: "Searching now..." },
  });
  await app.waitFor("Search the web for this");
  await app.waitFor("Searching now...");

  // User queues Turn B while Turn A is still running.
  await app.type("composer", "Follow-up draft");
  await app.press("Send");
  await app.waitFor("Queued 1");
  const queuedTurnId = backend.userMessages.find(m => m.outcome === "queued")?.turnId ?? "";
  expect(queuedTurnId).not.toBe("");

  // Clicking Edit cancels queued Turn B on the host; the host emits `dialog-turn-cancelled` for Turn B.
  await app.press("Edit");
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-cancelled",
    payload: { sessionId: "session-1", turnId: queuedTurnId },
  });

  // Draft returns to composer, queue closes, AND Turn A's user bubble + live stream + Stop stay intact!
  await app.waitUntil(() => composerValue(app) === "Follow-up draft");
  expect(app.shows("queued-panel")).toBe(false);
  expect(app.texts()).toContain("Search the web for this");
  expect(app.texts()).toContain("Searching now...");

  // Late text chunk from a different stale turn ID must also not clobber Turn A.
  await app.host.send("openbitfun.event", {
    event: "agentic://text-chunk",
    payload: { sessionId: "session-1", turnId: "turn-stale-old", roundId: "r-old", text: "STALE CLOBBER" },
  });
  expect(app.texts().join("\n")).not.toContain("STALE CLOBBER");
  expect(app.texts()).toContain("Search the web for this");
  expect(app.texts()).toContain("Searching now...");
});

test("the session composer keeps its toolbar below the editor as the draft grows to five lines", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  const surfaceHeight = () => app.layout("id:chat-composer-surface")?.height ?? 0;
  const inputHeight = () => app.layout("id:composer-editor")?.height ?? 0;
  await app.waitFor("composer");

  // The toolbar has its own row even when the draft is empty.
  const baseInputHeight = inputHeight();
  const baseSurfaceHeight = surfaceHeight();
  expect(baseInputHeight).toBe(20);
  const editor = app.layout("id:composer-editor")!;
  const plus = app.layout("composer-plus")!;
  const model = app.layout("bot-capsule-trigger")!;
  expect(editor.y + editor.height).toBeLessThanOrEqual(plus.y);
  expect(plus.x + plus.width).toBeLessThanOrEqual(model.x);
  expect(Math.abs(plus.y + plus.height / 2 - model.y - model.height / 2)).toBeLessThanOrEqual(1);

  // Typing explicit newlines grows the text input line-by-line up to 5 lines and caps there.
  await app.type("composer", "Line 1");
  await app.keyboard.press("shift+enter");
  await app.type("composer", "Line 2");
  await app.waitUntil(() => inputHeight() === baseInputHeight * 2);
  expect(surfaceHeight()).toBeGreaterThan(baseSurfaceHeight);
  expect(app.layout("composer-plus")!.y).toBeGreaterThan(app.layout("id:composer-editor")!.y + inputHeight());
  expect(composerValue(app)).toBe("Line 1\nLine 2");
  const expandedHeight = surfaceHeight();

  await app.keyboard.press("shift+enter");
  await app.type("composer", "Line 3");
  await app.waitUntil(() => inputHeight() === baseInputHeight * 3);

  for (let line = 4; line <= 7; line += 1) {
    await app.keyboard.press("shift+enter");
    await app.type("composer", `Line ${line}`);
  }
  await app.waitUntil(() => inputHeight() === baseInputHeight * 5);
  const cappedSurfaceHeight = surfaceHeight();
  expect(cappedSurfaceHeight).toBeGreaterThan(expandedHeight);

  // Clearing shrinks back to the 1-line default.
  await clearComposer(app);
  await app.waitUntil(() => inputHeight() === baseInputHeight && surfaceHeight() === baseSurfaceHeight);

  // Long wrapped prose also grows and caps at 5 lines.
  await app.type("composer", "A draft long enough to wrap past five lines inside the composer input. ".repeat(14));
  await app.waitUntil(() => inputHeight() === baseInputHeight * 5);
  expect(surfaceHeight()).toBe(cappedSurfaceHeight);
  await clearComposer(app);
  await app.waitUntil(() => inputHeight() === baseInputHeight && surfaceHeight() === baseSurfaceHeight);

  // Shift+Enter inserts a newline without sending; Return submits.
  await app.type("composer", "First line");
  await app.keyboard.press("shift+enter");
  await app.waitUntil(() => inputHeight() === baseInputHeight * 2);
  expect(composerValue(app)).toBe("First line\n");
  expect(backend.userMessages).toHaveLength(0);
  await app.submit("composer");
  await app.waitUntil(() => backend.userMessages.some(message => message.text === "First line"));
});

test("a pasted image rides into the turn as a compact thumbnail attachment without a clipboard button", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", {
    ...DESKTOP,
    host: { handlers: backend.handlers },
  });

  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.waitFor("Message");
  expect(app.shows("Attach")).toBe(false);

  // Pasting an image URI attaches a compact square thumbnail (no filename text in composer).
  await app.paste("composer", { uris: ["file:///Users/me/Shots/pasted%20image.png"] });
  await app.waitFor("attachment-preview-attachment-drop-1");
  expect(app.texts()).not.toContain("pasted image.png");

  await app.type("composer", "What is in this image?");
  await app.press("Send");

  expect(backend.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({
    text: "What is in this image?",
    attachments: [
      {
        mime_type: "image/png",
        image_name: "pasted image.png",
        image_path: "/Users/me/Shots/pasted image.png",
      },
    ],
  });
  // The attachment belongs to the turn that just started, not to the next one.
  expect(app.shows("attachment-preview-attachment-drop-1")).toBe(false);
});

test("the session header copies a session and selects the copy", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.press("thread-actions-trigger");
  await app.press("Duplicate");
  expect(backend.calls.find(call => call.action === "copy_session")?.request).toMatchObject({
    source_session_id: "session-1",
    workspace_id: "workspace-1",
  });
  // The copy is in the catalog the scene reloads and becomes the selected session.
  await app.waitFor("NSH skeleton (copy)");
});

test("the session list asks the host for a new session", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  // A direct session starts where it was asked for: All sessions › By device › the workspace.
  await showAllSessions(app, "NSH skeleton");
  await app.hover("id:sidebar-workspace-row-workspace-1");
  await app.press("sidebar-new-session-workspace-1");
  await app.waitUntil(() => backend.calls.some(call => call.action === "create_session"));
  expect(backend.calls.find(call => call.action === "create_session")?.request).toMatchObject({
    sessionName: "New session",
    agentType: "Standard",
    workspaceId: "workspace-1",
  });
});

test("the composer's agent comes from the host catalogue and the shared preference", async () => {
  // `follow_last` is the desktop's strategy when nothing is pinned: both surfaces
  // then start the composer on the agent used last, whichever one chose it. No
  // session is open, which is when that preference is what the composer shows.
  const backend = createBackend({
    sessions: [],
    configs: {
      "app.flow_chat": { default_mode_strategy: "follow_last", last_mode_id: "Creative" },
    },
  });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  // With no session, the new shell starts one from All sessions › By device ›
  // "New session here"; it starts as the agent the composer is on (the shared
  // preference), and that pick is remembered where the desktop keeps it.
  await showAllSessions(app);
  await app.hover("id:sidebar-workspace-row-workspace-1");
  await app.press("sidebar-new-session-workspace-1");
  await app.waitUntil(() => backend.calls.some(call => call.action === "create_session"));
  expect(backend.calls.find(call => call.action === "create_session")?.request).toMatchObject({
    sessionName: "New session",
    agentType: "Creative",
  });
  await app.waitFor("label:agent-picker >> text:Creative");
  // The catalogue is asked for by workspace: that is what the host resolves an
  // agent against, and what makes a remote workspace answer with its own agents.
  // Its order, eligibility and default are the host's (`get_session_mode_catalog`).
  expect(backend.calls.find(call => call.action === "get_session_mode_catalog")?.request).toMatchObject({
    workspaceId: "workspace-1",
    workspacePath: "/repo",
  });

  // The top level offers only the four main modes plus secondary menu triggers; non-profile agents live in the submenu.
  await app.press("agent-picker");
  await app.waitFor("✓ Creative");
  expect(app.shows("agent-option-Minimal")).toBe(true);
  expect(app.shows("agent-option-Standard")).toBe(true);
  expect(app.shows("agent-option-Ultimate")).toBe(true);
  expect(app.shows("agent-option-Creative")).toBe(true);
  expect(app.shows("agent-submenu-builtin")).toBe(true);
  expect(app.shows("agent-submenu-external")).toBe(true);
  expect(app.texts()).not.toContain("Deep research");
  expect(app.texts()).not.toContain("OpenCode");
  expect(app.texts()).not.toContain("Claw");
  expect(app.texts()).not.toContain("The next turn in this session runs with your selected agent.");

  const creativeDescription = "Explores alternatives before editing.";
  expect(app.texts()).not.toContain(creativeDescription);
  await app.hover("agent-option-Creative");
  await app.waitFor(creativeDescription);

  // Hovering the built-in agents submenu opens the cascading secondary menu beside the primary popover.
  const mainBox = app.layout("id:agent-picker-popover")!;
  await app.hover("agent-submenu-builtin");
  await app.waitFor("id:agent-picker-submenu");
  expect(app.shows("agent-option-DeepResearch")).toBe(true);
  expect(app.shows("agent-option-opencode")).toBe(true);
  const subBox = app.layout("id:agent-picker-submenu")!;
  expect(subBox.x >= mainBox.x + mainBox.width || subBox.x + subBox.width <= mainBox.x).toBe(true);

  // Moving hover back onto a main mode closes the cascading submenu cleanly.
  await app.hover("agent-option-Standard");
  await app.waitFor("id:agent-picker-submenu", { state: "gone" });
});

for (const [locale, labels, researchLabel, paperLabel, builtinSubmenuLabel] of [
  ["zh-CN", ["极简", "标准", "极致", "创造"], "深度研究", "论文写作", "内置智能体"],
  ["zh-TW", ["極簡", "標準", "極致", "創造"], "深度研究", "論文寫作", "內建智能體"],
] as const) {
  test(`the agent picker localizes built-in profiles and secondary built-in agents in ${locale}`, async () => {
    const profileIds = ["Minimal", "Standard", "Ultimate", "Creative"];
    const backend = createBackend({
      agentModes: [
        ...profileIds.map(id => ({ id, name: id, description: "English description" })),
        { id: "DeepResearch", name: "DeepResearch", description: "English description" },
        { id: "PaperWriting", name: "PaperWriting", description: "English description" },
        { id: "custom", name: "My agent", description: "My description" },
      ],
      sessions: [{ sessionId: "fresh", sessionName: "Test session", messageCount: 0, agentType: "PaperWriting" }],
    });
    const app = await open("./App.tsx", { ...DESKTOP, storage: { "openbitfun.nsh.locale.v1": locale }, host: { handlers: backend.handlers } });
    await openSession(app, "Test session");
    await app.waitFor(`label:agent-picker >> text:${paperLabel}`);
    await app.press("agent-picker");
    await app.waitFor("agent-option-Creative");
    for (const [i, id] of profileIds.entries()) {
      expect(app.shows(`label:agent-option-${id} >> text:${labels[i]}`)).toBe(true);
    }
    expect(app.shows("agent-option-DeepResearch")).toBe(false);
    expect(app.shows("agent-option-PaperWriting")).toBe(false);
    expect(app.shows("agent-option-custom")).toBe(false);
    expect(app.shows(`label:agent-submenu-builtin >> text:${builtinSubmenuLabel}`)).toBe(true);

    // Opening the Built-in agents submenu reveals localized built-in and custom agents with active checkmark.
    await app.press("agent-submenu-builtin");
    await app.waitFor("agent-option-DeepResearch");
    expect(app.shows(`label:agent-option-DeepResearch >> text:${researchLabel}`)).toBe(true);
    expect(app.shows(`label:agent-option-PaperWriting >> text:${paperLabel}`)).toBe(true);
    expect(app.shows(`✓ ${paperLabel}`)).toBe(true);
    expect(app.shows("label:agent-option-custom >> text:My agent")).toBe(true);

    // Selecting a built-in agent from the submenu binds it and closes the picker.
    await app.press("agent-option-DeepResearch");
    await app.waitFor(`label:agent-picker >> text:${researchLabel}`);
    expect(backend.sessionModeWrites[0]?.modeId).toBe("DeepResearch");

    // Switching back to one of the 4 main modes from the first level still works directly.
    await app.press("agent-picker");
    await app.waitFor("agent-option-Creative");
    await app.press("agent-option-Creative");
    await app.waitFor(`label:agent-picker >> text:${labels[3]}`);
    expect(backend.sessionModeWrites[1]?.modeId).toBe("Creative");
  });
}

test("a started session keeps its agent; one with no turn takes the pick", async () => {
  const backend = createBackend({
    sessions: [
      {
        sessionId: "session-fresh",
        sessionName: "Fresh session",
        lastUpdated: 1763050000000,
        messageCount: 0,
        agentType: "Standard",
      },
      {
        sessionId: "session-1",
        sessionName: "NSH skeleton",
        lastUpdated: 1763000000000,
        messageCount: 4,
        agentType: "Standard",
      },
    ],
  });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  // "Fresh session" has no turn yet, so the pick rebinds it.
  await openSession(app, "Fresh session");
  await app.press("agent-picker");
  await app.press("Ultimate");
  expect(backend.sessionModeWrites).toEqual([
    { sessionId: "session-fresh", modeId: "Ultimate", workspaceId: "workspace-1" },
  ]);
  // The host records the pick as `last_mode_id` itself; this surface no longer
  // writes the preference.
  expect(backend.settingsWrites.some(write => write.path === "app.flow_chat.last_mode_id")).toBe(false);
  await app.waitFor("label:agent-picker >> text:Ultimate");

  // The next turn runs as the agent the session is bound to, not as a constant.
  await app.type("composer", "Run as Ultimate");
  await app.press("Send");
  expect(backend.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({
    sessionId: "session-fresh",
    agentType: "Ultimate",
  });
  expect(app.enabled("agent-picker")).toBe(true);

  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.waitFor("label:agent-picker >> text:Standard");
  // Started sessions keep the trigger visually active and open the list,
  // while individual mode options are disabled and cannot be switched.
  expect(app.enabled("agent-picker")).toBe(true);
  await app.press("agent-picker");
  await app.waitFor("agent-option-Minimal");
  expect(app.shows("✓ Standard")).toBe(true);
  expect(app.enabled("agent-option-Minimal")).toBe(false);
  expect(app.enabled("agent-option-Standard")).toBe(false);
  expect(app.enabled("agent-option-Ultimate")).toBe(false);
  expect(app.enabled("agent-option-Creative")).toBe(false);
  await app.press("agent-submenu-builtin");
  await app.waitFor("agent-option-DeepResearch");
  expect(app.enabled("agent-option-DeepResearch")).toBe(false);
  expect(backend.sessionModeWrites).toHaveLength(1);
  expect(backend.actions()).not.toContain("create_session");
});

test("a host without an agent catalogue says so and stays on Standard", async () => {
  const backend = createBackend({
    agentModes: null,
    sessions: [{ sessionId: "fresh", sessionName: "Fresh session", messageCount: 0 }],
  });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await openSession(app, "Fresh session");
  await app.waitFor("label:agent-picker >> text:Standard");
  await app.press("agent-picker");
  // The panel names the command that did not answer, and offers a re-read rather
  // than pretending the catalogue is empty.
  await app.waitFor("Reload");
  expect(app.texts().some(text => text.includes("does not offer an agent catalog"))).toBe(true);
  // Nothing is invented to fill the panel, and the composer still sends.
  expect(app.texts()).not.toContain("Ultimate");
  await app.type("composer", "Send without a catalogue");
  await app.press("Send");
  expect(backend.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({
    agentType: "Standard",
  });
});

test("files scene walks directories lazily and previews markdown and code", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await openToolScene(app, "files");
  await app.waitFor("Explorer");
  // The root is read through the explorer's own directory call, not the deep tree.
  await app.waitFor("README.md");
  expect(backend.actions()).toContain("explorer_get_children");
  expect(backend.actions()).not.toContain("get_file_tree");

  await app.press("README.md");
  await app.waitFor("Markdown preview from the host.");
  const readCall = backend.calls.find(
    call => call.action === "read_file_content" && (call.request as { filePath?: string }).filePath === "/repo/README.md",
  );
  expect(readCall?.request).toMatchObject({ workspaceId: "workspace-1" });

  // A source file opens in the code editor rather than as plain wrapped text.
  await app.press("main.rs");
  const codeCall = backend.calls.find(
    call => call.action === "read_file_content" && (call.request as { filePath?: string }).filePath === "/repo/main.rs",
  );
  expect(codeCall).toBeTruthy();
  expect(app.texts().join("\n")).not.toContain("simulated backend has no answer");
});

test("files scene previews an image and a video from host bytes", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await openToolScene(app, "files");
  await app.waitFor("Explorer");

  await app.press("logo.png");
  const imageCall = backend.calls.find(
    call => call.action === "read_file_content" && (call.request as { filePath?: string }).filePath === "/repo/logo.png",
  );
  // Media comes back as base64 from the same command a text preview uses.
  expect(imageCall?.request).toMatchObject({ workspaceId: "workspace-1", encoding: "base64" });
  expect(app.texts().join("\n")).not.toContain("does not render workspace images");

  await app.press("demo.mp4");
  const videoCall = backend.calls.find(
    call => call.action === "read_file_content" && (call.request as { filePath?: string }).filePath === "/repo/demo.mp4",
  );
  expect(videoCall?.request).toMatchObject({ encoding: "base64" });

  // A file past the preview limit says so instead of pulling it through base64.
  await app.press("huge.mp4");
  await app.waitFor("48 MB is too large to preview here: open it in an external app.");
  expect(
    backend.calls.some(
      call => call.action === "read_file_content" && (call.request as { filePath?: string }).filePath === "/repo/huge.mp4",
    ),
  ).toBe(false);
});

test("the files scene lists changed files and reviews one as a diff", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await openToolScene(app, "files");
  await app.waitFor("Explorer");
  // git_get_status for the workspace root decorates the tree and the list.
  expect(backend.actions()).toContain("git_get_status");
  await app.waitFor("Changes 3");
  await app.waitFor("main");

  await app.press("Show");
  await app.waitFor("guide.md");
  await app.press("changed-main.rs");

  const diffCall = backend.calls.find(call => call.action === "git_get_diff");
  expect(diffCall?.request).toMatchObject({
    workspaceId: "workspace-1",
    repositoryPath: "/repo",
    params: { files: ["/repo/main.rs"] },
  });
  // The patch reaches the review view instead of the file's plain text.
  expect(app.texts().join("\n")).toContain("hello, diff");
  await app.waitFor("text:+2");
  await app.waitFor("text:-1");
});

test("pasting copies the clipboard's files into the workspace", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", {
    ...DESKTOP,
    host: { handlers: backend.handlers },
    // The OS clipboard's file list, as the desktop's clipboard helper reports it.
    modules: { nsh: { "Clipboard.readFiles": () => ["file:///Users/me/notes%20one.md"] } },
  });

  await openToolScene(app, "files");
  await app.waitFor("Explorer");
  await app.press("file-actions-menu");
  await app.press("Paste");

  const pasteCall = backend.calls.find(call => call.action === "paste_files");
  expect(pasteCall?.request).toMatchObject({
    workspaceId: "workspace-1",
    targetDirectory: "/repo",
    isCut: false,
    sourcePaths: ["/Users/me/notes one.md"],
  });
  // The pasted name arrives from the host's answer, so the tree shows it.
  await app.waitFor("Pasted 1 item");
  await app.waitFor("notes one.md");
});

test("pasting into an SSH workspace reads the desktop clipboard on the controller", async () => {
  const backend = createBackend({ openedWorkspaces: [
    { id: "ssh-project", name: "SSH", workspaceKind: "remote", rootPath: "/srv/project", connectionId: "ssh-1" },
  ], currentWorkspaceId: "ssh-project" });
  const app = await open("./App.tsx", {
    ...DESKTOP,
    host: { handlers: backend.handlers },
    modules: { nsh: { "Clipboard.readFiles": () => ["file:///Users/me/notes%20one.md"] } },
  });
  await openToolScene(app, "files");
  await app.waitFor("Explorer");
  await app.press("file-actions-menu");
  await app.press("Paste");
  await app.waitUntil(() => backend.actions().includes("paste_controller_files"));
  expect(backend.calls.find(call => call.action === "paste_controller_files")?.request).toMatchObject({
    workspaceId: "ssh-project", targetDirectory: "/srv/project", sourcePaths: ["/Users/me/notes one.md"],
  });
  expect(backend.actions()).not.toContain("paste_files");
});

test("explorer file drops use the directory under the pointer and report acknowledged bytes", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  let transferId = "";
  let finish!: () => void;
  let started!: () => void;
  const pending = new Promise<void>(resolve => { started = resolve; });
  const app = await open("./App.tsx", {
    ...DESKTOP,
    host: { handlers: {
      ...backend.handlers,
      "openbitfun.invoke": (data: unknown) => {
        const call = data as { action: string; request?: { transferId: string } };
        if (call.action === "paste_controller_files" && !transferId) {
          transferId = call.request!.transferId;
          return new Promise(resolve => {
            finish = () => resolve(invoke(data));
            started();
          });
        }
        return invoke(data);
      },
    } },
  });
  await openToolScene(app, "files");
  await app.waitFor("explorer-row-docs");
  const drop = app.dropFiles("explorer-row-docs", ["file:///Users/me/My%20Folder", "file:///Users/me/image.png"]);
  await pending;
  const delivered = app.host.send("openbitfun.event", {
    event: "explorer_import_progress", payload: { transferId, itemIndex: 1, done: 4096, total: 8192 },
  });
  await app.waitUntil(() => app.texts().includes("2/2 · image.png"));
  expect(app.texts().some(text => text.includes("50% done"))).toBe(true);
  finish();
  await Promise.all([delivered, drop]);
  await app.waitFor("Imported 2 items");
  await app.waitFor("explorer-row-image.png");
  expect(app.shows("file-transfers")).toBe(false);
  await app.dropFiles("explorer-row-image.png", ["file:///Users/me/note.txt"]);
  await app.waitFor("explorer-row-note.txt");
  await app.dropFiles("explorer-drop-area", ["file:///Users/me/root.txt"]);
  await app.waitFor("explorer-row-root.txt");
  const calls = backend.calls.filter(call => call.action === "paste_controller_files");
  expect(calls.length).toBe(3);
  expect(calls[0].request).toMatchObject({
    sourcePaths: ["/Users/me/My Folder", "/Users/me/image.png"], targetDirectory: "/repo/docs", workspaceId: "workspace-1",
  });
  expect(calls[1].request).toMatchObject({ targetDirectory: "/repo/docs" });
  expect(calls[2].request).toMatchObject({ targetDirectory: "/repo" });
});

test("explorer downloads stop the displayed transfer through the desktop command", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  let transferId = "";
  let finish!: () => void;
  let started!: () => void;
  const pending = new Promise<void>(resolve => { started = resolve; });
  let cancelled: unknown;
  const app = await open("./App.tsx", {
    ...DESKTOP,
    host: { handlers: {
      ...backend.handlers,
      "openbitfun.invoke": (data: unknown) => {
        const call = data as { action: string; request?: { transferId: string }; raw?: unknown };
        if (call.action === "save_file_to_downloads") {
          transferId = call.request!.transferId;
          return new Promise(resolve => {
            finish = () => resolve({ ok: false, error: "Transfer cancelled" });
            started();
          });
        }
        if (call.action === "cancel_transfer") {
          cancelled = call.raw;
          finish();
          return { ok: true };
        }
        return invoke(data);
      },
    } },
  });
  await openToolScene(app, "files");
  await app.waitFor("explorer-row-README.md");
  await app.rightClick("explorer-row-README.md");
  const downloading = app.press("Download");
  await pending;
  await app.press("file-download-cancel");
  await downloading;
  expect(cancelled).toEqual({ transferId });
  expect(app.shows("file-transfers")).toBe(false);
});

test("files scene creates, renames and deletes through the workspace commands", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await openToolScene(app, "files");
  await app.waitFor("file-actions-menu");

  await app.press("file-actions-menu");
  await app.press("New file");
  await app.type("entry-name", "notes.txt");
  await app.press("Save");
  await app.waitFor("notes.txt");
  expect(backend.calls.find(call => call.action === "create_file")?.request).toMatchObject({
    workspaceId: "workspace-1",
    path: "/repo/notes.txt",
  });

  await app.press("notes.txt");
  await app.press("file-actions-menu");
  await app.press("Rename");
  await app.type("entry-name", "renamed.txt");
  await app.press("Save");
  await app.waitFor("renamed.txt");
  expect(backend.calls.find(call => call.action === "rename_file")?.request).toMatchObject({
    workspaceId: "workspace-1",
    oldPath: "/repo/notes.txt",
    newPath: "/repo/renamed.txt",
  });

  await app.press("renamed.txt");
  await app.press("file-actions-menu");
  await app.press("Delete");
  await app.waitFor("file-delete-confirm");
  await app.press("file-delete-confirm");
  expect(backend.calls.some(call => call.action === "delete_file")).toBe(true);
});

test("files scene searches file names through the host", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await openToolScene(app, "files");
  await app.waitFor("file-search");
  await app.type("file-search", "guide");
  await app.keyboard.press("Return");
  expect(backend.calls.find(call => call.action === "search_files")?.request).toMatchObject({
    workspaceId: "workspace-1",
    pattern: "guide",
    searchContent: false,
  });
});

test("files scene greps inside files and opens the hit", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await openToolScene(app, "files");
  await app.waitFor("file-search");
  await app.press("search-mode-content");
  await app.type("file-search", "hello");
  await app.keyboard.press("Return");
  // Content hits are grouped under their file; each carries its line number and
  // the matching line as its preview (workbench round 4: grouped search).
  await app.waitFor("search-hit-main.rs:2");
  expect(backend.calls.find(call => call.action === "search_files")?.request).toMatchObject({
    pattern: "hello",
    searchContent: true,
  });
  expect(app.texts().join("\n")).toContain('println!("hello");');
  await app.press("search-hit-main.rs:2");
  await app.waitFor("fn main() {");
});

test("a tool card expands into its checklist and its edit", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.waitFor("Port the session list.");

  // Every non-text step starts folded; expanding the group reveals the checklist and edit cards.
  await app.waitFor("label:explore-group-explore:tool:turn-2-0-tool-0");
  await app.press("label:explore-group-explore:tool:turn-2-0-tool-0");
  await app.waitFor("id:tool-card >> label:tool-card-todo_write");
  await app.waitFor("id:tool-card >> label:tool-card-edit");
  await app.waitFor("checklist 1/3");
  await app.press("tool-card-todo_write");
  await app.waitFor("Move the list");
  expect(app.texts()).toContain("Delete the old table");

  // A tool call that carries an edit renders it as a diff.
  await app.press("tool-card-edit");
  await app.waitUntil(() => {
    const height = app.layout("id:tool-diff-preview")?.height ?? 0;
    return height > 0 && height < 120;
  });
  expect(app.texts().join("\n")).toContain("hello, cards");
});

test("the composer picks the model the next turn runs on", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.waitFor("Port the session list.");
  // The catalog's default names the model in the composer bar before the user picks one.
  await app.waitFor("label:bot-capsule-trigger >> text:Primary model");

  await app.press("label:bot-capsule-trigger");
  // A model that cannot chat is not offered.
  // Each row: the model as the host labels it, then its provider (an older host
  // without labels reads as the entry's name and request format).
  await app.waitFor("label:model-option-cfg-fast >> text:Fast model");
  expect(app.texts()).not.toContain("Image model");

  await app.press("model-option-cfg-fast");
  const update = backend.calls.find(call => call.action === "update_session_model");
  expect(update?.request).toMatchObject({
    sessionId: "session-1",
    modelName: "cfg-fast",
    workspaceId: "workspace-1",
  });
  await app.waitFor("label:bot-capsule-trigger >> text:Fast model");

  // Older hosts can return a saved binding after its model was removed.
  await openSessionRow(app, "Terminal migration >> nth=0");
  await app.waitFor("label:bot-capsule-trigger >> text:Choose a model");
  await app.press("label:bot-capsule-trigger");
  await app.type("model-picker-search", "session-only-model");
  await app.waitFor("No matching models");
  expect(app.shows("label:bot-capsule-trigger >> text:session-only-model")).toBe(false);
});

test("the composer offers the reasoning the chosen model supports", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  // Reasoning lives inside the model picker submenu rather than as a standalone composer button.
  await app.waitFor("label:bot-capsule-trigger >> text:Primary model");
  expect(app.shows("reasoning-picker")).toBe(false);

  await app.press("bot-capsule-trigger");
  await app.waitFor("label:model-option-cfg-primary");
  await app.hover("label:model-option-cfg-primary");
  await app.waitFor("id:model-config-side-panel");
  await app.waitFor("reasoning-option-high");

  await app.press("reasoning-option-high");
  await app.waitUntil(() =>
    backend.calls.some(
      call =>
        call.action === "update_session_model" &&
        (call.request as { reasoningPreset?: string | null })?.reasoningPreset === "high",
    ),
  );
  const update = backend.calls.filter(call => call.action === "update_session_model").at(-1);
  expect(update?.request).toMatchObject({
    sessionId: "session-1",
    modelName: "cfg-primary",
    reasoningPreset: "high",
    workspaceId: "workspace-1",
  });
  await app.waitFor("label:bot-capsule-trigger >> text:High");

  // Back to the model's own default, written as a null rather than dropped: the
  // host distinguishes "clear it" from "leave it alone", and the badge drops High.
  await app.press("reasoning-option-default");
  await app.waitUntil(() =>
    backend.calls.some(
      call =>
        call.action === "update_session_model" &&
        (call.request as { reasoningPreset?: string | null })?.reasoningPreset === null,
    ),
  );
  const cleared = backend.calls.filter(call => call.action === "update_session_model").at(-1);
  expect(cleared?.request).toMatchObject({ reasoningPreset: null });
  await app.waitUntil(() => !app.shows("label:bot-capsule-trigger >> text:High"));
});

test("a host that declares no reasoning settings draws no control", async () => {
  const backend = createBackend({ reasoningCatalog: null });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.waitFor("label:bot-capsule-trigger >> text:Primary model");
  expect(app.shows("reasoning-picker")).toBe(false);
});

test("inferred gateway reasoning stays manual when switching models", async () => {
  const backend = createBackend({
    sessionReasoningPreset: "max",
    reasoningCatalog: {
      status: "known",
      manual_only_preset_ids: ["high", "max"],
      presets: ["high", "max"].map((id, order) => ({
        id,
        label: id,
        order,
        actions: [{ type: "effort", value: id }],
        source: "adapter_fallback",
      })),
    },
  });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.waitFor("label:bot-capsule-trigger >> text:Max");
  await app.press("bot-capsule-trigger");
  await app.hover("label:model-option-cfg-fast");
  await app.waitFor("reasoning-option-max");
  await app.press("label:model-option-cfg-fast");
  await app.waitFor("label:bot-capsule-trigger >> text:Fast model");
  const selection = backend.calls.find(call => call.action === "update_session_model");
  expect(selection?.request).toMatchObject({ modelName: "cfg-fast", reasoningPreset: null });
});

test("the transcript shows tool cards from a turn", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  // Tool calls start folded behind a summary row and reveal their verb and target when expanded.
  await app.waitFor("label:explore-group-explore:tool:turn-1-0-tool-0");
  expect(app.texts().join("\n")).not.toContain("NavPanel.tsx");
  await app.press("label:explore-group-explore:tool:turn-1-0-tool-0");
  await app.waitFor("NavPanel.tsx");
  const texts = app.texts().join("\n");
  expect(texts).toContain("Read");
  expect(texts).toContain("NavPanel.tsx");
});

test("a reasoning model's streamed notes never become its answer", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.waitFor("Port the session list.");

  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-1", turnId: "turn-live" },
  });
  // The host sends reasoning on the same event, marked as thinking.
  await app.host.send("openbitfun.event", {
    event: "agentic://text-chunk",
    payload: { sessionId: "session-1", text: "Weigh the options.", contentType: "thinking" },
  });
  // Live reasoning reads "Thinking…" with the matrix spinner and stays collapsed until opened.
  await app.waitFor("Thinking…");
  expect(app.texts().join("\n")).not.toContain("Weigh the options.");

  await app.host.send("openbitfun.event", {
    event: "agentic://text-chunk",
    payload: { sessionId: "session-1", text: "Here is the answer." },
  });
  await app.waitFor("Here is the answer.");

  const texts = app.texts().join("\n");
  // The reply is the reply: the notes are their own, collapsed, block.
  expect(texts).not.toContain("Weigh the options.");
  await app.press("label:thinking-live-thinking");
  await app.waitFor("Weigh the options.");
});

test("a persisted reasoning block stays collapsed until it is opened", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "Terminal migration");
  await openSessionRow(app, "Terminal migration");
  await app.waitFor("Thinking");

  // Collapsed: one quiet row (no character count, visual spec §5); the notes
  // themselves are not in the transcript yet.
  const collapsed = app.texts().join("\n");
  expect(collapsed).not.toContain("46 characters");
  expect(collapsed).not.toContain("Weigh the two options");

  await app.press("label:thinking-turn-2|thinking|0");
  await app.waitFor("Weigh the two options before writing anything.");
  expect(app.texts().join("\n")).toContain("Weigh the two options before writing anything.");
});

test("a reply renders as Markdown rather than as its source", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "Terminal migration");
  await openSessionRow(app, "Terminal migration");
  await app.waitFor("Plan");

  const texts = app.texts().join("\n");
  // The heading's text, the inline code and the fenced block's code arrive as
  // text; the markers that made them arrive nowhere.
  expect(texts).toContain("Run");
  expect(texts).toContain("pnpm run check");
  expect(texts).toContain("let rows = load();");
  expect(texts).not.toContain("```");
  expect(texts).not.toContain("## Plan");
});

test("a transcript block goes to the clipboard on Copy", async () => {
  const backend = createBackend();
  const copied: string[] = [];
  const app = await open("./App.tsx", {
    ...DESKTOP,
    host: { handlers: backend.handlers },
    modules: { nsh: { "Clipboard.writeText": (text: string) => void copied.push(text) } },
  });

  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.waitFor("Port the session list.");

  await app.press("label:copy-user-message-turn-1|user|Port the session list.");
  // The user's own message, exactly as the transcript drew it.
  expect(copied).toEqual(["Port the session list."]);
  // Copy feedback stays in the icon and tooltip, with no text beside the button.
  expect(app.texts()).not.toContain("Copy");
  expect(app.texts()).not.toContain("Copied");
});

test("a running turn streams its text and can be stopped", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.waitFor("Port the session list.");

  const turnsBefore = backend.actions().filter(action => action === "get_session_transcript_view").length;

  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-1", turnId: "turn-live" },
  });
  await app.host.send("openbitfun.event", {
    event: "agentic://text-chunk",
    payload: { sessionId: "session-1", delta: "Streamed reply" },
  });
  await app.waitFor("Streamed reply");
  expect(app.texts().join("\n")).toContain("Streamed reply");

  // Stop addresses the turn the host said it started; the host picks interrupt
  // or cancel itself.
  await app.press("Stop");
  expect(backend.calls.find(call => call.action === "stop_dialog_turn")?.request).toMatchObject({
    sessionId: "session-1",
    dialogTurnId: "turn-live",
  });

  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-completed",
    payload: { sessionId: "session-1" },
  });
  await app.waitFor("Rendered with a virtualized list.");
  const turnsAfter = backend.actions().filter(action => action === "get_session_transcript_view").length;
  expect(turnsAfter).toBeGreaterThan(turnsBefore);
});

test("a pending permission request is answerable from the scene", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  // The prompt seeds from what is already waiting when the window attaches.
  await openSession(app, "NSH skeleton");
  await app.waitFor("Wants to run");
  expect(app.texts().join("\n")).toContain("cargo test -p openbitfun-desktop");

  await app.press("Always allow");
  expect(backend.calls.find(call => call.action === "respond_permission")?.request).toMatchObject({
    requestId: "perm-1",
    reply: "always",
  });

  // A live prompt arrives through `permission://event` and clears when answered.
  await app.host.send("openbitfun.event", {
    event: "permission://event",
    payload: {
      event: "asked",
      request: { requestId: "perm-2", action: "write_file", resources: ["/repo/main.rs"], sessionId: "session-1" },
    },
  });
  await app.waitFor("Wants to edit 1 file");
  await app.press("deny-perm-2");
  expect(backend.calls.filter(call => call.action === "respond_permission").pop()?.request).toMatchObject({
    requestId: "perm-2",
    reply: "reject",
  });
});

test("a question the host is waiting on is recovered from the mailbox and answered", async () => {
  const backend = createBackend({
    pendingQuestions: [
      {
        toolId: "tool-q1",
        sessionId: "session-1",
        interactionStarted: false,
        questions: {
          questions: [
            {
              question: "Which port should the server use?",
              header: "Port",
              multiSelect: false,
              options: [
                { label: "8080", description: "the documented default" },
                { label: "3000", description: "" },
              ],
            },
          ],
          responseHostNowMs: 1,
          responseDeadlineMs: 0,
        },
      },
    ],
  });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  // The question is only reachable through the mailbox when its event is gone.
  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.waitFor("The agent needs an answer");
  await app.waitFor("Which port should the server use?");
  await app.waitFor("8080");
  await app.waitFor("the documented default");
  // Arrival alone must not cancel the host's unattended auto-proceed deadline.
  expect(backend.questionStarts).toEqual([]);

  // Interacting with an option signals the host to pause the auto-proceed timer.
  await app.press("id:question-tool-q1-0-8080");
  expect(backend.questionStarts).toEqual([{ sessionId: "session-1", toolId: "tool-q1" }]);
  await app.press("Send answer");
  expect(backend.userAnswers).toEqual([
    { toolId: "tool-q1", answers: { "0": "8080" }, sessionId: "session-1" },
  ]);
  // An answered question stops being a prompt.
  expect(app.texts()).not.toContain("The agent needs an answer");
});

test("a live question takes several options and a typed answer", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.waitFor("Message");
  await app.host.send("openbitfun.event", {
    event: "backend-event-toolawaitinguserinput",
    payload: {
      toolId: "tool-q2",
      sessionId: "session-1",
      questions: {
        questions: [
          {
            question: "Which checks should run?",
            header: "Checks",
            multiSelect: true,
            options: [
              { label: "Lint", description: "" },
              { label: "Tests", description: "" },
            ],
          },
        ],
        responseHostNowMs: 1,
        responseDeadlineMs: 0,
      },
    },
  });
  await app.waitFor("Which checks should run?");
  await app.waitFor("Choose one or more");

  // An unanswered question cannot be sent: the host would reject an empty answer.
  expect(app.enabled("id:question-send-tool-q2")).toBe(false);
  expect(backend.userAnswers).toEqual([]);

  await app.press("id:question-tool-q2-0-Lint");
  await app.press("id:question-tool-q2-0-Tests");
  await app.press("id:question-tool-q2-0-other");
  await app.type("id:question-tool-q2-0-text", "smoke");
  await app.press("Send answer");
  expect(backend.userAnswers).toEqual([
    { toolId: "tool-q2", answers: { "0": ["Lint", "Tests", "smoke"] }, sessionId: "session-1" },
  ]);
});

test("settings scene reads the configured fields", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-general");
  await app.waitFor("Startup & updates");
  expect(app.texts().join("\n")).toContain("Close button");
  // Settings opens one page at a time: the editor's rows are not drawn here.
  expect(app.shows("editor-font-size")).toBe(false);

  // A number field shows the stored value in its own input, read from the leaf
  // inside the document the host stores.
  await app.press("nav-settings-page-editor");
  await app.waitFor("Font size inside code and source views");
  expect(app.value("editor-font-size")).toBe("14");
  await app.press("nav-settings-page-terminal");
  await app.waitFor("Maximum lines preserved in terminal scroll history");
  expect(app.value("terminal-scrollback")).toBe("1000");
  // Values are read one path at a time, so a path a host lacks cannot fail the page.
  expect(backend.actions()).toContain("get_config");
});

test("settings scene writes toggles, selects and numbers", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-general");
  await app.waitFor("Startup & updates");

  await app.press("notify-permission-request");
  expect(backend.settingsWrites).toContainEqual({ path: "app.notifications.permission_request_notify", value: true });

  // Each field writes its own leaf; the `editor` document is never replaced.
  await app.press("nav-settings-page-editor");
  await app.press("id:editor-word-wrap");
  await app.press("label:editor-word-wrap-on");
  expect(backend.settingsWrites).toContainEqual({ path: "editor.word_wrap", value: "on" });

  // A typed number saves on Return (or when the field loses focus); no Save button moves the row.
  expect(app.shows("editor-font-size-save")).toBe(false);
  await app.clear("editor-font-size");
  await app.type("editor-font-size", "16");
  expect(app.shows("editor-font-size-save")).toBe(false);
  await app.submit("editor-font-size");
  expect(backend.settingsWrites).toContainEqual({ path: "editor.font_size", value: 16 });

  // The stepper saves at once and clamps to the field's range.
  await app.press("editor-tab-size-increase");
  expect(backend.settingsWrites).toContainEqual({ path: "editor.tab_size", value: 5 });
  await app.clear("editor-tab-size");
  await app.type("editor-tab-size", "99");
  await app.submit("editor-tab-size");
  expect(backend.settingsWrites).toContainEqual({ path: "editor.tab_size", value: 8 });
  // A step after typing starts from the typed value instead of throwing it away.
  await app.clear("editor-tab-size");
  await app.type("editor-tab-size", "2");
  await app.press("editor-tab-size-increase");
  expect(backend.settingsWrites).toContainEqual({ path: "editor.tab_size", value: 3 });
  expect(backend.settingsWrites.some(write => write.path === "editor")).toBe(false);
});

test("settings writes application toggles as leaves, never a stale whole object", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-general");
  await app.waitFor("Interface language");
  await app.waitFor("Check for updates automatically");
  // Stored switches nothing reads are not drawn.
  expect(app.texts()).not.toContain("Restore windows at launch");
  expect(app.shows("telemetry")).toBe(false);

  // Another surface changes the app document after this page read it; a write
  // here must not put the old document back.
  await app.press("auto-update");
  expect(backend.settingsWrites).toContainEqual({ path: "app.auto_update", value: false });

  await app.press("nav-settings-page-workspace");
  await app.press("workspace-search");
  expect(backend.settingsWrites).toContainEqual({ path: "app.ai_experience.enable_workspace_search", value: true });
  await app.press("nav-settings-page-session-memory");
  await app.press("session-title-generation");
  expect(backend.settingsWrites).toContainEqual({
    path: "app.ai_experience.enable_session_title_generation",
    value: false,
  });
  // Neither `app` nor `app.ai_experience` (which holds the quick-action list) is rewritten.
  expect(backend.settingsWrites.some(write => write.path === "app" || write.path === "app.ai_experience")).toBe(false);
});

test("settings preserves explicit zh-CN app.language override when writing sibling app toggles", async () => {
  const backend = createBackend({
    configs: {
      app: {
        language: "zh-CN",
        auto_update: true,
        telemetry: false,
        confirm_on_exit: true,
        restore_windows: true,
      },
    },
  });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.waitFor("nav-library");
  // Works both before and after Wave 2 wires `initAppLocale()` into `App.tsx`.
  await app.press(app.shows("设置") ? "设置" : "Settings");
  await app.press("nav-settings-page-general");
  await app.waitFor("auto-update");

  // A sibling switch writes its own leaf, so the stored language is never touched.
  await app.press("auto-update");
  expect(backend.settingsWrites).toContainEqual({ path: "app.auto_update", value: false });
  expect(backend.settingsWrites.some(entry => entry.path === "app")).toBe(false);
});

test("settings switches interface language live across English, Simplified Chinese, and Traditional Chinese", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-general");
  await app.waitFor("Interface language");
  await app.waitFor("Startup & updates");

  const openCloseButtonOptions = async (messages: Record<keyof typeof enUSMessages, string>) => {
    await app.press("id:close-button");
    await app.waitFor("label:close-button-minimize_to_tray");
    for (const [value, key] of [
      ["minimize_to_tray", "settings.opt.minimizeToTray"],
      ["quit", "settings.opt.quit"],
      ["ask", "settings.opt.ask"],
    ] as const) {
      expect(app.shows(`close-button-${value}`)).toBe(true);
      expect(app.texts()).toContain(messages[key]);
    }
  };
  await openCloseButtonOptions(enUSMessages);
  await app.press("close-button-quit");
  expect(backend.settingsWrites).toContainEqual({ path: "app.close_button_behavior", value: "quit" });

  const chooseLocale = async (locale: string) => {
    await app.press("id:app-language-select");
    await app.press(`label:app-language-${locale}`);
  };
  // Switch live to Simplified Chinese -> entire shell + settings repaint immediately.
  // The host keeps the language through `i18n_set_language`; no `app` document is
  // read and written back from here.
  await chooseLocale("zh-CN");
  await app.waitFor("界面语言");
  await app.waitFor("启动与更新");
  expect(app.shows("设置")).toBe(true);
  const languageCalls = () =>
    backend.calls
      .filter(call => call.action === "i18n_set_language")
      .map(call => (call.request as { language?: string })?.language);
  expect(languageCalls().pop()).toBe("zh-CN");
  await openCloseButtonOptions(zhCNMessages);
  await app.press("close-button-ask");
  expect(backend.settingsWrites).toContainEqual({ path: "app.close_button_behavior", value: "ask" });

  // Switch live to Traditional Chinese -> repaints immediately with canonical zh-TW copy.
  await chooseLocale("zh-TW");
  await app.waitFor("介面語言");
  expect(app.shows("設定")).toBe(true);
  expect(languageCalls().pop()).toBe("zh-TW");
  await openCloseButtonOptions(zhTWMessages);
  await app.press("close-button-minimize_to_tray");
  expect(backend.settingsWrites).toContainEqual({ path: "app.close_button_behavior", value: "minimize_to_tray" });

  // Switch back to English -> restores cleanly and persists canonical en-US.
  await chooseLocale("en-US");
  await app.waitFor("Interface language");
  await app.waitFor("Startup & updates");
  expect(languageCalls().pop()).toBe("en-US");
  await openCloseButtonOptions(enUSMessages);
  expect(backend.settingsWrites.some(entry => entry.path === "app")).toBe(false);
});

test("the language selector keeps the window usable while saving and retries a refused preference", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  let attempts = 0;
  let finish: ((reply: unknown) => void) | undefined;
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    if ((data as { action?: string }).action === "i18n_set_language") {
      attempts += 1;
      if (attempts === 1) return new Promise(resolve => { finish = resolve; });
    }
    return invoke(data);
  };
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  const select = "id:app-language-select";
  await app.press("Settings");
  await app.press("nav-settings-page-general");
  await app.press(select);
  const first = app.press("label:app-language-zh-CN");
  await app.waitUntil(() => finish !== undefined && !app.enabled(select));
  await app.waitFor("界面语言");
  expect(app.shows("设置")).toBe(true);
  finish!({ ok: false, error: "host offline" });
  await first;
  await app.waitFor("语言已在当前窗口切换，但设备版本较旧未能保存，请更新 OpenBitFun。");
  expect(app.enabled(select)).toBe(true);
  await app.press(select);
  await app.press("label:app-language-zh-CN");
  await app.waitUntil(() => attempts === 2 && app.enabled(select));
  expect(app.storage()["openbitfun.nsh.locale.v1"]).toBe("zh-CN");
  // Selecting the stored value again has no effect.
  await app.press(select);
  await app.press("label:app-language-zh-CN");
  expect(attempts).toBe(2);
});

test("i18n normalizes locales, translates reactively across en-US/zh-CN/zh-TW, and formats durations cleanly", async () => {
  try {
    // 1. Canonical IDs and input-boundary aliases.
    expect(SUPPORTED_LOCALES.map(entry => entry.id)).toEqual(["zh-CN", "en-US", "zh-TW"]);
    expect(normalizeLocale("zh-CN")).toBe("zh-CN");
    expect(normalizeLocale("zh")).toBe("zh-CN");
    expect(normalizeLocale("zh-Hans")).toBe("zh-CN");
    expect(normalizeLocale("zh_Hans_CN")).toBe("zh-CN");
    expect(normalizeLocale("en")).toBe("en-US");
    expect(normalizeLocale("en-US")).toBe("en-US");
    expect(normalizeLocale("en-GB")).toBe("en-US");
    expect(normalizeLocale("zh-TW")).toBe("zh-TW");
    expect(normalizeLocale("zh-Hant")).toBe("zh-TW");
    expect(normalizeLocale("zh-HK")).toBe("zh-TW");
    expect(normalizeLocale("zh-MO")).toBe("zh-TW");
    expect(normalizeLocale("")).toBeNull();
    expect(normalizeLocale("fr-FR")).toBeNull();

    // 2. 100% key and {{placeholder}} parity across all 3 catalogs.
    const enKeys = Object.keys(enUSMessages).sort();
    expect(Object.keys(zhCNMessages).sort()).toEqual(enKeys);
    expect(Object.keys(zhTWMessages).sort()).toEqual(enKeys);
    const extractVars = (text: string) =>
      [...new Set(Array.from(text.matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g), m => m[1]))].sort();
    for (const key of enKeys as Array<keyof typeof enUSMessages>) {
      const expected = extractVars(enUSMessages[key]);
      expect(extractVars(zhCNMessages[key])).toEqual(expected);
      expect(extractVars(zhTWMessages[key])).toEqual(expected);
    }

    // 3. Reactive tr() & shared product terminology across locales.
    syncLocaleFromHost("en");
    expect(currentLocale()).toBe("en-US");
    expect(tr("nav.settings")).toBe("Settings");
    expect(tr("nav.assistants")).toBe("Assistants");
    expect(tr("settings.notice.savedField", { label: "Tab size" })).toBe("Saved Tab size");
    expect(formatPlural(1, "format.resultOne", "format.resultOther")).toBe("1 result");
    expect(formatPlural(3, "format.resultOne", "format.resultOther")).toBe("3 results");

    syncLocaleFromHost("zh-Hans");
    expect(currentLocale()).toBe("zh-CN");
    expect(tr("nav.settings")).toBe("设置");
    expect(tr("nav.assistants")).toBe("助理");
    expect(tr("nav.files")).toBe("文件");
    expect(tr("settings.notice.savedField", { label: "缩进宽度" })).toBe("已保存「缩进宽度」");
    expect(formatPlural(3, "format.resultOne", "format.resultOther")).toBe("3 条结果");

    syncLocaleFromHost("zh-Hant");
    expect(currentLocale()).toBe("zh-TW");
    expect(tr("nav.settings")).toBe("設定");
    expect(tr("nav.assistants")).toBe("助理");
    expect(tr("nav.files")).toBe("檔案");
    expect(trForLocale("en-US", "nav.files")).toBe("Files");

    // 4. Locale-aware duration carry policy (never `1h 60m` or `60s`) & date/time helpers.
    syncLocaleFromHost("en-US");
    expect(formatDuration(450)).toBe("450 ms");
    expect(formatDuration(59_500)).toBe("1m");
    expect(formatDuration(90_000)).toBe("1m 30s");
    expect(formatDuration(7_199_500)).toBe("2h");
    expect(formatDuration(5_400_000)).toBe("1h 30m");
    expect(formatMonthYear(2026, 10)).toBe("November 2026");
    expect(weekdayShortLabels(true)[0]).toBe("Mon");
    expect(formatRelativeTime(1_000_000 - 5 * 60_000, 1_000_000)).toBe("5m ago");
    expect(formatRelativeTime(1_000_000 + 2 * 3_600_000, 1_000_000)).toBe("in 2h");
    expect(formatTimestamp(Date.UTC(2026, 10, 19, 12, 30))).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(formatBucket("2026-01-02T00:00:00Z", false)).toMatch(/^\d{2}-\d{2}$/);

    syncLocaleFromHost("zh-CN");
    expect(formatDuration(7_199_500)).toBe("2 小时");
    expect(formatDuration(5_400_000)).toBe("1 小时 30 分");
    expect(formatMonthYear(2026, 10)).toBe("2026年11月");
    expect(weekdayShortLabels(true)[0]).toBe("一");
    expect(formatRelativeTime(1_000_000 - 5 * 60_000, 1_000_000)).toBe("5 分钟前");
    expect(formatRelativeTime(1_000_000 + 2 * 3_600_000, 1_000_000)).toBe("2 小时后");
    expect(formatCompactRelativeTime(1_000_000 - 400, 1_000_000)).toBe("1s");
    expect(formatCompactRelativeTime(1_000_000 - 19 * 60_000, 1_000_000)).toBe("19m");
    expect(formatCompactRelativeTime(1_000_000 - 16 * 3_600_000, 1_000_000)).toBe("16h");
    expect(formatCompactRelativeTime(1_000_000 - 2 * 86_400_000, 1_000_000)).toBe("2d");
    expect(formatCompactRelativeTime(1_000_000 - 14 * 86_400_000, 1_000_000)).toBe("2w");
    expect(formatCompactRelativeTime(1_000_000 - 65 * 86_400_000, 1_000_000)).toBe("2mo");
    expect(formatCompactRelativeTime(1_000_000 - 400 * 86_400_000, 1_000_000)).toBe("1y");
    expect(formatCompactDuration(450)).toBe("450ms");
    expect(formatCompactDuration(999.6)).toBe("1s");
    expect(formatCompactDuration(1_200)).toBe("1s");
    expect(formatCompactDuration(17_600)).toBe("18s");
    expect(formatCompactDuration(59_500)).toBe("1m");
    expect(formatCompactDuration(62_000)).toBe("1m2s");
    expect(formatCompactDuration(3_723_000)).toBe("1h2m3s");
    expect(formatCompactDuration(90_061_000)).toBe("1d1h1m1s");
    expect(formatDate(Date.UTC(2026, 10, 19, 12, 0))).toContain("2026年");
    expect(formatTimestamp(Date.UTC(2026, 10, 19, 12, 30))).toContain("年");
    expect(formatBucket("2026-01-02T00:00:00Z", false)).toContain("月");

    // 5. setAppLocale normalizes aliases, repaints currentLocale, and notifies listeners.
    const notified: string[] = [];
    const unsub = onAppLocalePersisted(locale => notified.push(locale));
    try {
      await setAppLocale("zh-Hant", { persistHost: false });
      expect(currentLocale()).toBe("zh-TW");
      expect(tr("nav.settings")).toBe("設定");
      await setAppLocale("en", { persistHost: false });
      expect(currentLocale()).toBe("en-US");
      expect(tr("nav.settings")).toBe("Settings");
      expect(notified).toEqual(["zh-TW", "en-US"]);
    } finally {
      unsub();
    }
  } finally {
    syncLocaleFromHost("en-US");
  }
});

test("settings scene lists the configured models and appends one", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-models");
  await app.waitFor("AI models");
  await app.waitFor("provider-group-toggle-openai-api.openai.com");
  // Provider groups start collapsed with a compact count badge next to the provider name.
  expect(app.shows("model-actions-model-1")).toBe(false);
  expect(app.shows("label:provider-model-count-openai-api.openai.com >> text:1")).toBe(true);
  await app.press("provider-group-toggle-openai-api.openai.com");
  await app.waitFor("model-actions-model-1");

  await app.press("add-model");
  // The name is a folded, optional field (it defaults to the model id).
  await app.press("model-more-options");
  await app.type("model-name", "Work model");
  await app.press("model-format-anthropic");
  await app.type("model-model-name", "claude-sonnet-4");
  await app.type("model-base-url", "https://api.anthropic.com");
  await app.type("model-api-key", "sk-ant-test");
  await app.press("save-model");

  await app.waitFor("Added Work model");
  const write = backend.settingsWrites.filter(entry => entry.path === "ai.models").pop();
  expect(write?.value).toMatchObject([
    { id: "model-1", name: "Configured model" },
    {
      name: "Work model",
      provider: "anthropic",
      model_name: "claude-sonnet-4",
      base_url: "https://api.anthropic.com",
      request_url: "https://api.anthropic.com/v1/messages",
      api_key: "sk-ant-test",
      enabled: true,
      context_window: 300000,
      max_tokens: null,
      category: "multimodal",
      // The host's defaults for the category, not a copy kept by this surface.
      capabilities: ["text_chat", "image_understanding"],
    },
  ]);
  // One typed intent, not a whole list this page read earlier.
  expect(backend.calls.filter(call => call.action === "ai_model_upsert")).toHaveLength(1);

  // Removing asks in-place inside the menu ("Cancel | Confirm") before calling delete.
  await app.press("model-actions-model-1");
  await app.press("remove-model-model-1");
  await app.waitFor("model-delete-confirm-model-1");
  expect(backend.settingsWrites.filter(entry => entry.path === "ai.models")).toHaveLength(1);
  await app.press("model-delete-confirm-model-1");
  await app.waitFor("Removed Configured model");
  const removals = backend.settingsWrites.filter(entry => entry.path === "ai.models");
  expect((removals.pop()?.value as unknown[]).length).toBe(1);
  // The default slot that named it no longer resolves to a missing model.
  expect(backend.settingsWrites).toContainEqual({ path: "ai.default_models", value: { primary: null } });
});

test("a host older than the typed settings commands says so instead of writing whole documents", async () => {
  const backend = createBackend({ legacySettingsHost: true });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-models");
  await app.waitFor("provider-group-toggle-openai-api.openai.com");
  await app.press("add-model");
  await app.press("model-more-options");
  await app.type("model-name", "Work model");
  await app.type("model-model-name", "gpt-4.1-mini");
  await app.type("model-base-url", "https://api.openai.com/v1");
  await app.press("save-model");
  await app.waitFor("This device is older than this window and cannot apply this change. Update OpenBitFun on it.");
  // No fallback to the whole-list write the command replaced.
  expect(backend.settingsWrites.some(write => write.path === "ai.models")).toBe(false);

  // The refused form stays open over the page (and its list) until it is closed.
  await app.press("model-editor-cancel");
  await app.press("nav-settings-page-permissions");
  await app.waitUntil(() => backend.calls.some(call => call.action === "get_permission_settings"));
  expect(backend.settingsWrites.some(write => write.path === "tool_permissions")).toBe(false);
});

test("field limits and defaults come from the host's settings descriptor", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-editor");
  await app.waitFor("editor-font-size");
  const described = backend.calls.find(call => call.action === "get_settings_schema")?.request as {
    paths?: string[];
  };
  expect(described?.paths).toContain("editor.font_size");
  expect(described?.paths).toContain("memories.max_unused_days");
  // The catalog allows 32 px; the page no longer caps it at a literal of its own.
  await app.clear("editor-font-size");
  await app.type("editor-font-size", "30");
  await app.submit("editor-font-size");
  expect(backend.settingsWrites).toContainEqual({ path: "editor.font_size", value: 30 });
});

test("an existing model opens in the form, prefilled, and saves in place", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-models");
  await app.waitFor("provider-group-toggle-openai-api.openai.com");
  await app.press("provider-group-toggle-openai-api.openai.com");
  await app.press("model-actions-model-1");
  await app.press("model-edit-model-1");
  await app.waitFor("Edit Configured model");
  expect(app.value("model-model-name")).toBe("gpt-4.1-mini");
  // An edited entry already has its protocol, so it sits in the folded part.
  expect(app.shows("model-format-responses")).toBe(false);
  await app.press("model-more-options");
  await app.press("model-format-responses");
  await app.press("save-model");
  await app.waitFor("Saved Configured model");
  const written = backend.settingsWrites.filter(entry => entry.path === "ai.models").pop()?.value as Array<
    Record<string, unknown>
  >;
  // One entry, patched in place: fields the form does not draw stay.
  expect(written).toHaveLength(1);
  expect(written[0]).toMatchObject({
    id: "model-1",
    provider: "responses",
    request_url: "https://api.openai.com/v1/responses",
    category: "general_chat",
    api_key: "sk-configured",
  });
});

test("default models write one slot of the stored section", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-models");
  await app.waitFor("Default models");
  await app.press("default-model-fast");
  await app.press("default-model-fast-model-1");
  // Only that slot's leaf is written, so no other slot can be put back.
  expect(backend.settingsWrites).toContainEqual({ path: "ai.default_models.fast", value: "model-1" });
  await app.press("default-model-fast");
  await app.press("default-model-fast-none");
  expect(backend.settingsWrites).toContainEqual({ path: "ai.default_models.fast", value: null });
  expect(backend.settingsWrites.some(write => write.path === "ai.default_models")).toBe(false);
});

test("a configured model takes its enabled flag and its limits from this page", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-models");
  await app.waitFor("provider-group-toggle-openai-api.openai.com");
  await app.press("provider-group-toggle-openai-api.openai.com");
  await app.waitFor("model-enabled-model-1");

  // The notice uses the same model label as the row. The host keeps unedited fields.
  await app.press("model-enabled-model-1");
  await app.waitFor("Disabled gpt-4.1-mini");
  const disabled = backend.settingsWrites.filter(entry => entry.path === "ai.models").pop()?.value as Array<
    Record<string, unknown>
  >;
  expect(disabled[0]).toMatchObject({ id: "model-1", enabled: false });
  expect(disabled[0].api_key).toBe("sk-configured");

  // Limits are edited in the model's own form; the menu has no second dialog for them.
  await app.press("model-actions-model-1");
  expect(app.shows("model-limits-model-1")).toBe(false);
  await app.press("model-edit-model-1");
  await app.press("model-more-options");
  await app.clear("model-context-window");
  await app.type("model-context-window", "200000");
  await app.clear("model-max-output");
  await app.type("model-max-output", "90000");
  await app.press("save-model");
  // The host owns the ceiling: it lowers an output limit above the share of the
  // window it accepts and says so; this page keeps no copy of the rule.
  await app.waitFor("Saved Configured model The output limit was lowered to what the context window allows.");
  const clamped = backend.settingsWrites.filter(entry => entry.path === "ai.models").pop()?.value as Array<
    Record<string, unknown>
  >;
  expect(clamped[0]).toMatchObject({ context_window: 200000, max_tokens: 80000 });

  // The form reopens on the stored limits; a value inside the ceiling is kept.
  await app.press("model-actions-model-1");
  await app.press("model-edit-model-1");
  await app.press("model-more-options");
  expect(app.value("model-max-output")).toBe("80000");
  await app.clear("model-max-output");
  await app.type("model-max-output", "32000");
  await app.press("save-model");
  await app.waitFor("text:Saved Configured model");  const limited = backend.settingsWrites.filter(entry => entry.path === "ai.models").pop()?.value as Array<
    Record<string, unknown>
  >;
  expect(limited[0]).toMatchObject({ context_window: 200000, max_tokens: 32000, enabled: false });
});

test("the model form fills endpoint and protocol from a provider preset and lists its catalog models to pick", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-models");
  await app.waitFor("provider-group-toggle-openai-api.openai.com");
  await app.press("add-model");
  await app.waitFor("Pick a provider");

  // The picker asks this machine for its own projection once, then narrows providers.
  const read = backend.actions().filter(action => action === "get_local_models_dev_catalogs");
  expect(read).toHaveLength(1);
  await app.type("model-filter", "anthro");
  await app.press("model-catalog-provider-anthropic");

  // Selecting a preset provider fills its endpoint and protocol; its catalog models
  // are offered in the list to pick, so an endpoint without `/models` needs no typing.
  expect(app.shows("model-catalog-model-claude-sonnet-4")).toBe(false);
  expect(app.value("model-base-url")).toBe("https://api.anthropic.com/v1");
  await app.waitFor("model-discovery-option-claude-sonnet-4");

  await app.press("model-discovery-option-claude-sonnet-4");
  await app.press("save-model");
  await app.waitFor("Added Claude Sonnet 4");
  const write = backend.settingsWrites.filter(entry => entry.path === "ai.models").pop()?.value as Array<
    Record<string, unknown>
  >;
  expect(write[1]).toMatchObject({
    name: "Claude Sonnet 4",
    provider: "anthropic",
    model_name: "claude-sonnet-4",
    base_url: "https://api.anthropic.com/v1",
  });
});

test("a host without a model catalog still takes a model by hand", async () => {
  // A build predating the picker has no such command; the form must stay usable.
  const backend = createBackend({ modelCatalog: null });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-models");
  await app.waitFor("provider-group-toggle-openai-api.openai.com");
  await app.press("add-model");
  await app.waitFor("Base URL");
  expect(app.texts()).not.toContain("Pick a provider");

  await app.press("model-more-options");
  await app.type("model-name", "Hand written");
  await app.type("model-model-name", "gpt-4.1-mini");
  await app.type("model-base-url", "https://api.openai.com/v1");
  await app.press("save-model");
  await app.waitFor("Added Hand written");
  const write = backend.settingsWrites.filter(entry => entry.path === "ai.models").pop()?.value as Array<
    Record<string, unknown>
  >;
  expect(write[1]).toMatchObject({ name: "Hand written", context_window: 300000, max_tokens: null });
});

test("the search field answers with sessions, messages and files, and runs what it lists", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.waitFor("global-search-trigger");
  await app.press("global-search-trigger");
  // An empty field previews the frequent actions and the current workspaces.
  await app.waitFor("Go to Files");
  expect(app.texts()).toContain("Common commands");

  await app.press("id:global-search-scope-actions");
  await app.type("global-search-input", "terminal");
  await app.waitFor("id:global-search-item-command:terminal");
  expect(backend.calls.some(call => call.action === "search_session_content")).toBe(false);

  await app.press("id:global-search-scope-content");
  await app.waitFor("Terminal migration");
  // A session-name hit, a message hit from the host and a file hit from
  // `search_files` are grouped by kind rather than merged into one list.
  await app.waitFor("Terminal is wired to terminal_create.");
  expect(app.texts()).toContain("Messages");
  expect(app.shows("id:global-search-item-command:terminal")).toBe(false);
  // Every opened workspace is asked once, the active one first.
  const searched = backend.calls.filter(call => call.action === "search_session_content");
  expect(searched).toHaveLength(2);
  expect(searched[0].request).toMatchObject({ workspaceId: "workspace-1", query: "terminal" });
  expect(searched[1].request).toMatchObject({ workspaceId: "workspace-2", query: "terminal" });

  // Running a session hit closes the panel and opens that session.
  await app.keyboard.press("home");
  await app.submit("global-search-input");
  await app.waitFor("global-search-dialog", { state: "gone" });
  await app.waitFor("Terminal migration");

  // Tools opened from a session keep it visible beside the tool.
  await app.press("global-search-trigger");
  await app.type("global-search-input", ">files");
  await app.waitFor("Go to Files");
  expect(app.enabled("id:global-search-scope-content")).toBe(false);
  await app.press("id:global-search-item-command:files");
  await app.waitFor("Explorer");
  await app.waitFor("id:aux-pane-header");
  expect(app.shows("id:session-title")).toBe(true);
});

test("a host without message search still answers the other sources", async () => {
  const backend = createBackend({ sessionSearch: null });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("global-search-trigger");
  await app.type("global-search-input", "terminal");
  // The session-name hit still arrives, and the refused source is named instead
  // of the whole search failing.
  await app.waitFor("Session · 9 messages");
  await app.waitUntil(() => app.texts().some(text => text.startsWith("Some sources did not answer:")));
  expect(app.texts()).not.toContain("Messages");
});

test("Settings › Shortcuts lists the shell's shortcuts with their keys and writes nothing by itself", async () => {
  // wave22-p5: the page edits `app.keybindings` (test/settings-parity.test.tsx covers the writes).
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-shortcuts");
  await app.waitFor("Keyboard shortcuts");
  await app.waitFor("shortcut-keys-search.global");
  expect(app.texts()).toContain("Show or hide the sidebar");
  expect(app.shows("label:⌘B")).toBe(true);
  // The fixture's legacy entries name no shell shortcut: nothing shows as changed.
  expect(app.shows("shortcut-reset-all")).toBe(false);
  expect(backend.settingsWrites.filter(entry => entry.path.startsWith("app.keybindings"))).toHaveLength(0);
});

test("session memory takes its models and its window from this page", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-session-memory");
  await app.waitFor("Memory");
  await app.waitFor("Model that extracts memories");

  // A configured model is written to its own leaf, so the fields this page does
  // not draw stay where they were.
  await app.press("memory-extract-model");
  await app.press("memory-extract-model-model-1");
  // A landed write is a passing check beside the control, never a banner that moves the page.
  await app.waitFor("settings-field-saved");
  expect(app.texts()).not.toContain("Saved Model that extracts memories");
  expect(backend.settingsWrites).toContainEqual({ path: "memories.extract_model", value: "model-1" });

  // "Follow" is a null, not an empty string the host would read as a model id.
  await app.press("memory-extract-model");
  await app.press("memory-extract-model-inherit");
  expect(backend.settingsWrites).toContainEqual({ path: "memories.extract_model", value: null });
  expect(backend.settingsWrites.some(entry => entry.path === "memories")).toBe(false);

  // A rollout window that outlives the retention is refused with the reason, and
  // nothing is written: the host would reject the pair as well.
  await app.press("id:memory-advanced-toggle");
  const before = backend.settingsWrites.length;
  await app.clear("memory-max-unused-days");
  await app.type("memory-max-unused-days", "5");
  await app.submit("memory-max-unused-days");
  await app.waitFor(
    "The extraction window cannot be longer than the retention window: raise the retention first",
  );
  expect(backend.settingsWrites).toHaveLength(before);

  // A window above the retention is the host's refusal too; one inside it saves.
  expect(app.texts().some(text => text.includes("older than"))).toBe(true);
  await app.clear("memory-max-unused-days");
  await app.clear("memory-rollout-age-days");
  await app.type("memory-rollout-age-days", "40");
  await app.submit("memory-rollout-age-days");
  expect(backend.settingsWrites.some(entry => entry.path === "memories.max_rollout_age_days")).toBe(false);
  await app.clear("memory-rollout-age-days");
  await app.type("memory-rollout-age-days", "30");
  await app.submit("memory-rollout-age-days");
  await app.waitUntil(() =>
    backend.settingsWrites.some(entry => entry.path === "memories.max_rollout_age_days" && entry.value === 30),
  );
});

test("a connected MCP server's resources are browsed and read through the host", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-mcp");
  await app.waitFor("mcp-row-status-fs-server");
  await app.press("mcp-actions-fs-server");
  await app.press("mcp-resources-fs-server");
  await app.waitFor("Resources of fs-server");
  await app.waitFor("Team notes");

  // The first read is the initial list; a refresh asks the server again instead of
  // trusting what it answered before.
  const lists = backend.calls.filter(call => call.action === "list_mcp_resources");
  expect(lists).toHaveLength(1);
  expect(lists[0].request).toMatchObject({ serverId: "fs-server", refresh: false });
  await app.press("mcp-resources-refresh");
  await app.waitFor("Resources of fs-server");
  const refreshed = backend.calls.filter(call => call.action === "list_mcp_resources");
  expect(refreshed).toHaveLength(2);
  expect(refreshed[1].request).toMatchObject({ serverId: "fs-server", refresh: true });

  // One text resource: the body is drawn with its media type.
  await app.press("mcp-resource-0");
  await app.waitFor("Team notes · text/markdown");
  await app.waitFor("[text/markdown]\n\n# Notes\n\nHello from the server.");
  // Several contents name themselves, so two blocks stay distinguishable.
  await app.press("mcp-resource-1");
  await app.waitFor("Config · application/json");
  expect(app.texts().some(text => text.includes("second block"))).toBe(true);
  expect(app.texts().some(text => text.includes("#1 memo://config (application/json)"))).toBe(true);
  // A blob is reported as binary instead of being decoded into noise.
  await app.press("mcp-resource-2");
  await app.waitFor("Logo · image/png");
  expect(
    app.texts().some(text => text.includes("Binary content: this resource is not text, so it is not shown here.")),
  ).toBe(true);

  // The filter narrows the list without another read.
  await app.type("mcp-resources-filter", "config");
  await app.waitFor("text:memo://config · application/json");
  expect(app.texts()).not.toContain("memo://logo · image/png");
  expect(backend.calls.filter(call => call.action === "list_mcp_resources")).toHaveLength(2);

  await app.press("mcp-resources-close");
  expect(app.texts().some(text => text.startsWith("Resources of"))).toBe(false);
});

test("settings uses the model pool strategy cards, searchable member picker, retries and delete confirmation", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const call = data as { action: string; request?: { path: string } };
    if (call.action !== "get_config" || call.request?.path !== "ai.models") return invoke(data);
    const reply = invoke(data) as { ok: true; value: Array<Record<string, unknown>> };
    const model = reply.value[0];
    return { ...reply, value: [...reply.value,
      { ...model, id: "disabled-model", enabled: false },
      { ...model, id: "speech-model", category: "speech_recognition", capabilities: ["speech_recognition"] },
    ] };
  };
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-models");
  await app.waitFor("Model pools");
  await app.press("models-tab-pools");
  await app.waitFor("No pool yet.");

  await app.press("add-pool");
  await app.type("model-pool-name", "Fast fallbacks");
  expect(app.accessibility("id:pool-strategy-ordered")?.checked).toBe("true");
  await app.press("id:pool-strategy-balanced");
  expect(app.accessibility("id:pool-strategy-balanced")?.checked).toBe("true");
  await app.press("pool-add-members");
  await app.waitFor("pool-member-picker");
  expect(app.shows("pool-toggle-disabled-model")).toBe(false);
  expect(app.shows("pool-toggle-speech-model")).toBe(false);
  await app.type("pool-member-search", "no-match-fixture");
  await app.waitFor("No matching models.");
  await app.clear("pool-member-search");
  await app.type("pool-member-search", "model-1");
  await app.press("pool-toggle-model-1");
  await app.press("pool-member-picker-done");
  await app.waitFor("Members, in order (1)");
  await app.press("save-pool");

  await app.waitFor("Saved Fast fallbacks");
  const save = backend.calls.find(call => call.action === "save_model_pool")?.request;
  expect(save).toMatchObject({
    pool: { id: "", name: "Fast fallbacks", strategy: "balanced", member_model_ids: ["model-1"] },
  });
  await app.waitFor("Balanced assignment · 1 members");

  await app.press("edit-pool-pool-1");
  await app.waitFor("Members, in order (1)");
  const statusCalls = await waitForCalls(backend, "get_model_pool_status");
  expect(statusCalls[0]?.request).toMatchObject({ poolId: "pool-1" });
  await app.waitFor("Cooling down");
  await app.waitFor("Too many requests. Please wait a moment and try again.");
  await app.press("pool-member-actions-model-1");
  await app.press("pool-member-retry-model-1");
  await app.waitFor("Available");
  expect(backend.calls.find(call => call.action === "retry_model_pool_member")?.request).toEqual({ modelId: "model-1" });
  await app.press("pool-cancel");

  await app.press("delete-pool-pool-1");
  await app.waitFor("pool-delete-dialog");
  expect(backend.actions()).not.toContain("delete_model_pool");
  await app.press("pool-delete-cancel");
  await app.waitFor("pool-delete-dialog", { state: "gone" });
  await app.press("delete-pool-pool-1");
  await app.press("pool-delete-confirm");
  expect(backend.calls.find(call => call.action === "delete_model_pool")?.request).toMatchObject({
    poolId: "pool-1",
  });
  await app.waitFor("No pool yet.");
});


test("terminal scene creates a host session", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await openToolScene(app, "terminal");
  await app.waitFor("terminal-1 %");
  expect(app.texts()).not.toContain("running");
  expect(backend.actions()).toContain("terminal_create");
  const createCall = backend.calls.find(call => call.action === "terminal_create");
  // The shell starts at the view's measured size (120 x 32 before the view reports one).
  const size = createCall?.request as { cols?: number; rows?: number };
  expect((size.cols ?? 0) > 0 && (size.rows ?? 0) > 0).toBe(true);
  // A reattached view replays what the shell already printed before live output.
  expect(backend.actions()).toContain("terminal_get_history");
  expect(backend.calls.find(call => call.action === "terminal_get_history")?.request).toMatchObject({
    sessionId: "terminal-1",
  });

  // The host streams the shell's bytes as `terminal_event` Data for this session.
  await app.host.send("openbitfun.event", {
    event: "terminal_event",
    payload: { type: "Data", payload: { session_id: "terminal-1", data: "ls\r\n" } },
  });
  expect(app.texts().join("\n")).not.toContain("simulated backend has no answer");
});

test("the terminal menu launches the chosen shell once and plus uses the saved default", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", {
    ...DESKTOP,
    host: { handlers: backend.handlers },
    storage: { "openbitfun.nsh.terminal-shell.v1": "shell-zsh" },
  });
  const creations = () => backend.calls.filter(call => call.action === "terminal_create");

  await openToolScene(app, "terminal");
  await app.waitFor("zsh");
  expect(creations()[0]?.request).toMatchObject({ shellId: "shell-zsh", shellType: "Zsh" });

  await app.press("New terminal with shell…");
  await app.waitFor("bash");
  expect(app.texts()).not.toContain("fish");
  expect(creations().length).toBe(1);
  await app.press("bash");
  await app.waitUntil(() => creations().length === 2);
  expect(creations()[1]?.request).toMatchObject({ shellId: "shell-bash", shellType: "Bash" });

  await app.press("New shell");
  await app.waitUntil(() => creations().length === 3);
  expect(creations()[2]?.request).toMatchObject({ shellId: "shell-zsh", shellType: "Zsh" });
});

test("the terminal menu launches by type when an older Windows host omits shell ids", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    if ((data as { action?: string }).action === "terminal_get_shells") {
      return { ok: true, value: [
        { shellType: "PowerShellCore", name: "PowerShell 7", path: "C:/PowerShell/7/pwsh.exe" },
        { shellType: "PowerShellCore", name: "PowerShell Preview", path: "C:/PowerShell/preview/pwsh.exe" },
        { shellType: "Cmd", name: "Command Prompt", path: "C:/Windows/System32/cmd.exe" },
      ] };
    }
    return invoke(data);
  };
  const app = await open("./App.tsx", {
    ...DESKTOP, platform: "windows", host: { handlers: backend.handlers },
    storage: { "openbitfun.nsh.terminal-shell.v1": "PowerShellCore-0" },
  });
  await openToolScene(app, "terminal");
  await app.waitFor("shell 1");
  const initial = backend.calls.find(call => call.action === "terminal_create")?.request as object;
  expect(Object.keys(initial)).not.toContain("shellId");
  expect(Object.keys(initial)).not.toContain("shellType");
  for (const [name, type] of [["PowerShell 7", "PowerShellCore"], ["Command Prompt", "Cmd"]]) {
    await app.press("New terminal with shell…");
    expect(app.texts()).not.toContain("PowerShell Preview");
    await app.press(name);
    await app.waitFor(`label:terminal-tab-${name}`);
    const request = backend.calls.filter(call => call.action === "terminal_create").pop()?.request;
    expect(request).toMatchObject({ shellType: type });
    expect(Object.keys(request as object)).not.toContain("shellId");
  }
});

test("terminal tabs keep their own shell and switch without losing output", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await openToolScene(app, "terminal");
  await app.waitFor("shell 1");

  await app.press("New shell");
  await app.waitFor("shell 2");
  expect(backend.actions()).toContain("terminal_create");
  // The second shell is the one on screen, so its bytes are the ones that arrive.
  const created = backend.calls.filter(call => call.action === "terminal_create");
  expect(created.length).toBe(2);

  await app.host.send("openbitfun.event", {
    event: "terminal_event",
    payload: { type: "Data", payload: { session_id: "terminal-2", data: "second\r\n" } },
  });
  await app.host.send("openbitfun.event", {
    event: "terminal_event",
    payload: { type: "Data", payload: { session_id: "terminal-1", data: "first\r\n" } },
  });

  // A background shell does not draw into the view of the foreground one.
  expect(app.texts().join("\n")).not.toContain("first");

  await app.press("shell 1");
  await app.waitFor("shell 1");
  await app.press("× >> nth=0");
  await app.waitUntil(() => !app.texts().includes("shell 1"));
  expect(backend.calls.filter(call => call.action === "terminal_close").map(call => call.request))
    .toEqual([{ sessionId: "terminal-1" }]);
  await app.waitFor("terminal-2 % second");
});

test("a terminal close failure keeps the tab available for retry", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  let refuse = true;
  backend.handlers["openbitfun.invoke"] = data => {
    if ((data as { action?: string }).action === "terminal_close" && refuse) {
      return { ok: false, error: "Shell is still running" };
    }
    return invoke(data);
  };
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openToolScene(app, "terminal");
  await app.waitFor("shell 1");
  await app.press("×");
  await app.waitFor("Shell is still running");
  expect(app.texts()).toContain("shell 1");

  refuse = false;
  await app.press("×");
  await app.waitFor("No active shell");
});

test("a shell's title follows its program, while a named tab keeps its name", async () => {
  const backend = createBackend({
    terminalProfiles: {
      "workspace-1": [{ id: "p1", name: "Dev server", shellId: "shell-bash", shellType: "Bash", startupCommand: "" }],
    },
  });
  const app = await open("./App.tsx", {
    ...DESKTOP,
    host: { handlers: backend.handlers },
  });

  await openToolScene(app, "terminal");
  await app.waitFor("shell 1");

  // The host reports the title the program in the shell set for itself.
  await app.host.send("openbitfun.event", {
    event: "terminal_event",
    payload: { type: "TitleChanged", payload: { session_id: "terminal-1", title: "vim notes.md" } },
  });
  await app.waitFor("vim notes.md");

  // A tab the user named is not renamed by whatever runs in it.
  await app.press("profiles-toggle");
  await app.press("Open Dev server");
  await app.waitFor("Dev server");
  await app.host.send("openbitfun.event", {
    event: "terminal_event",
    payload: { type: "TitleChanged", payload: { session_id: "terminal-2", title: "pnpm" } },
  });
  await app.waitFor("Dev server");
  expect(app.texts()).not.toContain("pnpm");
});

test("a saved terminal profile reopens its shell with its startup command", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await openToolScene(app, "terminal");
  await app.waitFor("shell 1");

  await app.press("profiles-toggle");
  await app.waitFor("No saved profile yet; the form below saves the first one.");
  await app.press("profile-shell-picker");
  await app.press("shell-option-shell-bash");
  await app.waitFor("Shell: bash");
  await app.type("profile-command", "pnpm run dev");
  await app.press("profile-save");
  await app.waitFor("Saved Terminal 1");
  // The host keeps the profile (and mints its id); saving types nothing into a shell.
  expect(backend.calls.find(call => call.action === "upsert_terminal_profile")?.request).toMatchObject({
    workspaceId: "workspace-1",
    profile: { name: "Terminal 1", shellId: "shell-bash", shellType: "Bash", startupCommand: "pnpm run dev" },
  });
  expect(backend.actions()).not.toContain("terminal_send_command");

  // The saved profile is listed, and opening it starts its shell.
  await app.waitFor("Open Terminal 1");
  await app.press("Open Terminal 1");
  const created = backend.calls.filter(call => call.action === "terminal_create").pop();
  expect(created?.request).toMatchObject({ shellId: "shell-bash", shellType: "Bash" });
  // The startup command is sent to the new shell through `terminal_send_command`.
  const sent = backend.calls.filter(call => call.action === "terminal_send_command").pop();
  expect(sent?.request).toMatchObject({ sessionId: "terminal-2", command: "pnpm run dev" });

  await app.press("profiles-toggle");
  await app.press("profile-delete-Terminal 1");
  await app.waitFor("Profile deleted");
  expect(backend.calls.find(call => call.action === "delete_terminal_profile")?.request).toMatchObject({
    workspaceId: "workspace-1",
  });
  // Nothing is kept in this surface's storage any more.
  expect(app.storage()["openbitfun.nsh.terminal-profiles.v1"] ?? "").not.toContain("Terminal 1");
});

test("settings assigns a model to a product task, in the shape the host reads", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-session-memory");
  await app.waitFor("Task models");
  // The seeded section is in the shape an earlier build of this surface wrote
  // (`{"Fixed":…}` / `"Inherit"`); it still reads, and the model is shown by
  // name, not by id.
  await app.waitFor("gpt-4.1-mini · Configured model");
  await app.waitFor("inherits the session's model");

  await app.press("task-model-git_commit");
  await app.press("task-model-choice-git_commit-model-1");
  const write = backend.settingsWrites.filter(entry => entry.path === "ai.task_models").pop();
  // `TaskModelSelection` is `serde(tag = "kind", rename_all = "snake_case")`.
  expect(write?.value).toEqual({
    session_title: { kind: "fixed", model_id: "model-1" },
    git_commit: { kind: "fixed", model_id: "model-1" },
  });

  await app.press("task-model-session_title");
  await app.press("task-model-inherit-session_title");
  const cleared = backend.settingsWrites.filter(entry => entry.path === "ai.task_models").pop();
  expect(cleared?.value).toEqual({
    session_title: { kind: "inherit" },
    git_commit: { kind: "fixed", model_id: "model-1" },
  });
});

test("settings exposes the AI execution scalars the host reconciles", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data =>
    (data as { action: string }).action === "list_subagents"
      ? { ok: true, value: [] }
      : invoke(data);
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-execution");
  await app.waitFor("Tool schema loading");
  await app.press("deferred-tool-loading");
  expect(backend.settingsWrites).toContainEqual({ path: "ai.enable_deferred_tool_loading", value: false });

  // A select writes the value the host's enum deserializes.
  await app.press("tool-presentation-mode");
  await app.press("tool-presentation-mode-ptc_python");
  expect(backend.settingsWrites).toContainEqual({ path: "ai.tool_presentation_mode", value: "ptc_python" });

  await app.clear("subagent-concurrency");
  await app.type("subagent-concurrency", "8");
  await app.submit("subagent-concurrency");
  expect(backend.settingsWrites).toContainEqual({ path: "ai.subagent_max_concurrency", value: 8 });

  // A timeout the host keeps as `Option` clears to null ("no limit").
  await app.press("user-question-timeout-clear");
  expect(backend.settingsWrites).toContainEqual({ path: "ai.user_question_timeout_secs", value: null });
  await app.press("execution-manage-subagents");
  await app.waitFor("agents-toolbar");
  expect(app.shows("agents-tab-subagent")).toBe(true);
});

test("settings reads the permission policy and writes the mode back as the desktop does", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-permissions");
  await app.waitFor("Permissions");
  await app.waitFor(
    "1 rule in force. Global rules apply to every workspace; project and agent rules can still override them.",
  );
  await app.waitFor("Composer switch on");

  // Auto approves through a model: the strategy is what selects it.
  await app.press("permission-mode-auto");
  const auto = backend.settingsWrites.filter(entry => entry.path === "tool_permissions").pop();
  expect(auto?.value).toMatchObject({
    policy: { preset: "ask", rules: [{ action: "run_command", resource: "git status", effect: "allow" }] },
    interaction: { auto_approve_ask: true },
    approval: { strategy: "model", chat_model_id: "fast" },
  });

  // Full access asks once more before it is applied, and keeps the rules.
  await app.press("permission-mode-full_access");
  expect(backend.settingsWrites.filter(entry => entry.path === "tool_permissions").length).toBe(1);
  await app.waitFor(
    "Full access runs every tool call without asking, including commands that change this machine.",
  );
  await app.press("confirm-full-access");
  const full = backend.settingsWrites.filter(entry => entry.path === "tool_permissions").pop();
  expect(full?.value).toMatchObject({
    policy: { preset: "full_access", rules: [{ resource: "git status" }] },
    interaction: { auto_approve_ask: false },
    // The approval model chosen for `auto` stays on the record, as the desktop keeps it.
    approval: { strategy: "interactive", chat_model_id: "fast" },
  });

  await app.press("permission-mode-control");
  expect(backend.settingsWrites).toContainEqual({
    path: "app.flow_chat.show_permission_mode_control",
    value: false,
  });
  await app.waitFor("Composer switch off");

  await openSession(app, "NSH skeleton");
  await app.press("id:session-split-toggle");
  await app.waitFor("secondary-composer");
  expect(app.shows("permission-mode-pill")).toBe(false);
  expect(app.shows("permission-mode-warning")).toBe(false);
  expect(app.shows("secondary-permission-mode-pill")).toBe(false);
  expect(app.shows("secondary-permission-mode-warning")).toBe(false);

  // Restoring the selector preserves the effective mode in both panes.
  await app.press("Settings");
  await app.press("nav-settings-page-permissions");
  await app.waitFor("Composer switch off");
  await app.press("permission-mode-control");
  await app.waitFor("Composer switch on");
  const reads = backend.calls.filter(call => call.action === "get_permission_settings").length;
  await app.host.send("openbitfun.event", {
    event: "agentic://openbitfun-control-applied",
    payload: { capabilityId: "setting.tools.execution", optionId: "show-permission-mode-control" },
  });
  await app.waitUntil(() => backend.calls.filter(call => call.action === "get_permission_settings").length > reads);
  await app.waitFor("Composer switch on");
  await openSession(app, "NSH skeleton");
  await app.waitFor("permission-mode-warning");
  await app.waitFor("secondary-permission-mode-warning");
});

test("the rule editor and automatic approval write the policy document the desktop owns", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-permissions");
  await app.waitFor("Edit rules");

  // A draft is a copy: adding and reordering changes nothing until it is saved.
  await app.press("edit-permission-rules");
  await app.waitFor("Global tool permission rules");
  await app.press("add-permission-rule");
  await app.type("permission-rule-rule-2-resource", "workspace/*");
  await app.press("permission-rule-rule-2-effect-deny");
  await app.press("permission-rule-rule-2-up");
  expect(backend.settingsWrites.some(write => write.path === "tool_permissions")).toBe(false);
  await app.press("discard-permission-rules");
  await app.waitFor("Edit rules");
  expect(backend.settingsWrites.some(write => write.path === "tool_permissions")).toBe(false);

  // Saving writes the list in the drawn order, with the rest of the document kept.
  await app.press("edit-permission-rules");
  await app.press("add-permission-rule");
  await app.type("permission-rule-rule-2-resource", "workspace/*");
  await app.press("permission-rule-rule-2-effect-deny");
  await app.press("permission-rule-rule-2-up");
  await app.press("save-permission-rules");
  const saved = backend.settingsWrites.filter(write => write.path === "tool_permissions").pop();
  expect(saved?.value).toMatchObject({
    policy: {
      preset: "ask",
      rules: [
        { action: "*", resource: "workspace/*", effect: "deny" },
        { action: "run_command", resource: "git status", effect: "allow" },
      ],
    },
    interaction: { auto_approve_ask: false },
    approval: { strategy: "interactive" },
  });

  // The save is rule intents (an append, then a move into the drawn order), each
  // naming the rule it expects at its index.
  const ruleCalls = backend.calls.filter(call => call.action === "upsert_permission_rule");
  expect(ruleCalls.map(call => call.request)).toEqual([
    { rule: { action: "*", resource: "workspace/*", effect: "deny" } },
    { index: 1, expected: { action: "*", resource: "workspace/*", effect: "deny" }, moveTo: 0 },
  ]);

  // An empty resource is refused by the host and nothing is written.
  const writesBefore = backend.settingsWrites.filter(write => write.path === "tool_permissions").length;
  await app.press("edit-permission-rules");
  await app.press("add-permission-rule");
  await app.press("save-permission-rules");
  await app.waitFor("Every rule needs a resource, for example workspace/*");
  expect(backend.settingsWrites.filter(write => write.path === "tool_permissions").length).toBe(writesBefore);
});

test("approval model roles follow the interface language", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-permissions");
  await app.press("permission-mode-auto");
  for (const [locale, fast, primary] of [
    ["zh-CN", "快速模型", "主模型"],
    ["zh-TW", "快速模型", "主要模型"],
    ["en-US", "Fast model", "Primary model"],
  ]) {
    await app.press("nav-settings-page-general");
    await app.press("id:app-language-select");
    await app.press(`label:app-language-${locale}`);
    await app.press("nav-settings-page-permissions");
    await app.waitFor(`label:approval-chat-model >> text:${fast}`);
    await app.press("approval-chat-model");
    await app.waitFor(`label:approval-model-fast >> text:${fast}`);
    await app.waitFor(`label:approval-model-primary >> text:${primary}`);
    await app.press("approval-model-fast");
  }
});

test("automatic approval picks a model, its fallbacks, and the decision model key", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-permissions");
  await app.waitFor("Automatic approval");
  // The settings only matter in Auto, and the section says so where they are absent.
  await app.waitFor(
    "Choose Auto above to let a model assess tool calls; these settings decide how it does that.",
  );
  await app.press("permission-mode-auto");

  // The workspace's primary role and the configured model are both offered.
  await app.waitFor("approval-chat-model");
  // No explicit fast slot: the host offers fast resolved through primary.
  expect(app.shows("Unavailable model (fast)")).toBe(false);
  expect(app.shows("approval-model-model-1")).toBe(false);
  await app.press("approval-chat-model");
  expect(app.enabled("approval-model-fast")).toBe(true);
  await app.press("approval-model-model-1");
  await app.waitFor("approval-model-model-1", { state: "gone" });
  const byModel = backend.settingsWrites.filter(write => write.path === "tool_permissions").pop();
  expect(byModel?.value).toMatchObject({
    approval: { strategy: "model", model_kind: "chat", chat_model_id: "model-1" },
  });
  await app.press("approval-chat-model");
  await app.press("approval-model-primary");
  const byRole = backend.settingsWrites.filter(write => write.path === "tool_permissions").pop();
  expect(byRole?.value).toMatchObject({ approval: { chat_model_id: "primary" } });
  await app.press("approval-chat-model");
  await app.press("approval-model-fast");
  const byFast = backend.settingsWrites.filter(write => write.path === "tool_permissions").pop();
  expect(byFast?.value).toMatchObject({ approval: { chat_model_id: "fast" } });

  // Timeouts clamp to what the host accepts, and the fallbacks are stored as enums.
  await app.type("approval-timeout", "600");
  await app.submit("approval-timeout");
  const timeout = backend.settingsWrites.filter(write => write.path === "tool_permissions").pop();
  expect(timeout?.value).toMatchObject({ approval: { timeout_ms: 300000 } });
  await app.press("approval-on-ask-reject");
  await app.press("approval-on-error-reject");
  const fallbacks = backend.settingsWrites.filter(write => write.path === "tool_permissions").pop();
  expect(fallbacks?.value).toMatchObject({ approval: { on_ask: "reject", on_error: "reject" } });

  // The hosted decision model keeps its name and endpoint as their own config leaves.
  await app.press("approval-kind-decision");
  await app.waitFor("approval-decision-name");
  await app.type("approval-decision-name", "systemone-v2");
  await app.type("approval-decision-endpoint", "https://api.example/v1/systemone");
  await app.press("save-approval-decision");
  expect(backend.settingsWrites).toContainEqual({ path: "ai.decision_model.model_name", value: "systemone-v2" });
  expect(backend.settingsWrites).toContainEqual({
    path: "ai.decision_model.endpoint",
    value: "https://api.example/v1/systemone",
  });

  // Its key goes to the vault, never to the config file.
  await app.type("approval-decision-secret", "sk-decision");
  await app.press("save-approval-decision-key");
  expect(backend.decisionKeyWrites).toEqual(["sk-decision"]);
  expect(
    backend.settingsWrites.some(write => JSON.stringify(write.value ?? "").includes("sk-decision")),
  ).toBe(false);
  await app.press("clear-approval-decision-key");
  expect(backend.decisionKeyClears()).toBe(1);
});




test("external agents report why a client cannot run, and the document is written whole", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  const empty = '{"acpClients":{}}';
  const initial = '{"acpClients":{"opencode":{"name":"OpenCode","command":"opencode"},"codex":{"command":"npx"}}}';
  let stored = initial;
  const adapterDownloads: unknown[] = [];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request, raw } = data as {
      action?: string;
      request?: Record<string, unknown>;
      raw?: { jsonConfig?: string };
    };
    if (action === "predownload_acp_client_adapter") {
      adapterDownloads.push(request);
      return { ok: true, value: null };
    }
    if (action === "probe_acp_client_requirements" && request?.forceRefresh === true && adapterDownloads.length > 0) {
      return { ok: true, value: [
        { id: "opencode", runnable: true },
        { id: "codex", adapter: { name: "codex-acp", installed: true }, runnable: true },
      ] };
    }
    if (action === "load_acp_json_config") return { ok: true, value: stored };
    if (action === "save_acp_json_config") {
      if (raw?.jsonConfig !== empty) return { ok: false, error: "Invalid ACP configuration" };
      stored = raw.jsonConfig;
    }
    const result = invoke(data);
    if (action === "get_acp_clients") {
      if (stored === empty) return { ok: true, value: [] };
    }
    return result;
  };
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-mcp");
  await app.waitFor("mcp-json-toggle");
  expect(app.shows("acp-json-toggle")).toBe(false);
  await app.press("nav-settings-page-external-agents");
  await app.waitFor("acp-json-toggle");
  expect(app.shows("mcp-json-toggle")).toBe(false);
  await app.waitFor("text:OpenCode");
  await app.waitFor("text:Running");
  await app.waitFor("text:Codex CLI");
  await app.waitFor("Install codex-acp to use this agent");
  expect(app.texts().join(" ")).not.toContain("@agentclientprotocol/");

  expect(app.texts()).not.toContain("Permission requests");
  const column = (id: string) => {
    const { x, width } = app.layout("id:acp-" + id)!;
    return { x, width };
  };
  const picker = column("permission-opencode");
  expect(picker.width).toBeGreaterThan(0);
  expect(column("permission-codex")).toEqual(picker);
  const stopBtn = column("stop-opencode");
  const downloadBtn = column("download-codex");
  expect(stopBtn.x + stopBtn.width).toBeLessThan(picker.x);
  expect(downloadBtn.x + downloadBtn.width).toBe(stopBtn.x + stopBtn.width);

  // The adapter download refreshes the requirements before updating the row.
  await app.press("Download adapter");
  expect(adapterDownloads).toEqual([{ clientId: "codex" }]);
  await app.waitFor("Install codex-acp to use this agent", { state: "gone" });
  await app.waitFor("text:Disabled");
  await app.waitFor("text:Download adapter", { state: "gone" });
  expect(column("permission-codex")).toEqual(picker);

  await app.press("acp-json-toggle");
  await app.waitFor("acp-json");
  await app.type("acp-json", "");
  await app.keyboard.press("mod+a");
  await app.paste("acp-json", { text: "{" });
  await app.press("acp-json-save");
  await app.waitFor("Invalid ACP configuration");
  expect(stored).toBe(initial);

  await app.type("acp-json", "");
  await app.keyboard.press("mod+a");
  await app.paste("acp-json", { text: empty });
  await app.press("acp-json-save");
  await app.waitFor("No agents configured. Add an ACP agent in the JSON configuration.");
  await app.waitFor("acp-json-modal", { state: "gone" });
  expect(backend.acpSaves).toEqual([empty]);
  expect(app.shows("id:acp-permission-opencode")).toBe(false);

  await app.press("acp-json-toggle");
  await app.waitFor("acp-json");
  expect(app.value("acp-json")).toBe(empty);
});

test("ACP presets offer one-click add rows aligned flush right and stop offering configured agents", async () => {
  const backend = createBackend({ acpClients: [], acpProbes: [
    { id: "claude-code", presetName: "Claude Code", runnable: true },
    { id: "codex", presetName: "Codex", adapter: { name: "codex-acp", installed: false }, runnable: false },
  ] });
  const invoke = backend.handlers["openbitfun.invoke"];
  const writes: string[] = [];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action: string; request?: { clientId: string } };
    if (action === "add_acp_client_preset") {
      writes.push(request!.clientId);
      return { ok: true, value: null };
    }
    if (action === "get_acp_clients" && writes.length) {
      return { ok: true, value: [{ id: "codex", name: "Codex", enabled: true, command: "codex-acp" }] };
    }
    return invoke(data);
  };
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-external-agents");
  await app.waitFor("id:acp-add-preset-codex");
  await app.waitFor("id:acp-add-preset-claude-code");
  await app.waitFor("text:Installed on this device");
  await app.waitFor("text:Install codex-acp to use this agent");
  expect(app.enabled("id:acp-add-preset-codex")).toBe(true);
  await app.press("id:acp-add-preset-codex");
  await app.waitUntil(() => writes.length > 0 && app.shows("id:acp-permission-codex"));
  expect(writes).toEqual(["codex"]);
  expect(app.shows("id:acp-add-preset-codex")).toBe(false);
  expect(app.shows("id:acp-add-preset-claude-code")).toBe(true);
  const presetAdd = app.layout("id:acp-add-preset-claude-code")!;
  const permission = app.layout("id:acp-permission-codex")!;
  expect(Math.abs((permission.x + permission.width) - (presetAdd.x + presetAdd.width))).toBeLessThanOrEqual(1);
});

test("a host without ACP commands hides the external-agents section", async () => {
  const backend = createBackend({ acpClients: null });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-external-agents");
  // The section says it is not available here instead of drawing an empty list.
  await app.waitFor("Not available on this device");
  expect(app.shows("acp-json-toggle")).toBe(false);
});

test("usage draws the host's totals for the chosen range", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-usage");
  await app.waitFor("Usage");
  await app.waitFor("id:usage-total-tokens >> text:120K");
  await app.waitFor("id:usage-input-tokens >> text:90.0K");
  await app.waitFor("id:usage-output-tokens >> text:30.0K");
  await app.waitFor("id:usage-requests >> text:42");
  expect(app.shows("id:usage-cache-rate")).toBe(false);
  await app.press("id:usage-details-toggle");
  await app.waitFor("id:usage-cache-rate >> text:50.0%");
  await app.waitFor("id:usage-cache-tokens >> text:40.0K");
  await app.waitFor("id:usage-cache-writes >> text:5.0K");
  await app.waitFor("2 failed · 1 without usage data");
  await app.waitFor("primary-large · openai");
  await app.waitFor("30 req · 100K tokens");
  await app.waitFor("cache 50%");

  // A period read supplies both the summary and the chart.
  expect(backend.usageRequests[0]).toMatchObject({ timeRange: "thisMonth", granularity: "day", includeSubagent: true });
  await app.press("id:usage-range-select");
  await app.press("label:usage-range-today");
  expect(backend.usageRequests.find(call => call.timeRange === "today")).toMatchObject({
    granularity: "hour",
  });
  await app.waitUntil(() => app.enabled("id:usage-range-select"));
  await app.press("id:usage-range-select");
  await app.press("label:usage-range-all");
  expect(backend.usageRequests.find(call => call.timeRange === "all")).toMatchObject({
    granularity: "day",
  });
});

test("the usage range replaces the trend with a six-month calendar and matching statistics", async () => {
  const activity = fixtureUsageActivity(new Date("2026-06-01T00:00:00Z"));
  const backend = createBackend({ usageActivity: { ...activity, statistics: {
    totalRequests: 9, totalInputTokens: 3100, totalOutputTokens: 900,
    byModel: [{ key: "history", name: "History model", tokens: 4_000, requests: 9 }],
  } } });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-usage");
  await app.waitFor("usage-trend");
  expect(app.shows("id:usage-tab-activity")).toBe(false);
  await app.press("id:usage-range-select");
  await app.press("label:usage-range-lastSixMonths");
  await app.waitFor("usage-activity-heatmap");
  await app.waitFor("2025-12-01 – 2026-06-01");
  await app.waitFor("id:usage-total-tokens >> text:4.0K");
  await app.waitFor("id:usage-requests >> text:9");
  await app.waitFor("Active days · 2");
  await app.waitFor("History model");
  expect(app.shows("usage-trend")).toBe(false);
  expect(app.shows("primary-large · openai")).toBe(false);
  expect(backend.usageRequests.filter(call => call.command === "get_token_usage_activity")).toMatchObject([
    { months: 6, includeSubagent: true, includeStatistics: true },
  ]);
  const width = app.layout("usage-activity-heatmap")!.width;
  expect(width).toBeGreaterThan(app.layout("settings-activity-summary")!.width * 0.85);
  await app.hover("usage-activity-heatmap");
  await app.waitUntil(() => app.texts().some(text => /^2026-\d{2}-\d{2} · [\d,]+ tokens$/.test(text)));
  await app.press("id:usage-range-select");
  await app.press("label:usage-range-today");
  await app.waitFor("usage-trend");
  expect(app.shows("usage-activity-heatmap")).toBe(false);
  expect(app.shows("History model")).toBe(false);
  await app.waitUntil(() => app.enabled("label:usage-reload"));
  await app.press("label:usage-reload");
  await app.waitUntil(() => backend.usageRequests.filter(call => call.timeRange === "today").length === 2);
  expect(backend.usageRequests.filter(call => call.command === "get_token_usage_activity")).toHaveLength(1);
});

test("a failed calendar read keeps the selector available without stale totals", async () => {
  const backend = createBackend({ usageActivity: null });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-usage");
  await app.press("id:usage-range-select");
  await app.press("label:usage-range-lastSixMonths");
  await app.waitFor("the host answered the range but not the activity window");
  expect(app.shows("usage-activity-heatmap")).toBe(false);
  expect(app.shows("id:usage-total-tokens")).toBe(false);
  await app.press("id:usage-range-select");
  await app.press("label:usage-range-thisMonth");
  await app.waitFor("id:usage-total-tokens >> text:120K");
});

test("older devices can still show the calendar without claiming a monthly breakdown", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-usage");
  await app.waitFor("id:usage-total-tokens >> text:120K");
  await app.press("id:usage-range-select");
  await app.press("label:usage-range-lastSixMonths");
  await app.waitFor("usage-activity-heatmap");
  await app.waitFor("id:usage-total-tokens >> text:4.0K");
  await app.waitFor("Update OpenBitFun on this device for the model and request breakdown for this period.");
  expect(app.shows("id:usage-requests")).toBe(false);
  expect(app.shows("id:usage-details-toggle")).toBe(false);
  expect(app.shows("primary-large · openai")).toBe(false);
});

test("a host that offers no usage statistics says so instead of showing zeros", async () => {
  const backend = createBackend({ usage: null });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-usage");
  await app.waitFor("Usage statistics are unavailable on this device.");
  expect(app.shows("id:usage-total-tokens")).toBe(false);
});

test("usage distinguishes an empty period from an empty history", async () => {
  const backend = createBackend({ usage: { ...DEFAULT_USAGE, totalRequests: 0, trend: [], byModel: [], byGroup: [], byEndpoint: [] } });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-usage");
  await app.waitFor("No calls in this period");
  expect(app.shows("id:usage-total-tokens")).toBe(false);

  await app.press("id:usage-range-select");
  await app.press("label:usage-range-all");
  await app.waitFor("No usage data yet");
});

/** Six models, two groups and one endpoint, so a cut at five rows is visible. */
const DISTRIBUTED_USAGE = {
  ...DEFAULT_USAGE,
  byModel: Array.from({ length: 6 }, (_, index) => ({
    key: `m-${index}`,
    name: `model-${index}`,
    providerName: index === 0 ? "openai" : null,
    requests: 10 - index,
    tokens: 10_000 - index * 1_000,
    cacheHitRate: null,
  })),
  byGroup: [
    { key: "g-work", name: "Work", providerName: null, requests: 4, tokens: 3_000, cacheHitRate: null },
    { key: "g-chat", name: "Chat", providerName: null, requests: 2, tokens: 1_000, cacheHitRate: null },
  ],
  byEndpoint: [
    { key: "e-responses", name: "responses", providerName: "openai", requests: 9, tokens: 7_000, cacheHitRate: null },
  ],
};

test("usage lists the busiest five rows and offers the rest", async () => {
  const backend = createBackend({ usage: DISTRIBUTED_USAGE });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-usage");
  await app.waitFor("model-0 · openai");
  await app.waitFor("model-4");
  // The sixth model is behind the cut, and the row count says so.
  expect(app.texts()).not.toContain("model-5");
  await app.waitFor("Show all 6");

  await app.press("usage-distribution-expand");
  await app.waitFor("model-5");
  await app.waitFor("Show less");
  await app.press("usage-distribution-expand");
  await app.waitFor("Show all 6");
  expect(app.texts()).not.toContain("model-5");

  expect(app.shows("By endpoint")).toBe(false);
  await app.press("id:usage-details-toggle");
  await app.waitFor("By endpoint");
  await app.waitFor("responses · openai");
});

test("usage filters the rows it draws, and switching to groups starts clean", async () => {
  const backend = createBackend({ usage: DISTRIBUTED_USAGE });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-usage");
  await app.waitFor("model-0 · openai");

  await app.type("usage-entry-filter", "model-3");
  await app.waitFor("model-3");
  expect(app.texts()).not.toContain("model-0 · openai");
  expect(app.texts()).not.toContain("model-1");
  // A filter that matches nothing says so instead of drawing an empty list.
  await app.type("usage-entry-filter", "nothing-matches");
  await app.waitFor("No row matches that filter.");

  // Groups are the same answer regrouped; the filter and the cut both reset.
  await app.press("usage-distribution-group");
  await app.waitFor("Work");
  await app.waitFor("Chat");
  expect(app.texts()).not.toContain("model-0 · openai");
  expect(app.texts()).not.toContain("No row matches that filter.");

  await app.press("usage-distribution-model");
  await app.waitFor("model-0 · openai");
  await app.waitFor("Show all 6");
});

test("content width is a stepper over the preference both frontends keep", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", {
    ...DESKTOP,
    host: { handlers: backend.handlers },
    // A width the desktop saved is the width this surface opens with.
    storage: { "openbitfun:appearance:flowChatWidth": "1100" },
  });

  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  await app.waitUntil(() => app.value("id:content-width") === "1100");

  await app.press("content-width-increase");
  await app.waitUntil(() => app.storage()["openbitfun:appearance:flowChatWidth"] === "1110");

  await app.clear("id:content-width");
  await app.type("id:content-width", "950");
  expect(app.storage()["openbitfun:appearance:flowChatWidth"]).toBe("1110");
  await app.submit("id:content-width");
  await app.waitUntil(() => app.storage()["openbitfun:appearance:flowChatWidth"] === "950");

  await app.clear("id:content-width");
  await app.type("id:content-width", "400");
  await app.submit("id:content-width");
  await app.waitUntil(() => app.storage()["openbitfun:appearance:flowChatWidth"] === "600");
  expect(app.value("id:content-width")).toBe("600");

  await app.press("content-width-reset");
  await app.waitUntil(() => app.storage()["openbitfun:appearance:flowChatWidth"] === "760");
  expect(app.value("id:content-width")).toBe("760");
  expect(app.enabled("label:content-width-reset")).toBe(false);
});

test("a stored content width below the floor falls back to the default", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", {
    ...DESKTOP,
    host: { handlers: backend.handlers },
    // The desktop's own stepper cannot reach this, so it reads as unset.
    storage: { "openbitfun:appearance:flowChatWidth": "120" },
  });

  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  await app.waitUntil(() => app.value("id:content-width") === "760");
});

test("log files show the run's folder, the crash hint, and pack a bundle on request", async () => {  const backend = createBackend({
    runtimeLogging: {
      effectiveLevel: "debug",
      sessionLogDir: "/tmp/openbitfun/logs/session-7",
      appLogPath: "/tmp/openbitfun/logs/session-7/app.log",
      flowChatLogPath: "/tmp/openbitfun/logs/session-7/flow-chat.log",
      previousUnexpectedExit: {
        detected: true,
        category: "panic",
        sessionLogDir: "/tmp/openbitfun/logs/session-6",
      },
    },
  });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-diagnostics");
  await app.waitFor("Log files");
  await app.waitFor("/tmp/openbitfun/logs/session-7");
  // The level is the select above; the section repeats neither it nor the app.log path.
  expect(app.texts().some(text => text.startsWith("Effective level"))).toBe(false);
  expect(app.texts()).not.toContain("/tmp/openbitfun/logs/session-7/app.log");
  // A bad previous ending is stated with the folder that still holds its log.
  await app.waitFor(
    "The previous run ended without shutting down (panic). Its last log is in /tmp/openbitfun/logs/session-6.",
  );

  // Opening the folder asks the host to show the path it reported.
  await app.press("logging-open-folder");
  await waitForCalls(backend, "reveal_in_explorer");
  expect(backend.reveals).toEqual(["/tmp/openbitfun/logs/session-7"]);

  // Exporting asks first what the bundle may contain, then packs it and
  // reveals where it landed.
  await app.press("logging-export");
  await app.waitFor("Export diagnostics bundle?");
  expect(backend.actions()).not.toContain("export_diagnostics_bundle");
  await app.press("id:logging-export-confirm >> Export");
  await waitForCalls(backend, "reveal_in_explorer", 2);
  await app.waitFor("Exported /tmp/openbitfun/logs/diagnostics/openbitfun-diagnostics.zip");
  expect(backend.reveals[1]).toBe("/tmp/openbitfun/logs/diagnostics/openbitfun-diagnostics.zip");
});

test("a host that reports no log folder says so and offers no actions", async () => {
  const backend = createBackend({ runtimeLogging: null });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-diagnostics");
  await app.waitFor("Log files");
  await app.waitFor("This device reports no log location.");
  expect(app.shows("logging-export")).toBe(false);
  expect(app.shows("logging-open-folder")).toBe(false);
});


test("settings writes tool and hook switches as leaf paths, not whole objects", async () => {
  const backend = createBackend();
  const base = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action } = data as { action: string };
    if (action === "computer_use_get_status") return { ok: true, value: { computerUseEnabled: true,
      permissions: { platform: "macos", permissions: [{ kind: "accessibility", state: "granted", requestable: false }] },
    } };
    if (action === "browser_control_get_status") return { ok: true, value: { cdpAvailable: false, browserKind: "chrome" } };
    return base(data);
  };
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  // Agent hooks live on the Execution page now.
  await app.press("nav-settings-page-execution");
  await app.waitFor("Agent hooks");
  await app.waitFor("Honor project hook files");

  await app.press("hooks-project");
  // A leaf write: `app.hooks` itself is never replaced.
  expect(backend.settingsWrites).toContainEqual({ path: "app.hooks.project_hooks_enabled", value: true });
  expect(backend.settingsWrites.some(write => write.path === "app.hooks" || write.path === "app")).toBe(false);

  await app.press("nav-settings-page-desktop-control");
  await app.press("computer-use");
  expect(backend.settingsWrites).toContainEqual({ path: "ai.computer_use_enabled", value: false });
  // `ai` holds the model list and API keys, so it is never rewritten here.
  expect(backend.settingsWrites.some(write => write.path === "ai")).toBe(false);

  // The browsers are the ones the host lists, not free text.
  await app.press("preferred-browser");
  await app.press("preferred-browser-chrome");
  expect(backend.settingsWrites).toContainEqual({
    path: "ai.browser_control_preferred_browser",
    value: "chrome",
  });

  await app.press("nav-settings-page-general");
  await app.press("prevent-sleep");
  expect(backend.settingsWrites).toContainEqual({ path: "app.prevent_sleep", value: true });

  await app.press("nav-settings-page-diagnostics");
  await app.press("logging-sensitive");
  expect(backend.settingsWrites).toContainEqual({
    path: "app.logging.include_sensitive_diagnostics",
    value: true,
  });
});

test("settings reaches the paired session-memory switch and its dependent controls", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-session-memory");
  await app.waitFor("Sessions and memory");
  await app.press("id:memory-advanced-toggle");
  await app.waitFor("Days before unused memories expire");
  expect(app.value("memory-max-unused-days")).toBe("30");

  await app.press("id:memory-enabled");
  await app.waitUntil(() => !app.enabled("id:memory-extract-model") && app.enabled("id:memory-enabled"));
  const memoryWrite = backend.calls.find(call => call.action === "product_control_invoke"
    && (call.request as { capabilityId?: string } | undefined)?.capabilityId === "setting.ai.memory");
  expect(memoryWrite?.request).toEqual({ action: "configure", capabilityId: "setting.ai.memory", optionId: "enabled", value: false });
  await app.press("id:memory-enabled");
  await app.waitUntil(() => app.enabled("id:memory-extract-model"));

  // An enum the host deserializes: skip extraction for polluted sessions.
  await app.press("memory-external-context");
  await app.press("memory-external-context-skip_session");
  expect(backend.settingsWrites).toContainEqual({
    path: "memories.external_context_policy",
    value: "skip_session",
  });

  await app.clear("memory-max-unused-days");
  await app.type("memory-max-unused-days", "90");
  await app.submit("memory-max-unused-days");
  expect(backend.settingsWrites).toContainEqual({ path: "memories.max_unused_days", value: 90 });
});

test("a host that stores no task models shows the defaults and can create the section", async () => {
  // A config file written before `ai.task_models` existed: the read fails, and
  // the host still applies its own default.
  const backend = createBackend({ absentConfigs: ["ai.task_models"] });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-session-memory");
  await app.waitFor("The host stores no value yet; these are its defaults.");
  await app.waitFor("Names a session from its first message");
  await app.press("task-model-git_commit");
  expect(app.shows("task-model-inherit-git_commit")).toBe(false);
  await app.press("task-model-choice-git_commit-primary");
  // The first write creates the section the host never had.
  const write = backend.settingsWrites.filter(entry => entry.path === "ai.task_models").pop();
  expect(write?.value).toEqual({
    session_title: { kind: "fixed", model_id: "fast" },
    git_commit: { kind: "fixed", model_id: "primary" },
  });
});

test("a field the host stores nothing for shows its default and stays writable", async () => {
  // A config file that only holds what the shell needs: every optional path is
  // absent, and each row still shows the default the host would apply.
  const backend = createBackend({ configs: { app: { language: "en" } } });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-general");
  await app.waitFor("Keep the computer awake");
  await app.waitFor("Keep your computer awake during active runs");
  await app.press("prevent-sleep");
  expect(backend.settingsWrites).toContainEqual({ path: "app.prevent_sleep", value: true });
  await app.press("nav-settings-page-session-memory");
  await app.waitFor("Learn from conversations and include relevant memories in future sessions.");
  await app.waitUntil(() => app.enabled("id:memory-enabled"));
  expect(backend.settingsWrites).toContainEqual({ path: "app.prevent_sleep", value: true });
});
test("settings carries the input and workspace groups as leaf writes", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-input");
  await app.waitFor("Input");
  await app.waitFor("Show excerpt actions after selecting text");

  await app.press("selection-toolbar");
  expect(backend.settingsWrites).toContainEqual({
    path: "app.flow_chat.auto_show_selection_toolbar",
    value: false,
  });

  // Voice input needs microphone capture, which this UI does not offer: no
  // voice settings are drawn (the host keeps whatever it stores).
  expect(app.shows("voice-input")).toBe(false);
  expect(app.shows("voice-max-seconds")).toBe(false);

  await app.press("nav-settings-page-workspace");
  await app.waitFor("Worktree folder");
  const branchPrefix = "id:worktree-branch-prefix";
  const saveBranchPrefix = "id:worktree-branch-prefix-save";
  await app.waitFor(saveBranchPrefix);
  expect(app.enabled(saveBranchPrefix)).toBe(false);
  const saveWidth = app.layout(saveBranchPrefix)?.width;
  await app.clear(branchPrefix);
  await app.type(branchPrefix, "work/");
  await app.waitUntil(() => app.enabled(saveBranchPrefix));
  expect(app.layout(saveBranchPrefix)?.width).toBe(saveWidth);
  await app.press(saveBranchPrefix);
  await app.waitUntil(() => !app.enabled(saveBranchPrefix));
  expect(backend.settingsWrites).toContainEqual({ path: "app.worktrees.branchPrefix", value: "work/" });

  await app.press("worktree-auto-delete");
  expect(backend.settingsWrites).toContainEqual({
    path: "app.worktrees.autoDeleteEnabled",
    value: false,
  });

  // Both objects hold values this surface does not draw, so neither is rewritten.
  const wholeObjects = ["app", "app.flow_chat", "app.ai_experience", "app.worktrees"];
  expect(backend.settingsWrites.some(write => wholeObjects.includes(write.path))).toBe(false);
});

test("commit attribution writes its own leaf, and external import reports an unsupported device", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-workspace");
  await app.waitFor("Attribute commits to OpenBitFun");
  // The fixture stores no value, so the drawn default is on and a press turns it off.
  await app.press("commit-coauthor");
  expect(backend.settingsWrites).toContainEqual({
    path: "app.ai_experience.enable_git_commit_coauthor",
    value: false,
  });

  // A host without external import support shows a single unavailable state.
  await app.press("nav-settings-page-external-import");
  await app.waitFor("External imports");
  await app.waitFor("Not available on this device");
  expect(app.shows("id:external-removed-toggle")).toBe(false);
  expect(app.shows("id:external-import-tab-resources")).toBe(false);
  await app.press("nav-settings-page-external-agents");
  await app.waitFor("acp-json-toggle");
});

test("the stored mid-turn policy decides whether a composer message steers or queues", async () => {
  const backend = createBackend({ hostQueue: true });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  // The default is queueing; Settings lets the user switch to live steering.
  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.waitFor("Message");
  backend.setRunningTurn("session-1", "turn-9");
  await app.host.send("openbitfun.event", {
    event: "agentic://dialog-turn-started",
    payload: { sessionId: "session-1", turnId: "turn-9" },
  });
  await app.waitFor("Queue follow-up…");

  await app.press("Settings");
  await app.press("nav-settings-page-input");
  await app.waitFor("Message sending");
  await app.press("mid-turn-policy-immediate");
  expect(backend.settingsWrites).toContainEqual({
    path: "app.flow_chat.send_during_turn",
    value: "immediate",
  });

  // Back to the session the message goes to.
  await openSession(app, "NSH skeleton");
  await app.waitFor("Steer this session");
  await app.type("composer", "Steer the turn");
  await app.press("Send");
  await app.waitUntil(() => backend.userMessages.length === 1);
  // The send press carries no choice of its own: the host read the stored
  // policy and steered the message into the running turn.
  const submit = backend.calls.filter(call => call.action === "submit_user_message").at(-1)?.request as Record<string, unknown>;
  expect(submit.sendDuringTurn).toBeUndefined();
  expect(backend.userMessages.at(-1)).toMatchObject({ outcome: "steered", text: "Steer the turn" });
  expect(backend.actions()).not.toContain("steer_dialog_turn");
});
test("web search picks a provider, keeps the document, and the key goes to the vault", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-web-search");
  await app.waitFor("Web search");
  await app.waitFor("No key is stored for this provider");

  await app.press("search-provider-select");
  await app.press("search-provider-tavily");
  const providerWrite = backend.settingsWrites.filter(write => write.path === "ai.web_search").pop();
  // The document is written whole, as the desktop page writes it, and the
  // providers this surface does not draw survive the write.
  const document = providerWrite?.value as { provider?: string; providers?: Record<string, unknown> };
  expect(document.provider).toBe("tavily");
  expect(Object.keys(document.providers ?? {}).sort()).toEqual([
    "deepseek",
    "exa_search_api",
    "keenable",
    "octen",
    "openbitfun_search_http",
    "parallel",
    "tavily",
  ]);

  // A key never enters that document: it travels in its own command.
  await app.type("search-secret", "sk-search");
  await app.press("search-save-key");
  expect(backend.credentialWrites).toContainEqual({ provider: "tavily", secret: "sk-search" });
  const afterKey = backend.settingsWrites.filter(write => write.path === "ai.web_search").pop();
  expect(JSON.stringify(afterKey?.value)).not.toContain("sk-search");

  await app.press("search-clear-key");
  expect(backend.clearedCredentials).toContain("tavily");
});

test("quick actions edit the stored list and the composer menu runs one", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  // Quick actions live on the Execution page now.
  await app.press("nav-settings-page-execution");
  await app.waitFor("Quick actions");
  await app.waitFor("Commit all current code changes");

  // Hidden actions stay in the stored list; the menu is what filters them.
  await app.press("quick-action-toggle-create_pr");
  // The list is its own leaf, so the rest of `app.ai_experience` is never rewritten.
  const hidden = backend.settingsWrites.filter(write => write.path === "app.ai_experience.quick_actions").pop();
  const rows = (hidden?.value as Array<{ id: string; enabled: boolean }>) ?? [];
  expect(rows.find(row => row.id === "create_pr")?.enabled).toBe(true);
  expect(backend.settingsWrites.some(write => write.path === "app.ai_experience")).toBe(false);

  await app.press("quick-action-add");
  await app.type("quick-action-label", "Release notes");
  await app.type("quick-action-prompt", "Draft the release notes");
  await app.press("quick-action-save");
  const added = backend.settingsWrites.filter(write => write.path === "app.ai_experience.quick_actions").pop();
  const addedRows = (added?.value as Array<{ label: string; prompt: string }>) ?? [];
  expect(addedRows.some(row => row.label === "Release notes" && row.prompt === "Draft the release notes")).toBe(true);

  // The composer's menu lists the shown actions and sends the prompt as a turn.
  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.waitFor("Message");
  await app.press("composer-plus");
  await app.press("Actions");
  await app.waitFor("Release notes");
  await app.press("Commit");
  await waitForCalls(backend, "submit_user_message");
  const turn = backend.calls.find(call => call.action === "submit_user_message")?.request;
  expect(turn).toMatchObject({ text: "Commit all current code changes", sessionId: "session-1" });
});
test("a file reference picked in the composer travels in the message", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.waitFor("Message");

  // The picker searches the workspace the session runs in, with the same read the
  // Files scene searches with, so a remote workspace answers from its own files.
  // The picker is in the composer's "+" menu.
  await app.press("composer-plus");
  await app.press("Reference");
  await app.type("mention-query", "readme");
  await app.waitFor("README.md");
  expect(backend.calls.find(call => call.action === "search_files")?.request).toMatchObject({
    workspaceId: "workspace-1",
    pattern: "readme",
    searchContent: false,
  });

  // The tag is what the desktop composer writes into the message: `#file:<name>`.
  // The runtime does not expand it, so it travels as text the agent resolves.
  await app.type("composer", "Explain the setup ");
  await app.press("mention-option-README.md");
  await app.press("Send");
  // The message itself is trimmed on the way out, so the tag lands without the
  // trailing space the token carries for the next word.
  expect(backend.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({
    sessionId: "session-1",
    text: "Explain the setup #file:README.md",
  });
});

test("Return takes the offered reference first, then sends the message", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.waitFor("Message");

  await app.type("composer", "Explain @readme");
  await app.waitFor("README.md");

  // Return with a row on offer attaches it as a styled file chip instead of dumping
  // raw `#file:` text into the input, and nothing is sent yet.
  await app.submit("composer");
  expect(backend.actions()).not.toContain("submit_user_message");
  expect(composerValue(app)).toBe("Explain ");
  await app.waitFor("file-attachment-README.md");

  // The next Return sends what the composer holds together with the attached file tag.
  await app.submit("composer");
  expect(backend.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({
    text: "Explain #file:README.md",
  });
});

test("typing @ in the message opens the picker and is replaced by the tag", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");
  await app.waitFor("Message");

  // The token is typed where the message is, so the panel has no field of its own
  // and the search follows what is being written.
  await app.type("composer", "Explain @readme");
  await app.waitFor("README.md");
  expect(app.texts()).not.toContain("A press replaces the @ you typed with the tag");
  expect(app.texts()).not.toContain("Search workspace file names");
  expect(backend.calls.find(call => call.action === "search_files")?.request).toMatchObject({
    workspaceId: "workspace-1",
    pattern: "readme",
  });

  // The typed token goes away and the tag takes its place, in one message.
  await app.press("mention-option-README.md");
  await app.press("Send");
  expect(backend.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({
    text: "Explain #file:README.md",
  });
});

test("the reference picker says when nothing matches and when the host cannot search", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await showAllSessions(app, "NSH skeleton");
  await openSessionRow(app, "NSH skeleton >> nth=0");

  await app.press("composer-plus");
  await app.press("Reference");
  await app.type("mention-query", "zzz");
  await app.waitFor("No references match “zzz”");
  // Nothing is invented to fill the list, and no tag can be pressed.
  expect(app.texts()).not.toContain("README.md");

  const refusing = createBackend({ fileSearch: false });
  const other = await open("./App.tsx", { ...DESKTOP, host: { handlers: refusing.handlers } });
  await openSession(other, "NSH skeleton");
  await other.press("composer-plus");
  await other.press("Reference");
  await other.type("mention-query", "main");
  await other.waitFor("This host cannot search its files: The target device does not support this feature. Update OpenBitFun on that device to use it.");
  // The composer keeps working: the reference is an addition, not a requirement.
  await other.type("composer", "No reference this time");
  await other.press("Send");
  expect(refusing.calls.find(call => call.action === "submit_user_message")?.request).toMatchObject({
    text: "No reference this time",
  });
});

test("the font baseline the host stores sets the size the whole surface draws", async () => {
  // The desktop keeps this in the `font` config and derives its type ramp from
  // it, so this surface reads the same document and writes the same shape.
  const backend = createBackend({
    fontPreference: { uiSize: { level: "custom", customPx: 18 } },
  });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  const baseline = (px: number) => `${px}px · this device's font baseline`;
  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  await app.waitFor(baseline(18));
  await app.type("id:font-size-preview", "Temporary sample");
  expect(backend.settingsWrites.filter(write => write.path === "font")).toHaveLength(0);

  // A preset writes the level alone: the desktop drops the custom px with it.
  await app.press("id:font-level-select");
  await app.press("label:font-level-large");
  await waitForCalls(backend, "set_config");
  expect(backend.settingsWrites.at(-1)).toMatchObject({
    path: "font",
    value: { uiSize: { level: "large" } },
  });
  await app.waitFor(baseline(16));
  expect(app.shows("id:font-size")).toBe(false);
  expect(app.value("id:font-size-preview")).toBe("Temporary sample");

  // Custom starts at the current preset, then exposes the editable stepper.
  await app.press("id:font-level-select");
  await app.press("label:font-level-custom");
  await app.waitFor("id:font-size");
  expect(app.value("id:font-size")).toBe("16");
  await app.press("font-size-increase");
  await app.waitFor(baseline(17));
  expect(backend.settingsWrites.at(-1)).toMatchObject({
    path: "font",
    value: { uiSize: { level: "custom", customPx: 17 } },
  });

  await app.clear("id:font-size");
  await app.type("id:font-size", "24");
  expect(app.shows(baseline(17))).toBe(true);
  await app.submit("id:font-size");
  await app.waitFor(baseline(20));
  expect(app.value("id:font-size")).toBe("20");
  expect(app.enabled("label:font-size-increase")).toBe(false);
  expect(backend.settingsWrites.at(-1)).toMatchObject({
    path: "font", value: { uiSize: { level: "custom", customPx: 20 } },
  });

  await app.press("font-size-reset");
  await app.waitFor(baseline(14));
  expect(backend.settingsWrites.at(-1)).toMatchObject({
    path: "font",
    value: { uiSize: { level: "default" } },
  });
});

test("a host that stores no font baseline keeps the default size", async () => {
  const backend = createBackend({ fontPreference: null });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  await app.waitFor("14px · this device's font baseline");
  // Nothing is written until the user asks for another size.
  expect(backend.settingsWrites.filter(write => write.path === "font")).toHaveLength(0);

  await app.press("id:font-level-select");
  await app.press("label:font-level-compact");
  await waitForCalls(backend, "set_config");
  expect(backend.settingsWrites.at(-1)).toMatchObject({
    path: "font",
    value: { uiSize: { level: "compact" } },
  });
  await app.waitFor("12px · this device's font baseline");
});

test("a refused font size keeps the preview live and can be retried", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  let attempts = 0;
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action?: string; request?: { path?: string } };
    if (action === "set_config" && request?.path === "font" && ++attempts === 1) {
      return { ok: false, error: "Settings storage is offline." };
    }
    return invoke(data);
  };
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-appearance");
  await app.type("id:font-size-preview", "Sample");
  await app.press("id:font-level-select");
  await app.press("label:font-level-large");
  await app.waitFor("The font size could not be saved. Choose the size again to retry.");
  await app.waitFor("16px · this device's font baseline");
  expect(app.value("id:font-size-preview")).toBe("Sample");

  await app.press("id:font-level-select");
  await app.press("label:font-level-large");
  await app.waitUntil(() => attempts === 2);
  expect(backend.settingsWrites.at(-1)).toMatchObject({ path: "font", value: { uiSize: { level: "large" } } });
  await app.waitFor("The font size could not be saved. Choose the size again to retry.", { state: "gone" });
});

test("MCP servers start, and new entries preserve existing fields and stay disabled", async () => {
  const backend = createBackend({ mcpRemoteAuthConfigured: true });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-mcp");
  await app.waitFor("MCP servers");
  await app.waitFor("mcp-row-status-fs-server");
  await app.waitFor("mcp-row-status-remote-docs");

  // A stopped, disabled server is enabled in the stored document first (the
  // host refuses to start a disabled one), then started through the host, and
  // the row then reports the status the host says it has.
  await app.press("mcp-start-remote-docs");
  await waitForCalls(backend, "start_mcp_server");
  const enabled = JSON.parse(backend.mcpSaves[0].jsonConfig) as {
    mcpServers: Record<string, { enabled?: boolean; keepMe?: string }>;
  };
  expect(enabled.mcpServers["remote-docs"].enabled).toBe(true);
  expect(enabled.mcpServers["fs-server"].keepMe).toBe("unknown field");
  const actions = backend.actions();
  expect(actions.lastIndexOf("save_mcp_json_config")).toBeLessThan(actions.indexOf("start_mcp_server"));
  expect(backend.calls.find(call => call.action === "start_mcp_server")?.request).toMatchObject({
    serverId: "remote-docs",
  });
  await app.waitFor("Connected");

  // A new server is written into the user-level document, never as a replacement
  // for it: the fields another editor stored on the other entries survive.
  await app.press("mcp-add");
  await app.type("mcp-draft-name", "Weather");
  await app.press("mcp-draft-transport-stdio");
  await app.type("mcp-draft-command", "npx");
  await app.press("mcp-draft-save");
  await waitForCalls(backend, "save_mcp_json_config", 2);
  const added = JSON.parse(backend.mcpSaves[1].jsonConfig) as {
    mcpServers: Record<string, { command?: string; enabled?: boolean; keepMe?: string }>;
  };
  expect(added.mcpServers.weather.command).toBe("npx");
  // Writing a configuration is not permission to launch what it names.
  expect(added.mcpServers.weather.enabled).toBe(false);
  expect(added.mcpServers["fs-server"].keepMe).toBe("unknown field");
});

test("the MCP server form guards edits, masks stored values, and shares its draft with server JSON", async () => {
  const backend = createBackend();
  const stored = backend.mcpDocument() as { mcpServers: Record<string, Record<string, unknown>> };
  const entry = stored.mcpServers["fs-server"];
  entry.args = ["", "  spaced argument  "];
  entry.env = { FIXTURE_SETTING: "  stored value  " };
  entry.timeouts = { executionMs: 3500 };
  backend.changeMcpDocumentElsewhere(JSON.stringify(stored));
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-mcp");
  await app.press("mcp-actions-fs-server");
  await app.press("mcp-edit-fs-server");
  expect(app.enabled("mcp-draft-save")).toBe(false);
  expect(app.value("mcp-draft-env-value-0") ?? "").toBe("");
  expect(app.texts().join("\n")).not.toContain("stored value  ");
  expect(app.value("mcp-draft-arg-1")).toBe("  spaced argument  ");
  expect(app.shows("mcp-draft-id")).toBe(false);
  await app.press("mcp-draft-advanced");
  expect(app.value("mcp-draft-id")).toBe("fs-server");
  await app.clear("mcp-draft-name");
  await app.type("mcp-draft-name", "Fixture Files");
  await app.press("mcp-draft-cancel");
  await app.waitFor("settings-unsaved-dialog");
  await app.press("settings-unsaved-keep");
  expect(app.value("mcp-draft-name")).toBe("Fixture Files");

  await app.press("mcp-draft-switch-editor");
  const json = JSON.parse(app.value("mcp-draft-json")!);
  expect(json).toMatchObject({ name: "Fixture Files", env: { FIXTURE_SETTING: "  stored value  " }, keepMe: "unknown field" });
  await app.clear("mcp-draft-json");
  await app.type("mcp-draft-json", JSON.stringify({ ...json, extraJsonField: true }));
  await app.press("mcp-draft-switch-editor");
  expect(app.value("mcp-draft-name")).toBe("Fixture Files");
  expect(app.value("mcp-draft-env-value-0") ?? "").toBe("");

  await app.keyboard.press("escape");
  await app.waitFor("settings-unsaved-dialog");
  await app.press("settings-unsaved-save");
  await app.waitFor("mcp-draft-modal", { state: "gone" });
  expect(backend.mcpSaves).toHaveLength(1);
  expect(backend.mcpSaves[0].expectedFingerprint).toBe("fp-2");
  expect(backend.mcpDocument()).toMatchObject({ mcpServers: { "fs-server": {
    name: "Fixture Files", env: { FIXTURE_SETTING: "  stored value  " }, args: ["", "  spaced argument  "],
    extraJsonField: true, timeouts: { executionMs: 3500 }, keepMe: "unknown field",
  } } });
});

test("the MCP server editor opens advanced entries as JSON and reloads after a fingerprint conflict", async () => {
  const backend = createBackend();
  const stored = backend.mcpDocument() as { mcpServers: Record<string, Record<string, unknown>> };
  stored.mcpServers["fs-server"].env = { FIXTURE_SETTING: 1 };
  backend.changeMcpDocumentElsewhere(JSON.stringify(stored));
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-mcp");
  await app.press("mcp-actions-fs-server");
  await app.press("mcp-edit-fs-server");
  const raw = JSON.parse(app.value("mcp-draft-json")!);
  expect(raw.env).toEqual({ FIXTURE_SETTING: 1 });
  expect(app.shows("mcp-draft-command")).toBe(false);
  await app.clear("mcp-draft-json");
  await app.type("mcp-draft-json", JSON.stringify({ ...raw, env: { FIXTURE_SETTING: "converted" } }));
  await app.press("mcp-draft-switch-editor");
  await app.waitFor("mcp-draft-command");

  stored.mcpServers["fs-server"].env = { FIXTURE_SETTING: "changed elsewhere" };
  stored.mcpServers["fs-server"].otherClientEdit = true;
  backend.changeMcpDocumentElsewhere(JSON.stringify(stored));
  await app.press("mcp-draft-save");
  await app.waitFor("Reload configuration");
  expect(app.enabled("mcp-draft-save")).toBe(false);
  expect(backend.mcpSaves).toHaveLength(0);
  expect(backend.calls.find(call => call.action === "save_mcp_json_config")?.request).toMatchObject({ expectedFingerprint: "fp-2" });

  await app.press("Reload configuration");
  await app.waitFor("settings-unsaved-dialog");
  expect(app.enabled("settings-unsaved-save")).toBe(false);
  await app.press("settings-unsaved-discard");
  await app.waitFor("mcp-draft-command");
  await app.clear("mcp-draft-name");
  await app.type("mcp-draft-name", "Latest Files");
  await app.press("mcp-draft-save");
  await app.waitFor("mcp-draft-modal", { state: "gone" });
  expect(backend.mcpSaves).toHaveLength(1);
  expect(backend.mcpSaves[0].expectedFingerprint).toBe("fp-3");
  expect(backend.mcpDocument()).toMatchObject({ mcpServers: { "fs-server": {
    name: "Latest Files", env: { FIXTURE_SETTING: "changed elsewhere" }, otherClientEdit: true,
  } } });
});

test("a new MCP server form stores the selected authorization and leaves the server disabled", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-mcp");
  await app.press("mcp-add");
  await app.type("mcp-draft-name", "Token fixture");
  await app.type("mcp-draft-url", "https://example.invalid/mcp");
  await app.press("mcp-draft-auth");
  await app.press("mcp-draft-auth-token");
  await app.type("mcp-draft-token", "fixture-only-token");
  await app.press("mcp-draft-save");
  await app.waitFor("mcp-draft-modal", { state: "gone" });
  expect(backend.mcpDocument()).toMatchObject({ mcpServers: { "token-fixture": {
    transport: "streamable-http", url: "https://example.invalid/mcp", enabled: false, oauthEnabled: false,
    headers: { Authorization: "Bearer fixture-only-token" },
  } } });
  expect(backend.actions()).not.toContain("start_mcp_server");
});

test("the MCP JSON editor guards draft exits and blocks stale saves until the stored version is reloaded", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-mcp");
  await app.waitFor("mcp-row-status-fs-server");
  await app.press("mcp-json-toggle");
  await app.waitUntil(() => (app.value("mcp-json") ?? "").includes("fs-server"));
  expect(app.enabled("mcp-json-save")).toBe(false);
  expect(app.shows("mcp-json-editor")).toBe(true);

  const stored = JSON.parse(app.value("mcp-json")!);
  await app.clear("mcp-json");
  await app.type("mcp-json", "{}");
  await app.waitFor("The document needs an mcpServers object.");
  await app.press("mcp-json-cancel");
  await app.waitFor("settings-unsaved-dialog");
  expect(app.enabled("settings-unsaved-save")).toBe(false);
  await app.press("settings-unsaved-keep");
  expect(app.value("mcp-json")).toBe("{}");
  await app.keyboard.press("escape");
  if (!app.shows("settings-unsaved-dialog")) await app.keyboard.press("escape");
  await app.waitFor("settings-unsaved-dialog");
  await app.press("settings-unsaved-keep");
  expect(app.value("mcp-json")).toBe("{}");

  const draft = JSON.stringify({ ...stored, localDraft: true });
  await app.clear("mcp-json");
  await app.paste("mcp-json", { text: draft });
  const moved = JSON.stringify({ ...stored, otherClientEdit: true });
  backend.changeMcpDocumentElsewhere(moved);
  await app.press("mcp-json-cancel");
  await app.waitFor("settings-unsaved-dialog");
  await app.press("settings-unsaved-save");
  await app.waitFor("Not saved");
  expect(app.shows("settings-unsaved-dialog")).toBe(false);
  expect(app.value("mcp-json")).toBe(draft);
  expect(app.enabled("mcp-json-save")).toBe(false);
  expect(backend.mcpSaves).toHaveLength(0);
  expect(backend.calls.find(call => call.action === "save_mcp_json_config")?.request).toMatchObject({ expectedFingerprint: "fp-1" });
  expect(backend.mcpDocument()).toMatchObject({ otherClientEdit: true });

  await app.press("Reload configuration");
  await app.waitFor("settings-unsaved-dialog");
  expect(app.enabled("settings-unsaved-save")).toBe(false);
  await app.press("settings-unsaved-discard");
  await app.waitUntil(() => app.value("mcp-json") === moved);
  const merged = JSON.stringify({ ...JSON.parse(moved), localDraft: true });
  await app.clear("mcp-json");
  await app.paste("mcp-json", { text: merged });
  await app.press("mcp-json-cancel");
  await app.waitFor("settings-unsaved-dialog");
  await app.press("settings-unsaved-save");
  await app.waitFor("mcp-json-editor", { state: "gone" });
  expect(backend.mcpSaves).toEqual([{ jsonConfig: merged, expectedFingerprint: "fp-2" }]);
  expect(app.shows("mcp-json-editor")).toBe(false);
  await app.press("nav-settings-page-general");
  await app.waitFor("Interface language");

  await app.press("nav-settings-page-mcp");
  await app.press("mcp-json-toggle");
  await app.clear("mcp-json");
  await app.type("mcp-json", '{"mcpServers":{}}');
  await app.press("mcp-json-cancel");
  await app.waitFor("settings-unsaved-dialog");
  await app.press("settings-unsaved-discard");
  await app.waitFor("mcp-json-editor", { state: "gone" });
  const sceneBack = app.shows("nav-back") ? "nav-back" : "topbar-nav-back";
  await app.press(sceneBack);
  await app.waitFor("nav-settings-page-mcp", { state: "gone" });
  expect(backend.mcpSaves).toHaveLength(1);
});

test("MCP JSON can repair stored text and handles the host acknowledgement of a saved file", async () => {
  const backend = createBackend();
  backend.changeMcpDocumentElsewhere('{"mcpServers":');
  const original = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => {
    const reply = original(data);
    if ((data as { action?: string }).action === "save_mcp_json_config" && (reply as { ok?: boolean }).ok) {
      return { ok: false, error: "MCP config was saved, but runtime reconciliation failed: fixture runtime unavailable" };
    }
    return reply;
  };
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-mcp");
  await app.press("mcp-json-toggle");
  await app.waitUntil(() => app.value("mcp-json") === '{"mcpServers":');
  expect(app.enabled("mcp-json-save")).toBe(false);
  await app.clear("mcp-json");
  await app.type("mcp-json", '{"mcpServers":{}}');
  await app.press("mcp-json-save");
  await app.waitFor("MCP config was saved, but runtime reconciliation failed: fixture runtime unavailable");
  expect(app.shows("mcp-json-editor")).toBe(false);
  expect(backend.mcpSaves).toEqual([{ jsonConfig: '{"mcpServers":{}}', expectedFingerprint: "fp-2" }]);
});

test("the MCP collection shows runtime details and disables actions while its status is stale", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  let failList = false;
  backend.handlers["openbitfun.invoke"] = data => {
    if ((data as { action?: string }).action === "get_mcp_servers" && failList) {
      return { ok: false, error: "Fixture MCP service temporarily unavailable" };
    }
    return invoke(data);
  };
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-mcp");
  await app.waitFor("mcp-row-status-fs-server");
  await app.waitFor("mcp-row-status-remote-docs");
  expect(app.shows("/runtimes/node/bin/npx")).toBe(false);
  expect(app.shows("Not configured")).toBe(false);
  expect(app.layout("mcp-row-status-fs-server")?.x).toBe(app.layout("mcp-row-status-remote-docs")?.x);
  expect(app.layout("mcp-actions-fs-server")?.x).toBe(app.layout("mcp-actions-remote-docs")?.x);
  await app.press("id:mcp-details-remote-docs");
  await app.waitFor("Not configured");
  await app.press("modal-close");
  await app.press("id:mcp-details-fs-server");
  await app.waitFor("Managed by OpenBitFun");
  await app.waitFor("/runtimes/node/bin/npx");
  await app.press("modal-close");
  expect(app.enabled("mcp-stop-fs-server")).toBe(true);
  failList = true;
  await app.press("mcp-page-actions");
  await app.press("mcp-reload");
  await app.waitFor("Server status could not be refreshed. The last loaded details are shown.");
  expect(app.enabled("mcp-stop-fs-server")).toBe(false);
  await app.press("id:mcp-details-fs-server");
  await app.waitFor("/runtimes/node/bin/npx");
  await app.press("modal-close");
  failList = false;
  await app.press("Retry");
  await app.waitUntil(() => app.enabled("mcp-stop-fs-server"));
  await app.press("mcp-actions-fs-server");
  await app.press("mcp-edit-fs-server");
  await app.waitFor("mcp-draft-save");
  expect(backend.mcpSaves).toHaveLength(0);
});

test("starting an unauthorized remote MCP server opens the host's browser flow first", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-mcp");
  await app.waitFor("mcp-row-status-remote-docs");
  await app.press("mcp-actions-fs-server");
  await app.waitFor("mcp-resources-fs-server");
  expect(app.shows("mcp-auth-fs-server")).toBe(false);
  await app.press("mcp-actions-fs-server");

  await app.press("mcp-start-remote-docs");
  await app.waitFor("Authorize remote-docs");
  await app.waitFor("OAuth status: waiting for the browser");
  expect(backend.actions()).not.toContain("start_mcp_server");
  expect(backend.mcpSaves).toHaveLength(0);
  // The address the host answered with is opened outside the app.
  expect(app.openedUrls()).toContain("https://auth.example/authorize?state=abc123");
  await app.waitFor("The provider redirects to http://127.0.0.1:45871/oauth/callback");
  expect(backend.calls.some(call => call.action === "start_mcp_remote_oauth")).toBe(true);

  // The host finishes the flow, and the poll this surface runs reports it.
  backend.setMcpOAuthSession({
    serverId: "remote-docs",
    status: "authorized",
    message: "Docs is authorized",
  });
  await app.waitFor("mcp-auth-modal", { state: "gone" });
  await app.waitFor("Docs is authorized");
});

test("an OAuth flow can be cancelled, and a typed authorization value reaches the host", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-mcp");
  await app.waitFor("mcp-row-status-remote-docs");
  await app.press("mcp-actions-remote-docs");
  await app.press("mcp-auth-remote-docs");
  await app.waitUntil(() => app.enabled("mcp-auth-start"));
  await app.press("mcp-auth-start");
  await app.waitFor("OAuth status: waiting for the browser");

  await app.press("mcp-auth-cancel");
  await app.waitFor("Cancelled authorization for remote-docs");
  await app.waitFor("OAuth status: cancelled");

  // A server without a browser flow still takes the value its operator pastes.
  await app.type("mcp-auth-value", "secret-token");
  await app.press("mcp-auth-save-value");
  await app.waitFor("mcp-auth-modal", { state: "gone" });
  await app.waitFor("Saved the authorization value for remote-docs");
  expect(backend.mcpAuthWrites).toEqual([
    { serverId: "remote-docs", authorizationValue: "secret-token" },
  ]);
  await app.press("id:mcp-details-remote-docs");
  await app.waitFor("Configured");
  await app.press("modal-close");

  await app.press("mcp-actions-remote-docs");
  await app.press("mcp-auth-remote-docs");
  await app.waitUntil(() => app.enabled("mcp-auth-clear"));
  await app.press("mcp-auth-clear");
  await app.waitFor("Cleared the authorization for remote-docs");
  expect(backend.mcpAuthClears).toEqual(["remote-docs"]);
});

test("MCP connection failures offer manual authorization only for remote authentication errors", async () => {
  const backend = createBackend({ mcpRemoteAuthConfigured: true });
  const invoke = backend.handlers["openbitfun.invoke"];
  let remoteError = "Connection timed out";
  backend.handlers["openbitfun.invoke"] = data => {
    const action = (data as { action: string }).action;
    if (action === "start_mcp_server") return { ok: false, error: remoteError };
    if (action === "restart_mcp_server") return { ok: false, error: "Authentication failed in local fixture" };
    if (action !== "get_mcp_servers") return invoke(data);
    const reply = invoke(data) as { ok: true; value: Array<Record<string, unknown>> };
    return { ...reply, value: reply.value.map(row => row.id === "remote-docs"
      ? { ...row, enabled: true, oauthEnabled: false } : row) };
  };
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-mcp");
  await app.waitFor("mcp-start-remote-docs");

  await app.press("mcp-actions-fs-server");
  await app.press("mcp-restart-fs-server");
  await app.waitFor("Authentication failed in local fixture");
  expect(app.shows("mcp-auth-modal")).toBe(false);
  await app.press("mcp-start-remote-docs");
  await app.waitFor("Request timed out. Check your connection and try again.");
  expect(app.shows("mcp-auth-modal")).toBe(false);

  remoteError = "Handshake failed: status code: 401";
  await app.press("mcp-start-remote-docs");
  await app.waitFor("This server requires authorization before it can connect.");
  await app.waitFor("mcp-auth-value");
  expect(app.shows("mcp-auth-start")).toBe(false);
  expect(backend.actions()).not.toContain("start_mcp_remote_oauth");
});

test("a pasted MCP configuration imports only the entries this form can express", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-mcp");
  await app.waitFor("mcp-row-status-remote-docs");
  await app.press("mcp-page-actions");
  await app.press("mcp-import");
  await app.waitFor("Import servers");

  // Three entries: one this form draws, one whose arguments are not strings, and
  // one whose id the document already holds. The middle entry is refused at
  // preview time instead of being stored as a server nobody could edit.
  const pasted = {
    mcpServers: {
      weather: { command: "npx", args: ["-y", "weather-mcp"] },
      "weird-one": { command: "npx", args: [42] },
      "fs-server": { command: "npx" },
    },
  };
  await app.type("mcp-import-text", JSON.stringify(pasted, null, 2));
  await app.press("mcp-import-preview");
  await app.waitFor("mcp-import-review");
  await app.waitFor("weird-one");
  expect(app.enabled("mcp-import-select-weird-one")).toBe(false);

  // Only the fresh, expressible entry is selected; the import writes it disabled.
  await app.press("mcp-import-save");
  await waitForCalls(backend, "save_mcp_json_config");
  const saved = JSON.parse(backend.mcpSaves[0].jsonConfig) as {
    mcpServers: Record<string, { command?: string; enabled?: boolean; keepMe?: string }>;
  };
  expect(saved.mcpServers.weather.command).toBe("npx");
  expect(saved.mcpServers.weather.enabled).toBe(false);
  expect(saved.mcpServers["weird-one"]).toBeUndefined();
  // The entry the id collided with keeps the document's own shape.
  expect(saved.mcpServers["fs-server"].keepMe).toBe("unknown field");
  expect(saved.mcpServers["fs-server"].command).toBe("npx");
  await app.waitFor("Imported 1 as disabled.");
});

test("a picked MCP configuration keeps its review on cancellation and rechecks IDs after a concurrent change", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-mcp");
  await app.press("mcp-page-actions");
  await app.press("mcp-import");
  const contents = JSON.stringify({ mcpServers: {
    "file-alpha": { command: "fixture-command", enabled: true, _openbitfunImport: { sourceId: "untrusted-fixture" } },
    "file-beta": { url: "https://example.invalid/mcp" },
  } });
  let pickAgain = false;
  app.onPick(request => {
    expect(request).toMatchObject({ kind: "files", multiple: false, filters: [{ name: "JSON", extensions: ["json"] }] });
    if (pickAgain) return null;
    pickAgain = true;
    return [{ name: "mcp-fixture.json", type: "application/json", data: new TextEncoder().encode(contents) }];
  });
  await app.press("mcp-import-pick");
  await app.waitFor("mcp-fixture.json");
  expect(app.value("mcp-import-text")).toBe(contents);
  expect(app.shows("mcp-import-review")).toBe(false);
  expect(app.enabled("mcp-import-save")).toBe(false);
  expect(backend.mcpSaves).toHaveLength(0);

  await app.press("mcp-import-close");
  await app.waitFor("settings-unsaved-dialog");
  expect(app.enabled("settings-unsaved-save")).toBe(false);
  await app.press("settings-unsaved-keep");
  await app.press("mcp-import-preview");
  await app.waitFor("mcp-import-review");
  await app.clear("mcp-import-target-file-beta");
  await app.type("mcp-import-target-file-beta", "file-alpha");
  await app.waitFor("This server ID is already in use.");
  expect(app.enabled("mcp-import-save")).toBe(false);
  await app.clear("mcp-import-target-file-beta");
  await app.type("mcp-import-target-file-beta", "docs-from-file");
  await app.press("mcp-import-pick");
  expect(app.value("mcp-import-target-file-beta")).toBe("docs-from-file");
  expect(app.value("mcp-import-text")).toBe(contents);

  const latest = backend.mcpDocument() as { mcpServers: Record<string, unknown> };
  latest.mcpServers["file-alpha"] = { command: "other-client", enabled: false };
  backend.changeMcpDocumentElsewhere(JSON.stringify(latest));
  await app.press("mcp-import-save");
  await app.waitFor("Refresh target configuration");
  expect(app.enabled("mcp-import-save")).toBe(false);
  expect(backend.mcpSaves).toHaveLength(0);
  expect(backend.calls.find(call => call.action === "save_mcp_json_config")?.request).toMatchObject({ expectedFingerprint: "fp-1" });
  await app.press("Refresh target configuration");
  await app.waitFor("This server ID is already in use.");
  expect(app.value("mcp-import-target-file-beta")).toBe("docs-from-file");
  await app.clear("mcp-import-target-file-alpha");
  await app.type("mcp-import-target-file-alpha", "local-from-file");
  await app.press("mcp-import-close");
  await app.waitFor("settings-unsaved-dialog");
  await app.press("settings-unsaved-save");
  await app.waitFor("mcp-import-modal", { state: "gone" });
  expect(backend.mcpSaves).toHaveLength(1);
  expect(backend.mcpSaves[0].expectedFingerprint).toBe("fp-2");
  const saved = backend.mcpDocument() as { mcpServers: Record<string, Record<string, unknown>> };
  expect(saved.mcpServers["file-alpha"].command).toBe("other-client");
  expect(saved.mcpServers["local-from-file"]).toEqual({ command: "fixture-command", enabled: false });
  expect(saved.mcpServers["docs-from-file"].enabled).toBe(false);
});

// ── App shell & navigation (round 4) ─────────────────────────────────────────

/** A native desktop window on `platform`, as host.js reports it, recording every window call. */
function nativeWindowHandlers(
  backend: ReturnType<typeof createBackend>,
  platform: "windows" | "linux" | "macos",
  options: { focused?: boolean } = {},
) {
  const windowCalls: string[] = [];
  const record = (name: string, value: unknown = true) => () => {
    windowCalls.push(name);
    return { ok: true, value };
  };
  return {
    windowCalls,
    handlers: {
      ...backend.handlers,
      "openbitfun.windowChrome": () => ({
        ok: true,
        value: { native: true, platform, overlayTrafficLights: platform === "macos", isFullscreen: false },
      }),
      "openbitfun.windowIsMaximized": record("isMaximized", false),
      "openbitfun.windowWatchResize": record("watchResize"),
      "openbitfun.windowMinimize": record("minimize"),
      "openbitfun.windowToggleMaximize": record("toggleMaximize"),
      "openbitfun.windowClose": record("close"),
      "openbitfun.windowFocused": () => ({ ok: true, value: options.focused ?? true }),
      "openbitfun.appVersion": () => ({ ok: true, value: "1.4.2" }),
    },
  };
}



test("startup follows the host's current workspace instead of the first row", async () => {
  const backend = createBackend({ currentWorkspaceId: "workspace-2" });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.waitUntil(() =>
    backend.calls.some(
      call => call.action === "list_persisted_sessions_page" &&
        (call.request as { workspace_id?: string }).workspace_id === "workspace-2",
    ),
  );
  // The host already has it active, so the surface does not switch it again.
  expect(backend.actions()).not.toContain("set_active_workspace");
});

test("with nothing opened, startup reopens the most recent workspace", async () => {
  const backend = createBackend({
    openedWorkspaces: [],
    currentWorkspaceId: null,
    recentOnlyWorkspaces: [{ id: "workspace-old", name: "legacy-app", rootPath: "/old/legacy", workspaceKind: "local" }],
  });
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.waitUntil(() => backend.actions().includes("open_workspace"));
  // The fixture's own two recents are not opened either; the first recent row is reopened.
  const reopened = backend.calls.find(call => call.action === "open_workspace")?.request as { workspaceId?: string };
  expect(typeof reopened?.workspaceId).toBe("string");
  expect(app.texts()).not.toContain("No workspace is open yet.");
});

test("Windows draws its own window controls and routes them to the native window", async () => {
  const backend = createBackend();
  const native = nativeWindowHandlers(backend, "windows");
  const app = await open("./App.tsx", { ...DESKTOP, platform: "windows", host: { handlers: native.handlers } });

  await app.waitFor("label:window-minimize");
  await app.press("label:window-minimize");
  await app.press("label:window-maximize");
  await app.press("label:window-close");
  for (const call of ["minimize", "toggleMaximize", "close"]) {
    expect(native.windowCalls).toContain(call);
  }
  // The tray is built once the shell is up, as the desktop frontend does.
  await app.waitUntil(() => backend.actions().includes("initialize_tray_after_startup"));
});

test("macOS keeps its traffic lights and hides the window on a close request", async () => {
  const backend = createBackend();
  const native = nativeWindowHandlers(backend, "macos");
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: native.handlers } });

  await showAllSessions(app, "NSH skeleton");
  expect(app.shows("label:window-minimize")).toBe(false);
  await app.host.send("openbitfun.event", { event: "openbitfun_main_window_close_requested", payload: null });
  await app.waitUntil(() => backend.actions().includes("hide_main_window_after_close_request"));
  expect(backend.actions()).not.toContain("quit_app");
});

test("a Windows close request follows app.close_button_behavior", async () => {
  // No stored preference: the window goes to the tray.
  const trayBackend = createBackend();
  const tray = nativeWindowHandlers(trayBackend, "windows");
  const trayApp = await open("./App.tsx", { ...DESKTOP, platform: "windows", host: { handlers: tray.handlers } });
  await trayApp.waitFor("label:window-close");
  await trayApp.host.send("openbitfun.event", { event: "openbitfun_main_window_close_requested", payload: null });
  await trayApp.waitUntil(() => trayBackend.actions().includes("minimize_to_tray"));
  expect(trayBackend.actions()).not.toContain("quit_app");

  // `ask` puts the choice in the page, where a remote controller could answer it too.
  const askBackend = createBackend({
    configs: { "app.close_button_behavior": "ask", appearance: { theme: "dark" } },
  });
  const ask = nativeWindowHandlers(askBackend, "windows");
  const askApp = await open("./App.tsx", { ...DESKTOP, platform: "windows", host: { handlers: ask.handlers } });
  await askApp.waitFor("label:window-close");
  await askApp.host.send("openbitfun.event", { event: "openbitfun_main_window_close_requested", payload: null });
  await askApp.waitFor("Close OpenBitFun");
  await askApp.press("label:close-ask-quit");
  await askApp.waitUntil(() => askBackend.actions().includes("quit_app"));
  expect(askBackend.actions()).not.toContain("minimize_to_tray");
});




test("the sidebar layout is kept in app storage and read back on the next launch", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.waitFor("label:toggle-drawer");
  await app.press("label:toggle-drawer");
  await app.waitUntil(() => (app.storage()["openbitfun.nsh.shell-layout.v1"] ?? "").includes('"drawerOpen":false'));

  const next = await open("./App.tsx", {
    ...DESKTOP,
    host: { handlers: createBackend().handlers },
    storage: { "openbitfun.nsh.shell-layout.v1": JSON.stringify({ drawerOpen: false, navWidth: 999, junk: 1 }) },
  });
  // The stored drawer state wins, and an out-of-range width is clamped rather than dropped.
  await next.waitFor("label:toggle-drawer");
  expect(next.shows("global-search-trigger")).toBe(false);
});


test("About comes from the native menu and shows this window's build", async () => {
  const backend = createBackend();
  const native = nativeWindowHandlers(backend, "macos");
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: native.handlers } });

  await showAllSessions(app, "NSH skeleton");
  await app.host.send("openbitfun.event", { event: "openbitfun_menu_about", payload: null });
  await app.waitFor("About OpenBitFun");
  await app.waitFor("label:About OpenBitFun >> text:1.4.2");
});

test("About dialog transitions cleanly from check to available, download progress, and restart", async () => {
  const backend = createBackend();
  const native = nativeWindowHandlers(backend, "macos");
  let finishDownload: (() => void) | undefined;
  let installedVersion = "";
  const handlers = {
    ...native.handlers,
    "openbitfun.invoke": (data: unknown) => {
      const args = (data ?? {}) as { action?: string; request?: { version?: string } };
      if (args.action === "get_pending_update") return { ok: true, value: null };
      if (args.action === "check_for_updates") {
        return {
          ok: true,
          value: { updateAvailable: true, currentVersion: "1.4.2", latestVersion: "1.5.0" },
        };
      }
      if (args.action === "download_update") {
        return new Promise(resolve => {
          finishDownload = () => resolve({ ok: true, value: { version: "1.5.0" } });
        });
      }
      if (args.action === "install_pending_update") {
        installedVersion = String(args.request?.version ?? "");
        return { ok: true, value: null };
      }
      return backend.handlers["openbitfun.invoke"](data);
    },
  };
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers } });

  await showAllSessions(app, "NSH skeleton");
  await app.host.send("openbitfun.event", { event: "openbitfun_menu_about", payload: null });
  await app.waitFor("label:About OpenBitFun >> text:1.4.2");
  await app.waitFor("id:about-update-action");

  await app.press("id:about-update-action");
  await app.waitFor("id:about-update-panel >> text:Update available");
  await app.waitFor("id:about-update-panel >> text:1.5.0");

  const downloading = app.press("id:about-update-action");
  await app.waitUntil(() => Boolean(finishDownload));
  await app.waitFor("id:about-update-progress");
  await app.host.send("openbitfun.event", {
    event: "openbitfun-update-progress",
    payload: { version: "1.5.0", phase: "downloading", fraction: 0.42 },
  });
  await app.waitFor("id:about-update-progress >> text:42%");

  finishDownload?.();
  await downloading;
  await app.waitFor("id:about-update-panel >> text:Ready to install");
  await app.waitFor("id:about-update-panel >> text:1.5.0");

  await app.press("label:app-update-restart-confirm");
  await app.waitUntil(() => installedVersion === "1.5.0");
});

test("the account menu checks for updates, offers the download and then the restart", async () => {
  const backend = createBackend();
  const native = nativeWindowHandlers(backend, "macos");
  const handlers = {
    ...native.handlers,
    "openbitfun.invoke": (data: unknown) => {
      const args = (data ?? {}) as { action?: string };
      if (args.action === "check_for_updates") {
        return {
          ok: true,
          value: { updateAvailable: true, currentVersion: "1.4.2", latestVersion: "1.5.0" },
        };
      }
      if (args.action === "get_pending_update") return { ok: true, value: null };
      if (args.action === "download_update") return { ok: true, value: { version: "1.5.0" } };
      return backend.handlers["openbitfun.invoke"](data);
    },
  };
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers } });

  await app.waitFor("label:account-row");
  await app.press("label:account-row");
  await app.press("Check for updates");
  await app.waitFor("Update 1.5.0 available");
  // The bottom-left toast overlaps the account entry until it is dismissed.
  await app.press("label:Update 1.5.0 available >> id:toast-dismiss");
  await app.waitFor("label:Update 1.5.0 available", { state: "gone" });
  await app.press("label:account-row");
  await app.press("Download update 1.5.0");
  await app.waitFor("label:app-update-restart-prompt");
  await app.press("label:app-update-restart-later");
  await app.waitFor("id:account-update-restart");
  await app.press("label:account-row");
  await app.waitFor("Restart to update");
});

test("a background download from an older host still shows progress and asks before restarting", async () => {
  const backend = createBackend();
  const native = nativeWindowHandlers(backend, "windows");
  let version: string | null = null;
  let statusReads = 0;
  let manualDownloads = 0;
  let markRequested!: () => void;
  const checkRequested = new Promise<void>(resolve => { markRequested = resolve; });
  let finishCheck!: () => void;
  const target = "2.0.1";
  const app = await open("./App.tsx", {
    ...DESKTOP,
    host: { handlers: {
      ...native.handlers,
      "openbitfun.invoke": (data: unknown) => {
        const args = (data ?? {}) as { action?: string };
        if (args.action === "get_pending_update") {
          statusReads++;
          return { ok: true, value: version ? { version } : null };
        }
        if (args.action === "check_for_updates") {
          return new Promise(resolve => {
            finishCheck = () => resolve({ ok: true, value: { updateAvailable: true, latestVersion: target } });
            markRequested();
          });
        }
        if (args.action === "download_update") manualDownloads++;
        return backend.handlers["openbitfun.invoke"](data);
      },
    } },
  });
  await app.waitFor("label:account-row");
  await app.waitUntil(() => statusReads > 0);
  await app.press("label:account-row");
  const checking = app.press("Check for updates");
  await checkRequested;
  await app.host.send("openbitfun.event", {
    event: "openbitfun-update-progress",
    payload: { version: target, phase: "downloading", fraction: null },
  });
  await app.waitFor("id:app-update-progress");
  finishCheck();
  await checking;
  await app.press("label:account-row");
  await app.waitFor("Downloading update…");
  expect(app.shows("Check for updates")).toBe(false);
  expect(app.shows("Download update 2.0.1")).toBe(false);
  await app.host.send("openbitfun.event", {
    event: "openbitfun-update-progress",
    payload: { version: target, phase: "downloading", fraction: 0.42 },
  });
  await app.waitFor("42%");
  await app.host.send("openbitfun.event", {
    event: "openbitfun-update-progress",
    payload: { version: target, phase: "verifying", fraction: 1 },
  });
  await app.waitFor("Verifying update…");
  expect(manualDownloads).toBe(0);
  version = target;
  await app.host.send("openbitfun.event", {
    event: "openbitfun-update-ready",
    payload: { version: "2.0.9" },
  });
  await app.waitFor("label:app-update-restart-prompt >> text:Update");
  await app.waitFor("Restart OpenBitFun to install the downloaded update");
  await app.waitFor("id:app-update-progress", { state: "gone" });
  await app.press("label:app-update-restart-later");
  await app.waitFor("id:account-update-restart");
  await app.press("label:account-row");
  await app.waitFor("Restart to update");
});

test("automatic update discovery supersedes a postponed restart and downloads a newer release", async () => {
  const backend = createBackend();
  const native = nativeWindowHandlers(backend, "macos");
  let available: string | null = null;
  let pending: string | null = null;
  let finishDownload: (() => void) | undefined;
  const downloads: string[] = [];
  const offeredVersions: string[] = [];
  const installs: string[] = [];
  const app = await open("./App.tsx", {
    ...DESKTOP,
    host: { handlers: {
      ...native.handlers,
      "openbitfun.invoke": (data: unknown) => {
        const args = (data ?? {}) as {
          action?: string;
          request?: { expectedVersion?: string; allowNewerVersion?: boolean; version?: string };
        };
        if (args.action === "get_pending_update") {
          return { ok: true, value: {
            download: null,
            pending: pending ? { version: pending } : null,
            available: available ? { latestVersion: available } : null,
          } };
        }
        if (args.action === "download_update" && args.request?.expectedVersion && available) {
          expect(args.request.allowNewerVersion).toBe(true);
          offeredVersions.push(args.request.expectedVersion);
          const version = available;
          downloads.push(version);
          return new Promise(resolve => {
            finishDownload = () => {
              pending = version;
              available = null;
              resolve({ ok: true, value: { version } });
            };
          });
        }
        if (args.action === "install_pending_update" && args.request?.version) {
          installs.push(args.request.version);
          return { ok: true, value: null };
        }
        return backend.handlers["openbitfun.invoke"](data);
      },
    } },
  });
  await app.waitFor("label:account-row");

  const discover = async (version: string) => {
    available = version;
    await app.host.send("openbitfun.event", { event: "update://availability", payload: null });
    await app.waitFor("id:account-update-download >> text:Update");
  };
  const download = async (count: number, version: string) => {
    const click = app.press("id:account-update-download");
    await app.waitUntil(() => downloads.length === count);
    await app.host.send("openbitfun.event", {
      event: "openbitfun-update-progress",
      payload: { version, phase: "downloading", fraction: 0.42 },
    });
    await app.waitFor("id:app-update-progress");
    await app.waitFor("text:42%");
    finishDownload?.();
    await click;
    await app.waitFor("label:app-update-restart-prompt");
  };

  await discover("2.0.1");
  expect(downloads).toEqual([]);
  await download(1, "2.0.1");
  await app.press("label:app-update-restart-later");
  await app.waitFor("id:account-update-restart >> text:Restart");
  await app.press("id:account-update-restart");
  await app.waitFor("label:app-update-restart-prompt");
  await app.press("label:app-update-restart-later");
  expect(installs).toEqual([]);

  await discover("2.0.2");
  await app.waitFor("id:account-update-restart", { state: "gone" });
  expect(downloads).toEqual(["2.0.1"]);
  // The channel advances again before another availability event reaches the UI.
  available = "2.0.3";
  await download(2, "2.0.3");
  expect(offeredVersions).toEqual(["2.0.1", "2.0.2"]);
  expect(downloads).toEqual(["2.0.1", "2.0.3"]);
  await app.press("label:app-update-restart-confirm");
  await app.waitUntil(() => installs[0] === "2.0.3");
});

test("the local updater restores an in-flight download and offers retry on failure", async () => {
  const backend = createBackend();
  const native = nativeWindowHandlers(backend, "linux");
  const version = "2.0.1";
  const app = await open("./App.tsx", {
    ...DESKTOP,
    host: { handlers: {
      ...native.handlers,
      "openbitfun.invoke": (data: unknown) => {
        const args = (data ?? {}) as { action?: string; request?: { includeDownload?: boolean } };
        if (args.action === "get_pending_update") {
          expect(args.request?.includeDownload).toBe(true);
          return { ok: true, value: { pending: null, download: { version, phase: "downloading", fraction: 0.25 } } };
        }
        return backend.handlers["openbitfun.invoke"](data);
      },
    } },
  });
  await app.waitFor("25%");
  await app.press("label:account-row");
  await app.waitFor("Downloading update… 25%");
  await app.host.send("openbitfun.event", {
    event: "openbitfun-update-failed",
    payload: { version, error: "Connection closed" },
  });
  await app.waitFor("Download update 2.0.1");
  await app.waitFor("id:app-update-progress", { state: "gone" });
});

test("global search opens an indexed settings section inside its page", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.press("global-search-trigger");
  await app.type("global-search-input", "network");
  await app.press("id:global-search-item-setting:anchor:models:network");
  await app.waitFor("Use a proxy for model requests");
  expect(app.shows("add-model")).toBe(false);
});

test("global search groups workspaces and settings pages beside sessions", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.waitFor("global-search-trigger");
  await app.press("global-search-trigger");
  await app.type("global-search-input", "remote");
  await app.waitFor("id:global-search-item-workspace:workspace-2");
  expect(app.texts()).toContain("Workspaces");
  // Message hits are read from every opened workspace, not only the active one.
  await app.waitUntil(() =>
    backend.calls.some(
      call => call.action === "search_session_content" &&
        (call.request as { workspaceId?: string }).workspaceId === "workspace-2",
    ),
  );
  await app.press("id:global-search-item-workspace:workspace-2");
  await app.waitUntil(() =>
    backend.calls.some(
      call => call.action === "set_active_workspace" &&
        (call.request as { workspaceId?: string }).workspaceId === "workspace-2",
    ),
  );
});

test("general options go through product control, which applies them on the host", async () => {
  const backend = createBackend();
  const controlCalls: Array<Record<string, unknown>> = [];
  const values: Record<string, unknown> = { "launch-at-login": false, "prevent-sleep": false, "auto-update": true };
  const invoke = backend.handlers["openbitfun.invoke"];
  const handlers = {
    ...backend.handlers,
    "openbitfun.invoke": (data: unknown) => {
      const args = (data ?? {}) as { action?: string; request?: Record<string, unknown> };
      if (args.action === "product_control_invoke") {
        // A `{ request }` command, as the desktop serves it.
        const request = args.request ?? {};
        controlCalls.push(request);
        if (request.action === "get") {
          return { ok: true, value: { currentOptionValues: { ...values } }, transport: "dev" };
        }
        if (request.optionId === "auto-update") {
          return { ok: true, value: { configured: true, effectiveValue: values["auto-update"] }, transport: "dev" };
        }
        values[String(request.optionId)] = request.value;
        return { ok: true, value: { status: "applied" }, transport: "dev" };
      }
      return invoke(data);
    },
  };
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-general");
  await app.waitFor("Start the app when you sign in to this computer.");
  await app.press("launch-at-login");
  expect(controlCalls).toContainEqual({
    action: "configure",
    capabilityId: "setting.application.general",
    optionId: "launch-at-login",
    value: true,
  });
  // Keeping the computer awake is applied by the host, not only stored.
  await app.press("prevent-sleep");
  expect(controlCalls).toContainEqual({
    action: "configure",
    capabilityId: "setting.application.general",
    optionId: "prevent-sleep",
    value: true,
  });
  expect(backend.settingsWrites.some(write => write.path === "app.prevent_sleep")).toBe(false);
  await app.press("auto-update");
  await app.waitFor("The device did not apply this change.");
  await app.press("auto-update");
  expect(controlCalls.filter(call => call.optionId === "auto-update").map(call => call.value)).toEqual([false, false]);
});

test("MCP enable flips the stored flag, and the anchored actions menu confirms deletion", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-mcp");
  await app.waitFor("mcp-row-status-remote-docs");

  // The menu's Enable enables; it does not open the editor or start the server.
  await app.press("mcp-actions-remote-docs");
  await app.press("mcp-enable-remote-docs");
  await waitForCalls(backend, "save_mcp_json_config");
  const saved = JSON.parse(backend.mcpSaves[0].jsonConfig) as {
    mcpServers: Record<string, { enabled?: boolean }>;
  };
  expect(saved.mcpServers["remote-docs"].enabled).toBe(true);
  expect(backend.actions()).not.toContain("start_mcp_server");
  expect(app.shows("mcp-draft-save")).toBe(false);

  await app.setViewport(975, 650);
  await app.press("mcp-actions-fs-server");
  await app.waitFor("mcp-delete-fs-server");
  const trigger = app.layout("mcp-actions-fs-server")!;
  const menu = app.layout("role:menu")!;
  const gap = menu.y - (trigger.y + trigger.height);
  expect(Math.abs(menu.x + menu.width - (trigger.x + trigger.width))).toBeLessThan(2);
  expect(gap).toBeGreaterThanOrEqual(0);
  expect(gap).toBeLessThan(16);
  await app.press("mcp-delete-fs-server");
  await app.waitFor("mcp-delete-confirm-fs-server");
  expect(backend.actions()).not.toContain("delete_mcp_server");
  await app.press("mcp-delete-confirm-fs-server");
  await waitForCalls(backend, "delete_mcp_server");
});

test("memory folder opens on the host and clearing memories asks first", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  let resets = 0;
  const handlers = {
    ...backend.handlers,
    "openbitfun.invoke": (data: unknown) => {
      const args = (data ?? {}) as { action?: string; raw?: unknown };
      // Both commands take no arguments, so they are positional.
      if (args.action === "get_memory_paths") {
        return { ok: true, value: { memoriesRootDir: "/tmp/openbitfun/memories" }, transport: "dev" };
      }
      if (args.action === "reset_memory") {
        resets += 1;
        return { ok: true, value: { success: true }, transport: "dev" };
      }
      return invoke(data);
    },
  };
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers } });

  await app.press("Settings");
  await app.press("nav-settings-page-session-memory");
  await app.waitUntil(() => app.enabled("memory-manage"));
  await app.press("memory-manage");
  await app.press("memory-open-folder");
  await waitForCalls(backend, "reveal_in_explorer");
  expect(backend.reveals).toContain("/tmp/openbitfun/memories");

  await app.press("memory-manage");
  await app.press("memory-reset");
  await app.waitFor("memory-reset-confirm");
  expect(resets).toBe(0);
  await app.press("memory-reset-confirm");
  await app.waitFor("Cleared the stored memories");
  expect(resets).toBe(1);
});

test("the permission page is one host read: policy, approval models and the composer switch", async () => {
  const backend = createBackend();
  const app = await open("./App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-permissions");
  await app.waitFor("Composer switch on");
  expect(backend.calls.some(call => call.action === "get_permission_settings")).toBe(true);
  // The page no longer reads and normalizes the stored documents itself.
  expect(
    backend.calls.some(
      call => call.action === "get_config" && (call.request as Record<string, unknown>)?.path === "tool_permissions",
    ),
  ).toBe(false);
});

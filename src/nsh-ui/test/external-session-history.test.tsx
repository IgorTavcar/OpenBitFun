import { expect, open, test } from "nsh/test";
import { composerValue, createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow, openSession, showDevices } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };
const sourceRow = {
  sessionId: "codex-source", sessionName: "Imported debugging session", workspaceId: "workspace-1",
  lastUpdated: 1763100000000, messageCount: 2, agentType: "Standard",
  customMetadata: { importedFrom: "codex", externalHistoryMode: "follow" },
};
const branchRow = {
  sessionId: "native-branch", sessionName: "Debugging branch", workspaceId: "workspace-1",
  lastUpdated: 1763100001000, messageCount: 2, agentType: "Standard",
};

function fixture(options?: { failSend?: boolean; withBranch?: boolean; removed?: boolean; dropFirstReply?: boolean }) {
  const backend = createBackend({ sessions: options?.withBranch ? [branchRow] : [sourceRow] });
  const requests: Array<{ action: string; request: Record<string, unknown> }> = [];
  let forked = Boolean(options?.withBranch);
  let removed = Boolean(options?.removed);
  let replyLost = false;
  const base = backend.handlers["openbitfun.invoke"];
  const ok = (value: unknown) => ({ ok: true, value, transport: "dev" });
  backend.handlers["openbitfun.invoke"] = (payload: unknown) => {
    const args = payload as { action: string; request?: Record<string, unknown> };
    const request = args.request ?? {};
    const action = args.action;
    requests.push({ action, request });
    if (action === "list_persisted_sessions_page" && request.workspace_id === "workspace-1") {
      const source = (request.query as { source?: string } | undefined)?.source;
      const sessions = [
        ...(!removed && (!source || source === "codex") ? [sourceRow] : []),
        ...(forked && (!source || source === "openbitfun") ? [branchRow] : []),
      ];
      return ok({
        sessions, totalTopLevelCount: sessions.length, loadedTopLevelCount: sessions.length, hasMore: false,
        discoverySources: ["codex"], discoveryRefreshed: request.refresh_external_discovery === true,
        catalogQuery: request.query,
      });
    }
    if (action === "get_session_transcript_view") {
      const isSource = request.session_id === sourceRow.sessionId;
      if (!isSource && request.session_id !== branchRow.sessionId) return base(payload);
      return ok({
        sessionId: request.session_id, mode: "full", hasEarlier: false,
        externalHistory: isSource
          ? { kind: "source", ecosystemId: "codex", viewedTurnId: "codex-source-v1-turn-0", incomplete: false }
          : { kind: "branch", ecosystemId: "codex", sourceSessionId: sourceRow.sessionId },
        turns: [{
          turnId: "codex-source-v1-turn-0", turnIndex: 0, kind: "user_dialog", status: "done", settled: true,
          user: { id: "prior-user", text: "Find the bug", timestampMs: 1763100000000 }, items: [],
        }],
      });
    }
    if (action === "submit_user_message" && request.sessionId === sourceRow.sessionId) {
      forked = true;
      if (options?.dropFirstReply && !replyLost) {
        replyLost = true;
        return { ok: false, error: "Connection lost", transport: "dev" };
      }
      return options?.failSend
        ? ok({ outcome: "failed", turnId: "", forkedSessionId: branchRow.sessionId, error: "Model unavailable" })
        : ok({ outcome: "started", turnId: request.turnId, forkedSessionId: branchRow.sessionId });
    }
    if (action === "load_persisted_session_metadata") return ok(removed ? null : sourceRow);
    if (action === "list_removed_external_sessions") return ok(removed ? [{ sessionId: sourceRow.sessionId, workspaceId: "workspace-1" }] : []);
    if (action === "restore_removed_external_session") {
      removed = false;
      return ok(null);
    }
    return base(payload);
  };
  return { backend, requests };
}

test("a followed history refreshes on open and submits once against the viewed turn", async () => {
  const { backend, requests } = fixture();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, sourceRow.sessionName);
  await app.waitFor("Codex history · Sending creates a new branch");
  expect(requests.some(call => call.action === "get_session_transcript_view" &&
    call.request.session_id === sourceRow.sessionId && call.request.refresh_external_history === true)).toBe(true);
  await app.press("id:message-actions-codex-source-v1-turn-0");
  expect(app.accessibility("Edit Message")?.disabled).toBe(true);
  expect(app.accessibility("Rollback to before this turn")?.disabled).toBe(true);
  await app.press("id:message-actions-codex-source-v1-turn-0");
  await app.type("composer", "Continue debugging");
  await app.paste("composer", { uris: ["file:///tmp/continuation.png", "file:///tmp/continuation.txt"] });
  await app.waitFor("attachment-preview-attachment-drop-1");
  await app.waitFor("file-attachment-continuation.txt");
  await app.press("label:Send");
  await app.waitFor("Branched from Codex");
  const writes = requests.filter(call => call.action === "submit_user_message");
  expect(writes.length).toBe(1);
  expect(requests.some(call => call.action === "fork_session")).toBe(false);
  expect(writes[0]?.request).toMatchObject({
    sessionId: sourceRow.sessionId, workspaceId: "workspace-1",
    continueFromTurnId: "codex-source-v1-turn-0", attachments: [{ image_name: "continuation.png" }],
  });
  expect(String(writes[0]?.request.text)).toContain("Continue debugging");
  expect(String(writes[0]?.request.text)).toContain("continuation.txt");
  await app.press("external-history-open-source");
  await app.waitFor("external-history-fork");
  expect(composerValue(app)).toBe("");
  expect(app.shows("file-attachment-continuation.txt")).toBe(false);
  expect(app.shows("attachment-preview-attachment-drop-1")).toBe(false);
});

test("a branch retains the draft if its first message fails", async () => {
  const { backend } = fixture({ failSend: true });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, sourceRow.sessionName);
  await app.waitFor("Codex history · Sending creates a new branch");
  await app.type("composer", "Keep this draft");
  await app.paste("composer", { uris: ["file:///tmp/keep-this-draft.txt"] });
  await app.waitFor("file-attachment-keep-this-draft.txt");
  await app.press("label:Send");
  await app.waitFor("Branched from Codex");
  await app.waitUntil(() => (composerValue(app) ?? "").includes("Keep this draft"));
  await app.waitFor("file-attachment-keep-this-draft.txt");
  await app.waitFor("Model unavailable");
});

test("a removed source can be restored from its branch and opened again", async () => {
  const { backend, requests } = fixture({ withBranch: true, removed: true });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, branchRow.sessionName);
  await app.waitFor("Branched from Codex");
  await app.press("external-history-open-source");
  await app.waitFor("The source was removed from the workspace.");
  await app.press("external-history-open-source");
  await app.waitFor("Codex history · Sending creates a new branch");
  expect(requests.find(call => call.action === "restore_removed_external_session")?.request).toEqual({
    ecosystemId: "codex", sessionId: sourceRow.sessionId, targetWorkspaceId: "workspace-1",
  });
});

test("workspace reveal requests one refresh and the source filter uses a host query", async () => {
  const { backend, requests } = fixture({ withBranch: true });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await showDevices(app);
  const toggle = "sidebar-workspace-toggle-workspace-1";
  await app.waitFor("sidebar-source-filter-workspace-1");
  await app.press(toggle);
  await app.press(toggle);
  await app.waitUntil(() => requests.filter(call => call.action === "list_persisted_sessions_page" &&
    call.request.refresh_external_discovery === true).length === 1);
  await app.press("sidebar-source-filter-workspace-1");
  await app.press("sidebar-source-option-workspace-1-codex");
  await app.waitUntil(() => requests.some(call => call.action === "list_persisted_sessions_page" &&
    (call.request.query as { source?: string } | undefined)?.source === "codex"));
  await app.waitUntil(() => app.shows("sidebar-workspace-workspace-1 >> sidebar-session-codex-source") &&
    !app.shows("sidebar-workspace-workspace-1 >> sidebar-session-native-branch"));
});

test("a recovered draft retries the continuation with the same submission ID", async () => {
  const { backend, requests } = fixture({ dropFirstReply: true });
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, sourceRow.sessionName);
  await app.waitFor("external-history-fork");
  await app.type("composer", "Retry this message");
  await app.press("label:Send");
  await app.waitFor("Connection lost");
  await app.waitUntil(() => (composerValue(app) ?? "").includes("Retry this message"));
  await app.press("label:Send");
  await app.waitFor("Branched from Codex");
  const writes = requests.filter(call => call.action === "submit_user_message");
  expect(writes.length).toBe(2);
  expect(writes[0]?.request.turnId).toBe(writes[1]?.request.turnId);
});

test("a lost continuation reply can be retried after its source moves to the other pane", async () => {
  const { backend, requests } = fixture({ withBranch: true, dropFirstReply: true });
  const invoke = backend.handlers["openbitfun.invoke"];
  let releaseFirstReply: (() => void) | undefined;
  let markFirstSent!: () => void;
  const firstSent = new Promise<void>(resolve => { markFirstSent = resolve; });
  backend.handlers["openbitfun.invoke"] = payload => {
    const reply = invoke(payload);
    if ((payload as { action?: string }).action !== "submit_user_message" || releaseFirstReply) return reply;
    return new Promise(resolve => {
      releaseFirstReply = () => resolve(reply);
      markFirstSent();
    });
  };
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, sourceRow.sessionName);
  await app.waitFor("external-history-fork");
  await app.type("composer", "Retry after switching panes");
  await app.press("id:session-split-toggle");
  await openSession(app, branchRow.sessionName);
  await app.waitFor("secondary-session-pane >> external-history-open-source");

  const firstSend = app.press("label:Send");
  await Promise.race([firstSent, firstSend]);
  expect(releaseFirstReply).not.toBeUndefined();
  await app.hover("id:split-divider-proximity-left");
  await app.press("split-divider-swap");
  await app.waitFor("secondary-session-pane >> external-history-fork");
  releaseFirstReply!();
  await firstSend;
  await app.waitUntil(() => composerValue(app, "secondary-composer") === "Retry after switching panes");
  await app.press("secondary-send-turn");
  const writes = requests.filter(call => call.action === "submit_user_message");
  expect(writes.length).toBe(2);
  expect(writes[1]?.request.turnId).toBe(writes[0]?.request.turnId);
});

test("a split continuation reads and sends on its owner device", async () => {
  const { backend } = fixture();
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "entry" },
    navigator: { revision: 1, full: true, removedDeviceIds: [], devices: [
      fleetDeviceRow("entry", "Entry", [{
        workspaceId: "entry-workspace", name: "Entry project", rootPath: "/entry",
        sessions: [fleetSessionRow("entry", "entry-workspace", "entry-session", "Entry session")],
      }], { isClientDevice: true }),
      fleetDeviceRow("owner", "Owner", [{
        workspaceId: "workspace-1", name: "Owner project", rootPath: "/owner",
        sessions: [fleetSessionRow("owner", "workspace-1", sourceRow.sessionId, sourceRow.sessionName)],
      }]),
    ] },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, platform: "web", host: { handlers: host.handlers } });
  await openSession(app, "Entry session", { deviceId: "entry" });
  await app.press("id:session-split-toggle");
  await app.waitFor("id:secondary-session-pane");
  await openSession(app, sourceRow.sessionName, { deviceId: "owner" });
  await app.waitFor("secondary-session-pane >> external-history-fork");
  await app.type("secondary-composer", "Continue on owner");
  await app.press("secondary-send-turn");
  await app.waitFor("secondary-session-pane >> Branched from Codex");
  const calls = host.fleetCalls.filter(call => call.command === "submit_user_message");
  expect(calls[0]?.target).toBe("owner");
  expect(host.fleetCalls.some(call => call.target === "owner" && call.command === "get_session_transcript_view")).toBe(true);
  expect(app.shows("Entry session")).toBe(true);
});

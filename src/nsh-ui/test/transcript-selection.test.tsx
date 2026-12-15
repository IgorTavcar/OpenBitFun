import { expect, open, test } from "nsh/test";
import { appendTranscriptQuote } from "../src/ui/TranscriptSelectionToolbar";
import { composerValue, createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow, openSession } from "./support";

const desktop = { width: 1440, height: 900, platform: "macos" as const };
const prompt = "Add the plan and fix the imports.";

test("successive multiline quotes preserve indentation and leave room to reply", () => {
  const first = appendTranscriptQuote("Draft", "  first\r\n\r\nsecond");
  expect(first).toBe("Draft\n\n>   first\n> \n> second\n\n");
  expect(appendTranscriptQuote(first, "next")).toBe(first + "> next\n\n");
});

test("selecting part of a message quotes just that text and keeps the main draft", async () => {
  const app = await open("./fixtures/composerApp.tsx", desktop);
  await openSession(app, "NSH skeleton");
  const reply = "Planned, then edited.";
  await app.waitFor(reply);
  const selectExcerpt = () => app.drag(reply, { x: 35 - app.layout(reply)!.width / 2 });
  await selectExcerpt();
  await app.waitFor("Btw");
  await app.keyboard.press("escape");
  await app.waitFor("Btw", { state: "gone" });
  await app.type("composer", "Existing draft");
  await selectExcerpt();
  await app.waitFor("Quote");
  expect(app.shows("Btw")).toBe(true);
  const toolbar = app.layout("Quote")!;
  expect(toolbar.y + toolbar.height <= app.layout(reply)!.y).toBe(true);
  await app.press("Quote");
  await app.waitFor("Quote", { state: "gone" });
  const draft = composerValue(app) ?? "";
  expect(draft.startsWith("Existing draft\n\n> ")).toBe(true);
  const excerpt = draft.slice("Existing draft\n\n> ".length, -2);
  expect(excerpt.length > 0 && excerpt.length < reply.length && reply.includes(excerpt)).toBe(true);
  await app.keyboard.press("x");
  expect(composerValue(app)).toBe(draft + "x");

  await selectExcerpt();
  await app.waitFor("Btw");
  await app.press("Btw");
  await app.waitFor("side-question-input");
  expect(composerValue(app, "side-question-input")).toBe("> " + excerpt + "\n\n");
  expect(composerValue(app)).toBe(draft + "x");
  expect(app.shows("side-question-answer")).toBe(false);
});

test("the saved preference controls the toolbar on user text, including a synced change", async () => {
  const backend = createBackend({ configs: { "app.flow_chat.auto_show_selection_toolbar": false } });
  const app = await open("../App.tsx", { ...desktop, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.waitFor(prompt);
  await app.drag(prompt, { x: -58 });
  expect(app.shows("Quote")).toBe(false);
  expect(app.shows("Btw")).toBe(false);

  const path = "app.flow_chat.auto_show_selection_toolbar";
  backend.handlers["openbitfun.invoke"]({ action: "set_config", request: { path, value: true } });
  await app.host.send("openbitfun.event", { event: "account://settings-applied", payload: { keys: [path] } });
  await app.drag(prompt, { x: 58 });
  await app.waitFor("Quote");
  await app.press("Quote");
  const draft = composerValue(app) ?? "";
  expect(draft.startsWith("> ") && draft.endsWith("\n\n")).toBe(true);
  const selected = draft.slice(2, -2);
  expect(selected.length > 0 && selected.length < prompt.length && prompt.includes(selected)).toBe(true);
});

test("a Markdown excerpt in a fleet split follows its session into the side question", async () => {
  const backend = createBackend();
  const invoke = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = data => (data as { action?: string }).action === "btw_ask_stream"
    ? { ok: true, value: { ok: true } } : invoke(data);
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "entry" },
    navigator: { revision: 1, full: true, removedDeviceIds: [], devices: [
      fleetDeviceRow("entry", "Entry", [{ workspaceId: "ws-a", name: "Local", rootPath: "/local",
        sessions: [fleetSessionRow("entry", "ws-a", "session-1", "Entry chat")] }], { isClientDevice: true }),
      fleetDeviceRow("peer", "Owner", [{ workspaceId: "ws-b", name: "Project", rootPath: "/srv/project",
        sessions: [fleetSessionRow("peer", "ws-b", "session-2", "Peer chat")] }]),
    ] },
  });
  const app = await open("./fixtures/obpApp.tsx", { ...desktop, platform: "web", host: { handlers: host.handlers } });
  await app.press("label:Entry chat");
  await app.type("composer", "Local draft");
  await app.press("id:session-split-toggle");
  await app.press("label:Peer chat");
  const code = "let rows = load();";
  await app.waitFor(code);
  await app.drag(code, { x: -120 });
  await app.waitFor("Quote");
  await app.press("Quote");
  const quoted = composerValue(app, "secondary-composer")!;
  expect(quoted.startsWith("> ")).toBe(true);
  expect(composerValue(app)).toBe("Local draft");

  await app.drag(code, { x: -120 });
  await app.waitFor("Btw");
  await app.press("Btw");
  await app.waitFor("side-question-input");
  expect(composerValue(app, "side-question-input")).toBe(quoted);
  expect(host.fleetCalls.some(call => call.command === "btw_ask_stream")).toBe(false);
  await app.type("side-question-input", "Why?");
  await app.press("side-question-ask");
  const request = () => host.fleetCalls.find(call => call.command === "btw_ask_stream");
  await app.waitUntil(() => Boolean(request()));
  expect(request()).toMatchObject({ target: "peer", args: { request: {
    sessionId: "session-2", workspaceId: "ws-b", workspacePath: "/srv/project", question: quoted + "Why?",
  } } });

  // Opening BTW replaced the secondary pane. Return to its owner, not the local chat on the left.
  const req = request()!.args.request as { childSessionId: string; requestId: string };
  const turnId = `btw-turn-${req.requestId}`;
  const payload = { sessionId: req.childSessionId, turnId, roundId: "r1" };
  await app.host.send("openbitfun.obpFrames", ["text-chunk", "dialog-turn-completed"].map((event, index) =>
    JSON.stringify({ jsonrpc: "2.0", method: "event", params: {
      seq: index + 1, origin: "peer", event: `agentic://${event}`, payload: { ...payload, text: "Peer answer" },
    } })));
  await app.waitFor(`id:btw-insert-${turnId}`);
  await app.hover(`btw-turn-${req.requestId}`);
  await app.press(`id:btw-insert-${turnId}`);
  expect(composerValue(app)).toBe(appendTranscriptQuote(quoted,
    `**Side conversation transcript**\n\n**Question**\n\n${quoted}Why?\n\n**Answer**\n\nPeer answer`));
  expect(app.shows("side-question-input")).toBe(true);
  await app.press("label:Entry chat");
  expect(composerValue(app)).toBe("Local draft");
  expect(host.fleetCalls.some(call => call.command === "submit_user_message")).toBe(false);
});

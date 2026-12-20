import { expect, open, test } from "nsh/test";
import { createBackend, fleetDeviceRow, fleetObpHost, fleetSessionRow, openSession } from "./support";
import { previewPointer } from "../src/ui/ComputerUsePreview";

const DESKTOP = { width: 1280, height: 850, platform: "macos" as const };
const OWNER = "work-mac";
const SESSION = "search";
const WORKSPACE = "workspace-2";
const path = "attachments/images/" + "d".repeat(64) + ".jpg";
const reference = "openbitfun://current-session/" + path;
const runtimePath = `openbitfun://runtime/${WORKSPACE}/sessions/${SESSION}/${path}`;
const frame = {
  generation: 7, target: "pid:10/window:9", target_revision: 4, preview_revision: 3,
  width: 400, height: 200, origin_x: -400, origin_y: 0, span_width: 800, span_height: 400,
  image_base64: "/9j/2Q==", mime_type: "image/jpeg",
};

function fixture(history?: Record<string, unknown>, capable = true) {
  const backend = createBackend({ fileContent: { [runtimePath]: frame.image_base64 } });
  const original = backend.handlers["openbitfun.invoke"];
  const status = {
    owner: SESSION, supported: true, state: "active", generation: 7, sequence: 5, target: frame.target,
    target_revision: 4, preview_revision: 3, action: "app_click", mode: "background",
    pointer: { x: 0, y: 200, click: true }, capabilities: ["control-session-v1", "stop-control"],
  };
  const image = { ...frame };
  const failures = { read: false, stop: false, emptyPreview: false };
  backend.handlers["openbitfun.invoke"] = raw => {
    const { action, request } = raw as { action: string; request?: Record<string, unknown> };
    if (action === "computer_use_control_status") return { ok: true, value: status };
    if (action === "computer_use_control_preview") return { ok: true, value: failures.emptyPreview ? null : image };
    if (action === "read_file_content" && failures.read) return { ok: false, error: "Read failed" };
    if (action === "computer_use_control_stop") {
      if (failures.stop) return { ok: false, error: "Stop failed" };
      status.state = "stopped";
      return { ok: true, value: status };
    }
    if (action === "get_session_transcript_view" && request?.session_id === SESSION) {
      return { ok: true, value: { sessionId: SESSION, mode: "full", hasEarlier: false, turns: history ? [{
        turnId: "turn", turnIndex: 0, kind: "user_dialog", status: "done", settled: true,
        user: { id: "u", text: "Search for papers", timestampMs: 1 }, startTimeMs: 1, assistantTimestampMs: 2,
        items: [{ kind: "tool", roundIndex: 0, tool: { id: "step", status: "completed", ...history } },
          { kind: "text", id: "answer", roundIndex: 0, text: "Finished looking." }],
      }] : [] } };
    }
    return original(raw);
  };
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "entry" },
    navigator: { revision: 1, full: true, removedDeviceIds: [], totals: { running: 0, unread: 0, waiting: 0 }, devices: [
      fleetDeviceRow("entry", "Controller", [{ workspaceId: "workspace-1", name: "Primary workspace", rootPath: "/primary",
        kind: "local", sessions: [fleetSessionRow("entry", "workspace-1", "session-1", "NSH skeleton")] }], { isClientDevice: true }),
      fleetDeviceRow(OWNER, "Work Mac", [{ workspaceId: WORKSPACE, name: "Research", rootPath: "/work",
        kind: "local", sessions: [fleetSessionRow(OWNER, WORKSPACE, SESSION, "Literature search")] }],
        { hostCapabilities: capable ? ["fleet_v1", "computer_use_sharing_v1"] : ["fleet_v1"] }),
    ] },
  });
  return { host, status, image, failures, calls: (name: string) => host.fleetCalls.filter(call => call.command === name) };
}

async function start(data: ReturnType<typeof fixture>, live = true) {
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, host: { handlers: data.host.handlers } });
  await openSession(app, "Literature search", { deviceId: OWNER });
  if (live) {
    let seq = 0;
    const publish = (event: string, payload: Record<string, unknown>) =>
      app.host.send("openbitfun.obpFrames", [JSON.stringify({ jsonrpc: "2.0", method: "event", params: {
        seq: ++seq, origin: OWNER, originInstance: OWNER + "-1", event,
        payload: { sessionId: SESSION, turnId: "turn-live", roundId: "round", ...payload },
      } })]);
    await publish("agentic://dialog-turn-started", { userInput: "Search for papers", turnIndex: 0 });
    await publish("agentic://tool-event", { toolEvent: { event_type: "Started", tool_id: "action",
      tool_name: "CallDeferredTool", effective_tool_name: "ComputerUse",
      params: { tool_name: "ComputerUse", args: { action: "app_click", app: { name: "Search browser" } } } } });
  } else {
    await app.waitFor("Finished looking.");
    expect(app.shows("label:explore-group-explore:tool:step")).toBe(false);
  }
  return app;
}

test("a live preview follows the session owner and stops the displayed generation exactly once", async () => {
  const data = fixture();
  const app = await start(data);
  await app.waitFor("computer-use-preview");
  await app.waitFor("Background · Click");
  await app.waitFor("Search browser");
  await app.waitFor("id:computer-use-pointer");
  await app.waitUntil(() => data.calls("computer_use_control_status").length >= 2);
  expect(data.calls("computer_use_control_preview")).toEqual([{ command: "computer_use_control_preview", target: OWNER,
    args: { request: { generation: 7 } } }]);
  await app.press("computer-use-preview");
  await app.waitFor("image-lightbox-dialog");
  await app.press("image-lightbox-close");
  await app.waitFor("image-lightbox-dialog", { state: "gone" });
  await app.press("computer-use-toggle");
  await app.waitFor("computer-use-preview", { state: "gone" });
  await app.press("computer-use-stop");
  await app.waitFor("id:computer-use-panel", { state: "gone" });
  expect(data.calls("computer_use_control_stop")).toEqual([{ command: "computer_use_control_stop", target: OWNER,
    args: { request: { generation: 7 } } }]);
  expect(data.host.pageHostCalls).toHaveLength(0);
});

test("the floating preview stays inside the transcript without resizing the list or the composer", async () => {
  const app = await start(fixture());
  await app.waitFor("computer-use-preview");
  const panel = () => app.layout("id:computer-use-panel")!;
  const transcript = () => app.layout("id:primary-transcript-stage")!;
  const composer = () => app.layout("id:chat-composer-surface")!;
  const startPanel = panel();
  const stage = transcript();
  const card = composer();
  expect(app.shows("id:primary-session-controls >> id:computer-use-panel")).toBe(false);
  expect(startPanel.x).toBeGreaterThan(stage.x);
  expect(startPanel.x + startPanel.width).toBeLessThan(stage.x + stage.width / 2);
  expect(startPanel.y).toBeGreaterThan(stage.y + stage.height / 5);
  expect(startPanel.y + startPanel.height).toBeLessThan(stage.y + stage.height);
  await app.drag("id:computer-use-drag-handle", { x: 120, y: 90 });
  expect(panel().x).toBeGreaterThan(startPanel.x);
  expect(panel().y).toBeGreaterThan(startPanel.y);
  await app.press("computer-use-toggle");
  expect(panel().height).toBeLessThan(startPanel.height);
  expect(transcript()).toEqual(stage);
  expect(composer()).toEqual(card);
  await app.press("computer-use-toggle");
  await app.waitFor("computer-use-preview");
  await app.setViewport(390, 680);
  await app.waitFor("computer-use-preview");
  expect(panel().clipped).toBe(false);
  expect(panel().x + panel().width).toBeLessThanOrEqual(transcript().x + transcript().width);
  expect(panel().y + panel().height).toBeLessThanOrEqual(composer().y);
  await app.press("computer-use-stop");
  await app.waitFor("id:computer-use-panel", { state: "gone" });
});

test("the floating preview and its stop action follow the owning session across split panes", async () => {
  const data = fixture();
  const app = await start(data);
  await app.waitFor("id:primary-session-pane >> label:computer-use-preview");
  await app.press("id:session-split-toggle");
  await app.press("id:sidebar-session-session-1 >> nth=0");
  await app.waitFor("id:secondary-composer-draft");
  await app.hover("id:split-divider-proximity-left");
  await app.press("split-divider-swap");
  await app.waitFor("id:secondary-session-pane >> label:computer-use-preview");
  expect(app.shows("id:primary-session-pane >> id:computer-use-panel")).toBe(false);
  const panel = app.layout("id:computer-use-panel")!;
  const stage = app.layout("id:secondary-transcript-stage")!;
  expect(panel.x).toBeGreaterThanOrEqual(stage.x);
  expect(panel.x + panel.width).toBeLessThanOrEqual(stage.x + stage.width);
  await app.press("computer-use-stop");
  await app.waitFor("id:computer-use-panel", { state: "gone" });
  expect(data.calls("computer_use_control_stop")).toMatchObject([{ target: OWNER }]);
});

test("an input gap and then an empty preview keep the same window's last frame without a stale pointer", async () => {
  const data = fixture();
  const app = await start(data);
  await app.waitFor("id:computer-use-pointer");
  const preview = app.layout("id:computer-use-frame");
  const stop = app.layout("computer-use-stop");
  data.status.preview_revision = 0;
  data.status.action = "app_batch";
  await app.waitFor("Last screenshot · Run actions");
  expect(app.layout("id:computer-use-frame")).toEqual(preview);
  expect(app.shows("id:computer-use-pointer")).toBe(false);
  expect(app.layout("computer-use-stop")).toEqual(stop);
  await app.setLifecycle("inactive");
  data.status.action = "";
  await app.waitFor("Last screenshot · Click");
  expect(app.layout("id:computer-use-frame")).toEqual(preview);
  await app.setLifecycle("active");
  expect(data.calls("computer_use_control_preview")).toHaveLength(1);
  data.failures.emptyPreview = true;
  data.image.preview_revision = data.status.preview_revision = 4;
  await app.waitUntil(() => data.calls("computer_use_control_preview").length >= 2);
  expect(app.layout("id:computer-use-frame")).toEqual(preview);
  data.failures.emptyPreview = false;
  data.image.image_base64 = "/9j/2QA=";
  await app.waitFor("id:computer-use-pointer");
  expect(app.layout("computer-use-stop")).toEqual(stop);
  expect(app.shows("Last screenshot · Click")).toBe(false);
});

test("a rebound target clears a held frame and its lightbox before any replacement arrives", async () => {
  const data = fixture();
  const app = await start(data);
  await app.waitFor("computer-use-preview");
  await app.press("computer-use-preview");
  await app.waitFor("image-lightbox-dialog");
  data.status.preview_revision = 0;
  await app.waitFor("Last screenshot · Click");
  expect(app.shows("image-lightbox-dialog")).toBe(true);
  data.status.target_revision++;
  await app.waitFor("image-lightbox-dialog", { state: "gone" });
  expect(app.shows("computer-use-preview")).toBe(false);
  expect(app.shows("computer-use-stop")).toBe(true);
});

test("if the first screenshot fails to decode, the panel keeps its size and can still stop control", async () => {
  const data = fixture();
  const app = await start(data);
  await app.waitFor("id:computer-use-frame");
  const panel = app.layout("id:computer-use-panel");
  await app.failImages("data:image/jpeg*");
  await app.waitFor("Preview unavailable");
  expect(app.shows("computer-use-stop")).toBe(true);
  expect(app.layout("id:computer-use-panel")).toEqual(panel);
  await app.press("computer-use-stop");
  await app.waitFor("id:computer-use-panel", { state: "gone" });
  expect(data.calls("computer_use_control_stop")).toHaveLength(1);
});

test("a stale preview never crosses owners or a rebound window and disappears on backgrounding", async () => {
  const data = fixture();
  data.status.owner = "another-session";
  const app = await start(data);
  await app.waitUntil(() => data.calls("computer_use_control_status").length > 0);
  expect(data.calls("computer_use_control_preview")).toHaveLength(0);
  expect(app.shows("computer-use-stop")).toBe(false);
  data.status.owner = SESSION;
  data.status.target_revision++;
  await app.waitUntil(() => data.calls("computer_use_control_preview").length > 0);
  expect(app.shows("computer-use-preview")).toBe(false);
  data.image.target_revision++;
  await app.waitFor("computer-use-preview");
  await app.setLifecycle("background");
  expect(app.shows("computer-use-preview")).toBe(false);
  data.status.preview_revision = 0;
  await app.setLifecycle("active");
  await app.waitFor("computer-use-stop");
  expect(app.shows("computer-use-preview")).toBe(false);
});

test("old peers without sharing capability receive no preview or stop calls", async () => {
  const data = fixture(undefined, false);
  const app = await start(data);
  expect(data.calls("computer_use_control_status")).toHaveLength(0);
  expect(app.shows("computer-use-stop")).toBe(false);
});

test("saved screenshot is read on expansion from the owning runtime only", async () => {
  const data = fixture({ name: "ComputerUse", input: { action: "get_app_state", app: { pid: 10, window_id: 9 } },
    result: { source_image_reference: reference, app_state: { window_title: "Literature search window" } } });
  const app = await start(data, false);
  await app.waitFor("Literature search window");
  expect(data.calls("read_file_content")).toHaveLength(0);
  await app.press("label:tool-card-ComputerUse");
  await app.waitFor("tool-image-preview");
  expect(data.calls("read_file_content")).toMatchObject([{ target: OWNER, args: {
    request: { filePath: runtimePath, workspaceId: WORKSPACE, encoding: "base64" },
  } }]);
  await app.press("tool-image-preview");
  await app.waitFor("image-lightbox-dialog");
  expect(data.calls("computer_use_control_status")).toHaveLength(0);
});

test("legacy image analysis failure does not prevent previewing the saved screenshot", async () => {
  const data = fixture({ name: "AnalyzeImage", status: "failed", error: "Service error: Image understanding model is not configured.",
    input: { image_path: reference } });
  const app = await start(data, false);
  await app.press("label:tool-card-AnalyzeImage");
  await app.waitFor("tool-image-preview");
  expect(data.calls("read_file_content")[0]?.target).toBe(OWNER);
});

test("a tool cannot make the card read an arbitrary path", async () => {
  const data = fixture({ name: "ComputerUse", input: { action: "key_chord", keys: ["enter"] },
    error: "[STALE_CAPTURE] Expired", result: { source_image_reference: "openbitfun://current-session/attachments/images/../../private.jpg" } });
  const app = await start(data, false);
  await app.press("label:tool-card-ComputerUse");
  await app.waitFor("Preview unavailable");
  expect(data.calls("read_file_content")).toHaveLength(0);
});

test("the preview pointer accounts for letterboxing, scaled pixels and negative display origins", () => {
  expect(previewPointer(frame, { x: -200, y: 100, click: false }, 800, 800)).toEqual({ left: 200, top: 300 });
  expect(previewPointer(frame, { x: 400, y: 200, click: true }, 800, 800)).toBe(null);
});

test("legacy hosts without revisions are not asked repeatedly for a missing frame", async () => {
  const data = fixture();
  Reflect.deleteProperty(data.status, "preview_revision");
  data.image.image_base64 = "";
  const app = await start(data);
  await app.waitUntil(() => data.calls("computer_use_control_status").length >= 3);
  expect(data.calls("computer_use_control_preview")).toHaveLength(1);
  await app.press("computer-use-toggle");
  data.image.image_base64 = frame.image_base64;
  await app.press("computer-use-toggle");
  await app.waitFor("computer-use-preview");
  expect(data.calls("computer_use_control_preview")).toHaveLength(2);
});

test("an interrupted action shows Stopped and keeps old restart advice inside details", async () => {
  const error = "Tool error: [CONTROL_STOPPED] Use start_control to begin a new session";
  const app = await start(fixture({ name: "ComputerUse", status: "failed", input: { action: "wait" }, error }), false);
  await app.waitFor("Stopped");
  await app.press("label:tool-card-ComputerUse");
  expect(app.shows(error)).toBe(false);
  await app.press("computer-use-details");
  await app.waitFor(error);
});

test("failed stop stays visible so the user can try again", async () => {
  const data = fixture();
  data.failures.stop = true;
  const app = await start(data);
  await app.waitFor("computer-use-preview");
  await app.press("computer-use-stop");
  await app.waitFor("Stop failed");
  expect(app.shows("computer-use-preview")).toBe(false);
  data.failures.stop = false;
  await app.press("computer-use-stop");
  await app.waitFor("id:computer-use-panel", { state: "gone" });
  expect(data.calls("computer_use_control_stop")).toHaveLength(2);
});

test("retry a failed history read without replaying input", async () => {
  const data = fixture({ name: "ComputerUse", input: { action: "app_click" }, result: { source_image_reference: reference } });
  data.failures.read = true;
  const app = await start(data, false);
  await app.press("label:tool-card-ComputerUse");
  await app.waitFor("tool-preview-retry");
  data.failures.read = false;
  await app.press("tool-preview-retry");
  await app.waitFor("tool-image-preview");
  expect(data.calls("read_file_content")).toHaveLength(2);
  expect(data.calls("computer_use_control_status")).toHaveLength(0);
});

test("partial input batches show submitted steps without displaying the typed text", async () => {
  const data = fixture({ name: "ComputerUse", input: { action: "app_batch",
    steps: [{ action: "app_type_text", text: "sensitive query" }] },
    result: { action: "app_batch", status: "partial", completed_steps: 1, requested_steps: 3,
      steps: [{ action: "app_type_text", status: "submitted" }, { action: "app_click", status: "failed" }] } });
  const app = await start(data, false);
  await app.waitFor("1/3 submitted");
  await app.press("label:tool-card-ComputerUse");
  await app.waitFor("Enter text");
  await app.waitFor("Submitted");
  await app.waitFor("Some input may already have reached the window. Check it before retrying.");
  expect(app.shows("sensitive query")).toBe(false);
});

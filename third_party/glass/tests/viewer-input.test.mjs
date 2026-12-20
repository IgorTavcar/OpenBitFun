// Device-free regressions from AppKit WKWebView and Android WebView traces.
// Exercise the exact viewer installed beside the media helper.
import assert from "node:assert/strict";
import test from "node:test";
import { attachInput } from "../web/input.js";
import { MAC_KEYCODES as K } from "../web/keymap.js";
import { Input, isViewerMessage, pictureOverdue, redialDelay, silenceLimit } from "../web/proto.js";

test("telemetry cannot mask a stalled display change or resume", () => {
  const changing = { last: 12_999, waitingSince: 0 };
  assert.equal(pictureOverdue(changing, 6400), false);
  assert.equal(pictureOverdue(changing, 13_000), true);
  assert.equal(pictureOverdue({ ...changing, missing: true }, 60_000), false);
  assert.equal(pictureOverdue({ ...changing, live: true }, 60_000), false);
  assert.equal(pictureOverdue({ ...changing, resuming: 12_000 }, 13_000), false);
  assert.equal(pictureOverdue({ resuming: 0 }, 4600), true);
  assert.equal(pictureOverdue({ accepted: true }, 20_000), false);
});

test("viewer accepts an in-document NSH event or the same window and exact origin", () => {
  const origin = "http://127.0.0.1:9321";
  const page = { location: { origin } };
  const data = JSON.stringify({ type: "state" });
  assert.ok(isViewerMessage(new MessageEvent("message", { data }), page));
  assert.ok(isViewerMessage({ source: page, origin, data, isTrusted: true }, page));
  for (const message of [
    { source: null, origin: "null" },
    { source: null, origin },
    { source: null, origin: "", isTrusted: true },
    { source: null, origin: "", data: { type: "state" } },
    { source: page, origin: "" },
    { source: page, origin: "http://127.0.0.1:9322" },
    { source: page, origin: "https://127.0.0.1:9321" },
    { source: { location: { origin } }, origin },
    { source: {}, origin: "null" },
  ]) {
    assert.equal(isViewerMessage({ isTrusted: false, data, ...message }, page), false);
  }
});

test("only pending redials get a short silence budget", () => {
  assert.equal(silenceLimit({}, true, 0), 39000);
  assert.equal(silenceLimit({ accepted: true }, false, 0), 8000);
  assert.equal(silenceLimit({ live: true }, false, 0), 2500);
  assert.equal(silenceLimit({ resuming: 0 }, false, 2), 2500);
  assert.equal(silenceLimit({}, true, 1), 1550);
  assert.equal(silenceLimit({}, true, 3), 2300);
  assert.equal(silenceLimit({}, true, 5), 4200);
  assert.equal(silenceLimit({}, false, 1), 4200);
  assert.deepEqual([0, 1, 2, 3, 10].map(redialDelay), [120, 240, 480, 580, 580]);
});

function installGlobals(t, globals) {
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, key, old);
      else delete globalThis[key];
    });
  }
}

function keyboard(t, { mac = true, platform = "linux" } = {}) {
  const events = [];
  const pastes = [];
  const screens = new EventTarget();
  const keySink = new EventTarget();
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { getElementById: () => null });
  installGlobals(t, { window, document, ResizeObserver: class {} });
  const input = attachInput({
    screens, keySink, macViewer: mac,
    send: (type, value) => events.push([type, value.keycode]),
    onPaste: chord => pastes.push(chord),
  });
  input.setHostOs(platform);
  input.setPcKeyboard(mac !== (platform === "macos"));
  const key = (type, code, flags = {}) => {
    const event = Object.assign(new Event(type, { cancelable: true }), { code, ...flags });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  return { input, events, pastes, keySink,
    down: (code, flags) => key("keydown", code, flags),
    up: (code, flags) => key("keyup", code, flags),
  };
}
const down = code => [Input.KEY_DOWN, K[code]];
const up = code => [Input.KEY_UP, K[code]];
const chord = (...codes) => [...codes.map(down), ...codes.reverse().map(up)];

test("Mac: a shortcut delivered as flags alone cannot hold the letter or an inferred modifier", t => {
  const kb = keyboard(t);
  kb.down("KeyA", { metaKey: true });
  kb.down("KeyZ", { metaKey: true, shiftKey: true });
  kb.down("KeyS", { metaKey: true });
  kb.up("KeyS");
  assert.deepEqual(kb.events, [
    ...chord("ControlLeft", "KeyA"), ...chord("ControlLeft", "ShiftLeft", "KeyZ"),
    ...chord("ControlLeft", "KeyS"),
  ]);
  assert.equal(kb.input.isHeld(K.KeyA), false);
});

test("Mac: preserve a real right Command across two shortcuts and release it only once", t => {
  const kb = keyboard(t, { platform: "windows" });
  kb.down("MetaRight", { metaKey: true });
  kb.down("KeyA", { metaKey: true });
  kb.down("KeyC", { metaKey: true });
  assert.equal(kb.input.isHeld(K.ControlRight), true);
  kb.up("MetaRight");
  assert.deepEqual(kb.events, [down("ControlRight"), ...chord("KeyA"), ...chord("KeyC"), up("ControlRight")]);
});

test("Mac: delayed downs after interleaved ups are single taps, a later real hold remains down", t => {
  const kb = keyboard(t);
  kb.up("ArrowRight");
  kb.up("Enter");
  kb.down("ArrowRight");
  kb.down("Enter");
  assert.deepEqual(kb.events, [...chord("ArrowRight"), ...chord("Enter")]);
  kb.down("ArrowRight");
  assert.equal(kb.input.isHeld(K.ArrowRight), true);
  kb.up("ArrowRight");
  assert.equal(kb.input.isHeld(K.ArrowRight), false);
});

test("Command+V with no keyUp accepts a second press, suppresses repeat and never eats a later V", t => {
  const kb = keyboard(t);
  kb.down("KeyV", { metaKey: true });
  kb.down("KeyV", { metaKey: true, repeat: true });
  kb.down("KeyV", { metaKey: true });
  kb.down("KeyV");
  kb.up("KeyV");
  assert.deepEqual(kb.pastes, [[K.ControlLeft, K.KeyV], [K.ControlLeft, K.KeyV]]);
  assert.deepEqual(kb.events, chord("KeyV"));
});

test("Android: honor a hardware shortcut when no Ctrl transition reached the page", t => {
  const kb = keyboard(t, { mac: false, platform: "windows" });
  kb.down("KeyC", { ctrlKey: true });
  kb.up("KeyC", { ctrlKey: true });
  kb.down("ShiftLeft", { shiftKey: true });
  kb.down("KeyB", { shiftKey: true });
  kb.up("KeyB", { shiftKey: true });
  kb.up("ShiftLeft");
  assert.deepEqual(kb.events, [...chord("ControlLeft", "KeyC"), ...chord("ShiftLeft", "KeyB")]);
});

test("leave in-progress IME text to compositionend even when WebKit reports shortcut flags", t => {
  const kb = keyboard(t);
  assert.equal(kb.down("KeyA", { isComposing: true, metaKey: true }), false);
  kb.up("KeyA", { isComposing: true, metaKey: true });
  assert.deepEqual(kb.events, []);
  kb.keySink.dispatchEvent(Object.assign(new Event("compositionend"), { data: "中文" }));
  assert.equal(kb.events.length, 1);
  assert.equal(kb.events[0][0], Input.TEXT);
});

test("discard IME pre-edit on a focus change, including a late WebKit insertText", t => {
  const { keySink, input, events } = keyboard(t, { mac: false });
  const compose = data => keySink.dispatchEvent(Object.assign(new Event("compositionend"), { data }));
  keySink.dispatchEvent(new Event("compositionstart"));
  keySink.value = "draft";
  window.dispatchEvent(new Event("blur"));
  assert.equal(keySink.value, "");
  compose("draft");
  input.release();
  keySink.dispatchEvent(Object.assign(new Event("beforeinput"), { inputType: "insertText", data: "draft" }));
  assert.deepEqual(events, []);
  keySink.dispatchEvent(new Event("compositionstart"));
  compose("新");
  assert.deepEqual(events.map(e => e[0]), [Input.TEXT]);
  input.release();
});

function touchScreen(t, trackpad) {
  const events = [], zooms = [], frames = new Set();
  const cursor = { style: {}, classList: { toggle() {} } };
  const screens = Object.assign(new EventTarget(), {
    dataset: { stream: "0" }, style: {}, clientWidth: 400, clientHeight: 300, offsetTop: 0, offsetLeft: 0,
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 400, height: 300 }),
    closest: () => screens, querySelectorAll: () => [screens],
  });
  installGlobals(t, {
    window: new EventTarget(), ResizeObserver: class {},
    document: Object.assign(new EventTarget(), { getElementById: () => cursor }),
    requestAnimationFrame: f => { frames.add(f); return f; },
    cancelAnimationFrame: f => frames.delete(f),
  });
  const input = attachInput({
    screens, keySink: new EventTarget(), macViewer: false, onZoom: scale => zooms.push(scale),
    send: (type, fields) => { if (type !== Input.MOVE) events.push([type, fields]); },
  });
  input.setVideoSize(0, 800, 600);
  input.setTrackpad(trackpad);
  const pointer = (kind, pointerId, clientX, clientY, pointerType = "touch") => screens.dispatchEvent(
    Object.assign(new Event(kind === "lost" ? "lostpointercapture" : "pointer" + kind),
      { pointerId, pointerType, clientX, clientY, button: 0 }),
  );
  const frame = () => {
    for (const f of [...frames]) if (frames.delete(f)) f();
  };
  return { events, zooms, input, pointer, frame, screens };
}

for (const tool of ["touch", "mouse"]) {
  test(tool + " keeps a captured drag across edges and releases once if capture or the final up is lost", t => {
    const { pointer, screens, events } = touchScreen(t, false);
    const pressed = [Input.DOWN, { button: 0 }], released = [Input.UP, { button: 0 }];
    screens.hasPointerCapture = id => id === 1;
    pointer("down", 1, 160, 100, tool);
    pointer("move", 1, 50, 100, tool);
    pointer("leave", 1, -1, 100, tool);
    assert.deepEqual(events, [pressed]);
    pointer("lost", 1, -1, 100, tool);
    assert.deepEqual(events, [pressed, released]);
    pointer("up", 1, -1, 100, tool);
    pointer("down", 2, 160, 100, tool);
    pointer("move", 2, 380, 100, tool);
    pointer("leave", 2, 401, 100, tool);
    assert.deepEqual(events, [pressed, released, pressed, released]);
    pointer("cancel", 2, 410, 100, tool);
    pointer("up", 2, 411, 100, tool);
    assert.equal(events.length, 4);
  });
}

for (const mode of ["direct", "trackpad"]) {
  test(mode + " scrolls with staggered fingers, then pinches around a stationary finger", t => {
    const { pointer, frame, events, zooms } = touchScreen(t, mode === "trackpad");
    pointer("down", 1, 100, 100);
    pointer("down", 2, 166, 142);
    pointer("move", 1, 100, 70);
    pointer("move", 2, 166, 112);
    frame();
    pointer("up", 1);
    pointer("up", 2);
    assert.deepEqual(events, [[Input.SCROLL, { a: 0, b: 60 }]]);
    assert.deepEqual(zooms, []);
    pointer("down", 1, 100, 100);
    pointer("down", 2, 160, 100);
    pointer("move", 2, 220, 100);
    frame();
    pointer("up", 2);
    pointer("up", 1);
    assert.deepEqual(zooms, [2]);
    assert.equal(events.length, 1);
  });
}

test("trackpad only right-clicks on a two-finger tap and drops interrupted movement", t => {
  const { pointer, frame, events, input, zooms } = touchScreen(t, true);
  for (const count of [3, 2]) {
    for (let i = 0; i < count; i++) pointer("down", i, 100 + 50 * i, 120);
    for (let i = 0; i < count; i++) pointer("up", i);
    assert.equal(events.length, count === 3 ? 0 : 2);
  }
  assert.deepEqual(events, [[Input.DOWN, { button: 2 }], [Input.UP, { button: 2 }]]);
  pointer("down", 1, 100, 100);
  pointer("down", 2, 160, 100);
  pointer("move", 2, 220, 100);
  input.release();
  frame();
  assert.deepEqual(zooms, []);
  assert.equal(events.length, 2);
});

test("Wayland declines unsupported IME privately once across reconnects and keeps ordinary keys", async t => {
  const elements = new Map();
  const element = () => Object.assign(new EventTarget(), {
    classList: { toggle() {} }, appendChild() {}, focus() {}, getAttribute() {}, setAttribute() {},
  });
  function getElementById(id) {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  }
  const calls = [];
  installGlobals(t, {
    document: Object.assign(new EventTarget(), { getElementById, createElement: element }),
    window: new EventTarget(), ResizeObserver: class { observe() {} },
    navigator: { userAgent: "Test", maxTouchPoints: 0, get clipboard() { assert.fail("clipboard access"); } },
  });
  const { attachControls } = await import("../web/controls.js");
  const controls = attachControls({
    report: (...args) => calls.push(args), sendBytes: bytes => calls.push(bytes),
    control() {}, preparePaste: () => assert.fail("automatic paste"),
  });
  const sink = getElementById("key-sink");
  const compose = data => sink.dispatchEvent(Object.assign(new Event("compositionend"), { data }));
  const hello = { platform: "linux", textInput: false };
  controls.setup(hello);
  controls.setLive(true);
  compose("中文");
  compose("A文B");
  controls.setLive(false);
  controls.setup(hello);
  controls.setLive(true);
  compose("é");
  await Promise.resolve();
  assert.equal(sink.value, "");
  assert.deepEqual(calls, [["notice", { code: "input_text_unavailable" }]]);
  compose("a");
  await Promise.resolve();
  assert.equal(calls[1][1], Input.KEY_DOWN);
  for (const host of [{ platform: "linux" }, { platform: "linux", textInput: true }]) {
    controls.setup(host);
    compose("中文");
    await Promise.resolve();
    assert.equal(calls.at(-1)[1], Input.TEXT);
  }
  controls.release();
});

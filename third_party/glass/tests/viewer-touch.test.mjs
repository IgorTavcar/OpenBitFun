// Android WebView emits one pointer event per finger, including separate
// cancellation, capture-loss and up notifications for a single OS gesture.
import assert from "node:assert/strict";
import test from "node:test";
import { Input } from "../web/proto.js";

let sequence = 0;
const hello = { platform: "windows", viewOnly: false, nativeTouch: true };
const tablet = { type: "touch", mode: "tablet" };
const allUp = [0x21, 0];
const cancelled = [0x21, 1];

async function viewer(t, negotiated = hello) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dom = new Map(), frames = new Set(), captures = new Set();
  const element = id => {
    const classes = new Set(["keys", "mouse", "tp-cursor"].includes(id) ? ["hidden"] : []);
    return Object.assign(new EventTarget(), {
      style: { setProperty() {} }, offsetTop: 0, offsetLeft: 0, offsetHeight: 0,
      classList: {
        contains: key => classes.has(key),
        add: key => classes.add(key), remove: key => classes.delete(key),
        toggle: (key, value) => value ? classes.add(key) : classes.delete(key),
      },
      appendChild() {}, focus() {}, blur() {}, getAttribute() {}, setAttribute() {},
    });
  };
  const get = id => {
    if (!dom.has(id)) dom.set(id, element(id));
    return dom.get(id);
  };
  const size = { clientWidth: 400, clientHeight: 400 };
  const canvas = Object.assign(get("screen"), size, {
    dataset: { stream: "0" },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 400 }),
    setPointerCapture: id => captures.add(id), hasPointerCapture: id => captures.has(id),
  });
  const screens = Object.assign(get("screens"), size, {
    querySelectorAll: () => [canvas], closest: () => canvas, contains: el => el === screens || el === canvas,
  });
  const window = Object.assign(new EventTarget(), { innerWidth: 400, innerHeight: 400 });
  const document = Object.assign(new EventTarget(), { getElementById: get, createElement: element, body: element() });
  for (const [key, value] of Object.entries({
    window, document, navigator: { maxTouchPoints: 10, userAgent: "Android" },
    ResizeObserver: class { observe() {} }, getComputedStyle: () => ({ bottom: "6px", height: "40px" }),
    requestAnimationFrame: f => { frames.add(f); return f; }, cancelAnimationFrame: f => frames.delete(f),
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  }
  // The viewer resolves its DOM elements at import time.
  const { attachControls } = await import("../web/controls.js?test=" + ++sequence);
  const packets = [];
  let resolve, aborted = 0;
  const controls = attachControls({
    sendBytes: bytes => packets.push([...bytes]), report() {}, resize() {}, control() {},
    preparePaste: () => new Promise(done => { resolve = done; }), cancelPaste: () => { aborted++; },
  });
  controls.setup(negotiated);
  controls.size(800, 400);
  controls.setLive(true);
  controls.command(tablet);
  const pointer = (name, pointerId, clientX, clientY, extra = {}, target = screens) => {
    const type = name === "lost" ? "lostpointercapture" : "pointer" + name;
    target.dispatchEvent(Object.assign(new Event(type, { cancelable: true }),
      { pointerId, clientX, clientY, pointerType: "touch", button: 0, ...extra }));
  };
  const frame = () => { for (const f of [...frames]) if (frames.delete(f)) f(); };
  return { controls, get, packets, pointer, frame, captures, canvas, window, screens,
    ack: () => resolve(true), aborted: () => aborted, tick: ms => t.mock.timers.tick(ms) };
}

test("tablet sends stable slots, letterbox coordinates and the final move before up without mouse events", async t => {
  const { pointer, packets, frame, screens } = await viewer(t);
  pointer("down", 99, 80, 60); // above the picture
  pointer("move", 99, 80, 160);
  pointer("up", 99);
  assert.deepEqual(packets, []);
  pointer("down", 71829, 0, 100);
  pointer("down", 42, 200, 200);
  pointer("move", 71829, 100, 150);
  pointer("move", 42, 450, 310);
  frame();
  pointer("up", 71829, 100, 150);
  pointer("lost", 71829);
  pointer("move", 42, 300, 250);
  pointer("up", 42, 300, 250);
  frame();
  await Promise.resolve();
  assert.deepEqual(packets, [
    [0x21, 0, 1, 0, 0, 0, 0],
    [0x21, 0, 1, 0, 0, 0, 0, 2, 0, 128, 0, 128],
    [0x21, 0, 1, 0, 64, 0, 64, 2, 255, 255, 255, 255],
    [0x21, 0, 2, 255, 255, 255, 255],
    [0x21, 0, 2, 255, 191, 255, 191],
    allUp,
  ]);
  assert.ok(!screens.style.transform);
});

test("tablet reuses only freed slots and ignores the eleventh contact throughout its lifetime", async t => {
  const { pointer, packets, frame } = await viewer(t);
  for (let n = 10; n >= 0; n--) pointer("down", n * 33, 50 + n, 151);
  assert.equal(packets.length, 10);
  assert.equal(packets.at(-1).length, 52);
  const ids = () => packets.at(-1).slice(2).filter((_, i) => i % 5 === 0);
  assert.deepEqual(ids(), [1,2,3,4,5,6,7,8,9,10]);
  pointer("up", 264); // slot 3
  pointer("move", 0, 32, 180);
  pointer("cancel", 0);
  frame();
  assert.deepEqual(ids(), [1,2,4,5,6,7,8,9,10]);
  pointer("down", 4097, 200, 201);
  assert.deepEqual(ids().sort((a, b) => a - b), [1,2,3,4,5,6,7,8,9,10]);
  pointer("cancel", 4097);
  assert.deepEqual(packets.at(-1), cancelled);
});

test("stationary fingers refresh a held press every 50ms, never after release or cancellation", async t => {
  const { pointer, packets, tick, frame } = await viewer(t);
  tick(1000);
  assert.equal(packets.length, 0);
  pointer("down", 1, 200, 200);
  tick(49);
  assert.equal(packets.length, 1);
  tick(1);
  assert.deepEqual(packets[1], packets[0]);
  tick(35);
  pointer("move", 1, 42, 210);
  frame();
  tick(49);
  assert.equal(packets.length, 3);
  tick(1);
  assert.deepEqual(packets[3], packets[2]);
  pointer("up", 1);
  tick(250);
  assert.equal(packets.length, 5);
  assert.deepEqual(packets.at(-1), allUp);
  pointer("down", 2, 60, 120);
  pointer("cancel", 2);
  tick(250);
  assert.equal(packets.length, 7);
  assert.deepEqual(packets.at(-1), cancelled);
});

test("tablet cancels an interrupted gesture once, dropping deferred moves and orphaned ups", async t => {
  const v = await viewer(t);
  const { controls, pointer, packets, frame, tick, captures, window } = v;
  for (const interrupt of [
    () => pointer("lost", 7),
    () => pointer("cancel", 7),
    () => { captures.clear(); pointer("leave", 7); },
    () => pointer("up", 7, 70, 120, {}, window),
    () => window.dispatchEvent(new Event("blur")),
    () => window.dispatchEvent(new Event("orientationchange")),
    () => controls.command({ type: "release" }),
    () => controls.command({ type: "resetZoom" }),
    () => controls.setLayout({ active: 2, displays: [{ id: 2, width: 1200, scale: 1 }] }),
    () => controls.command({ type: "touch", mode: "mouseRelative" }),
    () => controls.setLive(false),
  ]) {
    packets.length = 0;
    pointer("down", 7, 150, 160);
    pointer("down", 9, 250, 170);
    pointer("move", 9, 300, 180);
    pointer("leave", 7); // capture retained across an edge
    assert.equal(packets.length, 2);
    interrupt();
    controls.setLive(true);
    controls.command(tablet);
    pointer("up", 7);
    pointer("lost", 9);
    pointer("up", 9);
    frame();
    tick(900);
    await Promise.resolve();
    assert.deepEqual(packets.slice(2), [cancelled], String(interrupt));
  }
});

test("tablet requires an explicit writable Windows handshake and painted video in this session", async t => {
  const { controls, pointer, packets, tick } = await viewer(t);
  controls.setLive(false);
  pointer("down", 90, 90, 160);
  tick(60);
  controls.setLive(true);
  pointer("move", 90, 130, 190);
  pointer("up", 90);
  tick(55);
  assert.deepEqual(packets, []);
  for (const next of [
    { ...hello, nativeTouch: false }, { ...hello, nativeTouch: undefined },
    { ...hello, nativeTouch: "true" }, { ...hello, platform: "linux" },
    { ...hello, viewOnly: true }, { ...hello, viewOnly: undefined },
  ]) {
    controls.setLive(false);
    controls.setup(next);
    controls.command(tablet);
    controls.setLive(true);
    packets.length = 0;
    pointer("down", 41, 20, 250);
    tick(75);
    pointer("up", 41);
    await Promise.resolve();
    if (next.viewOnly) assert.deepEqual(packets, []);
    else assert.ok(packets.length && packets.every(p => p[0] === 0x20));
  }
});

test("tablet cancels delayed paste, hides the trackpad cursor, and leaves hardware keys and legacy touch intact", async t => {
  const { controls, pointer, get, packets, ack, aborted, frame, tick } = await viewer(t);
  const cursor = get("tp-cursor");
  controls.command({ type: "touch", mode: "localCursor" });
  assert.equal(cursor.classList.contains("hidden"), false);
  controls.command(tablet);
  frame();
  assert.equal(cursor.classList.contains("hidden"), true);
  assert.equal(get("mouse").classList.contains("hidden"), true);
  controls.command({ type: "shortcut", action: "paste" });
  controls.command({ type: "shortcut", action: "escape" });
  assert.equal(aborted(), 1);
  controls.command({ type: "shortcut", action: "paste" });
  pointer("down", 9, 80, 210);
  assert.equal(aborted(), 2);
  ack();
  controls.command(tablet); // duplicate state reports are not interruptions
  pointer("up", 9);
  tick(120);
  await Promise.resolve();
  assert.equal(packets.length, 3);
  assert.deepEqual([packets[0][0], packets[0][1], packets[0][13]], [0x20, Input.KEY_DOWN, Input.KEY_UP]);
  assert.equal(packets[1][0], 0x21);
  assert.deepEqual(packets[2], allUp);
  packets.length = 0;
  controls.command({ type: "touch", mode: "touch" });
  pointer("down", 11, 80, 210);
  pointer("up", 11, 80, 210);
  await Promise.resolve();
  assert.equal(packets.length, 1);
  assert.equal(packets[0][0], 0x20);
  assert.deepEqual(packets[0].slice(1).filter((_, i) => i % 12 === 0), [Input.MOVE, Input.DOWN, Input.UP]);
});

test("a mouse takes over a held contact without letting heartbeats press again", async t => {
  const { controls, packets, pointer, tick, frame } = await viewer(t);
  pointer("down", 19, 280, 155);
  pointer("move", 19, 260, 155);
  pointer("down", 1, 202, 192, { pointerType: "mouse" });
  pointer("up", 1, 202, 192, { pointerType: "mouse" });
  pointer("up", 19, 260, 155);
  frame();
  tick(500);
  await Promise.resolve();
  assert.deepEqual(packets[1], cancelled);
  assert.ok(packets.length > 2 && packets.slice(2).every(p => p[0] === 0x20));
  packets.length = 0;
  pointer("down", 20, 240, 131);
  controls.command({ type: "mouse", mode: "relative" });
  tick(350);
  assert.equal(packets.length, 2);
  assert.deepEqual(packets[1], cancelled);
});

test("an OS touch cancellation with a missing pointerup or a reused primary cannot strand a contact", async t => {
  const { packets, window, pointer, tick } = await viewer(t);
  pointer("down", 1, 200, 110);
  pointer("down", 2, 200, 120);
  window.dispatchEvent(Object.assign(new Event("touchcancel"), { touches: [{}] }));
  tick(250);
  assert.equal(packets.length, 3);
  assert.deepEqual(packets.at(-1), cancelled);
  pointer("up", 2);
  pointer("down", 17, 10, 121);
  pointer("down", 21, 320, 272, { isPrimary: true });
  assert.deepEqual(packets.at(-2), cancelled);
  assert.deepEqual(packets.at(-1).slice(0,3), [0x21,0,1]);
  pointer("up", 21);
  tick(250);
  assert.deepEqual(packets.at(-1), allUp);
});

test("a physical modifier spans a tablet gesture in wire order and stays held until its own keyup", async t => {
  const { packets, window, pointer, tick } = await viewer(t);
  const ctrl = down => window.dispatchEvent(Object.assign(new Event(down ? "keydown" : "keyup"), {
    code: "ControlLeft", key: "Control", ctrlKey: down,
  }));
  ctrl(true);
  pointer("down", 3, 144, 210);
  tick(50);
  pointer("up", 3);
  await Promise.resolve();
  assert.equal(packets.length, 4);
  assert.deepEqual(packets[0].slice(0, 2), [0x20, Input.KEY_DOWN]);
  assert.equal(packets[1][0], 0x21);
  assert.deepEqual(packets[2], packets[1]);
  assert.deepEqual(packets[3], allUp);
  ctrl(false);
  await Promise.resolve();
  assert.equal(packets.length, 5);
  assert.deepEqual(packets[4].slice(0, 2), [0x20, Input.KEY_UP]);
  assert.deepEqual(packets[4].slice(2), packets[0].slice(2));
});

function pointerActions(packets) {
  const actions = [];
  for (const p of packets) {
    assert.equal(p[0], 0x20);
    for (let i = 1; i < p.length; i += 12) actions.push([p[i], p[i + 1]]);
  }
  return actions;
}

for (const mode of ["pointAndDrag", "mouseRelative"]) {
  test(mode + " cancels the previous long press on hardware mouse, wheel or pen takeover", async t => {
    const { controls, packets, pointer, tick, screens, frame } = await viewer(t);
    controls.command({ type: "touch", mode });
    for (const tool of ["wheel", "mouse", "pen", "move"]) {
      packets.length = 0;
      pointer("down", 18, 135, 122);
      tick(35);
      if (tool === "wheel") {
        screens.dispatchEvent(Object.assign(new Event("wheel", { cancelable: true }),
          { clientX: 330, clientY: 192, deltaX: 0, deltaY: 60, deltaMode: 0 }));
      } else if (tool === "move") {
        pointer("move", 2, 330, 192, { pointerType: "mouse", movementX: 41 });
      } else {
        pointer("down", 2, 330, 192, { pointerType: tool, buttons: 1, twist: 0, pressure: 1 });
        pointer("up", 2, 330, 192, { pointerType: tool, buttons: 0, twist: 0, pressure: 0 });
      }
      tick(550);
      pointer("move", 18, 186, 122);
      pointer("up", 18, 186, 122);
      frame();
      await Promise.resolve();
      const clicks = pointerActions(packets).filter(([type]) => type === Input.DOWN || type === Input.UP);
      assert.deepEqual(clicks, tool === "mouse" || tool === "pen" ? [[Input.DOWN, 0], [Input.UP, 0]] : [], tool);
    }
  });
  test(mode + " releases a drag before moving to a physical mouse click and ignores the late touch end", async t => {
    const { controls, packets, pointer, tick, frame } = await viewer(t);
    controls.command({ type: "touch", mode });
    pointer("down", 16, 110, 168);
    if (mode === "pointAndDrag") pointer("move", 16, 130, 168);
    else tick(510);
    pointer("down", 2, 340, 240, { pointerType: "mouse" });
    pointer("up", 16, 132, 168);
    pointer("up", 2, 340, 240, { pointerType: "mouse" });
    frame();
    await Promise.resolve();
    const types = pointerActions(packets).map(([k]) => k);
    assert.deepEqual(types.filter(k => k !== Input.MOVE), [Input.DOWN, Input.UP, Input.DOWN, Input.UP]);
    assert.ok(types.slice(types.indexOf(Input.UP) + 1, types.lastIndexOf(Input.DOWN)).includes(Input.MOVE));
  });
}

// Pointer, touch, keyboard and clipboard input → remote input events.

import { Input, penFields, textEvents } from './proto.js';
import { MAC_KEYCODES, NAV_KEYS, charToKey, physicalCode, shortcutLayout, KVK_SHIFT } from './keymap.js';
import { pointsPerPx, scrollBatcher, wheelPixels } from './scroll.js';

const LONG_PRESS_MS = 500;
const TAP_SLOP_PX = 10;
// Trackpad mode: a tap is shorter than this, a second tap this soon (and close) can drag.
const TAP_MAX_MS = 250;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_SLOP_PX = 40;
// Cursor speed: finger movement × gain × (1 + min(max, speed × accel)).
const TRACKPAD_GAIN = 1.25;
const TRACKPAD_ACCEL = 1.1;
const TRACKPAD_ACCEL_MAX = 2.2;
/** How far inside a picture's far edges the trackpad cursor stops, in CSS pixels. */
const EDGE = 0.01;
const MAX_ZOOM = 5;
/** How long the view takes to ease to where an agent acts. */
const FOLLOW_MS = 420;
const KEYBOARD_MS = 260; // the view making room for an on-screen keyboard
const KEYBOARD_MARGIN_PX = 48; // what is typed in stays this far from the edges of what is visible
// A two-finger gesture becomes a pinch once the finger spread changes this much.
const PINCH_THRESHOLD = 0.08;
const MODIFIER_CODES = ['MetaLeft', 'MetaRight', 'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight', 'ControlLeft', 'ControlRight'];
const MODIFIER_KEYCODES = new Set(MODIFIER_CODES.map((c) => MAC_KEYCODES[c]));
const SHIFT_KEYCODES = [MAC_KEYCODES.ShiftLeft, MAC_KEYCODES.ShiftRight];

/**
 * @param canvas      the video canvas
 * @param keySink     hidden textarea that holds keyboard focus (and summons the iPad keyboard)
 * @param send        (kind, fields) => void, sends one input event
 * @param localShortcut (keydown) => action | undefined, Glass's own shortcuts (viewer-keys.js)
 * @param onLocalShortcut (action) => void, runs one
 */
export function attachInput({
  screens, keySink, send: sendNow, sendTouch, onPaste, localShortcut = () => undefined, onLocalShortcut, swapCmdOption = false,
  modifiers = new Map(), mouseButtons = new Map(), onUnsupportedText = () => {}, onUnknownShortcut = () => {},
  ctrlAsCmd = true, pcKeyboard = false, macViewer = /Macintosh|Mac OS X/.test(navigator.userAgent), onZoom, onResize = () => {},
}) {
  // With iPadOS set to turn the physical ⌘ key into ⌥ (so it can't claim ⌘Tab etc.),
  // swap them back here so the Mac gets the keys the user actually pressed.
  let swap = swapCmdOption;
  const SWAPPED = {
    MetaLeft: 'AltLeft', MetaRight: 'AltRight', AltLeft: 'MetaLeft', AltRight: 'MetaRight',
  };
  // iPadOS claims these ⌘ shortcuts before any page sees them, so Ctrl+<key> stands in:
  // the Mac receives ⌘ for the rest of that chord (holding Ctrl and tapping Tab cycles apps).
  let remapCtrl = ctrlAsCmd;
  let cmdForCtrl = false; // a Ctrl key stands in for ⌘, until the last one is released
  const CMD = MAC_KEYCODES.MetaLeft;
  const CTRL_KEYCODES = [MAC_KEYCODES.ControlLeft, MAC_KEYCODES.ControlRight];
  const COMMAND_KEYS = [MAC_KEYCODES.MetaLeft, MAC_KEYCODES.MetaRight, ...CTRL_KEYCODES];
  const stolenByIPad = (code, shift) =>
    code === 'Tab' || code === 'Space' || (code === 'KeyH' && !shift) ||
    (shift && ['Digit3', 'Digit4', 'Digit5'].includes(code));

  // Map physical modifier pairs consistently through key-down and release.
  let pc = pcKeyboard;
  const PC = {
    ControlLeft: 'MetaLeft', ControlRight: 'MetaRight', MetaLeft: 'ControlLeft', MetaRight: 'ControlRight',
  };

  // Cmd/Ctrl swapping can work in either direction when the controller requests it.
  let macHost = true;
  let windowsHost = false;
  let linuxHost = false;
  // Older hosts do not advertise direct text input. Keep their IME path.
  let viewerTyping;
  const characterMode = () => macViewer && windowsHost && viewerTyping && !modifiers.size;
  const hostCode = code => (pc ? PC[code] : macHost && swap ? SWAPPED[code] : undefined) ?? code;
  const codeOf = e => hostCode(physicalCode(e));
  const cmdHeld = (e) => (!macHost ? e.metaKey : pc ? e.ctrlKey : swap ? e.altKey : e.metaKey);
  // Each canvas shows one host stream (data-stream) and is letterboxed by
  // `object-fit: contain`; pointer positions map into the video's content box. Rects are
  // cached and dropped on resize, so pointer events never force a layout read.
  const videoSizes = []; // stream -> { width, height }
  const rects = new Map(); // canvas -> content rect
  let pictures; // viewport coordinates before the CSS zoom transform
  const resize = new ResizeObserver(() => {
    reflow();
    onResize();
  });
  const streamOf = (canvas) => Number(canvas.dataset.stream);
  // A display is a canvas (WebTransport) or a <video> (remote, over WebRTC).
  const canvasOf = (e) => e.target?.closest?.('#screens > [data-stream]') ?? undefined;

  function contain(size, r) {
    const scale = Math.min(r.width / size.width, r.height / size.height);
    const w = size.width * scale;
    const h = size.height * scale;
    return { left: r.left + (r.width - w) / 2, top: r.top + (r.height - h) / 2, width: w, height: h };
  }
  function contentRect(canvas) {
    let rect = rects.get(canvas);
    const size = videoSizes[streamOf(canvas)];
    if (rect || !size) return rect;
    rect = contain(size, canvas.getBoundingClientRect());
    if (!screens.style.transition) rects.set(canvas, rect);
    return rect;
  }

  // Pointer lock (Capture mouse): relative motion only, the local position means nothing.
  let locked = false;

  // Scrolling goes in the host's desktop points (what a display's `points_width` counts),
  // so content moves as far as the fingers did whatever size it's shown at. One send a frame.
  const pointsWidths = []; // stream -> width in desktop points
  const scrolls = scrollBatcher((a, b) => sendNow(Input.SCROLL, { a, b }));
  function scrollBy(dx, dy, canvas) {
    const k = canvas ? pointsPerPx(pointsWidths[streamOf(canvas)] ?? videoSizes[streamOf(canvas)]?.width, contentRect(canvas)?.width) : 1;
    scrolls.add(dx * k, dy * k);
  }
  // Moves don't wait for a pending scroll; clicks and keys go after it.
  const UNBATCHED = new Set([Input.MOVE, Input.MOVE_BY, Input.PEN]);
  const send = (kind, fields) => {
    if ((kind === Input.KEY_DOWN || kind === Input.KEY_UP) && modifiers.has(fields.keycode)) return;
    if (!UNBATCHED.has(kind)) scrolls.flush();
    sendNow(kind, fields);
  };

  function sendMove(x, y, canvas) {
    if (locked) return;
    const rect = canvas && contentRect(canvas);
    if (!rect || !rect.width || !rect.height) return;
    const unit = v => Math.min(1, Math.max(0, v));
    send(Input.MOVE, { button: streamOf(canvas), a: unit((x - rect.left) / rect.width), b: unit((y - rect.top) / rect.height) });
  }

  function prepareSink() {
    // UIKit skips deleteBackward on an empty text view. Keep a local zero-width
    // character behind the caret so every backspace reaches beforeinput.
    keySink.value = '\u200b';
    keySink.setSelectionRange(1, 1);
  }
  function focusKeys() {
    // Refocus with a text keyboard even if a hardware keyboard had focus first.
    if (document.activeElement === keySink) {
      discardComposition();
      keySink.blur();
    }
    keySink.inputMode = 'text';
    prepareSink();
    keySink.focus({ preventScroll: true });
  }

  // ---- Pen (Apple Pencil, stylus): pressure and tilt ride ahead of each mouse event ----

  let penNear = false;
  let lastPen = '';
  /** Tilt in degrees toward +x and +y, from tiltX/Y or (Safari) altitude and azimuth. */
  function tiltOf(e) {
    if (e.tiltX || e.tiltY || e.altitudeAngle === undefined) return [e.tiltX ?? 0, e.tiltY ?? 0];
    // Upright (altitude π/2) is no tilt.
    const t = Math.tan(e.altitudeAngle);
    if (!t || t > 1e6) return [0, 0];
    const deg = (r) => (r * 180) / Math.PI;
    return [deg(Math.atan(Math.cos(e.azimuthAngle) / t)), deg(Math.atan(Math.sin(e.azimuthAngle) / t))];
  }
  /** Sends the pen's state if it changed; `e` null when it leaves. */
  function sendPen(e) {
    const near = Boolean(e);
    let fields;
    if (near) {
      const [tiltX, tiltY] = tiltOf(e);
      // Hovering (Pencil hover, M2 iPads) touches nothing: no pressure.
      const pressure = e.buttons & 1 ? e.pressure : 0;
      fields = penFields({ near, pressure, tiltX, tiltY, twist: e.twist ?? 0 });
    } else {
      if (!penNear) return;
      fields = penFields({ near: false });
    }
    penNear = near;
    const key = `${fields.button}|${fields.keycode}|${fields.a.toFixed(3)}|${Math.round(fields.b)}`;
    if (key === lastPen) return;
    lastPen = key;
    send(Input.PEN, fields);
  }
  /** A non-pen pointer took over (mouse, finger): the pen isn't near any more. */
  function penGone(e) {
    if (penNear && e.pointerType !== 'pen') sendPen(null);
  }

  // ---- Mouse, trackpad and pen: direct mapping ----

  const buttons = new Set(); // pressed on the host by a mouse or pen

  /** `pointerup` means no button is left down, whichever it names. */
  function releaseButtons() {
    for (const button of buttons) send(Input.UP, { button });
    buttons.clear();
  }

  const moveEvent = 'onpointerrawupdate' in window ? 'pointerrawupdate' : 'pointermove';
  screens.addEventListener(moveEvent, (e) => {
    if (tablet && e.pointerType === 'touch') return;
    if (e.pointerType !== 'touch' && (touches.size || contacts.size || lastTap)) {
      // A stationary hover can accompany a touch. Do not let it reposition
      // an active drag. Real mouse motion or a pen takes ownership first.
      if (e.pointerType !== 'pen' && !e.movementX && !e.movementY && !e.buttons) return;
      endGestures();
    }
    if (locked) {
      if (e.movementX || e.movementY) send(Input.MOVE_BY, { a: e.movementX, b: e.movementY });
      return;
    }
    penGone(e);
    if (e.pointerType === 'pen') {
      // Every sample the pen took since the last event, for smooth strokes.
      const canvas = canvasOf(e);
      // (pointerrawupdate has none: it is already every sample.)
      const samples = e.getCoalescedEvents?.() ?? [];
      for (const c of samples.length ? samples : [e]) {
        sendPen(c);
        sendMove(c.clientX, c.clientY, canvas);
      }
      return;
    }
    if (e.pointerType !== 'touch') sendMove(e.clientX, e.clientY, canvasOf(e));
  }, { passive: true });
  screens.addEventListener('pointerdown', (e) => {
    const canvas = canvasOf(e);
    if (!canvas) return;
    e.preventDefault();
    if (e.pointerType !== 'touch' && (e.button < 0 || e.button > 2)) return;
    if (e.pointerType !== 'touch') endGestures();
    else if (buttons.size) return;
    if (trackpad && e.pointerType === 'touch') return tpDown(e, canvas);
    if (!locked || e.pointerType === 'touch') {
      const r = contentRect(canvas);
      if (!r) return;
      const outside = e.clientX < r.left || e.clientY < r.top || e.clientX >= r.left + r.width || e.clientY >= r.top + r.height;
      if (tablet && e.pointerType === 'touch') return tabletDown(e, canvas, r, outside);
      if (e.pointerType === 'touch') return touchDown(e, canvas, outside);
      if (outside) return;
    }
    // Don't focus the key sink here: iPad Safari leaves fullscreen when a text field takes
    // focus, and hardware keys reach the window without it.
    if (!locked) try { canvas.setPointerCapture(e.pointerId); } catch {}
    penGone(e);
    if (e.pointerType === 'pen') sendPen(e);
    sendMove(e.clientX, e.clientY, canvas);
    buttons.add(e.button);
    send(Input.DOWN, { button: e.button });
  });
  screens.addEventListener('pointerup', (e) => {
    e.preventDefault();
    if (tablet && e.pointerType === 'touch') return tabletUp(e);
    if (e.pointerType === 'touch') return trackpad ? tpUp(e) : touchUp(e);
    if (e.pointerType === 'pen') sendPen(e);
    sendMove(e.clientX, e.clientY, canvasOf(e));
    releaseButtons();
  });
  function cancelPointer(e) {
    if (contacts.has(e.pointerId)) return cancelTouch();
    if (e.pointerType === 'touch') {
      if (touches.has(e.pointerId)) (trackpad ? tpUp : touchUp)(e, true);
      return;
    }
    releaseButtons();
    if (e.pointerType === 'pen') sendPen(null);
  }
  screens.addEventListener('pointercancel', cancelPointer);
  // An OS gesture can take capture without delivering a final up to the page.
  // Keep a captured drag active beyond the edge and across display boundaries.
  screens.addEventListener('lostpointercapture', cancelPointer);
  screens.addEventListener('pointerleave', (e) => {
    if (!shown().some(canvas => canvas.hasPointerCapture?.(e.pointerId))) cancelPointer(e);
  });
  // A pointer that ended away from the screens (capture failed, or the display under it went)
  // never reaches the handlers above: don't leave it pressed.
  for (const type of ['pointerup', 'pointercancel']) {
    window.addEventListener(type, (e) => {
      if (!screens.contains(e.target)) cancelPointer(e);
    }, true);
  }
  screens.addEventListener('contextmenu', (e) => e.preventDefault());
  screens.addEventListener('wheel', (e) => {
    const canvas = canvasOf(e);
    endGestures();
    // Point at the screen being scrolled first, so the scroll lands on that display.
    sendMove(e.clientX, e.clientY, canvas);
    const { dx, dy } = wheelPixels(e);
    scrollBy(dx, dy, canvas);
    e.preventDefault();
  }, { passive: false });

  // ---- Native Windows tablet mode ----
  // DOM pointer IDs are unbounded. Retain a small stable slot per active
  // contact. The host releases every slot missing from the next snapshot.
  let tablet = false, contactFrame, contactTimer;
  const contacts = new Map();
  const coordinate = x => Math.round(Math.min(1, Math.max(0, x)) * 65535);

  function publishTouch(cancelled = false) {
    clearTimeout(contactTimer);
    if (contactFrame !== undefined) cancelAnimationFrame(contactFrame);
    contactFrame = undefined;
    if (!sendTouch(contacts, cancelled)) contacts.clear();
    // Windows requires updates even when a held finger isn't moving.
    if (contacts.size) contactTimer = setTimeout(publishTouch, 50);
  }

  function cancelTouch() {
    if (!contacts.size) return;
    contacts.clear();
    publishTouch(true);
  }

  // Some OS gestures interrupt the entire sequence without a pointerup
  // for every contact. Never keep the last unreachable contact alive.
  function checkContacts(e) {
    if (contacts.size > e.touches.length) cancelTouch();
  }
  for (const event of ['touchend', 'touchcancel']) {
    window.addEventListener(event, checkContacts, { capture: true, passive: true });
  }

  function tabletDown(e, canvas, r, outside) {
    if (contacts.has(e.pointerId) || e.isPrimary) cancelTouch();
    if (outside || contacts.size >= 10 || !r.width || !r.height ||
        !Number.isFinite(e.clientX) || !Number.isFinite(e.clientY)) return;
    const busy = new Set([...contacts.values()].map(c => c.id));
    let id = 1;
    while (busy.has(id)) id++;
    try { canvas.setPointerCapture(e.pointerId); } catch {}
    const y = (e.clientY - r.top) / r.height;
    if (!contacts.size) tapped = { stream: streamOf(canvas), y };
    contacts.set(e.pointerId, { id, canvas, x: coordinate((e.clientX - r.left) / r.width), y: coordinate(y) });
    scrolls.flush();
    publishTouch();
  }

  function tabletMove(e) {
    const c = contacts.get(e.pointerId);
    if (!c) return;
    const r = contentRect(c.canvas);
    if (!r?.width || !r.height || !Number.isFinite(e.clientX) || !Number.isFinite(e.clientY)) return cancelTouch();
    const x = coordinate((e.clientX - r.left) / r.width);
    const y = coordinate((e.clientY - r.top) / r.height);
    if (x === c.x && y === c.y) return;
    c.x = x;
    c.y = y;
    // A single Android MotionEvent can arrive as one pointermove per
    // finger. Send the coherent positions together before the next paint.
    contactFrame ??= requestAnimationFrame(() => publishTouch());
  }

  function tabletUp(e) {
    if (!contacts.has(e.pointerId)) return;
    if (Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) tabletMove(e);
    if (contactFrame !== undefined) publishTouch();
    if (contacts.delete(e.pointerId)) publishTouch();
  }

  // ---- Touch: tap = click, drag = drag, long-press = right-click, two fingers = scroll ----

  const touches = new Map(); // pointerId -> { x, y }
  let gesture; // { startX, startY, pressed, scrolling, done, longTimer }

  function centroid() {
    let x = 0;
    let y = 0;
    for (const t of touches.values()) { x += t.x; y += t.y; }
    return { x: x / touches.size, y: y / touches.size };
  }

  function touchDown(e, canvas, outside) {
    // Capture can throw (e.g. a pointer the browser already considers gone); tracking the
    // gesture matters more than capture.
    try { canvas.setPointerCapture(e.pointerId); } catch {}
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touches.size === 1) {
      // A pinch can straddle the letterbox. Track a finger there for zoom
      // without turning its partner into an accidental one-finger click or drag.
      if (outside) {
        gesture = { canvas, scrolling: true, outside: true };
        return;
      }
      const rect = contentRect(canvas);
      tapped = { stream: streamOf(canvas), y: (e.clientY - rect.top) / rect.height };
      sendMove(e.clientX, e.clientY, canvas);
      gesture = { canvas, startX: e.clientX, startY: e.clientY, pressed: false, scrolling: false, done: false };
      // A left press can already activate a control on the host. Commit it only
      // when a drag starts or a tap ends, never on the way to a long press.
      gesture.longTimer = setTimeout(() => {
        send(Input.DOWN, { button: 2 });
        send(Input.UP, { button: 2 });
        gesture.done = true;
      }, LONG_PRESS_MS);
    } else if (gesture && !gesture.done) {
      clearTimeout(gesture.longTimer);
      if (gesture.outside && !outside) {
        gesture.outside = false;
        sendMove(e.clientX, e.clientY, canvas);
      }
      if (gesture.pressed) send(Input.UP, { button: 0 });
      gesture.pressed = false;
      gesture.scrolling = true;
      if (touches.size > 2) gesture.done = true;
      gesture.two = gesture.done ? undefined : startPair();
    }
  }

  // ---- Local zoom (pinch): scales the remote screens on this device only ----

  const zoom = { s: 1, x: 0, y: 0 };

  // The page left visible above the on-screen keyboard and mouse buttons.
  // The picture can go higher than its own edge, so the last row is reachable.
  let visible;
  let tapped; // field being typed in, relative to the remote picture
  let lifted; // { from, to }: the view before the keyboard moved it, and where that put it

  // Pan within the picture, excluding letterboxing. A zoomed 16:9 desktop on a
  // portrait phone can otherwise be moved entirely out of the viewport.
  function constrain(value, start, end, offset, size, s) {
    const lo = end - (offset + size) * s;
    const hi = start - offset * s;
    return lo > hi ? (lo + hi) / 2 : Math.min(hi, Math.max(lo, value));
  }
  function clampX(x, s = zoom.s) {
    const areas = areasNow();
    const w = screens.clientWidth;
    const a = areas.length === 1 && areas[0];
    return constrain(x, 0, w, a ? a.x : 0, a ? a.w : w, s);
  }
  function clampY(y, s = zoom.s) {
    const areas = areasNow();
    const h = screens.clientHeight;
    const a = areas.length === 1 && areas[0];
    return constrain(y, visible?.top ?? 0, Math.min(h, visible?.bottom ?? h), a ? a.y : 0, a ? a.h : h, s);
  }

  /**
   * The on-screen keyboard came up (or changed size), leaving `area` visible, or went away
   * (undefined). Up: what was tapped slides into view if it isn't. Away: the view goes back,
   * unless it has been moved since.
   */
  function setVisible(area) {
    if (area?.top === visible?.top && area?.bottom === visible?.bottom) return;
    visible = area;
    const untouched = lifted && zoom.s === lifted.to.s && zoom.x === lifted.to.x && zoom.y === lifted.to.y;
    if (!area) {
      const to = untouched ? lifted.from : { ...zoom, y: clampY(zoom.y) };
      lifted = undefined;
      if (to.y !== zoom.y) easeTo(to, KEYBOARD_MS);
      return;
    }
    const areas = areasNow();
    const field = tapped && areas.find(a => streamOf(a.canvas) === tapped.stream);
    if (!areas.length) return;
    const target = trackpad && !Number.isNaN(cursor.y) ? cursor.y
      : field ? field.y + field.h * tapped.y : areas[0].y + areas[0].h / 2;
    const y = zoom.y + target * zoom.s;
    const room = area.bottom - area.top;
    const margin = Math.min(KEYBOARD_MARGIN_PX, room * 0.25);
    const inView = y >= area.top + margin && y <= area.bottom - margin;
    const to = { ...zoom, y: clampY(inView ? zoom.y : area.top + room * 0.6 - target * zoom.s) };
    if (to.y === zoom.y) return;
    lifted = { from: untouched ? lifted.from : { ...zoom }, to };
    easeTo(to, KEYBOARD_MS);
  }

  function spread() {
    const [a, b] = [...touches.values()];
    return b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  }

  // Android delivers the two coordinates of one motion in separate pointer
  // events. Looking at just the first makes a parallel swipe look like a pinch.
  function startPair() {
    const c = centroid();
    return { c, last: c, spread: spread(), zoom: { ...zoom } };
  }
  function movePair(pair, id) {
    if (pair.frame !== undefined) {
      if (pair.id !== id) flushPair(pair);
      return;
    }
    pair.id = id;
    // If only one finger moves, use the other finger as a stationary anchor.
    pair.frame = requestAnimationFrame(() => flushPair(pair));
  }
  function flushPair(pair, cancelled = false) {
    if (pair?.frame === undefined) return;
    cancelAnimationFrame(pair.frame);
    pair.frame = undefined;
    if (cancelled || touches.size !== 2 || pair !== (trackpad ? tp : gesture)?.two) return;
    const c = centroid();
    const ratio = spread() / (pair.spread || 1);
    if (!pair.mode) {
      if (Math.abs(ratio - 1) > PINCH_THRESHOLD) pair.mode = 'zoom';
      else if (Math.hypot(c.x - pair.c.x, c.y - pair.c.y) > TAP_SLOP_PX) {
        pair.mode = !trackpad && pair.zoom.s > 1 ? 'zoom' : 'scroll';
      }
    }
    if (pair.mode === 'zoom') {
      zoomTo(pair.zoom.s * ratio, c, pair);
    } else if (pair.mode === 'scroll' && (trackpad || !gesture.outside)) {
      scrollBy(pair.last.x - c.x, pair.last.y - c.y, trackpad ? sendCursor() : gesture.canvas);
    }
    if (pair.mode) pair.last = c;
  }

  /** Scale `s` around the fingers: the point that was under `c0` ends up under `c`. */
  function zoomTo(s, c, start) {
    userZoomed = performance.now();
    screens.style.transition = '';
    s = Math.min(MAX_ZOOM, Math.max(1, s));
    const px = (start.c.x - start.zoom.x) / start.zoom.s;
    const py = (start.c.y - start.zoom.y) / start.zoom.s;
    // Keep the screens covering the viewport: no panning past the edges.
    zoom.s = s;
    zoom.x = clampX(c.x - px * s, s);
    zoom.y = clampY(c.y - py * s, s);
    applyZoom();
  }

  function applyZoom() {
    screens.style.transform = zoom.s === 1 && !zoom.y ? '' : `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.s})`;
    rects.clear();
    onZoom?.(zoom.s);
    drawCursor();
  }

  function resetZoom() {
    cancelTouch();
    userZoomed = performance.now();
    screens.style.transition = '';
    // With the keyboard up, what's being typed in stays in view.
    Object.assign(zoom, { s: 1, x: 0, y: visible ? clampY(zoom.y, 1) : 0 });
    applyZoom();
  }

  // ---- Following an agent: the view eases to where it acts ----

  let userZoomed = -Infinity; // when this person last zoomed or panned (following gives way)
  let easeTimer;

  /** Moves the view to `to` ({s, x, y}) over `ms`; a gesture cuts it short. */
  function easeTo(to, ms = FOLLOW_MS) {
    screens.style.transition = `transform ${ms}ms cubic-bezier(0.16, 1, 0.3, 1)`;
    Object.assign(zoom, to);
    applyZoom();
    clearTimeout(easeTimer);
    easeTimer = setTimeout(() => {
      screens.style.transition = '';
      // Picture positions read mid-move are stale.
      rects.clear();
    }, ms + 30);
    return ms;
  }

  /**
   * Shows client point `c` (where it is on the screen now) at zoom `s`: centred, unless
   * the view is already there and has it comfortably inside. Returns how long the move
   * takes (0: none).
   */
  function focusOn(c, s) {
    s = Math.min(MAX_ZOOM, Math.max(1, s));
    const w = screens.clientWidth;
    const h = screens.clientHeight;
    if (Math.abs(zoom.s - s) < 0.05) {
      const m = Math.min(w, h) * 0.22;
      if (c.x > m && c.x < w - m && c.y > m && c.y < h - m) return 0;
    }
    const p = fromClient(c);
    const x = clampX(w / 2 - p.x * s, s);
    const y = clampY(h / 2 - p.y * s, s);
    return easeTo({ s, x, y });
  }

  screens.addEventListener('pointermove', (e) => {
    if (tablet && e.pointerType === 'touch') return tabletMove(e);
    if (trackpad && e.pointerType === 'touch') return tpMove(e);
    if (e.pointerType !== 'touch' || !touches.has(e.pointerId) || !gesture) return;
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (gesture.scrolling) {
      if (gesture.two && touches.size === 2) movePair(gesture.two, e.pointerId);
      return;
    }
    if (gesture.done) return;
    const moved = Math.hypot(e.clientX - gesture.startX, e.clientY - gesture.startY) > TAP_SLOP_PX;
    if (!gesture.pressed) {
      if (!moved) return;
      clearTimeout(gesture.longTimer);
      gesture.pressed = true;
      send(Input.DOWN, { button: 0 });
    }
    sendMove(e.clientX, e.clientY, gesture.canvas);
  }, { passive: true });

  function touchUp(e, cancelled = false) {
    flushPair(gesture?.two, cancelled);
    if (!touches.delete(e.pointerId)) return;
    // Snap back to 1× when a pinch ends just above it.
    if (touches.size === 0 && gesture?.two?.mode === 'zoom' && zoom.s < 1.05) resetZoom();
    if (!gesture || touches.size > 0) return;
    clearTimeout(gesture.longTimer);
    if (!gesture.done && !gesture.scrolling && !cancelled) {
      if (!gesture.pressed) send(Input.DOWN, { button: 0 });
      send(Input.UP, { button: 0 });
    } else if (gesture.pressed && !gesture.done) {
      send(Input.UP, { button: 0 });
    }
    gesture = undefined;
  }

  // ---- Trackpad mode: the screen is a laptop trackpad for a cursor ----
  //
  // One finger moves the cursor (relative, with acceleration); tap clicks; double-tap and
  // hold, or a long press, drags; two-finger tap right-clicks; two fingers scroll or pinch
  // to zoom, and a zoomed view follows the cursor. The cursor is drawn here at once (the
  // video's own follows a moment later), so moving it never feels behind.

  let trackpad = false;
  const cursorEl = document.getElementById('tp-cursor');
  const cursor = { x: NaN, y: NaN }; // in the screens' own (unzoomed) coordinates
  let cursorPoint; // normalized remote coordinates survive rotation and soft keyboard resize
  let tp; // the gesture in progress
  let lastTap; // { t, x, y }: a second tap soon after, held, drags
  let cursorFrame;

  const toClient = (p) => ({ x: zoom.x + p.x * zoom.s, y: zoom.y + p.y * zoom.s });
  const fromClient = (c) => ({ x: (c.x - zoom.x) / zoom.s, y: (c.y - zoom.y) / zoom.s });
  const shown = () => [...screens.querySelectorAll('[data-stream]:not(.hidden)')];

  /** Each visible display's picture, in unzoomed coordinates. */
  function areasNow() {
    return pictures ??= shown().flatMap((canvas) => {
      const size = videoSizes[streamOf(canvas)];
      if (!size || !canvas.clientWidth || !canvas.clientHeight) return [];
      const r = contain(size, { left: canvas.offsetLeft, top: canvas.offsetTop,
        width: canvas.clientWidth, height: canvas.clientHeight });
      return [{ canvas, x: r.left, y: r.top, w: r.width, h: r.height }];
    });
  }

  function reflow() {
    pictures = undefined;
    rects.clear();
    if (cursorPoint) {
      const a = areasNow().find(a => streamOf(a.canvas) === cursorPoint.stream);
      if (a) {
        cursor.x = a.x + a.w * cursorPoint.x;
        cursor.y = a.y + a.h * cursorPoint.y;
      }
    }
    if (trackpad) placeCursor();
    const x = clampX(zoom.x), y = clampY(zoom.y);
    if (zoom.x !== x || zoom.y !== y) {
      zoom.x = x;
      zoom.y = y;
      applyZoom();
    }
    // A rotation can put the same normalized point past either edge of a
    // zoomed picture. Pan to it without sending a move to the host.
    if (trackpad && !Number.isNaN(cursor.x)) {
      const point = toClient(cursor);
      if (point.x < 0 || point.x > screens.clientWidth ||
          point.y < (visible?.top ?? 0) || point.y > (visible?.bottom ?? screens.clientHeight)) follow();
    }
    drawCursor();
  }

  /** The cursor kept on a picture: the one it's over, else the nearest. */
  function placeCursor() {
    const areas = areasNow();
    if (!areas.length) return undefined;
    if (Number.isNaN(cursor.x)) {
      cursor.x = areas[0].x + areas[0].w / 2;
      cursor.y = areas[0].y + areas[0].h / 2;
    }
    let best;
    let bestD = Infinity;
    // Up to the last row and column: on a phone one CSS pixel is a few host pixels, and
    // stopping a whole one short never reaches an auto-hidden Dock.
    for (const a of areas) {
      const x = Math.min(a.x + a.w - EDGE, Math.max(a.x, cursor.x));
      const y = Math.min(a.y + a.h - EDGE, Math.max(a.y, cursor.y));
      const d = Math.hypot(x - cursor.x, y - cursor.y);
      if (d < bestD) { bestD = d; best = { a, x, y }; }
    }
    cursor.x = best.x;
    cursor.y = best.y;
    cursorPoint = { stream: streamOf(best.a.canvas), x: (cursor.x - best.a.x) / best.a.w, y: (cursor.y - best.a.y) / best.a.h };
    return best.a.canvas;
  }

  /** Sends the cursor's position; returns the picture it's on. */
  function sendCursor() {
    const canvas = placeCursor();
    if (!canvas) return undefined;
    if (!locked) send(Input.MOVE, { button: cursorPoint.stream, a: cursorPoint.x, b: cursorPoint.y });
    return canvas;
  }

  function drawCursor() {
    if (!trackpad || Number.isNaN(cursor.x) || cursorFrame) return;
    cursorFrame = requestAnimationFrame(() => {
      cursorFrame = undefined;
      const c = toClient(cursor);
      // Flip around the arrow tip, keeping the actual click on the last
      // remote pixel even at the right and bottom edges.
      const sx = c.x + 24 > screens.clientWidth ? -1 : 1;
      const sy = c.y + 28 > (visible?.bottom ?? screens.clientHeight) ? -1 : 1;
      cursorEl.style.transform = `translate(${c.x}px, ${c.y}px) scale(${sx}, ${sy})`;
    });
  }

  /** Zoomed in: pan so the cursor stays comfortably inside the view. */
  function follow() {
    if (zoom.s <= 1 && !visible) return;
    const w = screens.clientWidth;
    const top = visible?.top ?? 0;
    const bottom = visible?.bottom ?? screens.clientHeight;
    const m = Math.min(90, w * 0.18, (bottom - top) * 0.18);
    const c = toClient(cursor);
    let { x, y } = zoom;
    if (c.x < m) x += m - c.x;
    else if (c.x > w - m) x -= c.x - (w - m);
    if (c.y < top + m) y += top + m - c.y;
    else if (c.y > bottom - m) y -= c.y - (bottom - m);
    x = clampX(x);
    y = clampY(y);
    if (x !== zoom.x || y !== zoom.y) {
      screens.style.transition = '';
      zoom.x = x;
      zoom.y = y;
      applyZoom();
    }
  }

  function moveCursorBy(dx, dy) {
    placeCursor();
    cursor.x += dx / zoom.s;
    cursor.y += dy / zoom.s;
    sendCursor();
    follow();
    drawCursor();
  }

  function tpClick(button) {
    sendCursor();
    send(Input.DOWN, { button });
    send(Input.UP, { button });
  }

  function tpStartDrag() {
    if (!tp || tp.dragging || tp.skipTap || mouseButtons.size) return;
    clearTimeout(tp.longTimer);
    tp.dragging = true;
    sendCursor();
    send(Input.DOWN, { button: 0 });
    cursorEl.classList.add('down');
  }

  function tpDown(e, canvas) {
    try { canvas.setPointerCapture(e.pointerId); } catch {}
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const now = performance.now();
    if (touches.size === 1) {
      placeCursor();
      drawCursor();
      const again = lastTap && now - lastTap.t < DOUBLE_TAP_MS && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < DOUBLE_TAP_SLOP_PX;
      lastTap = undefined;
      tp = { startX: e.clientX, startY: e.clientY, lastX: e.clientX, lastY: e.clientY, lastT: now, startT: now,
        moved: false, dragging: false, multi: false, again, skipTap: mouseButtons.size > 0 };
      // Hold still: press and hold, to drag.
      tp.longTimer = setTimeout(() => { if (tp && !tp.moved && !tp.multi) tpStartDrag(); }, LONG_PRESS_MS);
      return;
    }
    if (!tp) return;
    clearTimeout(tp.longTimer);
    tp.multi = true;
    if (touches.size > 2) tp.skipTap = true;
    tp.two = touches.size === 2 ? startPair() : undefined;
  }

  function tpMove(e) {
    if (!tp || !touches.has(e.pointerId)) return;
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (tp.two && touches.size === 2) return movePair(tp.two, e.pointerId);
    if (tp.multi) return; // a finger left over from a two-finger gesture
    const now = performance.now();
    if (!tp.moved && Math.hypot(e.clientX - tp.startX, e.clientY - tp.startY) > TAP_SLOP_PX) {
      tp.moved = true;
      clearTimeout(tp.longTimer);
      if (tp.again) tpStartDrag(); // double-tap, hold and move: drag
    }
    if (!tp.moved) return;
    // Acceleration: slow and precise when the finger is slow, quick when it flicks.
    const dx = e.clientX - tp.lastX;
    const dy = e.clientY - tp.lastY;
    const dt = Math.max(1, now - tp.lastT);
    const speed = Math.hypot(dx, dy) / dt; // px per ms
    const gain = TRACKPAD_GAIN * (1 + Math.min(TRACKPAD_ACCEL_MAX, speed * TRACKPAD_ACCEL));
    tp.lastX = e.clientX;
    tp.lastY = e.clientY;
    tp.lastT = now;
    moveCursorBy(dx * gain, dy * gain);
  }

  function tpUp(e, cancelled = false) {
    flushPair(tp?.two, cancelled);
    if (!tp || !touches.delete(e.pointerId)) return;
    if (cancelled) tp.skipTap = true;
    if (touches.size > 0) return;
    clearTimeout(tp.longTimer);
    const now = performance.now();
    if (tp.dragging) {
      sendCursor();
      send(Input.UP, { button: 0 });
      cursorEl.classList.remove('down');
    } else if (!tp.skipTap && !tp.multi && !tp.moved && now - tp.startT < TAP_MAX_MS) {
      tpClick(0);
      lastTap = { t: now, x: e.clientX, y: e.clientY };
    } else if (!tp.skipTap && tp.multi && !tp.two?.mode && now - tp.startT < TAP_MAX_MS * 1.5) {
      tpClick(2); // two-finger tap
    }
    if (tp.two?.mode === 'zoom' && zoom.s < 1.05) resetZoom();
    tp = undefined;
  }

  /** Ends a gesture cut short: what it pressed on the host doesn't stay pressed. */
  function endGestures() {
    cancelTouch();
    lastTap = undefined;
    flushPair(gesture?.two, true);
    flushPair(tp?.two, true);
    clearTimeout(gesture?.longTimer);
    if (gesture?.pressed) send(Input.UP, { button: 0 });
    gesture = undefined;
    if (tp) {
      clearTimeout(tp.longTimer);
      if (tp.dragging) {
        send(Input.UP, { button: 0 });
        cursorEl.classList.remove('down');
      }
      tp = undefined;
    }
    touches.clear();
  }

  function setTouchMode(on, native = false) {
    endGestures();
    trackpad = on;
    tablet = native;
    // In native mode pinches belong to the host. Do not leave the user
    // stuck on a locally magnified portion of the selected display.
    if (tablet && zoom.s !== 1) resetZoom();
    cursorEl.classList.toggle('hidden', !on);
    if (on) {
      placeCursor();
      drawCursor();
    }
  }

  // ---- Keyboard ----

  const heldKeys = new Set();
  // Keys that arrived shifted with no Shift down (an on-screen keyboard: Shift is a state
  // there, never a key event), so this page pressed Shift for them.
  const synthShift = new Set();
  // Remember a text press until its real up: changing modifiers must not change its route.
  const textKeys = new Set();
  const pasteKeys = new Set();
  // Resolve a shortcut once at keydown. Its release must still use that
  // position after a keyboard layout or modifier change.
  const shortcutPresses = new Map();
  let shortcuts, graphHeld = false;
  // A Mac input method can defer a keyDown until after WebKit dispatched its
  // matching keyUp. Keep at most one unmatched release per physical code.
  const earlyUps = new Map();
  const tappedKeys = new Set();
  function releaseKeys(filter = () => true) {
    for (const keycode of heldKeys) {
      if (filter(keycode)) {
        send(Input.KEY_UP, { keycode });
        heldKeys.delete(keycode);
        releaseSynthShift(keycode);
      }
    }
  }
  function releaseSynthShift(keycode) {
    if (synthShift.delete(keycode) && !synthShift.size) send(Input.KEY_UP, { keycode: KVK_SHIFT });
  }
  function releaseAllKeys() {
    releaseKeys();
    textKeys.clear();
    pasteKeys.clear();
    shortcutPresses.clear();
    graphHeld = false;
    earlyUps.clear();
    tappedKeys.clear();
    cmdForCtrl = false;
  }

  function shortcutKey(letter) {
    const fallback = MAC_KEYCODES['Key' + letter];
    // A partial layout can also disprove the US fallback. A key known
    // to produce Q must not be used for a missing A (e.g. Select All).
    return shortcuts?.[letter.charCodeAt(0) - 65] ?? (shortcuts?.includes(fallback) ? null : fallback);
  }
  const commandHeld = () => COMMAND_KEYS.some(k => heldKeys.has(k) || modifiers.has(k));

  function shortcutPosition(e, code) {
    const physical = MAC_KEYCODES[code];
    const previous = shortcutPresses.get(code);
    if (previous !== undefined && (e.repeat || heldKeys.has(previous))) return previous;
    shortcutPresses.delete(code);
    if ((e.repeat && heldKeys.has(physical)) || textKeys.has(code)) return physical;
    if (!(e.ctrlKey || e.metaKey || commandHeld()) || !/^[a-z]$/i.test(e.key ?? '') || MODIFIER_KEYCODES.has(physical)) return physical;
    const letter = e.key.toUpperCase();
    const position = shortcuts?.[letter.charCodeAt(0) - 65];
    // In particular, French Ctrl+A is physically KeyQ. Never guess Cmd+Q
    // when we cannot determine the remote layout.
    const fallback = MAC_KEYCODES['Key' + letter];
    const conflict = shortcuts?.includes(fallback) || (physical !== fallback && physical !== undefined);
    const target = position ?? (conflict ? null : fallback);
    // Two different physical presses can resolve to one position across a
    // layout switch. The second release must not lift the first press.
    const key = heldKeys.has(target) ? null : target;
    shortcutPresses.set(code, key);
    return key;
  }

  function pasteKeyOf(e, keycode) {
    if (keycode !== undefined) return keycode;
    if (e.key === 'Insert') return MAC_KEYCODES.Insert;
    if (e.key === 'v' || e.key === 'V') return shortcutKey('V');
  }

  // Capture the actual host chord (including a sticky Ctrl and the Cmd/Ctrl
  // swap). A keyboard can arrive with modifiers set but no matching keydown
  // when the user moved focus while already holding them.
  function chordModifiers(e) {
    const k = MAC_KEYCODES;
    const keys = new Set([...heldKeys, ...modifiers.keys()].filter(key => MODIFIER_KEYCODES.has(key)));
    for (const [flag, name] of [['ctrlKey', 'Control'], ['metaKey', 'Meta'], ['shiftKey', 'Shift'], ['altKey', 'Alt']]) {
      if (e[flag] && !keys.has(k[hostCode(name + 'Right')])) keys.add(k[hostCode(name + 'Left')]);
    }
    return keys;
  }

  function pasteChord(keycode, e) {
    const k = MAC_KEYCODES;
    if (keycode == null || (keycode !== shortcutKey('V') && keycode !== k.Insert)) return;
    if (e.getModifierState?.('AltGraph')) return;
    const keys = chordModifiers(e);
    const has = name => keys.has(k[name + 'Left']) || keys.has(k[name + 'Right']);
    const command = macHost ? has('Meta') && !has('Control') : has('Control') && !has('Meta');
    if (keycode === k.Insert ? has('Shift') : command) return [...keys, keycode];
  }

  function sendCombo(keycodes) {
    if (keycodes.includes(null)) return onUnknownShortcut();
    const press = keycodes.filter(k => !heldKeys.has(k));
    for (const keycode of press) send(Input.KEY_DOWN, { keycode });
    for (const keycode of press.reverse()) send(Input.KEY_UP, { keycode });
  }

  function tapUnpairedKey(e, keycode, shifted) {
    const released = earlyUps.get(keycode);
    earlyUps.delete(keycode);
    tappedKeys.delete(keycode);
    if (MODIFIER_KEYCODES.has(keycode) || cmdForCtrl || heldKeys.has(keycode)) return false;
    const outOfOrder = !e.repeat && released !== undefined && performance.now() - released < 250;
    if (!outOfOrder && !e.metaKey && !e.ctrlKey && !e.altKey) return false;
    const keys = chordModifiers(e);
    // A modifier may have been pressed before focus, or delivered only as
    // flags. Never leave inferred modifiers down waiting for an absent up.
    // macOS also swallows the keyUp of the letter in a Command shortcut.
    const missing = [...keys].some(k => !heldKeys.has(k) && !modifiers.has(k));
    if (!outOfOrder && !missing && !(macViewer && e.metaKey)) return false;
    if (shifted && !SHIFT_KEYCODES.some(k => keys.has(k))) keys.add(KVK_SHIFT);
    sendCombo([...keys, keycode]);
    if (!outOfOrder) tappedKeys.add(keycode);
    return true;
  }

  /** `key` is a character that's this same key with Shift on a US layout (`@` on Digit2). */
  function needsShift(key, keycode) {
    const k = [...(key ?? '')].length === 1 ? charToKey(key) : undefined;
    return Boolean(k?.shift && k.keycode === keycode);
  }

  function tapKey(keycode, shift) {
    if (keycode === null) return onUnknownShortcut();
    const paste = pasteChord(keycode, { shiftKey: shift });
    if (paste) return onPaste(paste);
    if (shift && SHIFT_KEYCODES.some(k => heldKeys.has(k))) shift = false;
    if (shift) send(Input.KEY_DOWN, { keycode: KVK_SHIFT });
    send(Input.KEY_DOWN, { keycode });
    send(Input.KEY_UP, { keycode });
    if (shift) send(Input.KEY_UP, { keycode: KVK_SHIFT });
  }

  // Resolved IME and soft-keyboard text is independent of either physical
  // layout. A single key with an explicit sticky modifier is a shortcut.
  function typeText(text) {
    if (!text) return;
    if (!viewerTyping || (modifiers.size && text.length === 1)) {
      const keys = [...text].map(charToKey);
      if (keys.every(Boolean)) {
        for (const [index, key] of keys.entries()) {
          const letter = text[index];
          tapKey(commandHeld() && /^[a-z]$/i.test(letter) ? shortcutKey(letter.toUpperCase()) : key.keycode, key.shift);
        }
        return;
      }
    }
    if (linuxHost && viewerTyping === false) {
      // A composition may contain a secret. Never copy it, echo it to
      // the parent or send any part of it as a fallback key sequence.
      onUnsupportedText();
      return false;
    }
    for (const bytes of textEvents(text)) send(Input.TEXT, { bytes });
  }

  // Leave native form input local.
  const localField = (el) => el !== keySink && el?.matches?.('input, textarea');

  window.addEventListener('keydown', (e) => {
    if (localField(e.target)) return;
    const local = localShortcut(e);
    if (local) {
      e.preventDefault();
      onLocalShortcut(local);
      return;
    }
    // An IME is composing (229: the key that starts it): the result comes as compositionend.
    // Keys that type nothing still go: Android IMEs send arrows with 229 too, and would
    // otherwise move the caret in the empty key sink instead.
    if (e.isComposing) return;
    const code = codeOf(e);
    const printable = [...(e.key ?? '')].length === 1 && !/[\u0000-\u001f\u007f]/u.test(e.key);
    const graph = e.key === 'AltGraph' || (!macViewer && e.getModifierState?.('AltGraph'));
    if (graph && code === 'AltRight') graphHeld = true;
    if (graph || graphHeld) {
      // AltGr often carries a synthetic Ctrl flag (sometimes even a
      // CtrlLeft keydown). Never turn it into a remote Ctrl+Alt or Cmd+Alt
      // shortcut. Keep physical Right Alt on hosts without Unicode input.
      const ctrl = MAC_KEYCODES[hostCode('ControlLeft')];
      releaseKeys(k => k === ctrl || (viewerTyping && k === MAC_KEYCODES.AltRight));
      if (e.key === 'Dead' || e.keyCode === 229) return;
      if (code === hostCode('ControlLeft') || (viewerTyping && code === 'AltRight')) {
        e.preventDefault();
        return;
      }
      if (printable) {
        e.preventDefault();
        if (viewerTyping) {
          textKeys.add(code);
          for (const bytes of textEvents(e.key)) send(Input.TEXT, { bytes });
        } else if (MAC_KEYCODES[code] !== undefined) {
          sendCombo([MAC_KEYCODES.AltRight, MAC_KEYCODES[code]]);
          tappedKeys.add(MAC_KEYCODES[code]);
        } else onUnsupportedText();
        return;
      }
    }
    // The first IME key can arrive before compositionstart. A Process
    // event carrying Ctrl and KeyV must never request a clipboard sync.
    if (e.keyCode === 229 && !NAV_KEYS.has(physicalCode(e))) return;
    const keycode = graph || graphHeld ? MAC_KEYCODES[code] : shortcutPosition(e, code);
    if (keycode === null) {
      e.preventDefault();
      if (!e.repeat) onUnknownShortcut();
      return;
    }
    const pasteKey = pasteKeyOf(e, keycode);
    // A fresh press also ends a previous Command+V whose keyUp was
    // swallowed. A held, repeating V still requests exactly one paste.
    if (!e.repeat) pasteKeys.delete(pasteKey);
    const paste = pasteChord(pasteKey, e);
    if (paste || pasteKeys.has(pasteKey)) {
      e.preventDefault();
      if (paste && !e.repeat && !pasteKeys.has(pasteKey)) {
        pasteKeys.add(pasteKey);
        onPaste(paste);
      }
      return;
    }
    if (characterMode() && e.key === 'Dead' && !e.ctrlKey && !e.metaKey && !e.altKey
        && !heldKeys.has(keycode) && !textKeys.has(code)) {
      // Plain dead keys compose locally; Option/Alt chords keep their physical route.
      keySink.focus({ preventScroll: true });
      return;
    }
    // On-screen keyboards often report no code; their text arrives via beforeinput.
    if (keycode === undefined) return;

    e.preventDefault();
    if (macHost && remapCtrl && !pc && !cmdForCtrl && e.ctrlKey && !cmdHeld(e) && stolenByIPad(code, e.shiftKey)) {
      // Swap the Ctrl the Mac already sees (it may see none: held since before this page had
      // focus) for ⌘, until Ctrl is released.
      for (const ctrl of CTRL_KEYCODES) {
        if (heldKeys.delete(ctrl)) send(Input.KEY_UP, { keycode: ctrl });
      }
      cmdForCtrl = true;
      heldKeys.add(CMD);
      send(Input.KEY_DOWN, { keycode: CMD });
    }
    // Text goes as the character: no key (and no Shift) is held for it.
    if (textKeys.has(code) || (characterMode() && !heldKeys.has(keycode)
        && printable && !(code === 'Space' && e.key === ' ')
        && !e.ctrlKey && !e.metaKey && !e.altKey)) {
      textKeys.add(code);
      if (printable) typeText(e.key);
      return;
    }
    // An iPhone's keyboard sends `@` as Digit2 with no Shift at all (its 123 layer isn't
    // shifted), so a key whose character needs Shift on its own key gets one too.
    const shifted = e.shiftKey || (!e.ctrlKey && !e.metaKey && !e.altKey && needsShift(e.key, keycode));
    if (!graph && !graphHeld && tapUnpairedKey(e, keycode, shifted)) return;
    if (shifted && !MODIFIER_KEYCODES.has(keycode) && !SHIFT_KEYCODES.some((k) => heldKeys.has(k))) {
      if (!synthShift.size) send(Input.KEY_DOWN, { keycode: KVK_SHIFT });
      synthShift.add(keycode);
    }
    heldKeys.add(keycode);
    send(Input.KEY_DOWN, { keycode });
  });

  window.addEventListener('keyup', (e) => {
    if (localField(e.target)) return;
    const code = codeOf(e);
    if (code === 'AltRight' || e.key === 'AltGraph') graphHeld = false;
    const keycode = shortcutPresses.has(code) ? shortcutPresses.get(code) : MAC_KEYCODES[code];
    shortcutPresses.delete(code);
    if (keycode === null) {
      e.preventDefault();
      return;
    }
    const metaUp = e.code === 'MetaLeft' || e.code === 'MetaRight' || code === 'MetaLeft' || code === 'MetaRight';
    if (metaUp) pasteKeys.clear();
    if (pasteKeys.delete(pasteKeyOf(e, keycode))) {
      e.preventDefault();
      return;
    }
    if (textKeys.delete(code)) {
      e.preventDefault();
      return;
    }
    if (keycode === undefined) return;
    e.preventDefault();
    if (cmdForCtrl && CTRL_KEYCODES.includes(keycode)) {
      if (e.ctrlKey) return; // the other Ctrl is still down
      cmdForCtrl = false;
      if (heldKeys.delete(CMD)) send(Input.KEY_UP, { keycode: CMD });
      return;
    }
    if (tappedKeys.delete(keycode)) return;
    if (!heldKeys.delete(keycode)) {
      if (macViewer && !e.isComposing && e.keyCode !== 229 && !MODIFIER_KEYCODES.has(keycode)) {
        earlyUps.set(keycode, performance.now());
      }
      return;
    }
    send(Input.KEY_UP, { keycode });
    releaseSynthShift(keycode);
    // macOS browsers swallow keyup for keys pressed while Cmd was held.
    if (metaUp) {
      releaseKeys((k) => !MODIFIER_KEYCODES.has(k));
      textKeys.clear();
    }
  });

  // Clipboard contents never enter the document. The native channel is responsible
  // for synchronizing text, images and files. A menu Paste may arrive without keydown.
  function release() {
    discardComposition();
    scrolls.flush();
    endGestures();
    releaseAllKeys();
    releaseButtons();
    sendPen(null);
  }
  window.addEventListener('blur', release);
  document.addEventListener('paste', (e) => {
    if (localField(e.target)) return;
    e.preventDefault();
    if (!pasteKeys.size) onPaste();
  });

  // An IME (Chinese, Japanese, Korean; Android keyboards for every word) composes in the
  // key sink, which can't be stopped; what it settles on is typed, and the field emptied.
  let composed; // { text, at }: Safari can follow compositionend with the same insertText
  let compositionTimer;
  let composing = false, discarded = false;
  function clearComposition() {
    clearTimeout(compositionTimer);
    composed = undefined;
  }
  // Android commits unfinished pre-edit on blur. A keyboard dismissal, focus
  // change or disconnect must not type that draft into the next target.
  function discardComposition() {
    if (!composed?.discarded) clearComposition();
    if (!composing || discarded) return;
    discarded = true;
    if (keySink.inputMode === 'text') prepareSink();
    else keySink.value = '';
  }
  keySink.addEventListener('compositionstart', () => {
    clearComposition();
    composing = true;
    discarded = false;
  });
  keySink.addEventListener('compositionend', (e) => {
    clearComposition();
    composing = false;
    if (e.data && (discarded || typeText(e.data) !== false)) {
      composed = { text: e.data, at: performance.now(), discarded };
      compositionTimer = setTimeout(clearComposition, 100);
    }
    discarded = false;
    if (keySink.inputMode === 'text') prepareSink();
    else keySink.value = '';
  });
  keySink.addEventListener('input', (e) => {
    if (keySink.inputMode === 'text' && !e.isComposing && !/Composition/.test(e.inputType)) prepareSink();
  });

  // On-screen keyboard text (and anything else that bypassed keydown).
  keySink.addEventListener('beforeinput', (e) => {
    // Composition steps can't be cancelled; compositionend types the result.
    if (e.isComposing || /Composition/.test(e.inputType)) return;
    e.preventDefault();
    switch (e.inputType) {
      case 'insertFromPaste':
      case 'insertFromPasteAsQuotation':
        if (!pasteKeys.size) onPaste();
        break;
      case 'insertText':
      case 'insertReplacementText': {
        const text = e.data ?? e.dataTransfer?.getData('text/plain') ?? '';
        const again = composed && composed.text === text && performance.now() - composed.at < 100;
        clearComposition();
        if (!again) typeText(text);
        break;
      }
      case 'insertLineBreak':
      case 'insertParagraph':
        tapKey(MAC_KEYCODES.Enter, false);
        break;
      case 'deleteContentBackward':
        tapKey(MAC_KEYCODES.Backspace, false);
        break;
      case 'deleteContentForward':
        tapKey(MAC_KEYCODES.Delete, false);
        break;
    }
  });

  return {
    release, typeText, sendCursor,
    pressMouseButton(button) {
      if (tp) {
        tp.skipTap = true;
        clearTimeout(tp.longTimer);
        // Transfer a hold-drag to the explicit left button until that thumb lifts.
        if (button === 0 && tp.dragging) {
          tp.dragging = false;
          cursorEl.classList.remove('down');
          return;
        }
      }
      if (button !== 1) send(Input.DOWN, { button });
    },
    setTouchMode, cancelTouch,
    setTrackpad: on => setTouchMode(on, false),
    /** A display's picture in client pixels (letterboxed), or undefined before its size is known. */
    contentRect,
    /** The displays changed size or layout: keep the trackpad cursor on a picture. */
    refreshCursor: reflow,
    setPointerLocked(on) {
      if (on !== locked) endGestures();
      locked = on;
    },
    /** Presses keys in order and releases them in reverse, e.g. [Cmd, Tab]. */
    sendCombo,
    shortcutKey,
    setShortcutKeys(keys) {
      shortcuts = shortcutLayout(keys);
    },
    isHeld: keycode => heldKeys.has(keycode),
    /** The streamed displays (index = stream), for their size in desktop points. */
    setStreams(streams) {
      pointsWidths.length = 0;
      streams.forEach((d, i) => { pointsWidths[i] = d.points_width; });
    },
    setVideoSize(stream, width, height) {
      videoSizes[stream] = { width, height };
      reflow();
    },
    observeCanvas(canvas) {
      resize.observe(canvas);
    },
    focusKeys,
    resetZoom,
    focusOn,
    setVisible,
    /** Back to the whole picture, gently (after following an agent). */
    easeOut: () => (zoom.s === 1 ? 0 : easeTo({ s: 1, x: 0, y: 0 })),
    /** When this person last zoomed or panned themselves (performance.now()). */
    userZoomedAt: () => userZoomed,
    /** A point on the unzoomed screens, where the zoom puts it. */
    toClient,
    setCtrlAsCmd(on) {
      releaseAllKeys();
      remapCtrl = on;
    },
    setHostOs(os) {
      releaseAllKeys();
      macHost = os === 'macos';
      windowsHost = os === 'windows';
      linuxHost = os === 'linux';
      viewerTyping = undefined;
    },
    setViewerTyping(on) {
      releaseAllKeys();
      viewerTyping = typeof on === 'boolean' ? on : undefined;
    },
    setPcKeyboard(on) {
      releaseAllKeys();
      pc = on;
    },
    setSwapCmdOption(on) {
      releaseAllKeys();
      swap = on;
    },
  };
}

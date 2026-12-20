// Protocol adapter for native toolbar commands and mobile input. The OS clipboard
// lives with the two OpenBitFun endpoints, never in the video document.
import { attachInput } from './input.js';
import { MAC_KEYCODES as K, shortcutLayout } from './keymap.js';
import { Input, inputEvent, shortcutRecordEncoder } from './proto.js';

const keySink = document.getElementById('key-sink');
const screens = document.getElementById('screens');
const inputBar = document.getElementById('input-bar');
const keyboard = document.getElementById('keys');
const mouse = document.getElementById('mouse');
const capture = document.getElementById('capture');
let screen = document.getElementById('screen');

export function attachControls({ sendBytes, control, report, resize, preparePaste, cancelPaste }) {
  let host, live = false, viewOnly = true, trackpad = false, relative = false;
  let nativeTouch = false, tablet = false, mouseMode = 'follow';
  let keyboardInset = 0;
  let aspect = 0, zoomed = false, launcherVisible = false;
  const modifiers = new Map();
  const mouseButtons = new Map();
  const keyStrip = document.createElement('div');
  keyStrip.id = 'key-strip';
  let batch = [];
  let scheduled = false;
  let pendingPaste;
  let textNoticeSent = false;
  let logicalShortcuts = false;
  const shortcutRecords = shortcutRecordEncoder([K.ControlLeft, K.ControlRight, K.MetaLeft, K.MetaRight]);

  function flush() {
    scheduled = false;
    if (!batch.length) return;
    // Glass fixed-size input records, including text, keep their ordering on a single socket.
    const packet = new Uint8Array(1 + batch.length * 12);
    packet[0] = 0x20;
    batch.forEach((event, i) => packet.set(event, 1 + i * 12));
    batch = [];
    if (live && !viewOnly) sendBytes(packet);
  }

  function send(kind, fields) {
    if (!live || viewOnly) return;
    // A click or a further key can move the remote focus. Never finish an
    // earlier paste there. Modifier releases and pointer motion still go now.
    if (pendingPaste && (kind === Input.DOWN || kind === Input.KEY_DOWN || kind === Input.TEXT)) abortPaste();
    const bytes = kind === Input.TEXT ? fields.bytes : inputEvent(kind, fields);
    if (logicalShortcuts) shortcutRecords.annotate(bytes, kind, fields.keycode);
    batch.push(bytes);
    if (batch.length >= 256) flush();
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(flush);
    }
  }

  // Native contacts are separate from the fixed-size mouse/keyboard records.
  // Preserve ordering when e.g. a modifier is pressed just before a touch.
  function sendTouch(contacts, cancelled) {
    if (!live || !nativeTouch || viewOnly || !tablet) return false;
    flush();
    const packet = new Uint8Array(2 + contacts.size * 5);
    const view = new DataView(packet.buffer);
    packet[0] = 0x21;
    packet[1] = cancelled ? 1 : 0;
    let offset = 2;
    for (const { id, x, y } of contacts.values()) {
      packet[offset] = id;
      view.setUint16(offset + 1, x, true);
      view.setUint16(offset + 3, y, true);
      offset += 5;
    }
    sendBytes(packet);
    return true;
  }

  function abortPaste() {
    if (!pendingPaste) return;
    pendingPaste = undefined;
    cancelPaste();
  }

  async function paste(keys = [host === 'macos' ? K.MetaLeft : K.ControlLeft, input.shortcutKey('V')]) {
    if (!live || viewOnly || pendingPaste) return;
    if (keys.includes(null)) return report('notice', { code: 'shortcut_layout_unavailable' });
    const request = {};
    pendingPaste = request;
    let ready = false;
    try {
      ready = await preparePaste();
    } catch {
      if (pendingPaste === request) report('notice', { code: 'clipboard_not_ready' });
    }
    if (pendingPaste !== request) return;
    pendingPaste = undefined;
    // The user may have already lifted Ctrl/Cmd. Send one complete chord
    // using only the modifiers not still physically or virtually held.
    if (ready === true && live && !viewOnly) input.sendCombo(keys);
  }

  function shortcut(action) {
    if (action === 'paste') return paste();
    const mac = host === 'macos';
    const command = mac ? K.MetaLeft : K.ControlLeft;
    const letter = input.shortcutKey;
    const combos = {
      win: mac ? [K.ControlLeft, K.ArrowUp] : [K.MetaLeft],
      task_manager: mac ? [K.MetaLeft, K.AltLeft, K.Escape] : [K.ControlLeft, K.ShiftLeft, K.Escape],
      alt_tab: [mac ? K.MetaLeft : K.AltLeft, K.Tab],
      print_screen: mac ? [K.MetaLeft, K.ShiftLeft, K.Digit3] : [K.PrintScreen],
      desktop: mac ? [K.F11] : [K.MetaLeft, letter('D')],
      run: mac ? [K.MetaLeft, K.Space] : [K.MetaLeft, letter('R')],
      copy: [command, letter('C')],
      select_all: [command, letter('A')], undo: [command, letter('Z')],
      escape: [K.Escape], tab: [K.Tab], delete: [K.Delete],
    };
    if (!Object.hasOwn(combos, action)) return;
    input.sendCombo(combos[action]);
  }

  const input = attachInput({
    screens, keySink, send, sendTouch,
    modifiers, mouseButtons,
    onPaste: paste,
    onUnknownShortcut() {
      abortPaste();
      if (live && !viewOnly) report('notice', { code: 'shortcut_layout_unavailable' });
    },
    onUnsupportedText() {
      abortPaste();
      if (!live || viewOnly || textNoticeSent) return;
      textNoticeSent = true;
      report('notice', { code: 'input_text_unavailable' });
    },
    localShortcut: e => (e.ctrlKey && e.altKey && e.code === 'Escape') ? 'release' : undefined,
    onLocalShortcut: () => release(),
    onResize: () => { resize(); syncLauncher(); },
    onZoom: scale => {
      if (zoomed === (scale > 1)) return;
      zoomed = scale > 1;
      syncLauncher();
    },
    ctrlAsCmd: false,
  });
  input.observeCanvas(screen);
  function release() {
    abortPaste();
    input.release();
    releaseMouse();
    for (const [keycode, button] of modifiers) {
      button.setAttribute('aria-pressed', 'false');
      send(Input.KEY_UP, { keycode });
    }
    modifiers.clear();
    shortcutRecords.reset();
    flush();
    if (live && !viewOnly) control({ type: 'release' });
    if (document.pointerLockElement) document.exitPointerLock();
  }
  // A tap inside the WebView can summon the system IME in one gesture.
  // With direct touch only use space below the picture so no target is lost.
  function syncLauncher() {
    if (!navigator.maxTouchPoints) return;
    const open = !keyboard.classList.contains('hidden');
    const spare = aspect && !zoomed && (window.innerHeight - window.innerWidth / aspect) / 2
      >= parseFloat(getComputedStyle(inputBar).bottom) + parseFloat(getComputedStyle(launcher).height);
    launcher.hidden = !live || viewOnly || open || !(trackpad || spare);
    const visible = live && !viewOnly && (open || !launcher.hidden);
    if (launcherVisible === visible) return;
    launcherVisible = visible;
    report('keyboardLauncher', { visible });
  }
  function adjust() {
    const viewport = window.visualViewport;
    const top = viewport?.offsetTop || 0;
    // Some Android WebViews retain their full visualViewport behind the IME.
    // Use whichever boundary is higher so a resized viewport isn't charged twice.
    const bottom = Math.min(top + (viewport?.height || window.innerHeight), window.innerHeight - keyboardInset);
    inputBar.style.setProperty('--keyboard-bottom', (Math.max(0, window.innerHeight - bottom) + 6) + 'px');
    input.refreshCursor();
    // In landscape the taskbar may sit underneath L / wheel / R even with
    // the keyboard closed. Leave room for either row when following the cursor.
    syncLauncher();
    const covered = !keyboard.classList.contains('hidden') || !mouse.classList.contains('hidden');
    // WKWebView rotates the visual viewport before updating fixed elements'
    // client rects. The safe inset and row height already reflect the new size.
    const barTop = window.innerHeight - parseFloat(getComputedStyle(inputBar).bottom) - inputBar.offsetHeight;
    const available = Math.max(top, covered ? Math.min(bottom, barTop) : bottom);
    document.body.classList.toggle('compact-input', available - top < 100 && bottom < window.innerHeight);
    input.setVisible(available < window.innerHeight ? { top, bottom: available } : undefined);
    pinModifiers();
    syncKeyPage();
  }
  function keys(on) {
    if (on && viewOnly) return;
    keyboard.classList.toggle('hidden', !on);
    if (on) {
      keyStrip.scrollLeft = 0;
      input.focusKeys();
    } else {
      release();
      keySink.blur();
      keySink.inputMode = 'none';
    }
    adjust();
  }
  function button(parent, label) {
    const el = document.createElement('button');
    el.type = 'button';
    el.textContent = label;
    el.addEventListener('pointerdown', e => e.preventDefault());
    parent.appendChild(el);
    return el;
  }
  // A native command may focus the sink without summoning a software keyboard.
  // Keep both controls available even when the user scrolls across to the F keys.
  const launcher = button(inputBar, '⌨︎');
  launcher.id = 'keyboard-launcher';
  if (/Android/i.test(navigator.userAgent)) inputBar.classList.add('android');
  launcher.hidden = true;
  launcher.setAttribute('aria-label', keySink.getAttribute('aria-label'));
  launcher.addEventListener('click', () => { if (!launcher.hidden) keys(true); });
  button(keyboard, '⌄').addEventListener('click', () => keys(false));
  button(keyboard, '⌨︎').addEventListener('click', () => input.focusKeys());
  keyboard.appendChild(keyStrip);
  // A hidden scrollbar gives no clue how to reach Win, the arrows or F keys.
  // Leave one key of overlap between pages. Pinned modifiers remain tappable.
  const keyPage = button(keyboard, '›');
  keyPage.id = 'key-page';
  keyPage.setAttribute('aria-controls', keyStrip.id);
  function pinModifiers() {
    if (!modifiers.size || !keyStrip.clientWidth) return;
    const held = keyStrip.querySelectorAll('button[aria-pressed=true]');
    const gap = parseFloat(getComputedStyle(keyStrip).columnGap);
    const step = keyStrip.firstElementChild.offsetWidth + gap;
    // Keep space for the next key of a chord on a narrow phone.
    const width = Math.max(30, Math.min(step, Math.floor((keyStrip.clientWidth - step) / held.length)));
    held.forEach((key, index) => {
      key.style.setProperty('--held-width', width - gap + 'px');
      key.style.left = index * width + 'px';
      key.style.right = (held.length - index - 1) * width + 'px';
    });
  }
  function syncKeyPage() {
    if (!keyStrip.clientWidth) return;
    const max = keyStrip.scrollWidth - keyStrip.clientWidth;
    keyPage.hidden = max <= 1;
    const glyph = keyStrip.scrollLeft >= max - 1 ? '↤' : '›';
    if (keyPage.textContent !== glyph) keyPage.textContent = glyph;
  }
  keyStrip.addEventListener('scroll', syncKeyPage);
  keyPage.addEventListener('click', () => {
    const max = keyStrip.scrollWidth - keyStrip.clientWidth;
    if (keyStrip.scrollLeft >= max - 1) keyStrip.scrollLeft = 0;
    else {
      const gap = parseFloat(getComputedStyle(keyStrip).columnGap);
      const pinned = [...modifiers.values()].reduce((sum, key) => sum + key.offsetWidth + gap, 0);
      const start = keyStrip.getBoundingClientRect().left + pinned;
      const step = Math.max(1, keyStrip.clientWidth - pinned - keyStrip.firstElementChild.offsetWidth - gap);
      const next = [...keyStrip.children].find(key => key.getBoundingClientRect().left >= start + step);
      keyStrip.scrollLeft += next ? next.getBoundingClientRect().left - start : max;
    }
    syncKeyPage();
  });
  let copyKey, pasteKey, metaKey;
  // Sticky modifiers stay held until toggled, losing focus or closing the keyboard.
  for (const [label, code] of [
    ['Esc', 'Escape'], ['Ctrl', 'ControlLeft'], ['Tab', 'Tab'], ['Alt', 'AltLeft'],
    ['⇧', 'ShiftLeft'], ['⊞', 'MetaLeft'], ['←', 'ArrowLeft'], ['↑', 'ArrowUp'], ['↓', 'ArrowDown'],
    ['→', 'ArrowRight'], ['Del', 'Delete'], ['Home', 'Home'], ['End', 'End'], ['PgUp', 'PageUp'],
    ['PgDn', 'PageDown'], ...Array.from({ length: 12 }, (_, i) => ['F' + (1 + i), 'F' + (1 + i)]),
  ]) {
    const el = button(keyStrip, label);
    const keycode = K[code];
    if (code === 'ControlLeft') {
      copyKey = button(keyStrip, 'Ctrl+C');
      pasteKey = button(keyStrip, 'Ctrl+V');
      copyKey.addEventListener('click', () => shortcut('copy'));
      pasteKey.addEventListener('click', () => shortcut('paste'));
    }
    if (code === 'MetaLeft') metaKey = el;
    const sticky = ['ShiftLeft', 'ControlLeft', 'AltLeft', 'MetaLeft'].includes(code);
    if (sticky) el.setAttribute('aria-pressed', 'false');
    el.addEventListener('click', () => {
      if (!live || viewOnly) return;
      if (!sticky) return input.sendCombo([keycode]);
      const down = !modifiers.has(keycode);
      if (down) modifiers.set(keycode, el); else modifiers.delete(keycode);
      el.setAttribute('aria-pressed', String(down));
      pinModifiers();
      if (!input.isHeld(keycode)) send(down ? Input.KEY_DOWN : Input.KEY_UP, { keycode });
    });
  }
  // Explicit buttons allow a drag with one thumb held and the pointer moved by the other.
  function releaseMouse() {
    for (const id of mouseButtons.keys()) {
      if (id !== 1) send(Input.UP, { button: id });
    }
    mouseButtons.clear();
  }
  for (const [label, id] of [['L', 0], ['↕︎', 1], ['R', 2]]) {
    const el = button(mouse, label);
    let y, scrolled;
    el.addEventListener('pointerdown', e => {
      if (!live || viewOnly || mouseButtons.has(id)) return;
      mouseButtons.set(id, e.pointerId);
      y = e.clientY;
      scrolled = false;
      try { el.setPointerCapture(e.pointerId); } catch {}
      input.sendCursor();
      input.pressMouseButton(id);
    });
    el.addEventListener('pointermove', e => {
      if (mouseButtons.get(id) !== e.pointerId || id !== 1 || Math.abs(e.clientY - y) < 2) return;
      scrolled = true;
      send(Input.SCROLL, { b: (y - e.clientY) * 2 });
      y = e.clientY;
    });
    function up(e) {
      if (mouseButtons.get(id) !== e.pointerId) return;
      mouseButtons.delete(id);
      if (id !== 1) send(Input.UP, { button: id });
      else if (!scrolled && e.type === 'pointerup') {
        send(Input.DOWN, { button: id });
        send(Input.UP, { button: id });
      }
    }
    for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) window.addEventListener(event, up, true);
  }

  function lock() {
    if (!screen.requestPointerLock) return report('notice', { code: 'pointer_lock_unavailable' });
    try {
      screen.requestPointerLock()?.catch?.(() => capture.classList.remove('hidden'));
    } catch { capture.classList.remove('hidden'); }
  }
  capture.addEventListener('click', lock);
  document.addEventListener('pointerlockchange', () => {
    const locked = document.pointerLockElement === screen;
    input.setPointerLocked(locked);
    capture.classList.toggle('hidden', locked || !relative);
  });
  document.addEventListener('pointerlockerror', () => report('notice', { code: 'pointer_lock_unavailable' }));
  window.addEventListener('blur', release);
  screens.addEventListener('pointerdown', abortPaste, true);
  window.addEventListener('orientationchange', release);
  window.visualViewport?.addEventListener('resize', adjust);
  window.visualViewport?.addEventListener('scroll', adjust);

  return {
    replaceCanvas() {
      input.cancelTouch();
      const replacement = screen.cloneNode(false);
      screen.replaceWith(replacement);
      screen = replacement;
      input.observeCanvas(screen);
      return screen;
    },
    setup(hello) {
      abortPaste();
      input.cancelTouch();
      host = hello.platform;
      viewOnly = hello.viewOnly;
      nativeTouch = host === 'windows' && hello.nativeTouch === true && viewOnly === false;
      if (!nativeTouch) tablet = false;
      copyKey.textContent = host === 'macos' ? '⌘C' : 'Ctrl+C';
      pasteKey.textContent = host === 'macos' ? '⌘V' : 'Ctrl+V';
      metaKey.textContent = host === 'macos' ? '⌘' : host === 'windows' ? 'Win' : '⊞';
      input.setHostOs(host);
      logicalShortcuts = !viewOnly && hello.logicalShortcuts === true;
      shortcutRecords.reset();
      shortcutRecords.update(shortcutLayout(hello.shortcutKeys));
      input.setShortcutKeys(hello.shortcutKeys);
      input.setPcKeyboard(hello.swapCmdCtrl && hello.macKeyboard !== (host === 'macos'));
      input.setViewerTyping(hello.textInput);
      input.setTouchMode(trackpad && !viewOnly, tablet);
      mouse.classList.toggle('hidden', !trackpad || viewOnly);
      if (viewOnly) keys(false);
      if (!viewOnly && !navigator.maxTouchPoints) keySink.focus({ preventScroll: true });
    },
    setShortcutKeys(keys) {
      abortPaste();
      shortcutRecords.update(shortcutLayout(keys));
      input.setShortcutKeys(keys);
    },
    setLayout(layout) {
      abortPaste();
      const d = layout.displays.find(d => d.id === layout.active);
      if (d) input.setStreams([{ points_width: d.width / d.scale }]);
      input.resetZoom();
    },
    setLive(value) {
      if (!value) release();
      // A touch may have started on the disconnected picture. Discard its
      // pending tap/long press before the next frame accepts input.
      else if (!live) input.release();
      live = value;
      syncLauncher();
    },
    size(width, height) {
      aspect = width / height;
      input.setVideoSize(0, width, height);
      syncLauncher();
    },
    release,
    command(msg) {
      switch (msg.type) {
        case 'hardwareKey':
          // Android NSH owns these transitions only while its video frame
          // has focus. A focused page already receives the original events.
          if (live && !viewOnly && !document.hidden && !document.hasFocus()) {
            window.dispatchEvent(new KeyboardEvent(msg.down ? 'keydown' : 'keyup', msg));
          }
          break;
        case 'keyboardInset':
          if (Number.isFinite(msg.bottom)) {
            keyboardInset = Math.max(0, msg.bottom);
            adjust();
          }
          break;
        case 'keyboard':
          if (!viewOnly) keys(msg.visible !== false);
          break;
        case 'shortcut':
          shortcut(msg.action);
          break;
        case 'touch': {
          const pad = msg.mode === 'mouseRelative' || msg.mode === 'localCursor';
          const nextTablet = nativeTouch && msg.mode === 'tablet';
          if (trackpad === pad && tablet === nextTablet) break;
          abortPaste();
          releaseMouse();
          // Cancel in the old mode before changing the wire format.
          input.setTouchMode(pad && !viewOnly, nextTablet);
          trackpad = pad;
          tablet = nextTablet;
          mouse.classList.toggle('hidden', !trackpad || viewOnly);
          adjust();
          break;
        }
        case 'mouse':
          if (msg.mode !== mouseMode) input.cancelTouch();
          mouseMode = msg.mode;
          screen.classList.toggle('local', msg.mode === 'localCursor');
          relative = msg.mode === 'relative' && !viewOnly;
          capture.classList.toggle('hidden', !relative || Boolean(document.pointerLockElement));
          if (!relative && document.pointerLockElement) document.exitPointerLock();
          break;
        case 'lock':
          if (!viewOnly) lock();
          break;
        case 'release':
          release();
          break;
        case 'text':
          if (typeof msg.text === 'string') input.typeText(msg.text);
          break;
        case 'resetZoom':
          input.resetZoom();
          break;
      }
    },
  };
}

// Exercise the negotiated controls and inspect the outgoing Glass records.
// No WebView, system input or clipboard access is needed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { MAC_KEYCODES as K, shortcutLayout } from '../web/keymap.js';
import { Input, INPUT_EVENT_LEN } from '../web/proto.js';

const us = Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', c => K['Key' + c]);
function swap(a, b) {
  const keys = [...us];
  [keys[a], keys[b]] = [keys[b], keys[a]];
  return keys;
}
const french = swap(0, 16);
const german = swap(24, 25);
const dvorak = us.map(key => key === K.KeyV ? K.Period : key);
let instance = 0;

async function keyboard(t, {
  platform = 'windows', mac = false, swapCmdCtrl = true, layout = us, textInput = true, ready = true,
  logicalShortcuts = false,
} = {}) {
  const elements = new Map();
  const element = () => Object.assign(new EventTarget(), {
    classList: { toggle() {} }, appendChild() {}, focus() {}, getAttribute() {}, setAttribute() {},
  });
  const getElementById = id => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const globals = {
    document: Object.assign(new EventTarget(), { getElementById, createElement: element }),
    window: new EventTarget(), ResizeObserver: class { observe() {} },
    navigator: { userAgent: mac ? 'Macintosh' : 'PC', maxTouchPoints: 0, get clipboard() { assert.fail('clipboard read'); } },
  };
  for (const [name, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, name, old);
      else delete globalThis[name];
    });
  }
  // Controls bind to their document at module load, as in a new WebView.
  const { attachControls } = await import('../web/controls.js?keyboard=' + ++instance);
  const keys = [], hints = [], notices = [], pastes = [], text = [];
  const controls = attachControls({
    report: (_, event) => notices.push(event.code),
    preparePaste: () => { pastes.push('prepare'); return ready; },
    cancelPaste: () => pastes.push('cancel'),
    control() {},
    sendBytes(packet) {
      assert.equal(packet[0], 0x20);
      const view = new DataView(packet.buffer);
      for (let at = 1; at < packet.length; at += INPUT_EVENT_LEN) {
        if (packet[at] === Input.TEXT) {
          const n = packet[at + 1] & 127;
          text.push(...packet.slice(at + 2, at + 2 + n));
        } else {
          assert.ok([Input.KEY_DOWN, Input.KEY_UP].includes(packet[at]));
          keys.push([packet[at], view.getUint16(at + 2, true)]);
          hints.push(packet[at + 1]);
        }
      }
    },
  });
  controls.setup({ platform, viewOnly: false, macKeyboard: mac, swapCmdCtrl, shortcutKeys: layout, textInput, logicalShortcuts });
  controls.setLive(true);
  const press = (type, code, key, flags) => {
    const event = Object.assign(new Event(type, { cancelable: true }), { code, key, ...flags });
    globals.window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  return {
    controls, notices, keys, hints, pastes, sink: getElementById('key-sink'),
    text: () => new TextDecoder().decode(Uint8Array.from(text)),
    down: (...args) => press('keydown', ...args), up: (...args) => press('keyup', ...args),
  };
}

const stroke = (...codes) => [
  ...codes.map(c => [Input.KEY_DOWN, c]),
  ...codes.reverse().map(c => [Input.KEY_UP, c]),
];

for (const [name, options, code, key, modifier, position] of [
  ['French to US Mac', { platform: 'macos' }, 'KeyQ', 'a', K.MetaLeft, K.KeyA],
  ['French on both', { platform: 'macos', layout: french }, 'KeyQ', 'a', K.MetaLeft, K.KeyQ],
  ['US to French Mac', { platform: 'macos', layout: french }, 'KeyA', 'a', K.MetaLeft, K.KeyQ],
  ['German Mac to US Windows', { mac: true }, 'KeyY', 'z', K.ControlRight, K.KeyZ],
  ['German on both', { mac: true, layout: german }, 'KeyY', 'z', K.ControlRight, K.KeyY],
  ['US Mac to German X11', { platform: 'linux', mac: true, layout: german }, 'KeyZ', 'z', K.ControlRight, K.KeyY],
]) {
  test(name + ' resolves the intended shortcut and keeps the correct side', async t => {
    const kb = await keyboard(t, options);
    const mod = options.mac ? 'MetaRight' : 'ControlLeft';
    const flags = options.mac ? { metaKey: true } : { ctrlKey: true };
    kb.down(mod, options.mac ? 'Meta' : 'Control', flags);
    kb.down(code, key, flags);
    kb.controls.setShortcutKeys(us);
    kb.up(code, key, flags);
    kb.up(mod);
    await Promise.resolve();
    assert.deepEqual(kb.keys, stroke(modifier, position));
    assert.deepEqual(kb.notices, []);
  });
}

test('unknown and malformed layouts never turn Ctrl+A into Cmd+Q', async t => {
  const kb = await keyboard(t, { platform: 'macos', layout: null });
  for (const keys of [null, Array(26).fill(null), [K.KeyA], [...us.slice(0, -1), K.MetaLeft], Array(26).fill(K.KeyQ)]) {
    kb.controls.setShortcutKeys(keys);
    assert.ok(kb.down('KeyQ', 'a', { ctrlKey: true }));
    kb.up('KeyQ', 'a');
  }
  await Promise.resolve();
  assert.deepEqual(kb.keys, []);
  assert.deepEqual(kb.notices, Array(5).fill('shortcut_layout_unavailable'));
  assert.equal(shortcutLayout(Array(26).fill(K.KeyA)), undefined);
});

test('an AltGraph character is text, never an inferred Cmd+Alt shortcut or paste', async t => {
  const kb = await keyboard(t, { platform: 'macos' });
  const flags = { ctrlKey: true, altKey: true, getModifierState: name => name === 'AltGraph' };
  kb.down('ControlLeft', 'Control', { ctrlKey: true });
  kb.down('AltRight', 'AltGraph', flags);
  for (const [code, character] of [['KeyQ', '@'], ['KeyE', '€'], ['KeyV', '√']]) {
    kb.down(code, character, flags);
    kb.up(code, character, flags);
  }
  kb.up('AltRight', 'AltGraph');
  kb.up('ControlLeft', 'Control');
  await Promise.resolve();
  assert.equal(kb.text(), '@€√');
  assert.deepEqual(kb.keys, stroke(K.MetaLeft));
  assert.deepEqual(kb.pastes, []);
});

test('a host without Unicode injection receives physical AltGr without phantom Ctrl', async t => {
  const kb = await keyboard(t, { platform: 'linux', textInput: false });
  const flags = { ctrlKey: true, altKey: true, getModifierState: name => name === 'AltGraph' };
  kb.down('AltRight', 'AltGraph', flags);
  kb.down('KeyQ', '@', flags);
  kb.up('KeyQ', '@', flags);
  kb.up('AltRight', 'AltGraph');
  await Promise.resolve();
  assert.deepEqual(kb.keys, stroke(K.AltRight, K.KeyQ));
  assert.equal(kb.text(), '');
});

for (const [name, platform, physical, flags, modifier] of [
  ['Win+V on Windows', 'windows', 'MetaRight', { metaKey: true }, K.MetaRight],
  ['Ctrl+V on Mac', 'macos', 'ControlRight', { ctrlKey: true }, K.ControlRight],
  ['Super+V on Linux', 'linux', 'MetaRight', { metaKey: true }, K.MetaRight],
]) {
  test(name + ' stays a raw chord with swapping disabled', async t => {
    const kb = await keyboard(t, { platform, swapCmdCtrl: false, ready: false });
    kb.down(physical, '', flags);
    kb.down('KeyV', 'v', flags);
    kb.up('KeyV', 'v', flags);
    kb.up(physical);
    await Promise.resolve();
    assert.deepEqual(kb.pastes, []);
    assert.deepEqual(kb.keys, stroke(modifier, K.KeyV));
  });
}

test('physical and toolbar pastes wait for readiness and resolve V on Dvorak', async t => {
  const kb = await keyboard(t, { layout: dvorak });
  kb.down('Period', 'v', { ctrlKey: true });
  kb.up('Period', 'v');
  await Promise.resolve();
  await Promise.resolve();
  kb.controls.command({ type: 'shortcut', action: 'paste' });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(kb.pastes, ['prepare', 'prepare']);
  assert.deepEqual(kb.keys, [...stroke(K.ControlLeft, K.Period), ...stroke(K.ControlLeft, K.Period)]);
});

test('a layout change while waiting for a paste receipt cancels the stale chord', async t => {
  const kb = await keyboard(t, { layout: dvorak });
  kb.down('KeyV', 'v', { ctrlKey: true });
  kb.controls.setShortcutKeys(us);
  kb.up('KeyV', 'v');
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(kb.pastes, ['prepare', 'cancel']);
  assert.deepEqual(kb.keys, []);
});

test('a partial host layout must not turn toolbar Select All into Quit or paste into Run', async t => {
  const layout = Array(26).fill(null);
  layout[16] = K.KeyA;
  layout[17] = K.KeyV;
  const kb = await keyboard(t, { platform: 'macos', layout });
  for (const action of ['select_all', 'paste']) kb.controls.command({ type: 'shortcut', action });
  await Promise.resolve();
  assert.deepEqual(kb.keys, []);
  assert.deepEqual(kb.pastes, []);
  assert.deepEqual(kb.notices, Array(2).fill('shortcut_layout_unavailable'));
});

for (const platform of ['linux', 'macos', 'windows']) {
  test(platform + ' receives exact IME text once, independent of held Ctrl and physical layout', async t => {
    const kb = await keyboard(t, { platform, swapCmdCtrl: false, layout: french });
    kb.down('ControlRight', 'Control', { ctrlKey: true });
    for (const data of ['aZ,~', '“汉字”🦀…']) {
      kb.sink.dispatchEvent(new Event('compositionstart'));
      kb.sink.dispatchEvent(Object.assign(new Event('compositionend'), { data }));
      kb.sink.dispatchEvent(Object.assign(new Event('beforeinput'), { inputType: 'insertText', data }));
    }
    kb.up('ControlRight', 'Control');
    await Promise.resolve();
    assert.equal(kb.text(), 'aZ,~“汉字”🦀…');
    assert.deepEqual(kb.keys, stroke(K.ControlRight));
    assert.deepEqual(kb.pastes, []);
  });
}

test('a modifier change during auto-repeat cannot strand the original physical key', async t => {
  const kb = await keyboard(t);
  kb.down('KeyQ', 'a');
  kb.down('ControlLeft', 'Control', { ctrlKey: true });
  kb.down('KeyQ', 'a', { ctrlKey: true, repeat: true });
  kb.up('KeyQ', 'a', { ctrlKey: true });
  kb.up('ControlLeft', 'Control');
  await Promise.resolve();
  assert.equal(kb.keys.filter(([kind, key]) => kind === Input.KEY_UP && key === K.KeyQ).length, 1);
  assert.equal(kb.keys.some(([, key]) => key === K.KeyA), false);
});

test('overlapping French A and Q keep independent physical bindings and release in order', async t => {
  const kb = await keyboard(t, { logicalShortcuts: true });
  const ctrl = { ctrlKey: true };
  kb.down('ControlLeft', 'Control', ctrl);
  kb.down('KeyQ', 'a', ctrl);
  kb.down('KeyA', 'q', ctrl);
  kb.up('KeyA', 'q', ctrl);
  kb.up('KeyQ', 'a', ctrl);
  kb.up('ControlLeft', 'Control');
  await Promise.resolve();
  assert.deepEqual(kb.keys, stroke(K.ControlLeft, K.KeyA, K.KeyQ));
  assert.deepEqual(kb.hints, [0, 1, 17, 0, 0, 0]);
});

test('a second physical shortcut after a layout switch cannot steal an occupied position', async t => {
  const kb = await keyboard(t, { logicalShortcuts: true });
  const ctrl = { ctrlKey: true };
  kb.down('ControlLeft', 'Control', ctrl);
  kb.down('KeyQ', 'q', ctrl);
  kb.controls.setShortcutKeys(french);
  kb.down('KeyA', 'a', ctrl);
  kb.up('KeyA', 'a', ctrl);
  await Promise.resolve();
  assert.deepEqual(kb.keys, [[Input.KEY_DOWN, K.ControlLeft], [Input.KEY_DOWN, K.KeyQ]]);
  kb.up('KeyQ', 'q', ctrl);
  kb.up('ControlLeft', 'Control');
  await Promise.resolve();
  assert.deepEqual(kb.keys, stroke(K.ControlLeft, K.KeyQ));
  assert.deepEqual(kb.notices, ['shortcut_layout_unavailable']);
});

test('the first IME key cannot trigger paste before compositionstart, even with Ctrl flags', async t => {
  const kb = await keyboard(t);
  const process = { keyCode: 229, ctrlKey: true };
  kb.down('KeyV', 'Process', process);
  kb.up('KeyV', 'Process', process);
  kb.down('', 'ArrowRight', { keyCode: 229 });
  kb.up('', 'ArrowRight', { keyCode: 229 });
  await Promise.resolve();
  assert.deepEqual(kb.pastes, []);
  assert.deepEqual(kb.keys, stroke(K.ArrowRight));
});

for (const logicalShortcuts of [false, true]) {
  test('Dvorak paste sends a logical V hint only when negotiated: ' + logicalShortcuts, async t => {
    const kb = await keyboard(t, { layout: dvorak, logicalShortcuts });
    kb.controls.command({ type: 'shortcut', action: 'paste' });
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(kb.keys, stroke(K.ControlLeft, K.Period));
    assert.deepEqual(kb.hints, [0, logicalShortcuts ? 22 : 0, 0, 0]);
  });
}

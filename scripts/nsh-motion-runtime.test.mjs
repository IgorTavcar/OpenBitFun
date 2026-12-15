import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import { findMatchingNsh } from './ci/install-nsh.mjs';
import { applyPatch, webRuntimeEnv } from './nsh-motion-runtime.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SAMPLE_PATCH = [
  '--- a/sample.rs',
  '+++ b/sample.rs',
  '@@ -1,3 +1,4 @@',
  ' fn main() {',
  '-    println!("old");',
  '+    println!("new");',
  '+    println!("extra");',
  ' }',
  '',
].join('\n');

test('applyPatch normalizes CRLF patch files when patching LF sources', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'openbitfun-nsh-patch-'));
  try {
    const stage = path.join(dir, 'stage');
    const target = path.join(stage, 'sample.rs');
    mkdirSync(stage, { recursive: true });
    writeFileSync(target, 'fn main() {\n    println!("old");\n}\n');

    const crlfPatch = path.join(dir, 'change.patch');
    writeFileSync(crlfPatch, SAMPLE_PATCH.replace(/\n/g, '\r\n'));

    applyPatch(stage, crlfPatch);

    const patched = readFileSync(target, 'utf8');
    assert.equal(patched, 'fn main() {\n    println!("new");\n    println!("extra");\n}\n');
    assert.equal(patched.includes('\r'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('applyPatch reports the failing patch path on mismatch', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'openbitfun-nsh-patch-fail-'));
  try {
    const stage = path.join(dir, 'stage');
    mkdirSync(stage, { recursive: true });
    writeFileSync(path.join(stage, 'sample.rs'), 'fn other() {}\n');

    const patch = path.join(dir, 'mismatch.patch');
    writeFileSync(patch, SAMPLE_PATCH);

    assert.throws(() => applyPatch(stage, patch), (error) => {
      assert.match(String(error?.message), /mismatch\.patch/);
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('.gitattributes pins patch files and patches/ assets to LF', () => {
  const checked = [
    'patches/nsh-0.9.0/core.patch',
    'patches/nsh-0.9.0/base.patch',
    'patches/nsh-0.9.0/web.patch',
    'patches/nsh-0.9.0/macos.patch',
    'patches/nsh-0.9.0/windows.patch',
    'patches/nsh-0.9.0/android.patch',
    'patches/nsh-0.9.0/ios.patch',
    'patches/nsh-0.9.0/linux.patch',
    'patches/nsh-0.9.0/harmonyos.patch',
    'patches/@xterm__xterm@6.1.0-beta.141.patch',
  ];
  const output = execFileSync('git', ['check-attr', 'text', 'eol', '--', ...checked], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  for (const file of checked) {
    assert.match(output, new RegExp(`${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: text: set`));
    assert.match(output, new RegExp(`${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: eol: lf`));
  }
});

test('packaged NSH can generate turn ids on both HTTP LAN and secure origins', t => {
  const nsh = findMatchingNsh();
  const runtime = nsh && (process.env.NSH_RUNTIME || path.resolve(path.dirname(realpathSync(nsh.binary)), '../runtime'));
  if (!runtime || !existsSync(path.join(runtime, 'web', 'browser', 'bootstrap.js'))) {
    return t.skip('NSH web component is not installed');
  }
  const staged = webRuntimeEnv(process.env).NSH_RUNTIME;
  const bootstrap = readFileSync(path.join(staged, 'web', 'browser', 'bootstrap.js'), 'utf8');
  for (const secure of [false, true]) {
    const crypto = { getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto) };
    if (secure) crypto.randomUUID = function () { assert.equal(this, crypto); return 'native'; };
    let modules;
    runInNewContext(bootstrap, {
      crypto, Blob, File, URL, URLSearchParams, TextEncoder, TextDecoder, performance,
      setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
      __nsh_browser_bootstrap: host => { modules = host.createStandard(); },
    });
    const generator = modules.get('crypto').randomUUID;
    if (secure) {
      assert.equal(generator(), 'native');
    } else {
      // As in realm.js, expose the shim on the same Crypto instance.
      crypto.randomUUID = generator;
      const first = crypto.randomUUID();
      assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      assert.notEqual(crypto.randomUUID(), first);
    }
  }
});

test('NSH web paints native input text only once and leaves ordinary text runs intact', async t => {
  const nsh = findMatchingNsh();
  const runtime = nsh && (process.env.NSH_RUNTIME || path.resolve(path.dirname(realpathSync(nsh.binary)), '../runtime'));
  if (!runtime || !existsSync(path.join(runtime, 'web', 'nsh.js'))) {
    return t.skip('NSH web component is not installed');
  }
  const { JSDOM } = await import('jsdom');
  const { window } = new JSDOM();
  t.after(() => window.close());
  const { document, navigator } = window;
  for (const development of [true, false]) {
    const staged = webRuntimeEnv(process.env, development).NSH_RUNTIME;
    const source = readFileSync(path.join(staged, 'web', 'nsh.js'), 'utf8');
    // Exercise the staged mount operations without a WebAssembly engine or a graphics context.
    const prototype = runInNewContext(source.replace(/^export /gm, '').replaceAll('import.meta.url', '""') +
      '\nPlayer.prototype', { document, navigator, window, TextEncoder, TextDecoder });
    for (const config of [{}, { multiline: true }, { secure: true }]) {
      for (const textFirst of [true, false]) {
        const el = document.createElement('div');
        el._animation = {};
        el._props = { label: 'Field' };
        const player = Object.assign(Object.create(prototype), {
          view: () => el, styleClass: () => '', placeRun() {}, contentChanged() {}, wireInput() {},
          fieldStop() {}, inputScrolled() {}, linkStops() {}, linkRing() {},
        });
        const paint = text => player.op_t(['t', 1, 0, 0, 0, 0, [[0, 0, text, 0, 0]], []]);
        const placeholder = 'Example';
        if (textFirst) {
          paint(placeholder);
          assert.equal(el.querySelector('.nsh-run').textContent, placeholder);
        }
        player.op_in(['in', 1, { ...config, placeholder, editable: true }]);
        const field = el.querySelector(config.multiline ? 'textarea' : 'input');
        assert.equal(field.placeholder, placeholder);
        assert.equal(field.getAttribute('aria-label'), 'Field');
        if (config.secure) assert.equal(field.type, 'password');
        assert.equal(el.querySelector('.nsh-run'), null);
        const text = config.multiline ? 'Line 1\n\u4e2d\u6587' : 'Sample \u4e2d\u6587';
        player.op_iv(['iv', 1, text, 0]);
        paint(text);
        assert.equal(field.value, text);
        assert.equal(el.textContent, '');
        assert.equal(field.getAttribute('aria-label'), 'Field');
      }
    }
  }
});

function scrollPlayer(t, development = false) {
  const nsh = findMatchingNsh();
  const runtime = nsh && (process.env.NSH_RUNTIME || path.resolve(path.dirname(realpathSync(nsh.binary)), '../runtime'));
  if (!runtime || !existsSync(path.join(runtime, 'web', 'nsh.js'))) {
    return t.skip('NSH web component is not installed');
  }
  const staged = webRuntimeEnv(process.env, development).NSH_RUNTIME;
  const source = readFileSync(path.join(staged, 'web', 'nsh.js'), 'utf8');
  let now = 1000;
  let id = 0;
  const frames = new Map();
  const prototype = runInNewContext(
    source.replace(/^export /gm, '').replaceAll('import.meta.url', '""') + '\nPlayer.prototype',
    {
      document: {},
      navigator: { userAgent: '' },
      window: {},
      performance: { now: () => now },
      requestAnimationFrame: cb => { frames.set(++id, cb); return id; },
      cancelAnimationFrame: key => frames.delete(key),
      setTimeout: () => 1,
      clearTimeout: () => {},
      TextEncoder,
      TextDecoder,
    },
  );
  const player = Object.assign(Object.create(prototype), {
    drive() {},
    ownEnd() {},
    waitCommandEnd() {},
  });
  const frame = timestamp => {
    now = Math.max(now, timestamp);
    assert.equal(frames.size, 1, 'one frame callback for the whole glide');
    const [[key, callback]] = frames;
    frames.delete(key);
    callback(timestamp);
  };
  return { player, frame, frames, advanceInput: ms => { now += ms; } };
}

test('NSH web scrollSmoothly and stepScroll stay monotonic when rAF timestamp precedes performance.now()', t => {
  const runtime = scrollPlayer(t);
  if (!runtime) return;
  const { player, frame, frames } = runtime;

  // 1. scrollSmoothly: rAF callback timestamp 2 ms before performance.now() must never scroll backward
  //    and must settle crisply within ~150 ms.
  const el = { scrollLeft: 0, scrollTop: 0, scrollWidth: 200, clientWidth: 200, scrollHeight: 2000, clientHeight: 400 };
  player.scrollSmoothly(el, 0, 100, true);
  let prev = 0;
  let frameTime = 998; // precedes performance.now() = 1000
  for (let i = 0; i < 11 && frames.size; i++) {
    frame(frameTime);
    assert.ok(el.scrollTop >= prev, `scrollSmoothly moved backward: ${prev} -> ${el.scrollTop}`);
    assert.ok(el.scrollTop <= 100, `scrollSmoothly overshot: ${el.scrollTop}`);
    assert.ok(el.scrollTop - prev <= 20, 'a single 60 Hz frame moved over 20% of the step');
    prev = el.scrollTop;
    frameTime += 16.7;
  }
  assert.equal(el.scrollTop, 100);
  assert.equal(frames.size, 0);

  // 2. stepScroll: rAF timestamp before a.start must clamp t >= 0 (never scroll backward).
  const el2 = { scrollLeft: 0, scrollTop: 50, scrollWidth: 200, clientWidth: 200, scrollHeight: 2000, clientHeight: 400 };
  player.animateScroll(el2, 0, 250);
  frame(frameTime - 20); // precedes the animation start
  assert.equal(el2.scrollTop, 50);
});

test('NSH web glides redirected notches, reverses from the visible offset and leaves fine input direct', t => {
  const runtime = scrollPlayer(t, true);
  if (!runtime) return;
  const { player, frame, frames } = runtime;
  const el = {
    _horizontal: true, isConnected: true, _applied: 0, scrollLeft: 200, scrollTop: 0,
    scrollWidth: 2000, clientWidth: 400, scrollHeight: 200, clientHeight: 200,
  };
  player.scrollChain = () => [el];
  player.view = () => el;
  const wheel = (deltaY, deltaMode = 1) => {
    let prevented = false;
    player.wheel({ deltaMode, deltaX: 0, deltaY, preventDefault() { prevented = true; } });
    return prevented;
  };
  // A vertical wheel over a horizontal strip goes through the NSH fallback.
  assert.equal(wheel(3), true);
  frame(1016);
  assert.ok(el.scrollLeft > 200 && el.scrollLeft < 224);
  wheel(3);
  wheel(3);
  frame(1032);
  const shown = el.scrollLeft;
  assert.ok(shown > 224 && shown < 320);
  wheel(-1);
  frame(1048);
  assert.ok(el.scrollLeft < shown);
  // A virtualized list re-anchoring during the glide shifts the destination too.
  player.op_sb(['sb', 1, 50, 0]);
  for (let i = 1; i <= 9 && frames.size; i++) frame(1048 + 16 * i);
  assert.equal(el.scrollLeft, shown - 40 + 50);
  assert.equal(frames.size, 0);
  wheel(1);
  frame(1220);
  const beforePixel = el.scrollLeft;
  wheel(-2.5, 0);
  assert.equal(el.scrollLeft, beforePixel - 2.5);
  assert.equal(frames.size, 0);

  // The browser handles ordinary axes, including a large first touchpad delta.
  player.wheelLock = null;
  el._horizontal = false;
  el.scrollHeight = 2000;
  assert.equal(wheel(3), false);
  assert.equal(frames.size, 0);
});

test('NSH web leaves ordinary wheels, trackpads and Shift+wheel on the browser compositor', t => {
  const runtime = scrollPlayer(t);
  if (!runtime) return;
  const { player, frames } = runtime;
  const el = {
    isConnected: true, scrollLeft: 250, scrollTop: 1200,
    scrollWidth: 3000, clientWidth: 600, scrollHeight: 8000, clientHeight: 600,
  };
  player.scrollChain = () => [el];
  for (const [horizontal, overrides] of [
    [false, {}], [false, { deltaY: 3, deltaMode: 1 }], [false, { deltaY: -2.5 }],
    [false, { deltaY: -720 }], [false, { deltaX: 30 }], [false, { cancelable: false }],
    [true, { deltaX: 100, deltaY: 0 }], [true, { shiftKey: true }],
  ]) {
    el._horizontal = horizontal;
    player.wheelLock = null;
    el._wheelAt = null;
    player.wheel({ deltaMode: 0, deltaX: 0, deltaY: 100, ...overrides,
      preventDefault() { assert.fail('ordinary scroll intercepted'); } });
    assert.ok(el._wheelAt, 'browser owns scroll completion');
    assert.equal(frames.size, 0);
    assert.equal(el.scrollLeft, 250);
    assert.equal(el.scrollTop, 1200);
  }
});

test('NSH web interpolates redirected wheel steps on the display clock', t => {
  const runtime = scrollPlayer(t);
  if (!runtime) return;
  const { player, frame, frames } = runtime;
  const el = { scrollLeft: 0, scrollTop: 1200, scrollWidth: 600, clientWidth: 600, scrollHeight: 8000, clientHeight: 600 };
  let time = 1000;
  for (const [dy, hz] of [[-100, 60], [180, 90], [-360, 120], [720, 144]]) {
    const start = el.scrollTop;
    player.scrollSmoothly(el, 0, dy, true);
    const steps = [];
    while (frames.size && steps.length < Math.ceil(0.15 * hz)) {
      const before = el.scrollTop;
      frame(time += 1000 / hz);
      steps.push((el.scrollTop - before) / dy);
    }
    const stride = 10 / hz;
    let progress = 0;
    for (const [i, step] of steps.entries()) {
      progress += step;
      const expected = Math.min(1, stride * (i + 1));
      assert.ok(Math.abs(progress - expected) < 1e-8, `${hz} Hz, frame ${i + 1}: ${progress}`);
    }
    assert.ok(steps.length >= Math.ceil(hz / 10));
    assert.equal(el.scrollTop, start + dy);
    assert.equal(frames.size, 0);
  }
});

test('reduced motion skips redirected wheel and command animation, including a change mid-scroll', t => {
  const runtime = scrollPlayer(t);
  if (!runtime) return;
  const { player, frame, frames } = runtime;
  const el = {
    _applied: 0, scrollLeft: 0, scrollTop: 0, scrollWidth: 800, clientWidth: 300,
    scrollHeight: 800, clientHeight: 300,
    scrollTo({ left, top }) { this.scrollLeft = left; this.scrollTop = top; },
  };
  player.scrollSmoothly(el, 0, 100, true);
  frame(1020);
  const displayed = el.scrollTop;
  player.reducedMotion = { matches: true };
  player.scrollSmoothly(el, 0, 50, true);
  assert.equal(frames.size, 0);
  assert.equal(el.scrollTop, displayed + 50);
  player.scrollCommand(el, 30, 200, true);
  assert.equal(el.scrollTop, 200);
  assert.equal(el.scrollLeft, 30);
  assert.equal(frames.size, 0);
});

test('successive notches before vsync preserve elapsed travel and a single frame callback', t => {
  const runtime = scrollPlayer(t);
  if (!runtime) return;
  const { player, frame, frames, advanceInput } = runtime;
  const el = { scrollLeft: 0, scrollTop: 0, scrollWidth: 200, clientWidth: 200, scrollHeight: 2000, clientHeight: 400 };
  player.scrollSmoothly(el, 0, 100, true);
  advanceInput(8);
  player.scrollSmoothly(el, 0, 100, true);
  frame(1008);
  assert.equal(el.scrollTop, 8);
  frame(1058);
  assert.equal(el.scrollTop, 104);
  frame(1108);
  assert.equal(el.scrollTop, 200);
  assert.equal(frames.size, 0);
  player.animateScroll(el, 0, 100);
  frame(1158);
  assert.equal(el.scrollTop, 150);
  frame(1208);
  assert.equal(el.scrollTop, 100);
  assert.equal(frames.size, 0);
});

test('NSH web uses elapsed time without adding catch-up frames after a stall', t => {
  const runtime = scrollPlayer(t);
  if (!runtime) return;
  const { player, frame, frames } = runtime;
  const el = { scrollLeft: 0, scrollTop: 0, scrollWidth: 200, clientWidth: 200, scrollHeight: 2000, clientHeight: 400 };
  player.scrollSmoothly(el, 0, 480, true);
  frame(1016);
  assert.ok(Math.abs(el.scrollTop - 76.8) < 1e-6);
  frame(1100);
  assert.equal(el.scrollTop, 480);
  assert.equal(frames.size, 0);
});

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
    'patches/nsh-0.9.0/FrameAnimator.java',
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

test('NSH web scrollSmoothly and stepScroll stay monotonic when rAF timestamp precedes performance.now()', t => {
  const nsh = findMatchingNsh();
  const runtime = nsh && (process.env.NSH_RUNTIME || path.resolve(path.dirname(realpathSync(nsh.binary)), '../runtime'));
  if (!runtime || !existsSync(path.join(runtime, 'web', 'nsh.js'))) {
    return t.skip('NSH web component is not installed');
  }
  const staged = webRuntimeEnv(process.env, false).NSH_RUNTIME;
  const source = readFileSync(path.join(staged, 'web', 'nsh.js'), 'utf8');
  let now = 1000;
  let rafQueue = [];
  const prototype = runInNewContext(
    source.replace(/^export /gm, '').replaceAll('import.meta.url', '""') + '\nPlayer.prototype',
    {
      document: {},
      navigator: { userAgent: '' },
      window: {},
      performance: { now: () => now },
      requestAnimationFrame: cb => { rafQueue.push(cb); return rafQueue.length; },
      cancelAnimationFrame: () => {},
      setTimeout: () => 1,
      clearTimeout: () => {},
      TextEncoder,
      TextDecoder,
    },
  );
  const player = Object.assign(Object.create(prototype), {
    drive() {},
    ownEnd() {},
  });

  // 1. scrollSmoothly: rAF callback timestamp 2 ms before performance.now() must never scroll backward
  //    and must settle crisply within ~150 ms.
  const el = { scrollLeft: 0, scrollTop: 0, scrollWidth: 200, clientWidth: 200, scrollHeight: 2000, clientHeight: 400 };
  player.scrollSmoothly(el, 0, 100, true);
  let prev = 0;
  let frameTime = 998; // precedes performance.now() = 1000
  for (let i = 0; i < 12 && rafQueue.length > 0; i++) {
    const cb = rafQueue.shift();
    cb(frameTime);
    assert.ok(el.scrollTop >= prev, `scrollSmoothly moved backward: ${prev} -> ${el.scrollTop}`);
    assert.ok(el.scrollTop <= 100, `scrollSmoothly overshot: ${el.scrollTop}`);
    prev = el.scrollTop;
    frameTime += 16.7;
  }
  assert.equal(el.scrollTop, 100);

  // 2. stepScroll: rAF timestamp before a.start must clamp t >= 0 (never scroll backward).
  rafQueue = [];
  const el2 = { scrollLeft: 0, scrollTop: 50, scrollWidth: 200, clientWidth: 200, scrollHeight: 2000, clientHeight: 400 };
  player.animateScroll(el2, 0, 250);
  const firstStep = rafQueue.shift();
  firstStep(995); // precedes a.start = 1000
  assert.equal(el2.scrollTop, 50);
});

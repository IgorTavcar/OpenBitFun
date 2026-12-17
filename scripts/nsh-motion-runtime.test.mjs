import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import { findMatchingNsh, NSH_VERSION } from './ci/install-nsh.mjs';
import {
  addComponentWithRetry,
  addComponentWithRetryAsync,
  applyPatch,
  downloadCrateArchive,
  isInstalledComponentCurrent,
  webRuntimeEnv,
} from './nsh-motion-runtime.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PATCH_DIR = `patches/nsh-${NSH_VERSION.slice(1)}`;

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

test('isInstalledComponentCurrent detects missing, stale, corrupt, and matching NSH components', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'openbitfun-nsh-component-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runtimeDir = path.join(dir, 'runtime');
  const componentsDir = path.join(dir, 'components');
  mkdirSync(runtimeDir, { recursive: true });

  assert.equal(isInstalledComponentCurrent(runtimeDir, 'web', '0.10.0'), false);

  // Present runtime without components/<name>.json (source build or custom NSH_RUNTIME).
  mkdirSync(path.join(runtimeDir, 'web'), { recursive: true });
  assert.equal(isInstalledComponentCurrent(runtimeDir, 'web', '0.10.0'), true);

  // Matching release record.
  mkdirSync(componentsDir, { recursive: true });
  writeFileSync(path.join(componentsDir, 'web.json'), JSON.stringify({ version: '0.10.0', commit: 'abc' }));
  assert.equal(isInstalledComponentCurrent(runtimeDir, 'web', '0.10.0'), true);

  // Stale release record from previous NSH version.
  writeFileSync(path.join(componentsDir, 'web.json'), JSON.stringify({ version: '0.9.0', commit: 'old' }));
  assert.equal(isInstalledComponentCurrent(runtimeDir, 'web', '0.10.0'), false);

  // Corrupt record.
  writeFileSync(path.join(componentsDir, 'web.json'), '{invalid');
  assert.equal(isInstalledComponentCurrent(runtimeDir, 'web', '0.10.0'), false);
});

test('addComponentWithRetry and addComponentWithRetryAsync retry transient download failures and honor abort', async () => {
  const syncSleeps = [];
  let syncCalls = 0;
  addComponentWithRetry('/fake/nsh', 'web', {}, {
    attempts: 3,
    delayMs: 1000,
    runCommand: () => {
      syncCalls += 1;
      if (syncCalls < 3) throw new Error('timeout: per read');
    },
    sleep: (ms) => syncSleeps.push(ms),
  });
  assert.equal(syncCalls, 3);
  assert.deepEqual(syncSleeps, [1000, 2000]);

  assert.throws(
    () => addComponentWithRetry('/fake/nsh', 'web', {}, {
      attempts: 2,
      delayMs: 10,
      runCommand: () => { throw new Error('timeout: per read'); },
      sleep: () => {},
    }),
    /nsh component add web.*--no-web/,
  );

  const asyncSleeps = [];
  let asyncCalls = 0;
  await addComponentWithRetryAsync('/fake/nsh', 'web', {}, {
    attempts: 3,
    delayMs: 500,
    runCommand: async () => {
      asyncCalls += 1;
      if (asyncCalls < 2) throw new Error('timeout: per read');
    },
    sleep: async (ms) => asyncSleeps.push(ms),
  });
  assert.equal(asyncCalls, 2);
  assert.deepEqual(asyncSleeps, [500]);

  const abortController = new AbortController();
  let abortedCalls = 0;
  await assert.rejects(
    () => addComponentWithRetryAsync('/fake/nsh', 'web', {}, {
      attempts: 3,
      delayMs: 500,
      signal: abortController.signal,
      runCommand: async () => {
        abortedCalls += 1;
        abortController.abort();
        throw new Error('Aborted');
      },
      sleep: async () => { throw new Error('must not sleep after abort'); },
    }),
    /Aborted/,
  );
  assert.equal(abortedCalls, 1);
});

test('downloadCrateArchive retries curl TLS/network errors and cleans partial files between attempts', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'openbitfun-crate-dl-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const archive = path.join(dir, 'nsh-base-0.10.0.crate');
  const sleeps = [];
  let calls = 0;
  downloadCrateArchive('https://static.crates.io/crates/nsh-base/nsh-base-0.10.0.crate', archive, dir, {}, {
    attempts: 3,
    delayMs: 500,
    runCommand: (cmd, args) => {
      calls += 1;
      assert.equal(cmd, 'curl');
      assert.equal(existsSync(archive), false, 'stale partial archive must be removed before each attempt');
      assert.ok(args.includes('--connect-timeout'));
      assert.ok(args.includes('--speed-time'));
      writeFileSync(archive, `attempt-${calls}`);
      if (calls < 3) throw new Error('curl: (35) LibreSSL SSL_connect: SSL_ERROR_SYSCALL');
    },
    sleep: (ms) => sleeps.push(ms),
  });
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [500, 1000]);
  assert.equal(readFileSync(archive, 'utf8'), 'attempt-3');

  const failingArchive = path.join(dir, 'failing.crate');
  assert.throws(
    () => downloadCrateArchive('https://static.crates.io/crates/nsh-base/failing.crate', failingArchive, dir, {}, {
      attempts: 2,
      delayMs: 10,
      runCommand: () => {
        writeFileSync(failingArchive, 'partial');
        throw new Error('curl: (35) SSL_ERROR_SYSCALL');
      },
      sleep: () => {},
    }),
    /Failed to download .* after 2 attempts.*SSL_ERROR_SYSCALL/,
  );
  assert.equal(existsSync(failingArchive), false, 'failed download must not leave a partial archive behind');
});

test('.gitattributes pins patch files and patches/ assets to LF', () => {
  const checked = [
    `${PATCH_DIR}/base.patch`,
    `${PATCH_DIR}/web.patch`,
    `${PATCH_DIR}/macos.patch`,
    `${PATCH_DIR}/windows.patch`,
    `${PATCH_DIR}/linux.patch`,
    `${PATCH_DIR}/harmonyos.patch`,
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

function hasWebRuntime(development = false) {
  const nsh = findMatchingNsh();
  const wasm = development ? 'nsh-dev.wasm' : 'nsh-browser.wasm';
  const runtime = nsh && (process.env.NSH_RUNTIME || path.resolve(path.dirname(realpathSync(nsh.binary)), '../runtime'));
  return Boolean(runtime && existsSync(path.join(runtime, 'web', 'browser', 'bootstrap.js')) && existsSync(path.join(runtime, 'web', wasm)));
}

test('packaged NSH can generate turn ids on both HTTP LAN and secure origins', t => {
  if (!hasWebRuntime(false)) {
    return t.skip('NSH web component is not installed');
  }
  const staged = webRuntimeEnv(process.env).NSH_RUNTIME;
  const bootstrap = readFileSync(path.join(staged, 'web', 'browser', 'bootstrap.js'), 'utf8');
  for (const secure of [false, true]) {
    const crypto = { getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto) };
    if (secure) crypto.randomUUID = function () { assert.equal(this, crypto); return 'native'; };
    let modules;
    runInNewContext(bootstrap, {
      crypto, atob, btoa, Blob, File, URL, URLSearchParams, TextEncoder, TextDecoder, performance,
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
  if (!hasWebRuntime(false) || !hasWebRuntime(true)) {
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

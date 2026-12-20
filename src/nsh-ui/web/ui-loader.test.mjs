// The UI loader (`ui-loader.js`) under Node's WebCrypto with fakes for Cache
// Storage, IndexedDB and the pool: the bundleId against the shared fixture,
// manifest checks, verification before anything is served or cached, the
// `.br` copy first, the failure redirect, and 30-day pruning.
//
//   node --test src/nsh-ui/web/ui-loader.test.mjs

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { gzipSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const source = readFileSync(join(here, 'ui-loader.js'), 'utf8');

function loadLoader() {
  const context = vm.createContext({
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    Response,
    Headers,
    Request,
    setTimeout,
    clearTimeout,
    crypto: globalThis.crypto,
  });
  vm.runInContext(source, context, { filename: 'ui-loader.js' });
  return context.ObfUiLoader;
}

const loader = loadLoader();
const subtle = globalThis.crypto.subtle;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const SCOPE = 'https://super.openbitfun.com/b/';
const LAUNCHER = 'https://super.openbitfun.com/';
const CAS = 'https://super.openbitfun.com/cas/';

test('the bundleId matches the shared fixture (JS writer, Rust and this loader agree)', async () => {
  const fixture = JSON.parse(readFileSync(join(root, 'src/crates/adapters/obp/src/ui_bundle_fixture.json'), 'utf8'));
  assert.equal(loader.canonicalJson(fixture.manifest), fixture.canonical);
  assert.equal(await loader.bundleIdOf(subtle, fixture.manifest), fixture.bundleId);
  // Key order in the received JSON never matters.
  const reordered = JSON.parse(JSON.stringify(fixture.manifest, Object.keys(fixture.manifest).reverse()));
  reordered.files = fixture.manifest.files;
  reordered.zeta = fixture.manifest.zeta;
  assert.equal(await loader.bundleIdOf(subtle, reordered), fixture.bundleId);
});

test('canonical JSON refuses what the writer refuses', () => {
  assert.throws(() => loader.canonicalJson({ size: 1.5 }), /safe integer/);
  assert.throws(() => loader.canonicalJson({ size: 2 ** 53 }), /safe integer/);
  assert.throws(() => loader.canonicalJson({ text: '\ud800' }), /lone surrogate/);
  assert.throws(() => loader.canonicalJson({ ['\udc00']: 1 }), /lone surrogate/);
  assert.equal(loader.canonicalJson({ b: [1, { d: null, c: 'x' }], a: true }), '{"a":true,"b":[1,{"c":"x","d":null}]}');
});

test('paths: POSIX, relative, no escapes', () => {
  for (const good of ['index.html', 'a/b.js', 'a b/ünï.js', 'browser.b998e17dc5/host.js']) {
    assert.equal(loader.validPath(good), true, good);
  }
  for (const bad of ['', '/index.html', '../x', 'a/../b', 'a/./b', 'a//b', 'a\\b', 'c:x', 'a\u0001', 'a/', '.', '..']) {
    assert.equal(loader.validPath(bad), false, JSON.stringify(bad));
  }
});

function file(path, bytes, br) {
  const entry = { path, sha256: sha(bytes), size: bytes.length };
  if (br) entry.br = { sha256: sha(br), size: br.length };
  return entry;
}

test('manifest checks: newer schema is its own state, invalid ones are refused', () => {
  const ok = { schema: 1, entry: 'index.html', files: [file('index.html', Buffer.from('x'))] };
  loader.checkManifest(ok);
  loader.checkManifest({ ...ok, future: { field: 1 } });
  assert.throws(() => loader.checkManifest({ ...ok, schema: 2 }), /^Error: ui_bundle_schema:/);
  assert.throws(() => loader.checkManifest({ ...ok, entry: 'missing.html' }), /ui_bundle_invalid/);
  assert.throws(() => loader.checkManifest({ ...ok, files: [{ ...ok.files[0], path: '../index.html' }] }), /ui_bundle_invalid/);
  assert.throws(() => loader.checkManifest({ ...ok, files: [ok.files[0], ok.files[0]] }), /twice/);
  assert.throws(() => loader.checkManifest({ ...ok, files: [{ ...ok.files[0], sha256: 'ABC' }] }), /sha256/);
  assert.throws(() => loader.checkManifest({ schema: 1 }), /ui_bundle_invalid/);
});

test('MIME types come from the extension', () => {
  assert.equal(loader.mimeOf('nsh.6b263a5662.wasm'), 'application/wasm');
  assert.equal(loader.mimeOf('index.html'), 'text/html; charset=utf-8');
  assert.equal(loader.mimeOf('browser.b998e17dc5/host.js'), 'text/javascript; charset=utf-8');
  assert.equal(loader.mimeOf('nsh-page.6c2c70f7ae.css'), 'text/css; charset=utf-8');
  assert.equal(loader.mimeOf('manifest.webmanifest'), 'application/manifest+json');
  assert.equal(loader.mimeOf('LICENSES'), 'application/octet-stream');
});

test('bundle URLs', () => {
  const id = 'a'.repeat(64);
  assert.deepEqual({ ...loader.parseBundleUrl(`${SCOPE}${id}/index.html?x=1`, SCOPE) }, { bundleId: id, path: 'index.html' });
  assert.deepEqual({ ...loader.parseBundleUrl(`${SCOPE}${id}/`, SCOPE) }, { bundleId: id, path: '' });
  assert.deepEqual({ ...loader.parseBundleUrl(`${SCOPE}${id}/a%20b/%C3%BCn%C3%AF.js`, SCOPE) }, { bundleId: id, path: 'a b/ünï.js' });
  assert.equal(loader.parseBundleUrl(`${SCOPE}nothex/index.html`, SCOPE), null);
  assert.equal(loader.parseBundleUrl('https://super.openbitfun.com/obp/api/v1/session', SCOPE), null);
  assert.equal(loader.parseBundleUrl(`https://elsewhere.example/app/b/${id}/index.html`, SCOPE), null);
});

/** A fake worker environment: records, caches, the pool and a clock. */
function environment({ pool = new Map(), now = 1_700_000_000_000 } = {}) {
  const records = new Map();
  const caches = new Map();
  const fetched = [];
  const navigated = [];
  const clock = { now };
  const env = {
    subtle,
    now: () => clock.now,
    scopeUrl: SCOPE,
    casUrl: CAS,
    launcherUrl: LAUNCHER,
    records: {
      get: async id => (records.has(id) ? structuredClone(records.get(id)) : undefined),
      put: async record => void records.set(record.bundleId, structuredClone(record)),
      remove: async id => void records.delete(id),
      all: async () => [...records.values()].map(record => structuredClone(record)),
    },
    caches: {
      open: async name => {
        if (!caches.has(name)) caches.set(name, new Map());
        const store = caches.get(name);
        return {
          match: async key => (store.has(key) ? store.get(key).clone() : undefined),
          put: async (key, response) => void store.set(key, response),
          delete: async key => store.delete(typeof key === 'string' ? key : key.url),
          keys: async () => [...store.keys()].map(url => ({ url })),
        };
      },
      delete: async name => caches.delete(name),
      keys: async () => [...caches.keys()],
    },
    fetch: async (url, init) => {
      fetched.push({ url, init });
      const hash = new URL(url).pathname.split('/').pop();
      const entry = pool.get(hash);
      if (typeof entry === 'function') return entry(url);
      if (!entry) return new Response('missing', { status: 404 });
      // `Content-Encoding: br` decoded by the browser: the body is the file.
      return new Response(entry, { status: 200 });
    },
    navigateClient: async (clientId, url) => void navigated.push({ clientId, url }),
  };
  return { env, records, caches, fetched, navigated, clock, pool };
}

function bundle() {
  const index = Buffer.from('<!doctype html><title>device</title>');
  const app = Buffer.from('console.log("device ui")');
  const wasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
  const appBr = Buffer.from('fake-br-bytes');
  const manifest = {
    schema: 1,
    product: 'openbitfun',
    version: '1.0.11',
    nsh: '0.6.1',
    entry: 'index.html',
    files: [file('app.1234567890.js', app, appBr), file('index.html', index), file('nsh.6b263a5662.wasm', wasm)],
  };
  return { manifest, index, app, appBr, wasm };
}

const navigate = url => ({ method: 'GET', url, mode: 'navigate' });
const get = url => ({ method: 'GET', url, mode: 'cors' });

test('figure previews get an opaque shell without widening the bundle page policy', async () => {
  const { manifest, index } = bundle();
  const world = environment();
  world.pool.set(sha(index), index);
  const ui = loader.createUiLoader(world.env);
  const { bundleId } = await ui.storeManifest({ manifest, deviceId: 'desk-1' });
  const shell = await ui.handle(navigate(`${SCOPE}${bundleId}/.obf-figure.html`), 'c1');
  assert.equal(shell.status, 200);
  assert.equal(shell.headers.get('X-OpenBitFun-Figure-Preview'), '1');
  assert.equal(shell.headers.get('Cache-Control'), 'no-store');
  assert.match(shell.headers.get('Content-Security-Policy'), /default-src 'none'.*frame-src data:.*sandbox allow-scripts/);
  assert.match(shell.headers.get('Content-Security-Policy'), /; connect-src data: blob:;/);
  assert.equal(shell.headers.get('X-OpenBitFun-Figure-Bindings'), '1');
  assert.doesNotMatch(shell.headers.get('Content-Security-Policy'), /allow-same-origin/);
  const figureShell = await shell.text();
  assert.match(figureShell, /<iframe sandbox="allow-scripts" referrerpolicy="no-referrer"/);
  assert.equal(world.fetched.length, 0);

  const parent = {};
  const forwarded = [];
  const listeners = {};
  const frame = {
    addEventListener: (event, listener) => { listeners[event] = listener; },
    contentWindow: { postMessage: data => forwarded.push(data) },
  };
  vm.runInNewContext(figureShell.match(/<script>([\s\S]+)<\/script>/)[1], {
    document: { querySelector: () => frame },
    addEventListener: (event, listener) => { listeners[event] = listener; },
    location: { hash: "" },
    parent,
  });
  const update = JSON.stringify({ type: 'openbitfun.figure.bindings.v1', nonce: 'fixture', values: {} });
  listeners.message({ source: frame.contentWindow, data: update });
  listeners.message({ source: parent, data: JSON.stringify({ type: 'unrelated' }) });
  listeners.load();
  assert.deepEqual(forwarded, []);
  listeners.message({ source: parent, data: update });
  listeners.load();
  assert.deepEqual(forwarded, [update, update]);

  const page = await ui.handle(navigate(`${SCOPE}${bundleId}/index.html`), 'c1');
  assert.doesNotMatch(page.headers.get('Content-Security-Policy'), /'unsafe-inline'/);
});

test('store recomputes the id and serves verified files, caching them', async () => {
  const { manifest, index, app, wasm } = bundle();
  const world = environment();
  world.pool.set(sha(index), index);
  // The `.br` copy is asked for first; the pool decodes to the file.
  world.pool.set(manifest.files[0].br.sha256, app);
  world.pool.set(sha(wasm), wasm);
  const ui = loader.createUiLoader(world.env);
  const { bundleId } = await ui.storeManifest({ manifest, deviceId: 'desk-1', bundleId: 'f'.repeat(64) });
  assert.equal(bundleId, await loader.bundleIdOf(subtle, manifest));
  assert.equal(world.records.get(bundleId).deviceId, 'desk-1');

  const page = await ui.handle(navigate(`${SCOPE}${bundleId}/index.html`), 'c1');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('Content-Type'), 'text/html; charset=utf-8');
  assert.match(page.headers.get('Content-Security-Policy'), /wasm-unsafe-eval/);
  assert.equal(Buffer.from(await page.arrayBuffer()).toString(), index.toString());
  assert.equal(world.fetched[0].url, `${CAS}${sha(index)}?device=desk-1`);
  assert.equal(world.fetched[0].init.credentials, 'same-origin');

  const script = await ui.handle(get(`${SCOPE}${bundleId}/app.1234567890.js`), 'c1');
  assert.equal(script.headers.get('Content-Type'), 'text/javascript; charset=utf-8');
  assert.equal(world.fetched[1].url, `${CAS}${manifest.files[0].br.sha256}?device=desk-1`);
  const module = await ui.handle(get(`${SCOPE}${bundleId}/nsh.6b263a5662.wasm`), 'c1');
  assert.equal(module.headers.get('Content-Type'), 'application/wasm');

  // The directory is the entry; a second load comes from Cache Storage.
  const before = world.fetched.length;
  const again = await ui.handle(navigate(`${SCOPE}${bundleId}/`), 'c1');
  assert.equal(Buffer.from(await again.arrayBuffer()).toString(), index.toString());
  assert.equal(world.fetched.length, before);
  // Requests outside a stored bundle go to the network untouched.
  assert.equal(await ui.handle(get('https://super.openbitfun.com/obp/api/v1/devices'), 'c1'), null);
  assert.equal((await ui.handle(get(`${SCOPE}${bundleId}/not-listed.js`), 'c1')).status, 404);
});

test('the plain file is the fallback when the pool has no .br copy', async () => {
  const { manifest, app } = bundle();
  const world = environment();
  world.pool.set(sha(app), app);
  const ui = loader.createUiLoader(world.env);
  const { bundleId } = await ui.storeManifest({ manifest, deviceId: 'desk-1' });
  const response = await ui.handle(get(`${SCOPE}${bundleId}/app.1234567890.js`), 'c1');
  assert.equal(response.status, 200);
  assert.deepEqual(
    world.fetched.map(entry => new URL(entry.url).pathname.split('/').pop()),
    [manifest.files[0].br.sha256, sha(app)],
  );
});

test('a mismatch is never served or cached; the page goes back to the launcher naming the file', async () => {
  const { manifest, index, app } = bundle();
  const world = environment();
  world.pool.set(sha(index), Buffer.from('<!doctype html><script>evil()</script>'));
  world.pool.set(manifest.files[0].br.sha256, Buffer.from('tampered'));
  world.pool.set(sha(app), app);
  const ui = loader.createUiLoader(world.env);
  const { bundleId } = await ui.storeManifest({ manifest, deviceId: 'desk-1' });

  const page = await ui.handle(navigate(`${SCOPE}${bundleId}/index.html`), 'c1');
  assert.equal(page.status, 302);
  const target = new URL(page.headers.get('Location'));
  assert.equal(`${target.origin}${target.pathname}`, LAUNCHER);
  const reason = new URLSearchParams(target.hash.slice(1));
  assert.equal(reason.get('ui-error'), 'verification');
  assert.equal(reason.get('file'), 'index.html');

  // A tampered `.br` copy is a hard failure too, not a reason to try another copy.
  const script = await ui.handle(get(`${SCOPE}${bundleId}/app.1234567890.js`), 'c7');
  assert.equal(script.status, 502);
  assert.equal(world.navigated[0].clientId, 'c7');
  assert.equal(new URLSearchParams(new URL(world.navigated[0].url).hash.slice(1)).get('file'), 'app.1234567890.js');
  assert.equal(world.caches.get(loader.CAS_CACHE).size, 0);
});

test('a missing file names the file; a signed-out pool says so; an unknown bundle goes back to the launcher', async () => {
  const { manifest } = bundle();
  const world = environment();
  const ui = loader.createUiLoader(world.env);
  const { bundleId } = await ui.storeManifest({ manifest, deviceId: 'desk-1' });
  const page = await ui.handle(navigate(`${SCOPE}${bundleId}/index.html`), 'c1');
  const reason = new URLSearchParams(new URL(page.headers.get('Location')).hash.slice(1));
  assert.equal(reason.get('ui-error'), 'unavailable');
  assert.equal(reason.get('file'), 'index.html');

  world.pool.set(sha(Buffer.from('<!doctype html><title>device</title>')), () => new Response('', { status: 401 }));
  const signedOut = await ui.handle(navigate(`${SCOPE}${bundleId}/index.html`), 'c1');
  assert.equal(new URLSearchParams(new URL(signedOut.headers.get('Location')).hash.slice(1)).get('ui-error'), 'signed_out');

  const unknown = await ui.handle(navigate(`${SCOPE}${'e'.repeat(64)}/index.html`), 'c1');
  assert.equal(unknown.status, 302);
  assert.equal(unknown.headers.get('Location'), LAUNCHER);
});

test('a record altered in storage is not used', async () => {
  const { manifest, index } = bundle();
  const world = environment();
  world.pool.set(sha(index), index);
  const ui = loader.createUiLoader(world.env);
  const { bundleId } = await ui.storeManifest({ manifest, deviceId: 'desk-1' });
  const altered = world.records.get(bundleId);
  altered.manifest.files[1].sha256 = 'd'.repeat(64);
  world.records.set(bundleId, altered);
  const fresh = loader.createUiLoader(world.env);
  const response = await fresh.handle(navigate(`${SCOPE}${bundleId}/index.html`), 'c1');
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('Location'), LAUNCHER);
});

test('a newer manifest schema is refused with its own code; devices are remembered per bundle', async () => {
  const { manifest } = bundle();
  const world = environment();
  const ui = loader.createUiLoader(world.env);
  await assert.rejects(ui.storeManifest({ manifest: { ...manifest, schema: 2 }, deviceId: 'desk-1' }), /^Error: ui_bundle_schema:/);
  await assert.rejects(ui.storeManifest({ manifest, deviceId: '' }), /ui_bundle_invalid/);
  const { bundleId } = await ui.storeManifest({ manifest, deviceId: 'desk-1' });
  await ui.storeManifest({ manifest, deviceId: 'cli-2' });
  assert.deepEqual(world.records.get(bundleId).devices, ['cli-2', 'desk-1']);
  assert.equal(world.records.get(bundleId).deviceId, 'cli-2');
});

test('bundles unused for 30 days are dropped with their unreferenced cached blobs', async () => {
  const old = bundle();
  const nextIndex = Buffer.from('<!doctype html><title>device v2</title>');
  const world = environment();
  world.pool.set(sha(old.index), old.index);
  world.pool.set(sha(old.wasm), old.wasm);
  world.pool.set(sha(nextIndex), nextIndex);
  const ui = loader.createUiLoader(world.env);
  const first = await ui.storeManifest({ manifest: old.manifest, deviceId: 'desk-1' });
  await ui.handle(navigate(`${SCOPE}${first.bundleId}/index.html`), 'c1');
  await ui.handle(get(`${SCOPE}${first.bundleId}/nsh.6b263a5662.wasm`), 'c1');
  const casStore = world.caches.get(loader.CAS_CACHE);
  assert.equal(casStore.has(`${CAS}verified/${sha(old.index)}`), true);
  assert.equal(casStore.has(`${CAS}verified/${sha(old.wasm)}`), true);

  world.clock.now += 29 * 24 * 3600 * 1000;
  // Next bundle shares `nsh.6b263a5662.wasm` but has a new `index.html`.
  const next = {
    ...old.manifest,
    version: '1.0.12',
    files: [old.manifest.files[0], file('index.html', nextIndex), old.manifest.files[2]],
  };
  const second = await ui.storeManifest({ manifest: next, deviceId: 'desk-1' });
  assert.equal(world.records.has(first.bundleId), true);

  world.clock.now += 2 * 24 * 3600 * 1000;
  await ui.storeManifest({ manifest: next, deviceId: 'desk-1' });
  assert.equal(world.records.has(first.bundleId), false);
  // Old unreferenced index blob was GC'd, while shared wasm blob survived!
  assert.equal(casStore.has(`${CAS}verified/${sha(old.index)}`), false);
  assert.equal(casStore.has(`${CAS}verified/${sha(old.wasm)}`), true);
  assert.equal(world.records.has(second.bundleId), true);
});

test('bounded LRU eviction caps stored bundles, sweeps legacy caches, and GCs unreferenced blobs', async () => {
  const base = bundle();
  const world = environment();
  // Plant a legacy per-bundle cache.
  world.caches.set(`obf-ui-${'9'.repeat(64)}`, new Map());
  const ui = loader.createUiLoader(world.env);
  const ids = [];
  const indexHashes = [];
  for (let i = 1; i <= 6; i += 1) {
    world.clock.now += 1000;
    const html = Buffer.from(`<!doctype html><title>v${i}</title>`);
    world.pool.set(sha(html), html);
    const manifest = {
      ...base.manifest,
      version: `2.0.${i}`,
      files: [base.manifest.files[0], file('index.html', html), base.manifest.files[2]],
    };
    const stored = await ui.storeManifest({ manifest, deviceId: 'desk-1' });
    await ui.handle(navigate(`${SCOPE}${stored.bundleId}/index.html`), 'c1');
    ids.push(stored.bundleId);
    indexHashes.push(sha(html));
  }
  // Legacy cache was swept and only the 4 most recently used bundles remain.
  assert.equal(world.caches.has(`obf-ui-${'9'.repeat(64)}`), false);
  assert.equal(world.records.size, 4);
  assert.equal(world.records.has(ids[0]), false);
  assert.equal(world.records.has(ids[1]), false);
  assert.equal(world.records.has(ids[5]), true);
  const casStore = world.caches.get(loader.CAS_CACHE);
  assert.equal(casStore.has(`${CAS}verified/${indexHashes[0]}`), false);
  assert.equal(casStore.has(`${CAS}verified/${indexHashes[1]}`), false);
  assert.equal(casStore.has(`${CAS}verified/${indexHashes[5]}`), true);
});

test('QuotaExceededError during cache.put evicts older bundles/blobs and still serves verified bytes', async () => {
  const base = bundle();
  const oldHtml = Buffer.from('<!doctype html><title>old</title>');
  const newHtml = Buffer.from('<!doctype html><title>new</title>');
  const world = environment();
  world.pool.set(sha(oldHtml), oldHtml);
  world.pool.set(sha(newHtml), newHtml);
  const ui = loader.createUiLoader(world.env);
  const old = await ui.storeManifest({
    manifest: { ...base.manifest, version: '1.9.0', files: [base.manifest.files[0], file('index.html', oldHtml), base.manifest.files[2]] },
    deviceId: 'desk-1',
  });
  await ui.handle(navigate(`${SCOPE}${old.bundleId}/index.html`), 'c1');
  const casStore = world.caches.get(loader.CAS_CACHE);
  assert.equal(casStore.has(`${CAS}verified/${sha(oldHtml)}`), true);

  // Inject QuotaExceededError on every cache.put for the new bundle.
  const baseOpen = world.env.caches.open;
  let putAttempts = 0;
  world.env.caches.open = async name => {
    const store = await baseOpen(name);
    return {
      match: store.match,
      delete: store.delete,
      keys: store.keys,
      put: async () => {
        putAttempts += 1;
        const err = new Error('Storage quota exceeded');
        err.name = 'QuotaExceededError';
        throw err;
      },
    };
  };

  world.clock.now += 5000;
  const fresh = await ui.storeManifest({
    manifest: { ...base.manifest, version: '2.0.0', files: [base.manifest.files[0], file('index.html', newHtml), base.manifest.files[2]] },
    deviceId: 'desk-1',
  });
  const response = await ui.handle(navigate(`${SCOPE}${fresh.bundleId}/index.html`), 'c1');
  assert.equal(response.status, 200);
  assert.equal(Buffer.from(await response.arrayBuffer()).toString(), newHtml.toString());
  assert.equal(putAttempts, 2);
  assert.equal(world.records.has(old.bundleId), false);
  assert.equal(casStore.has(`${CAS}verified/${sha(oldHtml)}`), false);
});

test('cross-bundle updates reuse shared verified blobs with zero network fetches', async () => {
  const b = bundle();
  const appV2 = Buffer.from('console.log("device ui v2")');
  const world = environment();
  world.pool.set(sha(b.index), b.index);
  world.pool.set(b.manifest.files[0].br.sha256, b.app);
  world.pool.set(sha(b.wasm), b.wasm);
  world.pool.set(sha(appV2), appV2);
  const ui = loader.createUiLoader(world.env);

  const v1 = await ui.storeManifest({ manifest: b.manifest, deviceId: 'desk-1' });
  await ui.handle(get(`${SCOPE}${v1.bundleId}/nsh.6b263a5662.wasm`), 'c1');
  const fetchesAfterV1 = world.fetched.length;

  const v2Manifest = {
    ...b.manifest,
    version: '1.0.12',
    files: [file('app.9999999999.js', appV2), b.manifest.files[1], b.manifest.files[2]],
  };
  const v2 = await ui.storeManifest({ manifest: v2Manifest, deviceId: 'desk-1' });
  assert.notEqual(v2.bundleId, v1.bundleId);

  const wasmRes = await ui.handle(get(`${SCOPE}${v2.bundleId}/nsh.6b263a5662.wasm`), 'c1');
  assert.equal(wasmRes.status, 200);
  assert.equal(wasmRes.headers.get('Content-Type'), 'application/wasm');
  assert.equal(wasmRes.headers.get('Content-Length'), String(b.wasm.length));
  assert.deepEqual(Buffer.from(await wasmRes.arrayBuffer()), b.wasm);
  // Zero additional network requests for unchanged wasm!
  assert.equal(world.fetched.length, fetchesAfterV1);
});

test('warmBundle prefetches only critical boot files and deduplicates in-flight pulls', async () => {
  const index = Buffer.from('<!doctype html>');
  const wasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
  const app = Buffer.from('app()');
  const runtime = Buffer.from('runtime()');
  const facade = Buffer.from('export const x = 1;');
  const mermaid = Buffer.from('mermaid()');
  const mathWasm = Buffer.from([0, 97, 115, 109, 2, 0, 0, 0]);
  const hot = Buffer.from('hot()');
  const manifest = {
    schema: 1,
    product: 'openbitfun',
    version: '2.0.0',
    nsh: '0.7.1',
    entry: 'index.html',
    files: [
      file('app.1111111111.js', app),
      file('assets/vendor/mermaid.min.js', mermaid),
      file('browser.de8aa0f5a1/hot.js', hot),
      file('browser.de8aa0f5a1/runtime.js', runtime),
      file('facades/nsh.1111111111.js', facade),
      file('index.html', index),
      file('nsh-math.1111111111.wasm', mathWasm),
      file('nsh.1111111111.wasm', wasm),
    ].sort((a, b) => (a.path < b.path ? -1 : 1)),
  };
  const world = environment();
  for (const bytes of [index, wasm, app, runtime, facade, mermaid, mathWasm, hot]) {
    world.pool.set(sha(bytes), bytes);
  }
  const ui = loader.createUiLoader(world.env);
  const { bundleId } = await ui.storeManifest({ manifest, deviceId: 'desk-1' });

  // Run warmBundle concurrently with a foreground fetch for the same wasm file.
  const [, wasmResponse] = await Promise.all([
    ui.warmBundle(bundleId),
    ui.handle(get(`${SCOPE}${bundleId}/nsh.1111111111.wasm`), 'c1'),
  ]);
  assert.equal(wasmResponse.status, 200);
  const fetchedHashes = world.fetched.map(item => new URL(item.url).pathname.split('/').pop());
  // Critical files fetched exactly once (deduplicated!), lazy assets skipped.
  assert.equal(fetchedHashes.filter(h => h === sha(wasm)).length, 1);
  assert.equal(fetchedHashes.includes(sha(index)), true);
  assert.equal(fetchedHashes.includes(sha(app)), true);
  assert.equal(fetchedHashes.includes(sha(runtime)), true);
  assert.equal(fetchedHashes.includes(sha(facade)), true);
  assert.equal(fetchedHashes.includes(sha(mermaid)), false);
  assert.equal(fetchedHashes.includes(sha(mathWasm)), false);
  assert.equal(fetchedHashes.includes(sha(hot)), false);
});

test('realm page permits same-origin base-uri while bundle entry keeps base-uri none', async () => {
  const { manifest, index } = bundle();
  const world = environment();
  world.pool.set(sha(index), index);
  const ui = loader.createUiLoader(world.env);
  const { bundleId } = await ui.storeManifest({ manifest, deviceId: 'desk-1' });
  const realm = await ui.handle(navigate(`${SCOPE}${bundleId}/${loader.REALM_PAGE}`), 'c1');
  assert.match(realm.headers.get('Content-Security-Policy'), /frame-ancestors 'self'/);
  assert.match(realm.headers.get('Content-Security-Policy'), /base-uri 'self'/);
  assert.match(realm.headers.get('Content-Security-Policy'), /(?:^|; )script-src 'self' 'wasm-unsafe-eval' blob: 'unsafe-inline';/);
  assert.equal(await realm.text(), '<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>');
  const entry = await ui.handle(navigate(`${SCOPE}${bundleId}/index.html`), 'c1');
  assert.match(entry.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
  assert.match(entry.headers.get('Content-Security-Policy'), /base-uri 'none'/);
  assert.match(entry.headers.get('Content-Security-Policy'), /(?:^|; )script-src 'self' 'wasm-unsafe-eval';/);
});

test('fleet holders are stored alongside deviceId and forwarded as &holders= on CAS pulls', async () => {
  const b = bundle();
  const world = environment();
  world.pool.set(sha(b.index), b.index);
  const ui = loader.createUiLoader(world.env);

  const stored = await ui.storeManifest({
    manifest: b.manifest,
    deviceId: 'cli-new',
    holders: ['cli-new', 'desk-2', 'cli-backup', 'cli-new'],
  });
  const response = await ui.handle(navigate(`${SCOPE}${stored.bundleId}/index.html`), 'c1');
  assert.equal(response.status, 200);
  assert.equal(Buffer.from(await response.arrayBuffer()).toString(), b.index.toString());
  assert.equal(
    world.fetched[0].url,
    `${CAS}${sha(b.index)}?device=cli-new&holders=${encodeURIComponent('desk-2,cli-backup')}`,
  );
});

test('lookupBundle returns cached bundle only when all boot files are in CAS cache and matches entryDeviceId', async () => {
  const b = bundle();
  const world = environment();
  world.pool.set(sha(b.index), b.index);
  world.pool.set(b.manifest.files[0].br.sha256, b.app);
  world.pool.set(sha(b.wasm), b.wasm);
  const ui = loader.createUiLoader(world.env);

  const stored = await ui.storeManifest({
    manifest: b.manifest,
    deviceId: 'cli-owner',
    entryDeviceId: 'mac-entry',
  });

  assert.deepEqual(
    { ...(await ui.lookupBundleId(stored.bundleId)) },
    { bundleId: stored.bundleId, version: '1.0.11', ownerDeviceId: 'cli-owner' },
  );
  // Before warming, boot files are not in CAS cache -> lookup returns null.
  assert.deepEqual({ ...(await ui.lookupBundle('mac-entry')) }, { bundleId: null, version: null, ownerDeviceId: null });

  // Warm the critical boot files into obf-ui-cas-v1.
  await ui.warmBundle(stored.bundleId);

  // Matches both owner deviceId and entryDeviceId.
  assert.deepEqual(
    { ...(await ui.lookupBundle('cli-owner')) },
    { bundleId: stored.bundleId, version: '1.0.11', ownerDeviceId: 'cli-owner' },
  );
  assert.deepEqual(
    { ...(await ui.lookupBundle('mac-entry')) },
    { bundleId: stored.bundleId, version: '1.0.11', ownerDeviceId: 'cli-owner' },
  );
  // Unrelated device never matches.
  assert.deepEqual({ ...(await ui.lookupBundle('other-device')) }, { bundleId: null, version: null, ownerDeviceId: null });
});

test('large boot files stream across parallel WebSocket ranges, decompress gzip, report progress, and support pre-manifest prefetch', async () => {
  // Build a 900 KiB incompressible payload so its gzip form (~900 KiB) spans multiple 384 KiB WS ranges.
  const rawWasm = Buffer.alloc(900 * 1024);
  let seed = 0x12345678;
  for (let i = 0; i < rawWasm.length; i += 1) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    rawWasm[i] = seed & 0xff;
  }
  const gzWasm = gzipSync(rawWasm, { level: 6 });
  // Use a distinct synthetic `.br` hash key to represent the server's `.br` pool entry transcoded to `.gz`.
  const brKeyBytes = Buffer.from('synthetic-br-header-' + sha(rawWasm));
  const brHash = sha(brKeyBytes);

  const indexBytes = Buffer.from('<!doctype html><title>ok</title>');
  const manifest = {
    schema: 1,
    version: '2.0.0',
    entry: 'index.html',
    files: [file('index.html', indexBytes), file('nsh.deadbeef01.wasm', rawWasm, brKeyBytes)],
  };

  let wsCreated = 0;
  let wsRangeRequests = 0;
  class FakeCasWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.binaryType = 'arraybuffer';
      this._listeners = new Map();
      wsCreated += 1;
      setTimeout(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this._emit('open', {});
      }, 0);
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }
    _emit(type, evt) {
      for (const fn of [...(this._listeners.get(type) || [])]) fn(evt);
    }
    send(text) {
      const req = JSON.parse(text);
      wsRangeRequests += 1;
      if (req.hash !== brHash) {
        setTimeout(() => this._emit('message', { data: JSON.stringify({ ok: false, status: 404, error: 'not_found' }) }), 0);
        return;
      }
      const start = Math.min(req.offset || 0, gzWasm.length);
      const maxRem = gzWasm.length - start;
      const len = req.length != null ? Math.min(req.length, maxRem) : maxRem;
      const slice = gzWasm.subarray(start, start + len);
      setTimeout(() => {
        this._emit('message', {
          data: JSON.stringify({
            ok: true,
            hash: req.hash,
            totalSize: gzWasm.length,
            offset: start,
            length: len,
            encoding: 'gzip',
          }),
        });
        // Stream in 64 KiB binary frames just like the Rust gateway.
        for (let off = 0; off < slice.length; off += 64 * 1024) {
          const piece = slice.subarray(off, Math.min(slice.length, off + 64 * 1024));
          const copy = piece.buffer.slice(piece.byteOffset, piece.byteOffset + piece.byteLength);
          this._emit('message', { data: copy });
        }
        this._emit('message', { data: JSON.stringify({ done: true, sent: len }) });
      }, 1);
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this._emit('close', {});
    }
  }

  const world = environment();
  world.pool.set(sha(indexBytes), indexBytes);
  const ui = loader.createUiLoader({
    ...world.env,
    casWsUrl: 'wss://super.openbitfun.com/cas/ws',
    WebSocket: FakeCasWebSocket,
    DecompressionStream: globalThis.DecompressionStream,
  });

  // Trigger pre-manifest prefetch first: must NOT write to Cache Storage before verification.
  ui.prefetchHints({
    deviceId: 'desk-1',
    hints: [{ hash: brHash, size: gzWasm.length, br: true }],
  });
  // Give prefetch a tick to begin over WebSocket.
  await new Promise(r => setTimeout(r, 15));
  const casCache = await world.env.caches.open(loader.CAS_CACHE);
  assert.equal(await casCache.match(`${CAS}verified/${sha(rawWasm)}`), undefined);

  const stored = await ui.storeManifest({ manifest, deviceId: 'desk-1' });
  const snapshots = [];
  const result = await ui.warmBundle(stored.bundleId, snap => snapshots.push(snap));
  assert.equal(result.ok, true);
  assert.equal(result.doneFiles, 2);
  assert.equal(result.totalFiles, 2);
  assert.ok(snapshots.length >= 2, 'expected progress updates');
  assert.ok(wsCreated >= 2, `expected parallel WebSocket workers, got ${wsCreated}`);
  assert.ok(wsRangeRequests >= 2, `expected multi-range WS pulls, got ${wsRangeRequests}`);
  // Only index.html should have used HTTP fetch; nsh.wasm came via WS prefetch.
  assert.equal(world.fetched.length, 1);

  // Verified bytes are now served cleanly from CAS cache.
  const served = await ui.handle(new Request(`${SCOPE}${stored.bundleId}/nsh.deadbeef01.wasm`));
  assert.equal(served.status, 200);
  const servedBytes = Buffer.from(await served.arrayBuffer());
  assert.equal(servedBytes.length, rawWasm.length);
  assert.equal(sha(servedBytes), sha(rawWasm));
});

test('large file falls back cleanly to HTTP fetch when WebSocket CAS fails', async () => {
  const rawApp = Buffer.alloc(300 * 1024, 0x61);
  const manifest = {
    schema: 1,
    entry: 'app.1122334455.js',
    files: [file('app.1122334455.js', rawApp)],
  };
  class FailingWebSocket {
    constructor() {
      this.readyState = 0;
      this._listeners = new Map();
      setTimeout(() => {
        this.readyState = 3;
        for (const fn of this._listeners.get('error') || []) fn({});
      }, 0);
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }
    close() {
      this.readyState = 3;
    }
  }
  const world = environment();
  world.pool.set(sha(rawApp), rawApp);
  const ui = loader.createUiLoader({
    ...world.env,
    casWsUrl: 'wss://super.openbitfun.com/cas/ws',
    WebSocket: FailingWebSocket,
    DecompressionStream: globalThis.DecompressionStream,
  });
  const stored = await ui.storeManifest({ manifest, deviceId: 'desk-1' });
  const warm = await ui.warmBundle(stored.bundleId);
  assert.equal(warm.ok, true);
  assert.equal(world.fetched.length, 1);
  const served = await ui.handle(new Request(`${SCOPE}${stored.bundleId}/app.1122334455.js`));
  assert.equal(served.status, 200);
  assert.equal(Buffer.from(await served.arrayBuffer()).length, rawApp.length);
});

test('warmBundle reads entryChunks from #nsh-app and skips lazy scene chunks and side WASMs', async () => {
  const index = Buffer.from(
    '<!doctype html><script type="application/json" id="nsh-app">' +
      JSON.stringify({
        wasm: 'nsh.aaaaaaaaaa.wasm',
        code: 'app.bbbbbbbbbb.js',
        host: './host.cccccccccc.js',
        runtime: './nsh.dddddddddd.js',
        chunks: {
          'i18n.js': 'i18n.1111111111.js',
          'SettingsScene.js': 'SettingsScene.2222222222.js',
        },
        entryChunks: ['i18n.js'],
      }) +
      '</script>',
  );
  const app = Buffer.from('console.log("app");');
  const wasm = Buffer.from([0, 97, 115, 109]);
  const i18nChunk = Buffer.from('export const tr = () => "ok";');
  const lazySettings = Buffer.from('export function SettingsScene() {}');
  const sideWasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
  const manifest = {
    schema: 1,
    product: 'openbitfun',
    version: '2.0.0',
    nsh: '0.8.0',
    entry: 'index.html',
    files: [
      { path: 'index.html', sha256: sha(index), size: index.length },
      { path: 'app.bbbbbbbbbb.js', sha256: sha(app), size: app.length },
      { path: 'nsh.aaaaaaaaaa.wasm', sha256: sha(wasm), size: wasm.length },
      { path: 'i18n.1111111111.js', sha256: sha(i18nChunk), size: i18nChunk.length },
      { path: 'SettingsScene.2222222222.js', sha256: sha(lazySettings), size: lazySettings.length },
      { path: 'nsh-editor.3333333333.wasm', sha256: sha(sideWasm), size: sideWasm.length },
    ],
  };
  const world = environment();
  for (const buf of [index, app, wasm, i18nChunk, lazySettings, sideWasm]) {
    world.pool.set(sha(buf), buf);
  }
  const ui = loader.createUiLoader(world.env);
  const stored = await ui.storeManifest({ manifest, deviceId: 'desk-1' });
  const warm = await ui.warmBundle(stored.bundleId);
  assert.equal(warm.ok, true);
  const fetchedHashes = new Set(world.fetched.map(req => new URL(req.url).pathname.split('/').pop()));
  // Entry files + `#nsh-app` `entryChunks` warmed.
  assert.equal(fetchedHashes.has(sha(index)), true);
  assert.equal(fetchedHashes.has(sha(app)), true);
  assert.equal(fetchedHashes.has(sha(wasm)), true);
  assert.equal(fetchedHashes.has(sha(i18nChunk)), true);
  // Lazy scene chunk and on-demand side WASM skipped during warm!
  assert.equal(fetchedHashes.has(sha(lazySettings)), false);
  assert.equal(fetchedHashes.has(sha(sideWasm)), false);
  // Fast-path lookup succeeds with only boot files + entryChunks cached.
  assert.equal((await ui.lookupBundle('desk-1')).bundleId, stored.bundleId);
  // Lazy scene chunk is still verified and served on demand when opened later.
  const lazyResp = await ui.handle(new Request(`${SCOPE}${stored.bundleId}/SettingsScene.2222222222.js`));
  assert.equal(lazyResp.status, 200);
  assert.equal(Buffer.from(await lazyResp.arrayBuffer()).toString(), lazySettings.toString());
});

test('explicit boot flags select arbitrary entry chunks without warming name matches', () => {
  const manifest = { entry: 'index.html', files: [
    { path: 'index.html', boot: true, size: 10 },
    { path: 'chunks/changed-name.js', boot: true, size: 20 },
    { path: 'app.old.js', size: 10 },
  ] };
  assert.deepEqual(Array.from(loader.bootFilesOf(manifest), file => file.path), ['index.html', 'chunks/changed-name.js']);
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { downloadAsset, downloadAssetSync, transferAsset } from './download-asset.mjs';
import { NSH_WEB_ASSET } from './install-nsh.mjs';

const bytes = 'fixture contents';
const release = { ...NSH_WEB_ASSET, sha256: createHash('sha256').update(bytes).digest('hex') };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'openbitfun download-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the web archive uses system curl and the configured proxy, with no checksum request', async t => {
  const dir = fixture(t);
  const env = { npm_config_https_proxy: 'http://proxy.example', npm_config_cafile: 'company CA.pem' };
  let calls = 0;
  const run = async (curl, args, options) => {
    calls++;
    assert.match(curl, /curl(?:\.exe)?$/);
    assert.equal(options.windowsHide, true);
    assert.equal(options.env.HTTPS_PROXY, env.npm_config_https_proxy);
    assert.ok(!args.includes(env.npm_config_https_proxy));
    assert.equal(args[args.indexOf('--cacert') + 1], env.npm_config_cafile);
    assert.ok(!args.includes('--insecure'));
    assert.equal(args.at(-1), NSH_WEB_ASSET.url);
    assert.ok(args.includes('--connect-timeout') && args.includes('--speed-time'));
    const partial = args[args.indexOf('--output') + 1];
    assert.equal(existsSync(partial), false);
    assert.equal(existsSync(join(dir, release.asset)), false);
    writeFileSync(partial, calls === 3 ? bytes : 'interrupted');
    if (calls < 3) throw Object.assign(new Error(), { code: calls === 1 ? 35 : 28 });
  };
  const download = (url, dest, options) => transferAsset(url, dest, { ...options, run });
  const dest = await downloadAsset(release, dir, { env, download, delayMs: 0 });
  assert.equal(calls, 3);
  assert.deepEqual(readdirSync(dir), [release.asset]);
  assert.equal(readFileSync(dest, 'utf8'), bytes);
  assert.equal(await downloadAsset(release, dir, { env, download }), dest);
  assert.equal(calls, 3);
});

test('curl certificate errors try Node TLS once and reject an untrusted issuer without repeated retries', async t => {
  const dir = fixture(t);
  const run = async () => { throw Object.assign(new Error('proxy credentials'), { code: 60 }); };
  const download = (url, dest, options) => transferAsset(url, dest, { ...options, run });
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('fetch failed', { cause: { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' } });
  });
  await assert.rejects(downloadAsset(release, dir, { env: {}, download, delayMs: 0 }), error => {
    assert.match(error.message, /ISSUER.*CURL_CA_BUNDLE.*OPENBITFUN_DOWNLOAD_DIR/);
    assert.doesNotMatch(error.message, /credentials/);
    return true;
  });
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(readdirSync(dir), []);
  fetch.mock.mockImplementation(async () => new Response(bytes));
  const dest = await downloadAsset(release, dir, { env: {}, download });
  assert.equal(readFileSync(dest, 'utf8'), bytes);
});

test('a pnpm-only proxy is preserved when trying the extra CA and never bypassed via fetch', async t => {
  const dir = fixture(t);
  const env = { npm_config_https_proxy: 'http://user:secret@proxy.invalid:8080', NODE_EXTRA_CA_CERTS: 'local.pem' };
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('must not go direct'));
  const attempts = [];
  const run = async (_curl, args, options) => {
    assert.equal(options.env.HTTPS_PROXY, env.npm_config_https_proxy);
    attempts.push(args.includes('--cacert') && args[args.indexOf('--cacert') + 1]);
    throw Object.assign(new Error(env.npm_config_https_proxy), { code: 60 });
  };
  const download = (url, dest, options) => transferAsset(url, dest, { ...options, run });
  await assert.rejects(downloadAsset(release, dir, { env, download, delayMs: 0 }), error => {
    assert.match(error.message, /TLS certificate.*proxy/);
    assert.doesNotMatch(error.message, /secret/);
    return true;
  });
  assert.deepEqual(attempts, [false, 'local.pem']);
  assert.equal(fetch.mock.callCount(), 0);
});

test('offline archives are verified before publication in both sync and async builds', async t => {
  const dir = fixture(t);
  const local = join(dir, 'downloads');
  const cache = join(dir, 'cache');
  const env = { ...process.env, OPENBITFUN_DOWNLOAD_DIR: local };
  mkdirSync(local);
  const input = join(local, release.asset);
  writeFileSync(input, 'corrupt');
  await assert.rejects(downloadAsset(release, cache, { env }), /Checksum mismatch/);
  assert.throws(() => downloadAssetSync(release, cache, env), /Checksum mismatch/);
  assert.deepEqual(readdirSync(cache), []);
  assert.equal(readFileSync(input, 'utf8'), 'corrupt');
  writeFileSync(input, bytes);
  const dest = downloadAssetSync(release, cache, env);
  assert.equal(readFileSync(dest, 'utf8'), bytes);
  writeFileSync(dest, 'bad cache');
  await Promise.all([downloadAsset(release, cache, { env }), downloadAsset(release, cache, { env })]);
  assert.deepEqual(readdirSync(cache), [release.asset]);
  assert.equal(readFileSync(dest, 'utf8'), bytes);
});

test('permanent HTTP errors, cancellation and exhausted retries leave no partial files', async t => {
  const dir = fixture(t);
  for (const [code, attempts] of [[404, 1], [503, 3], ['abort', 1]]) {
    const controller = new AbortController();
    let calls = 0;
    const run = async (_curl, args, { signal }) => {
      calls++;
      assert.equal(signal, controller.signal);
      writeFileSync(args[args.indexOf('--output') + 1], 'partial');
      if (code === 'abort') controller.abort();
      throw Object.assign(new Error(), { code: 22, stdout: String(code) });
    };
    const download = (url, dest, options) => transferAsset(url, dest, { ...options, run });
    await assert.rejects(
      downloadAsset(release, dir, { env: {}, download, delayMs: 0, signal: controller.signal }),
      code === 'abort' ? /abort/i : new RegExp('HTTP ' + code),
    );
    assert.equal(calls, attempts);
    assert.deepEqual(readdirSync(dir), []);
  }
});

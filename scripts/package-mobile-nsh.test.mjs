import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { mobilePackageCommand, withAndroidManifest } from './package-mobile-nsh.mjs';

test('Android packages probe the same runner directory as the active Cargo', () => {
  const env = { CARGO_TARGET_DIR: '/old/runner', RUSTUP_TOOLCHAIN: 'stable' };
  assert.deepEqual(mobilePackageCommand(['android'], env, true).env, { RUSTUP_TOOLCHAIN: 'stable' });
  assert.equal(env.CARGO_TARGET_DIR, '/old/runner');
  assert.equal(mobilePackageCommand(['android'], env, false).env, env);
  assert.equal(mobilePackageCommand(['ios'], env, true).env, env);
  const local = { RUSTUP_TOOLCHAIN: 'stable' };
  assert.equal(mobilePackageCommand(['android'], local, true).env, local);
});

test('mobile cleartext exception is limited to the loopback viewer', () => {
  const read = file => readFileSync(new URL('../src/apps/mobile-nsh/' + file, import.meta.url), 'utf8');
  assert.notEqual(JSON.parse(read('nsh.json')).android?.usesCleartextTraffic, true);
  const xml = read('android/res/xml/openbitfun_loopback.xml');
  assert.match(xml, /<base-config cleartextTrafficPermitted="false"\s*\/>/);
  assert.match(xml, /<domain-config cleartextTrafficPermitted="true">/);
  assert.deepEqual(xml.match(/<domain\b[^>]*>[^<]*<\/domain>/g), [
    '<domain includeSubdomains="false">127.0.0.1</domain>',
  ]);
});

test('Android package leaves the SDK intact and links the policy before signing', t => {
  const sdk = mkdtempSync(path.join(tmpdir(), 'mobile test sdk '));
  t.after(() => rmSync(sdk, { recursive: true, force: true }));
  const exe = process.platform === 'win32' ? 'aapt2.exe' : 'aapt2';
  const tool = path.join('build-tools', '35.0.1', exe);
  const manifest = path.join(sdk, 'AndroidManifest.xml');
  mkdirSync(path.join(sdk, 'platforms'));
  mkdirSync(path.dirname(path.join(sdk, tool)), { recursive: true });
  writeFileSync(path.join(sdk, tool), 'original');
  // Substitute a Node fixture for the final SDK process. It prints exactly
  // what aapt2 would read without requiring an Android installation in CI.
  writeFileSync(path.join(sdk, 'link'), "process.stdout.write(require('node:fs').readFileSync(process.argv[3]))");
  let stage;
  withAndroidManifest({ ...process.env, ANDROID_HOME: sdk }, env => {
    stage = env.ANDROID_HOME;
    assert.notEqual(stage, sdk);
    assert.equal(env.OPENBITFUN_ANDROID_AAPT2, path.join(sdk, tool));
    assert.equal(realpathSync(path.join(stage, 'platforms')), realpathSync(path.join(sdk, 'platforms')));
    const args = ['link', '--manifest', manifest, '--proto-format'];
    const opts = { cwd: sdk, env: { ...env, OPENBITFUN_ANDROID_AAPT2: process.execPath },
      encoding: 'utf8', windowsHide: true };
    const original = '<manifest><application android:label="OpenBitFun"></application></manifest>';
    writeFileSync(manifest, original);
    const linked = execFileSync(path.join(stage, tool), args, opts);
    assert.equal(linked, original.replace('<application ',
      '<application android:networkSecurityConfig="@xml/openbitfun_loopback" '));
    assert.equal(readFileSync(manifest, 'utf8'), original);
    // Later NSH releases may already install the same policy on AppActivity.
    const upstream = linked.replace(' android:networkSecurityConfig=', '\n  android:networkSecurityConfig = ')
      .replace('openbitfun_loopback', 'nsh_loopback');
    writeFileSync(manifest, upstream);
    assert.equal(execFileSync(path.join(stage, tool), args, opts), upstream);
    writeFileSync(manifest, "<manifest><application\n android:usesCleartextTraffic = 'true'/></manifest>");
    const unsafe = spawnSync(path.join(stage, tool), args, opts);
    assert.notEqual(unsafe.status, 0);
    assert.match(unsafe.stderr, /app-wide Android cleartext/);
  });
  assert.equal(existsSync(stage), false);
  assert.equal(readFileSync(path.join(sdk, tool), 'utf8'), 'original');
});

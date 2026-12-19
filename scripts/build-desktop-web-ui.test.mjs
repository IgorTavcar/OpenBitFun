import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildDesktopWebUi,
  buildDesktopWebUiAsync,
  computeDesktopWebSourceFingerprint,
  planDesktopWebBuild,
  resolveNshEnvironment,
  swapBundleDirectory,
} from './build-desktop-web-ui.mjs';
import { writeUiBundleManifest } from './write-ui-bundle-manifest.mjs';
import { NSH_VERSION } from './ci/install-nsh.mjs';

function makeFixtureRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'openbitfun-desktop-web-'));
  mkdirSync(path.join(dir, 'src', 'nsh-ui', 'src'), { recursive: true });
  mkdirSync(path.join(dir, 'src', 'nsh-ui', 'test'), { recursive: true });
  mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '2.0.0' }));
  writeFileSync(path.join(dir, 'scripts', 'write-ui-bundle-manifest.mjs'), '// manifest writer');
  writeFileSync(path.join(dir, 'src', 'nsh-ui', 'WebApp.tsx'), 'export const app = 1;\n');
  writeFileSync(path.join(dir, 'src', 'nsh-ui', 'src', 'scene.tsx'), 'export const scene = "v1";\n');
  writeFileSync(path.join(dir, 'src', 'nsh-ui', 'test', 'scene.test.tsx'), 'test("ignored", () => {});\n');
  return dir;
}

test('source fingerprint tracks UI, shared controls, atlas and locale changes and ignores test files', () => {
  const repo = makeFixtureRepo();
  try {
    const first = computeDesktopWebSourceFingerprint({ rootDir: repo, nshVersion: '0.6.1' });
    // Editing a test file does not invalidate the web bundle.
    writeFileSync(path.join(repo, 'src', 'nsh-ui', 'test', 'scene.test.tsx'), 'test("changed", () => {});\n');
    const afterTestEdit = computeDesktopWebSourceFingerprint({ rootDir: repo, nshVersion: '0.6.1' });
    assert.equal(afterTestEdit, first);

    // Editing a runtime UI file invalidates the web bundle.
    writeFileSync(path.join(repo, 'src', 'nsh-ui', 'src', 'scene.tsx'), 'export const scene = "v2";\n');
    const afterUiEdit = computeDesktopWebSourceFingerprint({ rootDir: repo, nshVersion: '0.6.1' });
    assert.notEqual(afterUiEdit, first);

    const control = path.join(repo, 'design-system', 'packages', 'nsh-ui', 'src', 'progress.tsx');
    mkdirSync(path.dirname(control), { recursive: true });
    writeFileSync(control, 'export const trackHeight = 6;');
    const withControl = computeDesktopWebSourceFingerprint({ rootDir: repo, nshVersion: '0.6.1' });
    assert.notEqual(withControl, afterUiEdit);
    writeFileSync(control, 'export const trackHeight = 7;');
    const afterControlEdit = computeDesktopWebSourceFingerprint({ rootDir: repo, nshVersion: '0.6.1' });
    assert.notEqual(afterControlEdit, withControl);

    const atlasDir = path.join(repo, 'src', 'shared', 'visualize');
    mkdirSync(atlasDir, { recursive: true });
    const projection = path.join(atlasDir, 'regionalProjection.js');
    writeFileSync(projection, 'export const projection = 1;\n');
    const withAtlas = computeDesktopWebSourceFingerprint({ rootDir: repo, nshVersion: '0.6.1' });
    assert.notEqual(withAtlas, afterControlEdit);
    writeFileSync(projection, 'export const projection = 2;\n');
    const afterAtlasEdit = computeDesktopWebSourceFingerprint({ rootDir: repo, nshVersion: '0.6.1' });
    assert.notEqual(afterAtlasEdit, withAtlas);

    for (const file of ['i18n/contract/locales.json', 'ai-provider-catalog/new-model-defaults.json']) {
      const contract = path.join(repo, 'src', 'shared', file);
      mkdirSync(path.dirname(contract), { recursive: true });
      writeFileSync(contract, '{"version":1}');
      const before = computeDesktopWebSourceFingerprint({ rootDir: repo, nshVersion: '0.6.1' });
      writeFileSync(contract, '{"version":2}');
      assert.notEqual(computeDesktopWebSourceFingerprint({ rootDir: repo, nshVersion: '0.6.1' }), before);
    }

    // A changed web runtime patch needs to invalidate cached bundles.
    const patchDir = path.join(repo, 'patches', 'nsh-' + NSH_VERSION.slice(1));
    mkdirSync(patchDir, { recursive: true });
    for (const file of ['web.patch']) {
      const patch = path.join(patchDir, file);
      writeFileSync(patch, 'runtime v1');
      const withPatch = computeDesktopWebSourceFingerprint({ rootDir: repo });
      writeFileSync(patch, 'runtime v2');
      assert.notEqual(computeDesktopWebSourceFingerprint({ rootDir: repo }), withPatch);
    }

    // Changing NSH toolchain version invalidates the web bundle.
    const afterNshBump = computeDesktopWebSourceFingerprint({ rootDir: repo, nshVersion: '0.6.2' });
    assert.notEqual(afterNshBump, computeDesktopWebSourceFingerprint({ rootDir: repo, nshVersion: '0.6.1' }));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('planDesktopWebBuild skips up-to-date bundles, rebuilds on drift, and respects opt-out', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'openbitfun-desktop-web-plan-'));
  try {
    const outDir = path.join(dir, 'web');
    const bundleDir = path.join(outDir, 'OpenBitFun');
    mkdirSync(bundleDir, { recursive: true });
    writeFileSync(path.join(bundleDir, 'index.html'), '<!doctype html><html>v1</html>');
    const { bundleId } = writeUiBundleManifest(bundleDir, { version: '2.0.0', nsh: '0.6.1' });
    writeFileSync(
      path.join(outDir, '.build-stamp.json'),
      JSON.stringify({ schema: 1, fingerprint: 'fp-1', bundleDirName: 'OpenBitFun', bundleId, nsh: '0.6.1' }),
    );

    assert.deepEqual(planDesktopWebBuild({ outDir, fingerprint: 'fp-1', env: {} }), {
      shouldBuild: false,
      reason: 'up to date',
      bundleId,
    });
    assert.equal(planDesktopWebBuild({ outDir, fingerprint: 'fp-2', env: {} }).shouldBuild, true);
    assert.equal(planDesktopWebBuild({ outDir, fingerprint: 'fp-1', force: true, env: {} }).shouldBuild, true);
    assert.equal(
      planDesktopWebBuild({ outDir, fingerprint: 'fp-2', env: { OPENBITFUN_DESKTOP_WEB_UI: 'off' } }).shouldBuild,
      false,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('disabled Web builds ignore stale output and skip runtime provisioning even with --force', async t => {
  const rootDir = makeFixtureRepo();
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const outDir = path.join(rootDir, 'web');
  mkdirSync(outDir);
  writeFileSync(path.join(outDir, '.build-stamp.json'), 'invalid');
  const env = { OPENBITFUN_DESKTOP_WEB_UI: 'OFF', NSH_RUNTIME: path.join(rootDir, 'missing') };
  for (const build of [buildDesktopWebUi, buildDesktopWebUiAsync]) {
    const result = await build({ rootDir, outDir, env, force: true });
    assert.equal(result.built, false);
    assert.equal(result.bundleDir, null);
    assert.equal(result.bundleId, null);
  }
});

test('swapBundleDirectory replaces the previous bundle atomically without leaving stale files', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'openbitfun-desktop-web-swap-'));
  try {
    const outDir = path.join(dir, 'web');
    const oldBundle = path.join(outDir, 'OpenBitFun');
    mkdirSync(oldBundle, { recursive: true });
    writeFileSync(path.join(oldBundle, 'app.old.js'), 'old');
    writeFileSync(path.join(oldBundle, 'index.html'), 'old');

    const staged = path.join(dir, 'web.staging', 'OpenBitFun');
    mkdirSync(staged, { recursive: true });
    writeFileSync(path.join(staged, 'app.new.js'), 'new');
    writeFileSync(path.join(staged, 'index.html'), 'new');

    const { finalBundleDir } = swapBundleDirectory(staged, outDir);
    assert.equal(finalBundleDir, oldBundle);
    assert.equal(existsSync(path.join(finalBundleDir, 'app.old.js')), false);
    assert.equal(readFileSync(path.join(finalBundleDir, 'app.new.js'), 'utf8'), 'new');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dev refresh keeps only the last generation of lazy chunks outside the new manifest', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'openbitfun-web-refresh-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = path.join(root, 'dev');
  const bundle = path.join(out, 'OpenBitFun');
  const refresh = (hash, product = 'openbitfun') => {
    const staged = path.join(root, 'staging', 'OpenBitFun');
    mkdirSync(staged, { recursive: true });
    writeFileSync(path.join(staged, 'index.html'), '<html></html>');
    writeFileSync(path.join(staged, 'scene.' + hash + '.js'), hash);
    writeFileSync(path.join(staged, 'old.' + hash + '.txt'), hash);
    const { manifest } = writeUiBundleManifest(staged, { product, nsh: NSH_VERSION });
    swapBundleDirectory(staged, out, { devManifest: manifest });
    assert.deepEqual(JSON.parse(readFileSync(path.join(bundle, 'ui-bundle.json'), 'utf8')), manifest);
  };
  refresh('1111111111');
  refresh('2222222222');
  assert.equal(readFileSync(path.join(bundle, 'scene.1111111111.js'), 'utf8'), '1111111111');
  assert.equal(existsSync(path.join(bundle, 'old.1111111111.txt')), false);
  refresh('3333333333');
  assert.equal(existsSync(path.join(bundle, 'scene.1111111111.js')), false);
  assert.equal(existsSync(path.join(bundle, 'scene.2222222222.js')), true);
  refresh('4444444444', 'other-product');
  assert.equal(existsSync(path.join(bundle, 'scene.3333333333.js')), false);
});

test('desktop-nsh:build keeps the web UI bundle in lockstep with the native bundle', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const buildScript = readFileSync(new URL('./desktop-nsh-build.mjs', import.meta.url), 'utf8');
  assert.match(pkg.scripts['desktop-nsh:web'], /build-desktop-web-ui\.mjs/);
  assert.match(pkg.scripts['desktop-nsh:build'], /desktop-nsh-build\.mjs/);
  assert.match(pkg.scripts['desktop-nsh:build:dev'], /desktop-nsh-build\.mjs.*--profile desktop-dev/);
  assert.match(buildScript, /buildNativeUiAsync/);
  assert.match(buildScript, /await prepareDesktopWebUi[\s\S]*buildDesktopCargo\(/);
});

test('resolveNshEnvironment promotes the matching pinned NSH bin ahead of older PATH entries', () => {
  const work = mkdtempSync(path.join(tmpdir(), 'openbitfun-nsh-path-'));
  try {
    const customDir = path.join(work, 'custom-nsh');
    const customBin = path.join(customDir, 'bin');
    const olderBin = path.join(work, 'older-bin');
    const sysBin = path.join(work, 'sys-bin');
    const env = {
      OPENBITFUN_NSH_DIR: customDir,
      PATH: [olderBin, customBin, sysBin].join(path.delimiter),
    };
    const resolved = resolveNshEnvironment(env, work, {
      find: () => ({ binary: path.join(customBin, 'nsh'), bin: customBin, version: `nsh ${NSH_VERSION.slice(1)}`, source: 'dir' }),
    });
    assert.deepEqual(resolved.PATH.split(path.delimiter), [customBin, olderBin, sysBin]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

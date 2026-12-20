import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  backendCargoArgs,
  desktopCargoEnv,
  backendEnv,
  backendResources,
  buildNativeUiAsync,
  cargoOutDir,
  computeNativeUiFingerprint,
  copyResources,
  copyUiBundle,
  dshProfileResource,
  nativeUiStampPath,
  parseArgs,
  planNativeUiBuild,
  prepareDesktopPackage,
  preserveLegacyPackages,
  productIcon,
  remoteDesktopResource,
  resolvePackageProduct,
  root,
  runnerCargoArgs,
  runnerTargetDir,
  shouldParallelizeCargo,
  stageRunnerBinary,
  stampDevAppIdentity,
  withWindowsCmake,
  writeWebBundleManifest,
} from './desktop-nsh-package-common.mjs';
import { verifyMediaPackage } from './remote-desktop-package.mjs';
import { desktopDevServerArgs } from './desktop-nsh-dev.mjs';
import { desktopPackageFiles, releaseFiles, releasePlatforms } from './release-assets.mjs';
import { bundleIdOf, readUiBundleManifest } from './write-ui-bundle-manifest.mjs';

const ACME = join(root, 'products', 'fixtures', 'acme', 'product.jsonc');

test('desktop hot reload uses a loopback dev server and enables runner support explicitly', () => {
  const serverOptions = ['--server-only', '--host', '127.0.0.1', '--port', '0'];
  assert.deepEqual(desktopDevServerArgs('darwin'), ['dev', 'src/apps/desktop-nsh', ...serverOptions]);
  for (const platform of ['win32', 'linux']) {
    assert.deepEqual(desktopDevServerArgs(platform), [
      'dev', 'src/apps/desktop-nsh/BundledFontsApp.tsx', ...serverOptions,
    ]);
  }
  const features = (options) => {
    const args = runnerCargoArgs(options);
    return args[args.indexOf('--features') + 1];
  };
  assert.equal(features({ profile: 'desktop-dev', devServer: true }), 'runner,dev-server');
  assert.equal(features({ profile: 'desktop-dev' }), 'runner');
  assert.equal(features({ profile: 'release' }), 'runner');
});

test('package arguments carry the product definition and keep the build options', () => {
  const options = parseArgs(['--', '--profile', 'release-fast', '--product-config', ACME, '--skip-build']);
  assert.equal(options.profile, 'release-fast');
  assert.equal(options.profileDir, 'release-fast');
  assert.equal(options.productConfig, ACME);
  assert.equal(options.skipBuild, true);
  assert.equal(options.updaterArchive, false);
  const defaults = parseArgs([]);
  assert.equal(defaults.profile, 'release');
  assert.equal(defaults.productConfig, undefined);
  assert.equal(parseArgs(['--profile', 'dev']).profileDir, 'debug');
});

test('desktop:build --no-web never packages or updates a previous web bundle', async t => {
  const out = mkdtempSync(join(tmpdir(), 'openbitfun-package-no-web-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const site = join(out, 'web-release', 'OpenBitFun');
  mkdirSync(site, { recursive: true });
  writeFileSync(join(site, 'index.html'), 'previous');
  const manifest = join(site, 'ui-bundle.json');
  writeFileSync(manifest, 'previous');
  assert.equal(parseArgs([], {}).skipWeb, false);
  assert.equal(parseArgs(['--no-web'], {}).skipWeb, true);
  for (const options of [
    parseArgs(['--', '--skip-build', '--no-web'], {}),
    parseArgs(['--skip-build'], { OPENBITFUN_DESKTOP_WEB_UI: 'off' }),
  ]) {
    const { webSite } = await prepareDesktopPackage(out, options);
    assert.equal(webSite, null);
    assert.ok(!backendResources({ webSite }).some(([, name]) => name === 'nsh-web'));
    assert.equal(readFileSync(manifest, 'utf8'), 'previous');
  }
});

test('local desktop packages match every public target, independently of host architecture', () => {
  const version = '2.0.0-beta.6';
  for (const platform of releasePlatforms) {
    const { os, target, name } = platform;
    const local = desktopPackageFiles({ appName: 'OpenBitFun', version, os, arch: target });
    const ext = { windows: 'exe', macos: 'dmg', linux: 'tar.gz' }[os];
    assert.equal(local.installer, `OpenBitFun-Desktop-${version}-${name}.${ext}`);
    assert.equal(local.updater, os === 'macos' ? `OpenBitFun-Desktop-${version}-${name}.app.tar.gz` : undefined);
    const published = releaseFiles(version, platform);
    assert.equal(published.installer, local.installer);
    assert.equal(published.updater, local.updater);
  }
  assert.throws(() => desktopPackageFiles({ version, os: 'linux', arch: 'unknown' }), /Unsupported desktop architecture/);
});

test('rebuilding preserves the old Windows installer and ZIPs without mixing versions or products', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'openbitfun-legacy-packages-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const artifact = { appName: 'OpenBitFun', version: '2.0.0', os: 'windows', arch: 'x86_64-pc-windows-msvc' };
  const previous = ['.zip', '-installer.exe', '-installer.zip', '-installer.exe.sig']
    .map(suffix => `OpenBitFun-nsh_2.0.0_x64-windows${suffix}`);
  const retained = [
    desktopPackageFiles(artifact).installer, 'OpenBitFun-nsh_2.0.1_x64-windows-installer.exe',
    'OpenBitFun-nsh_2.0.0_arm64-windows-installer.exe', 'Acme-nsh_2.0.0_x64-windows.zip', 'notes.txt',
  ];
  for (const file of [...previous, ...retained]) writeFileSync(join(dir, file), file);
  preserveLegacyPackages(dir, artifact);
  preserveLegacyPackages(dir, artifact);
  const backups = readdirSync(dir).filter(name => name.startsWith('previous-packages-'));
  assert.equal(backups.length, 1);
  assert.deepEqual(readdirSync(dir).sort(), [...retained, ...backups].sort());
  for (const file of previous) assert.equal(readFileSync(join(dir, backups[0], file), 'utf8'), file);
});

test('the desktop backend and its media helpers come from the selected Cargo tree', () => {
  const options = { profileDir: 'release', target: 'aarch64-apple-darwin' };
  const base = { CARGO_TARGET_DIR: join(tmpdir(), 'openbitfun-isolated') };
  const { productEnv } = resolvePackageProduct({});
  const acme = resolvePackageProduct({ productConfig: ACME });
  assert.equal(
    cargoOutDir(options, backendEnv(productEnv, base)),
    join(base.CARGO_TARGET_DIR, options.target, options.profileDir),
  );
  assert.equal(
    cargoOutDir(options, backendEnv(acme.productEnv, base)),
    join(acme.productEnv.CARGO_TARGET_DIR, options.target, options.profileDir),
  );
});

test('only a custom product changes the backend build', () => {
  const openbitfun = resolvePackageProduct({});
  assert.deepEqual(openbitfun.productEnv, {});
  assert.equal(openbitfun.identity.fileStem, 'OpenBitFun');

  const acme = resolvePackageProduct({ productConfig: ACME });
  assert.equal(acme.productEnv.OPENBITFUN_PRODUCT_ID, 'acme');
  assert.equal(acme.productEnv.OPENBITFUN_DATA_NAMESPACE, 'acme');
  assert.equal(acme.productEnv.OPENBITFUN_HIDDEN_DATA_DIRECTORY, '.acme');
  assert.match(acme.productEnv.CARGO_TARGET_DIR, /target[\\/]\.product-cache[\\/]/);
  // The backend library of a custom product is read from its own target dir;
  // the product-agnostic runner keeps the regular one.
  const options = { profileDir: 'release', target: undefined };
  assert.equal(cargoOutDir(options, {}), join(root, 'target', 'release'));
  assert.equal(cargoOutDir(options, acme.productEnv), join(acme.productEnv.CARGO_TARGET_DIR, 'release'));

  const env = backendEnv(acme.productEnv, { TAURI_UPDATER_PUBKEY: 'key' });
  assert.equal(env.OPENBITFUN_NATIVE_UPDATER_PUBKEY, 'key');
  assert.equal(env.OPENBITFUN_PRODUCT_ID, 'acme');
});

test('the DeepSeek Harness profile is copied when built and reported when not', () => {
  const missing = join(mkdtempSync(join(tmpdir(), 'openbitfun-dsh-')), 'dist-profile');
  assert.equal(dshProfileResource(missing), null);
  mkdirSync(missing);
  writeFileSync(join(missing, '.openbitfun-bridge.json'), '{"profile":"openbitfun-acp"}');
  assert.deepEqual(dshProfileResource(missing), [missing, 'resources/dsh-profile']);

  const pairs = backendResources({
    webSite: '/web',
    dshProfile: [missing, 'resources/dsh-profile'],
  });
  const destinations = pairs.map(([, dest]) => dest);
  assert.ok(destinations.includes('resources/dsh-profile'));
  assert.ok(destinations.includes('resources/worker_host.js'));
  assert.ok(destinations.includes('resources/agent-companion-pets'));
});

test('the Link media process and its complete viewer ship independently of the legacy sidecars', (t) => {
  const args = backendCargoArgs({ profile: 'release' });
  assert.ok(args.includes('openbitfun-rd-stream/media'));
  assert.ok(args.some((arg, i) => arg === '--bin' && args[i + 1] === 'openbitfun-rd-stream'));
  const out = mkdtempSync(join(tmpdir(), 'openbitfun-rd-viewer-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const resources = backendResources({ webSite: null })
    .filter(([, dest]) => dest === 'remote-desktop/viewer' || dest.startsWith('third-party/glass/'));
  copyResources(resources, out);
  for (const file of ['LICENSE', 'NOTICES.txt']) {
    assert.ok(existsSync(join(out, 'third-party/glass', file)));
  }
  const ipc = readFileSync(join(root, 'src/crates/services/remote-desktop-stream/src/lib.rs'), 'utf8');
  const manifest = ipc.match(/const VIEWER_FILES:[^=]*= &\[([^\]]+)\]/)[1];
  const files = [...manifest.matchAll(/"([^"]+)"/g)].map(([, name]) => name).sort();
  assert.deepEqual(readdirSync(join(out, 'remote-desktop/viewer')).sort(), files);
});

test('all native layouts reject a missing service, stale viewer or missing media notice', t => {
  const out = mkdtempSync(join(tmpdir(), 'openbitfun-media-package-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const files = backendResources({ webSite: null })
    .filter(([, dest]) => dest === 'remote-desktop/viewer' || dest.startsWith('third-party/glass/'));
  for (const platform of ['linux', 'windows', 'macos']) {
    const folder = join(out, platform);
    const bin = platform === 'macos' ? join(folder, 'MacOS') : folder;
    const resources = platform === 'macos' ? join(folder, 'Resources') : folder;
    const windows = platform === 'windows';
    const suffix = windows ? '.exe' : '';
    const verify = () => verifyMediaPackage(bin, { resources, windows, linux: platform === 'linux' });
    mkdirSync(bin, { recursive: true });
    copyResources(files, resources);
    writeFileSync(join(bin, 'openbitfun-rd-stream' + suffix), 'media', { mode: 0o755 });
    if (platform === 'linux') {
      assert.throws(verify, /libglass_gst\.so/);
      writeFileSync(join(bin, 'libglass_gst.so'), 'encoder bridge');
    }
    assert.throws(verify, /openbitfun-rd-service/);
    writeFileSync(join(bin, 'openbitfun-rd-service' + suffix), 'service', { mode: 0o755 });
    verify();
    writeFileSync(join(resources, 'remote-desktop/viewer/keymap.js'), 'stale');
    assert.throws(verify, /keymap.js/);
    copyResources(files, resources);
    rmSync(join(resources, 'third-party/glass/NOTICES.txt'));
    assert.throws(verify, /NOTICES.txt/);
  }
});

test('package resource paths are the ones the backend resolvers look for', () => {
  // Resource root: `Contents/Resources` (macOS, the executable's `../Resources`)
  // or the executable's directory (Windows, Linux).
  const dsh = readFileSync(join(root, 'src/crates/interfaces/acp/src/client/dsh_profile.rs'), 'utf8');
  assert.match(dsh, /directory\.join\("resources"\)\.join\("dsh-profile"\)/);
  assert.match(dsh, /\.join\("Resources"\)\s*\.join\("resources"\)\s*\.join\("dsh-profile"\)/);
  const pets = readFileSync(join(root, 'src/apps/desktop/src/api/companion_pet_api.rs'), 'utf8');
  assert.match(pets, /const BUILTIN_DIR: &str = "agent-companion-pets"/);
  assert.match(pets, /parent\.join\("Resources"\)\.join\("resources"\)\.join\(BUILTIN_DIR\)/);
});

test('the packaged UI bundle carries the product identity in app.json', () => {
  const source = mkdtempSync(join(tmpdir(), 'openbitfun-nsh-out-'));
  writeFileSync(join(source, 'app.json'), JSON.stringify({ id: 'com.openbitfun.desktop', window: { title: 'OpenBitFun' } }));
  writeFileSync(join(source, 'bundle.nshc'), 'bytecode');
  writeFileSync(join(source, 'bundle.js'), 'plain');
  writeFileSync(join(source, 'bundle.js.map'), 'map');
  const dest = join(mkdtempSync(join(tmpdir(), 'openbitfun-nsh-pkg-')), 'nsh');
  const { identity } = resolvePackageProduct({ productConfig: ACME });
  copyUiBundle(source, dest, identity);
  const appJson = JSON.parse(readFileSync(join(dest, 'app.json'), 'utf8'));
  assert.deepEqual(appJson, { id: 'com.acme.desktop', name: 'Acme Desktop', window: { title: 'Acme Desktop' } });
  assert.ok(existsSync(join(dest, 'bundle.nshc')));
  assert.ok(!existsSync(join(dest, 'bundle.js')));
  assert.ok(!existsSync(join(dest, 'bundle.js.map')));
});

test('products without declared icons use the committed OpenBitFun icons', () => {
  const { identity } = resolvePackageProduct({});
  for (const platform of ['macos', 'windows', 'linux']) {
    assert.ok(existsSync(productIcon(identity, platform)), platform);
  }
  assert.equal(productIcon({ icons: { macos: '/brand/app.icns' } }, 'macos'), '/brand/app.icns');
});

test('Windows development identity can be stamped in a clean checkout', (t) => {
  const work = mkdtempSync(join(tmpdir(), 'openbitfun-windows-dev-icon-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const icons = join(work, 'src', 'apps', 'desktop', 'icons');
  mkdirSync(icons, { recursive: true });
  writeFileSync(join(icons, 'openbitfun-app-icon.ico'), 'icon fixture');
  const appDir = join(work, 'target', 'desktop-nsh', 'nsh');
  stampDevAppIdentity(appDir, work, 'win32');
  assert.equal(readFileSync(join(appDir, 'icon.ico'), 'utf8'), 'icon fixture');
});

test('the packaged web bundle carries its ui-bundle.json, over the untouched files and the product id', () => {
  const site = mkdtempSync(join(tmpdir(), 'nsh-web-'));
  writeFileSync(join(site, 'index.html'), '<!doctype html>');
  writeFileSync(join(site, 'index.html.br'), 'br');
  const bundleId = writeWebBundleManifest(site, { productId: 'acme' });
  const { manifest, bundleId: read } = readUiBundleManifest(site);
  assert.equal(read, bundleId);
  assert.equal(bundleIdOf(manifest), bundleId);
  assert.equal(manifest.product, 'acme');
  assert.equal(readFileSync(join(site, 'index.html'), 'utf8'), '<!doctype html>');
  // No web bundle: reported, nothing written, the package answers ui_bundle_unavailable.
  const empty = mkdtempSync(join(tmpdir(), 'nsh-web-empty-'));
  assert.equal(writeWebBundleManifest(empty, { productId: 'openbitfun' }), null);
  assert.equal(existsSync(join(empty, 'ui-bundle.json')), false);
});

test('native UI build planning skips up-to-date bundles and keeps stamps outside nshOut', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'openbitfun-native-ui-plan-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  mkdirSync(join(work, 'src/nsh-ui/src'), { recursive: true });
  mkdirSync(join(work, 'src/apps/desktop-nsh/src'), { recursive: true });
  writeFileSync(join(work, 'package.json'), JSON.stringify({ version: '2.0.0' }));
  writeFileSync(join(work, 'src/nsh-ui/App.tsx'), 'export const a = 1;\n');
  writeFileSync(join(work, 'src/apps/desktop-nsh/App.tsx'), 'export const b = 1;\n');

  const fp1 = computeNativeUiFingerprint({ rootDir: work, target: 'aarch64-apple-darwin', release: false, nshVersion: '0.7.0' });
  const fpRelease = computeNativeUiFingerprint({ rootDir: work, target: 'aarch64-apple-darwin', release: true, nshVersion: '0.7.0' });
  const fpWin = computeNativeUiFingerprint({ rootDir: work, target: 'x86_64-pc-windows-msvc', release: false, nshVersion: '0.7.0' });
  assert.equal(fp1.apple, true);
  assert.equal(fpWin.apple, false);
  assert.notEqual(fp1.fingerprint, fpRelease.fingerprint);
  assert.notEqual(fp1.fingerprint, fpWin.fingerprint);
  const control = join(work, 'design-system/packages/nsh-ui/src/progress.tsx');
  mkdirSync(join(work, 'design-system/packages/nsh-ui/src'), { recursive: true });
  writeFileSync(control, 'export const trackHeight = 6;');
  const withControl = computeNativeUiFingerprint({ rootDir: work, target: 'aarch64-apple-darwin', nshVersion: '0.7.0' });
  assert.notEqual(fp1.fingerprint, withControl.fingerprint);
  writeFileSync(control, 'export const trackHeight = 7;');
  assert.notEqual(computeNativeUiFingerprint({ rootDir: work, target: 'aarch64-apple-darwin', nshVersion: '0.7.0' }).fingerprint,
    withControl.fingerprint);

  const nshOut = join(work, 'out', 'nsh');
  mkdirSync(nshOut, { recursive: true });
  writeFileSync(join(nshOut, 'bundle.nshc'), 'bytecode');
  writeFileSync(join(nshOut, 'app.json'), '{"name":"OpenBitFun"}');
  const stampFile = nativeUiStampPath(nshOut);
  assert.equal(stampFile.startsWith(`${nshOut}${join('/', '')}`), false, 'stamp must live outside nshOut');
  assert.equal(planNativeUiBuild({ nshOut, fingerprint: fp1.fingerprint, apple: true }).shouldBuild, true);

  writeFileSync(stampFile, JSON.stringify({ schema: 6, fingerprint: fp1.fingerprint, apple: true }));
  assert.equal(planNativeUiBuild({ nshOut, fingerprint: fp1.fingerprint, apple: true }).shouldBuild, false);
  assert.equal(planNativeUiBuild({ nshOut, fingerprint: fp1.fingerprint, apple: true, force: true }).shouldBuild, true);

  const prebuilt = () => buildNativeUiAsync({
    nshOut, target: 'x86_64-pc-windows-msvc', env: { OPENBITFUN_PREBUILT_UI: '1' },
  });
  writeFileSync(stampFile, JSON.stringify({ schema: 6, ...fpWin }));
  assert.equal(planNativeUiBuild({ nshOut, ...fpWin }).shouldBuild, true);
  await assert.rejects(prebuilt, /missing bundled font notices/);
  mkdirSync(join(nshOut, 'third-party/fonts/fira-code'), { recursive: true });
  writeFileSync(join(nshOut, 'third-party/fonts/fira-code/LICENSE.txt'), 'Fira Code license');
  assert.equal(planNativeUiBuild({ nshOut, ...fpWin }).shouldBuild, false);
  assert.equal((await prebuilt()).built, false);

  // Old prebuilt bundles still carry the former bundled UI fonts.
  writeFileSync(stampFile, JSON.stringify({ schema: 5, ...fpWin }));
  assert.equal(planNativeUiBuild({ nshOut, ...fpWin }).shouldBuild, true);
  await assert.rejects(prebuilt, /stamp .* is invalid/);
});

test('runner builds in isolated target/desktop-nsh-runner and stages next to backend lib', (t) => {
  const work = mkdtempSync(join(tmpdir(), 'openbitfun-runner-stage-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const env = { CARGO_TARGET_DIR: work };
  assert.equal(runnerTargetDir(env), join(work, 'desktop-nsh-runner'));

  const binName = process.platform === 'win32' ? 'openbitfun-nsh.exe' : 'openbitfun-nsh';
  const runnerSrc = join(runnerTargetDir(env), 'desktop-dev', binName);
  mkdirSync(join(runnerTargetDir(env), 'desktop-dev'), { recursive: true });
  writeFileSync(runnerSrc, 'runner-v1');
  const dest = stageRunnerBinary({ profileDir: 'desktop-dev', target: undefined, env });
  assert.equal(dest, join(work, 'desktop-dev', binName));
  assert.equal(readFileSync(dest, 'utf8'), 'runner-v1');
  // Explicit src overrides runnerTargetDir (e.g. when Cargo outputs to workspace ./target).
  const altSrc = join(work, 'alt-runner-target', 'desktop-dev', binName);
  mkdirSync(join(work, 'alt-runner-target', 'desktop-dev'), { recursive: true });
  writeFileSync(altSrc, 'runner-v2-alt');
  const altDest = stageRunnerBinary({ profileDir: 'desktop-dev', target: undefined, env, src: altSrc });
  assert.equal(altDest, dest);
  assert.equal(readFileSync(altDest, 'utf8'), 'runner-v2-alt');
  // Re-staging unchanged binary is a no-op; missing target fails loudly.
  assert.equal(stageRunnerBinary({ profileDir: 'desktop-dev', target: undefined, env, src: altSrc }), dest);
  assert.throws(
    () => stageRunnerBinary({ profileDir: 'desktop-dev', target: 'x86_64-pc-windows-msvc', env }),
    /Runner binary was not produced/,
  );

  assert.equal(shouldParallelizeCargo({ profile: 'desktop-dev', env: { CI: 'true' }, totalMemBytes: 8e9, managedBuildDir: false }), true);
  assert.equal(shouldParallelizeCargo({ profile: 'desktop-dev', env: {}, totalMemBytes: 64 * 1024 ** 3, managedBuildDir: true }), false);
  assert.equal(shouldParallelizeCargo({ profile: 'desktop-dev', env: { OPENBITFUN_PARALLEL_CARGO: '1' }, totalMemBytes: 64 * 1024 ** 3, managedBuildDir: true }), true);
  assert.equal(shouldParallelizeCargo({ profile: 'release', env: { CI: 'true' }, totalMemBytes: 32e9, managedBuildDir: false }), false);
  assert.equal(shouldParallelizeCargo({ profile: 'release', env: {}, totalMemBytes: 32 * 1024 ** 3, managedBuildDir: false }), true);
  assert.equal(shouldParallelizeCargo({ profile: 'release', env: { OPENBITFUN_PARALLEL_CARGO: '0' }, totalMemBytes: 64 * 1024 ** 3, managedBuildDir: false }), false);
  assert.equal(shouldParallelizeCargo({ profile: 'release', env: { OPENBITFUN_PARALLEL_CARGO: '1', CI: 'true' }, totalMemBytes: 8e9, managedBuildDir: false }), true);
});

test('copyResources prunes .gz and redundant raw files from nsh-web and docs from companion pets', (t) => {
  const work = mkdtempSync(join(tmpdir(), 'openbitfun-copy-filter-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const webSrc = join(work, 'web-src');
  mkdirSync(join(webSrc, 'assets'), { recursive: true });
  writeFileSync(join(webSrc, 'index.html'), '<!doctype html>');
  writeFileSync(join(webSrc, 'index.html.br'), 'br-index');
  writeFileSync(join(webSrc, 'index.html.gz'), 'gz-index');
  writeFileSync(join(webSrc, 'ui-bundle.json'), '{}');
  writeFileSync(join(webSrc, 'app.js'), 'raw-app');
  writeFileSync(join(webSrc, 'app.js.br'), 'br-app');
  writeFileSync(join(webSrc, 'app.js.gz'), 'gz-app');
  writeFileSync(join(webSrc, 'assets', 'icon.webp'), 'webp');

  const petsSrc = join(work, 'pets-src', 'girl');
  mkdirSync(petsSrc, { recursive: true });
  writeFileSync(join(petsSrc, 'pet.json'), '{}');
  writeFileSync(join(petsSrc, 'spritesheet.webp'), 'sheet');
  writeFileSync(join(petsSrc, 'preview.gif'), 'gif');
  writeFileSync(join(petsSrc, 'README.md'), 'doc');

  const dest = join(work, 'out');
  copyResources(
    [
      [webSrc, 'nsh-web'],
      [join(work, 'pets-src'), 'resources/agent-companion-pets'],
    ],
    dest,
  );

  assert.equal(existsSync(join(dest, 'nsh-web/index.html')), true);
  assert.equal(existsSync(join(dest, 'nsh-web/index.html.br')), true);
  assert.equal(existsSync(join(dest, 'nsh-web/index.html.gz')), false);
  assert.equal(existsSync(join(dest, 'nsh-web/ui-bundle.json')), true);
  assert.equal(existsSync(join(dest, 'nsh-web/app.js')), false);
  assert.equal(existsSync(join(dest, 'nsh-web/app.js.br')), true);
  assert.equal(existsSync(join(dest, 'nsh-web/app.js.gz')), false);
  assert.equal(existsSync(join(dest, 'nsh-web/assets/icon.webp')), true);

  assert.equal(existsSync(join(dest, 'resources/agent-companion-pets/girl/pet.json')), true);
  assert.equal(existsSync(join(dest, 'resources/agent-companion-pets/girl/spritesheet.webp')), true);
  assert.equal(existsSync(join(dest, 'resources/agent-companion-pets/girl/preview.gif')), false);
  assert.equal(existsSync(join(dest, 'resources/agent-companion-pets/girl/README.md')), false);
});

test('remoteDesktopResource validates sidecars, enforces strict mode, and copyResources preserves framework symlinks', (t) => {
  const work = mkdtempSync(join(tmpdir(), 'openbitfun-rd-pkg-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const emptyDir = join(work, 'empty');
  mkdirSync(emptyDir, { recursive: true });
  assert.equal(remoteDesktopResource({ target: 'aarch64-apple-darwin', source: emptyDir, env: {} }), null);
  assert.throws(
    () => remoteDesktopResource({
      target: 'aarch64-apple-darwin',
      source: emptyDir,
      env: { OPENBITFUN_REQUIRE_REMOTE_DESKTOP_INSTALL: '1' },
    }),
    /Remote desktop sidecars missing/,
  );

  const rdSrc = join(work, 'rd-src');
  const fwVersionDir = join(rdSrc, 'sunshine', 'Sunshine.app', 'Contents', 'Frameworks', 'Demo.framework', 'Versions', 'A');
  mkdirSync(fwVersionDir, { recursive: true });
  writeFileSync(join(fwVersionDir, 'Demo'), 'fake-fw');
  symlinkSync('A', join(rdSrc, 'sunshine', 'Sunshine.app', 'Contents', 'Frameworks', 'Demo.framework', 'Versions', 'Current'));
  const sunshineBin = join(rdSrc, 'sunshine', 'Sunshine.app', 'Contents', 'MacOS', 'Sunshine');
  mkdirSync(join(rdSrc, 'sunshine', 'Sunshine.app', 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(sunshineBin, 'fake-sunshine');
  const mlBin = join(rdSrc, 'moonlight-web', 'web-server');
  mkdirSync(join(rdSrc, 'moonlight-web'), { recursive: true });
  writeFileSync(mlBin, 'fake-moonlight');

  const resource = remoteDesktopResource({
    target: 'aarch64-apple-darwin',
    source: rdSrc,
    env: { OPENBITFUN_REQUIRE_REMOTE_DESKTOP_INSTALL: '1' },
  });
  assert.deepEqual(resource, [rdSrc, 'remote-desktop']);

  const pairs = backendResources({ webSite: '/web', remoteDesktop: resource });
  assert.ok(pairs.some(([, dest]) => dest === 'remote-desktop'));

  const out = join(work, 'out');
  copyResources([resource], out);
  const copiedLink = join(out, 'remote-desktop', 'sunshine', 'Sunshine.app', 'Contents', 'Frameworks', 'Demo.framework', 'Versions', 'Current');
  assert.equal(lstatSync(copiedLink).isSymbolicLink(), true);
  assert.equal(readlinkSync(copiedLink), 'A');

  // Verify Rust runtime searches bundled app resources before user dev cache.
  const binariesRs = readFileSync(join(root, 'src/crates/services/remote-desktop/src/binaries.rs'), 'utf8');
  const bundledIdx = binariesRs.indexOf('parent.join("Resources").join("remote-desktop")');
  const homeIdx = binariesRs.indexOf('home.join(".openbitfun").join("remote-desktop")');
  assert.ok(bundledIdx > 0 && homeIdx > bundledIdx);
});

test('Windows MSVC desktop releases use a static runtime without changing host or custom builds', () => {
  const options = { target: 'x86_64-pc-windows-msvc', profile: 'release' };
  const base = { CARGO_TARGET_DIR: 'custom' };
  assert.deepEqual(desktopCargoEnv(options, base), { ...base, RUSTFLAGS: '-C target-feature=+crt-static' });
  for (const key of ['RUSTFLAGS', 'CARGO_ENCODED_RUSTFLAGS', 'CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS']) {
    const env = { [key]: '-Ctarget-feature=-crt-static' };
    assert.equal(desktopCargoEnv(options, env), env);
  }
  for (const override of [{ target: undefined }, { target: 'x86_64-unknown-linux-gnu' },
    { target: 'x86_64-pc-windows-gnu' }, { profile: 'dev' }]) {
    assert.equal(desktopCargoEnv({ ...options, ...override }, base), base);
  }
});

test('Windows backend builds discover Build Tools cmake only when no override or PATH cmake exists', () => {
  const vsCmake = 'C:\\BuildTools\\Common7\\IDE\\CommonExtensions\\Microsoft\\CMake\\CMake\\bin\\cmake.exe';
  const found = () => vsCmake;
  const neverCalled = () => { throw new Error('should not query vswhere'); };
  const env = { Path: 'C:\\Windows\\System32' };
  assert.equal(withWindowsCmake(env, { platform: 'linux', findCmake: neverCalled }), env);
  assert.deepEqual(
    withWindowsCmake(env, { platform: 'win32', exists: () => false, findCmake: found }),
    { ...env, CMAKE: vsCmake },
  );
  assert.equal(
    withWindowsCmake(
      { Path: '"C:\\Program Files\\CMake\\bin";C:\\Windows\\System32' },
      { platform: 'win32', exists: p => p === 'C:\\Program Files\\CMake\\bin\\cmake.exe', findCmake: neverCalled },
    ).CMAKE,
    undefined,
  );
  for (const key of ['CMAKE', 'cmake', 'HOST_CMAKE', 'CMAKE_x86_64-pc-windows-msvc', 'CMAKE_X86_64_PC_WINDOWS_MSVC']) {
    const overridden = { ...env, [key]: 'D:\\custom\\cmake.exe' };
    assert.equal(
      withWindowsCmake(overridden, {
        platform: 'win32',
        target: 'x86_64-pc-windows-msvc',
        exists: () => false,
        findCmake: neverCalled,
      }),
      overridden,
    );
  }
  assert.equal(
    withWindowsCmake(env, { platform: 'win32', exists: () => false, findCmake: () => null }),
    env,
  );
});

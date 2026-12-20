import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { releaseNotes } from './generate-release-downloads.mjs';

const root = path.resolve(import.meta.dirname, '..');

function writeSigned(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  fs.writeFileSync(`${file}.sig`, `signature of ${path.basename(file)}`);
}

// A native updater archive as `scripts/ci/package-native-macos-release.sh` makes
// it: one OpenBitFun.app with the native runner and UI bundle, plus the
// `openbitfun-desktop` link an installed Tauri build's installer looks for.
function writeUpdaterArchive(file, { legacyLink = true, extraTop = false } = {}) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'openbitfun-native-app-'));
  try {
    const contents = path.join(work, 'OpenBitFun.app', 'Contents');
    fs.mkdirSync(path.join(contents, 'MacOS'), { recursive: true });
    fs.mkdirSync(path.join(contents, 'Resources', 'nsh'), { recursive: true });
    fs.writeFileSync(path.join(contents, 'Info.plist'), '<plist/>');
    fs.writeFileSync(path.join(contents, 'MacOS', 'OpenBitFun'), 'runner', { mode: 0o755 });
    fs.writeFileSync(path.join(contents, 'Resources', 'nsh', 'bundle.nshc'), 'bundle');
    if (legacyLink) fs.symlinkSync('OpenBitFun', path.join(contents, 'MacOS', 'openbitfun-desktop'));
    const tops = ['OpenBitFun.app'];
    if (extraTop) {
      fs.writeFileSync(path.join(work, 'README.txt'), 'stray');
      tops.push('README.txt');
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const result = spawnSync('tar', ['-czf', file, '-C', work, ...tops], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    fs.writeFileSync(`${file}.sig`, `signature of ${path.basename(file)}`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function nativeRelease(t, version = '1.2.3') {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'openbitfun-native-release-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  // Laid out as the release job downloads the per-platform bundle artifacts.
  const assets = path.join(temp, 'release-assets');
  const stem = `OpenBitFun-Desktop-${version}`;
  for (const arch of ['arm64', 'x64']) {
    const bundle = path.join(assets, `macos-${arch}`, 'bundle');
    writeUpdaterArchive(path.join(bundle, 'macos', `${stem}-macos-${arch}.app.tar.gz`));
    writeSigned(path.join(bundle, 'dmg', `${stem}-macos-${arch}.dmg`), `dmg ${arch}`);
    writeSigned(path.join(assets, `linux-${arch}`, `${stem}-linux-${arch}.tar.gz`), `linux ${arch}`);
  }
  writeSigned(path.join(assets, 'windows-x64', `${stem}-windows-x64.exe`), 'windows installer');
  return { temp, assets, updater: path.join(temp, 'release-updater-assets'), out: path.join(temp, 'latest-v1.json') };
}

const NATIVE_UPDATER_PLATFORMS = 'darwin-aarch64-nsh,darwin-x86_64-nsh,darwin-aarch64,darwin-x86_64';
const NATIVE_MANUAL_PLATFORMS = 'darwin-aarch64,darwin-x86_64,windows-x86_64,linux-x86_64,linux-aarch64';

function collect(release, version = '1.2.3') {
  return run('scripts/collect-tauri-updater-assets.mjs', [
    '--assets-dir', release.assets, '--version', version, '--out-dir', release.updater,
    '--required-platforms', 'darwin-aarch64-nsh,darwin-x86_64-nsh',
  ]);
}

function generate(release, version = '1.2.3', extra = []) {
  return run('scripts/generate-tauri-latest-json.mjs', [
    '--assets-dir', release.updater,
    '--installer-assets-dir', release.assets,
    '--version', version, '--tag', `v${version}`, '--repo', 'GCWing/OpenBitFun',
    '--out', release.out,
    '--required-platforms', NATIVE_UPDATER_PLATFORMS,
    '--required-manual-platforms', NATIVE_MANUAL_PLATFORMS,
    ...extra,
  ]);
}

function verify(manifest, version = '1.2.3') {
  return run('scripts/verify-tauri-latest-json.mjs', [
    '--manifest', manifest, '--version', version,
    '--required-platforms', NATIVE_UPDATER_PLATFORMS,
    '--required-manual-platforms', NATIVE_MANUAL_PLATFORMS,
    '--bridge-platforms', 'darwin-aarch64,darwin-x86_64',
    '--forbidden-platform-prefixes', 'windows-,linux-',
  ]);
}

test('native release manifest bridges installed Tauri builds to the native macOS archive', (t) => {
  const release = nativeRelease(t);
  const collected = collect(release);
  assert.equal(collected.status, 0, collected.stderr);
  assert.deepEqual(fs.readdirSync(release.updater).sort(), [
    'OpenBitFun-Desktop-1.2.3-macos-arm64.app.tar.gz',
    'OpenBitFun-Desktop-1.2.3-macos-arm64.app.tar.gz.sig',
    'OpenBitFun-Desktop-1.2.3-macos-x64.app.tar.gz',
    'OpenBitFun-Desktop-1.2.3-macos-x64.app.tar.gz.sig',
  ]);
  const generated = generate(release);
  assert.equal(generated.status, 0, generated.stderr);

  const manifest = JSON.parse(fs.readFileSync(release.out, 'utf8'));
  assert.deepEqual(Object.keys(manifest.platforms), [
    'darwin-aarch64', 'darwin-aarch64-nsh', 'darwin-x86_64', 'darwin-x86_64-nsh',
  ]);
  for (const arch of ['aarch64', 'x86_64']) {
    const native = manifest.platforms[`darwin-${arch}-nsh`];
    assert.equal(native.url,
      `https://github.com/GCWing/OpenBitFun/releases/download/v1.2.3/OpenBitFun-Desktop-1.2.3-macos-${arch === 'aarch64' ? 'arm64' : 'x64'}.app.tar.gz`);
    // Signatures are copied byte for byte: they cover the archive bytes.
    assert.equal(native.signature, `signature of ${path.basename(native.url)}`);
    assert.deepEqual(manifest.platforms[`darwin-${arch}`], native, 'the Tauri key carries the same archive');
  }
  assert.deepEqual(Object.keys(manifest.manual_installers), [
    'darwin-aarch64', 'darwin-x86_64', 'linux-aarch64', 'linux-x86_64', 'windows-x86_64',
  ]);
  const base = 'https://github.com/GCWing/OpenBitFun/releases/download/v1.2.3';
  assert.deepEqual(manifest.manual_installers['darwin-aarch64'], {
    url: `${base}/OpenBitFun-Desktop-1.2.3-macos-arm64.dmg`, signature_url: `${base}/OpenBitFun-Desktop-1.2.3-macos-arm64.dmg.sig`,
  });
  assert.equal(manifest.manual_installers['darwin-x86_64'].url, `${base}/OpenBitFun-Desktop-1.2.3-macos-x64.dmg`);
  assert.equal(manifest.manual_installers['windows-x86_64'].url, `${base}/OpenBitFun-Desktop-1.2.3-windows-x64.exe`);
  assert.equal(manifest.manual_installers['linux-x86_64'].url, `${base}/OpenBitFun-Desktop-1.2.3-linux-x64.tar.gz`);
  assert.equal(manifest.manual_installers['linux-aarch64'].url, `${base}/OpenBitFun-Desktop-1.2.3-linux-arm64.tar.gz`);

  const verified = verify(release.out);
  assert.equal(verified.status, 0, verified.stderr);
});

test('recovered bundles keep their signatures while old ZIPs and local backups stay out', (t) => {
  const release = nativeRelease(t);
  for (const [platform, filename, legacy] of [
    ['macos-arm64/bundle/macos', 'macos-arm64.app.tar.gz', 'OpenBitFun-nsh_1.2.3_aarch64.app.tar.gz'],
    ['macos-arm64/bundle/dmg', 'macos-arm64.dmg', 'OpenBitFun_1.2.3_aarch64.dmg'],
    ['windows-x64', 'windows-x64.exe', 'OpenBitFun-nsh_1.2.3_x64-windows-installer.exe'],
    ['linux-x64', 'linux-x64.tar.gz', 'OpenBitFun-nsh_1.2.3_x86_64-linux.tar.gz'],
  ]) {
    const dir = path.join(release.assets, platform);
    fs.renameSync(path.join(dir, `OpenBitFun-Desktop-1.2.3-${filename}`), path.join(dir, legacy));
    fs.unlinkSync(path.join(dir, `OpenBitFun-Desktop-1.2.3-${filename}.sig`));
    fs.writeFileSync(path.join(dir, `${legacy}.sig`), `original signature for ${legacy}`);
  }
  writeSigned(path.join(release.assets, 'OpenBitFun-nsh_1.2.3_x64-windows.zip'), 'retired ZIP');
  writeSigned(path.join(release.assets, 'previous-packages-fixture', 'OpenBitFun_1.2.3_x64.dmg'), 'backup');
  const selected = run('scripts/desktop-release-assets.mjs', [release.assets, '1.2.3']);
  assert.equal(selected.status, 0, selected.stderr);
  assert.equal(selected.stdout.trim().split('\n').length, 5);
  assert.doesNotMatch(selected.stdout, /previous-packages-|\.zip|\.app\.tar\.gz/);
  assert.equal(collect(release).status, 0);
  assert.equal(generate(release).status, 0);
  assert.equal(verify(release.out).status, 0);
  const manifest = JSON.parse(fs.readFileSync(release.out, 'utf8'));
  assert.equal(manifest.platforms['darwin-aarch64'].signature,
    'original signature for OpenBitFun-nsh_1.2.3_aarch64.app.tar.gz');
  for (const entry of [...Object.values(manifest.platforms), ...Object.values(manifest.manual_installers)]) {
    assert.match(entry.url, /\/OpenBitFun-Desktop-1\.2\.3-/);
  }
});

test('Stable rejects Windows and Linux updater keys and a diverging bridge', (t) => {
  const release = nativeRelease(t);
  assert.equal(collect(release).status, 0);
  assert.equal(generate(release).status, 0);
  const manifest = JSON.parse(fs.readFileSync(release.out, 'utf8'));
  const write = (next) => fs.writeFileSync(release.out, JSON.stringify(next));

  // An older Tauri package under the newer manifest version would make the
  // installed Tauri app reinstall it in a loop.
  for (const key of ['windows-x86_64', 'linux-x86_64', 'linux-x86_64-deb']) {
    write({ ...manifest, platforms: { ...manifest.platforms, [key]: { url: 'https://x/old', signature: 's' } } });
    const rejected = verify(release.out);
    assert.notEqual(rejected.status, 0, key);
    assert.match(rejected.stderr, /forbidden prefix/);
  }
  write({ ...manifest, platforms: { ...manifest.platforms, 'darwin-aarch64': { url: 'https://x/tauri.app.tar.gz', signature: 's' } } });
  assert.match(verify(release.out).stderr, /Bridge darwin-aarch64 must carry the same archive/);
  const { 'darwin-x86_64': _bridge, ...withoutBridge } = manifest.platforms;
  write({ ...manifest, platforms: withoutBridge });
  assert.notEqual(verify(release.out).status, 0);
});

test('requested native keys use the signed Windows Installer and Linux archives', (t) => {
  const version = '2.0.0';
  const release = nativeRelease(t, version);
  assert.equal(collect(release, version).status, 0);
  const targets = ['windows-x86_64', 'linux-x86_64', 'linux-aarch64'];
  const keys = [...NATIVE_UPDATER_PLATFORMS.split(','), ...targets.map(platform => `${platform}-nsh`)].join(',');
  const generated = generate(release, version, ['--required-platforms', keys]);
  assert.equal(generated.status, 0, generated.stderr);
  const manifest = JSON.parse(fs.readFileSync(release.out, 'utf8'));
  for (const platform of targets) {
    const update = manifest.platforms[`${platform}-nsh`];
    assert.equal(update.url, manifest.manual_installers[platform].url);
    assert.equal(update.signature, `signature of ${path.basename(update.url)}`);
    assert.doesNotMatch(update.url, /nsh/);
    assert.equal(manifest.platforms[platform], undefined);
  }
  const verified = run('scripts/verify-tauri-latest-json.mjs', [
    '--manifest', release.out, '--version', version, '--required-platforms', keys,
    '--forbidden-platform-prefixes', '',
  ]);
  assert.equal(verified.status, 0, verified.stderr);
});

test('a Windows-only feed ignores old ZIP assets and keeps the setup field for installed clients', (t) => {
  const version = '2.0.0';
  const release = nativeRelease(t, version);
  fs.mkdirSync(release.updater);
  const installer = `OpenBitFun-Desktop-${version}-windows-x64.exe`;
  const installerFile = path.join(release.assets, 'windows-x64', installer);
  writeSigned(path.join(release.assets, 'windows-x64', `OpenBitFun-nsh_${version}_x64-windows.zip`), 'old ZIP');
  const platform = 'windows-x86_64-nsh';
  const generated = generate(release, version, [
    '--required-platforms', platform, '--required-manual-platforms', 'windows-x86_64',
  ]);
  assert.equal(generated.status, 0, generated.stderr);
  const manifest = JSON.parse(fs.readFileSync(release.out, 'utf8'));
  assert.deepEqual(Object.keys(manifest.platforms), [platform]);
  assert.match(manifest.platforms[platform].url, /-windows-x64\.exe$/);
  assert.equal(manifest.manual_installers['windows-x86_64'].url, manifest.platforms[platform].url);
  assert.deepEqual(manifest.platforms[platform].setup, {
    url: `https://github.com/GCWing/OpenBitFun/releases/download/v${version}/OpenBitFun-Desktop-${version}-windows-x64.exe`,
    signature: `signature of ${installer}`,
  });
  const verified = run('scripts/verify-tauri-latest-json.mjs', [
    '--manifest', release.out, '--version', version, '--required-platforms', platform,
  ]);
  assert.equal(verified.status, 0, verified.stderr);
  const { setup: _setup, ...withoutSetup } = manifest.platforms[platform];
  manifest.platforms[platform] = withoutSetup;
  fs.writeFileSync(release.out, JSON.stringify(manifest));
  const rejected = run('scripts/verify-tauri-latest-json.mjs', ['--manifest', release.out]);
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /available to clients that read setup/);
  fs.unlinkSync(`${installerFile}.sig`);
  assert.match(generate(release, version, [
    '--required-platforms', platform, '--required-manual-platforms', 'windows-x86_64',
  ]).stderr, /Missing signed manual installer pair/);
});

test('native updater collection rejects archives either updater would refuse', (t) => {
  const release = nativeRelease(t);
  const archive = path.join(release.assets, 'macos-x64', 'bundle', 'macos', 'OpenBitFun-Desktop-1.2.3-macos-x64.app.tar.gz');
  writeUpdaterArchive(archive, { legacyLink: false });
  let result = collect(release);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /missing OpenBitFun\.app\/Contents\/MacOS\/openbitfun-desktop/);

  writeUpdaterArchive(archive, { extraTop: true });
  result = collect(release);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /expected one top-level \.app/);

  writeUpdaterArchive(archive);
  fs.unlinkSync(`${archive}.sig`);
  assert.match(collect(release).stderr, /not signed/);

  writeUpdaterArchive(archive);
  assert.notEqual(collect(release, '1.2.4').status, 0, 'an archive of another version is never published');

  // Tauri bundler outputs must not reach a native release.
  for (const name of ['OpenBitFun_1.2.3_amd64.AppImage', 'OpenBitFun_1.2.3_amd64.deb',
    'OpenBitFun_1.2.3_x64-setup.exe', 'OpenBitFun.app.tar.gz']) {
    const stray = path.join(release.assets, 'stray', name);
    writeSigned(stray, 'tauri');
    const rejected = collect(release);
    assert.notEqual(rejected.status, 0, name);
    assert.match(rejected.stderr, /Tauri updater artifact/);
    fs.rmSync(path.dirname(stray), { recursive: true, force: true });
  }
  assert.equal(collect(release).status, 0);
});

test('every manual download must be present and signed', (t) => {
  const release = nativeRelease(t);
  assert.equal(collect(release).status, 0);
  const installer = path.join(release.assets, 'windows-x64', 'OpenBitFun-Desktop-1.2.3-windows-x64.exe');
  fs.unlinkSync(`${installer}.sig`);
  let result = generate(release);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Missing signed manual installer pair/);
  fs.unlinkSync(installer);
  result = generate(release);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Missing required manual installers: windows-x86_64/);
});

test('desktop release metadata stays synchronized after native extraction', () => {
  const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  const result = run('scripts/verify-release-version-sync.mjs', [
    '--version', version,
  ]);
  assert.equal(result.status, 0, result.stderr);
});

test('updater manifest carries the version release notes for the update prompt', (t) => {
  const release = nativeRelease(t, '1.0.3');
  const notes = path.join(release.temp, '1.0.3.md');
  fs.writeFileSync(notes, '系统优化 AI 对话界面与整体性能，让对话更清晰、交互更流畅。\n');
  assert.equal(collect(release, '1.0.3').status, 0);
  const generated = generate(release, '1.0.3', ['--notes-file', notes]);
  assert.equal(generated.status, 0, generated.stderr);
  assert.equal(
    JSON.parse(fs.readFileSync(release.out, 'utf8')).notes,
    '系统优化 AI 对话界面与整体性能，让对话更清晰、交互更流畅。',
  );
});

test('stages GitHub release assets in a flat directory', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'openbitfun-release-assets-'));
  const first = path.join(temp, 'updater', 'latest.json');
  const second = path.join(temp, 'manual', 'installer.exe');
  const out = path.join(temp, 'staged');
  fs.mkdirSync(path.dirname(first), { recursive: true });
  fs.mkdirSync(path.dirname(second), { recursive: true });
  fs.writeFileSync(first, 'manifest');
  fs.writeFileSync(second, 'installer');

  const result = run('scripts/stage-github-release-assets.mjs', [
    '--out-dir', out,
    first,
    second,
  ]);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(out, 'latest.json'), 'utf8'), 'manifest');
  assert.equal(fs.readFileSync(path.join(out, 'installer.exe'), 'utf8'), 'installer');
});

test('the download table and the updater point to the same signed, staged release', (t) => {
  const version = '2.0.0-beta.6';
  const release = nativeRelease(t, version);
  const tag = `v${version}`;
  const repo = 'GCWing/OpenBitFun';
  const base = `https://github.com/${repo}/releases/download/${tag}`;
  assert.equal(collect(release, version).status, 0);
  assert.equal(generate(release, version).status, 0);
  const manifest = JSON.parse(fs.readFileSync(release.out, 'utf8'));
  const selected = run('scripts/desktop-release-assets.mjs', [release.assets, version]);
  assert.equal(selected.status, 0, selected.stderr);
  const packages = selected.stdout.trim().split('\n');
  assert.equal(packages.length, 5);
  const installers = packages.flatMap((file) => [file, `${file}.sig`]);
  const nightlyFiles = run('scripts/desktop-release-assets.mjs', [release.assets, version, '--include-updaters']);
  assert.equal(nightlyFiles.status, 0, nightlyFiles.stderr);
  assert.equal(nightlyFiles.stdout.trim().split('\n').length, 7);
  const updaters = fs.readdirSync(release.updater).map((file) => path.join(release.updater, file));
  const cli = ['macos-arm64.tar.gz', 'macos-x64.tar.gz', 'windows-x64.zip', 'linux-x64.tar.gz', 'linux-arm64.tar.gz']
    .map((file) => `OpenBitFun-CLI-${version}-${file}`);
  const cliAssets = cli.flatMap((name) => {
    const archive = path.join(release.temp, name);
    writeSigned(archive, 'cli');
    writeSigned(`${archive}.sha256`, 'checksum');
    return [archive, `${archive}.sig`, `${archive}.sha256`, `${archive}.sha256.sig`];
  });
  const staged = path.join(release.temp, 'staged');
  const result = run('scripts/stage-github-release-assets.mjs', [
    '--out-dir', staged, ...updaters, ...installers, ...cliAssets, release.out,
  ]);
  assert.equal(result.status, 0, result.stderr);
  const assets = fs.readdirSync(staged);
  assert.doesNotMatch(assets.join('\n'), /nsh|relay/i);
  for (const { url } of [...Object.values(manifest.platforms), ...Object.values(manifest.manual_installers)]) {
    const name = path.basename(url);
    assert.ok(assets.includes(name), name);
    assert.ok(assets.includes(`${name}.sig`));
  }
  const options = { repo, tag, version, assets };
  const changelog = '## What\'s Changed\n\n* User-provided text and contributor links';
  const notes = releaseNotes({ ...options, body: changelog });
  assert.equal(releaseNotes({ ...options, body: notes }), notes);
  assert.ok(notes.indexOf('## Downloads') < notes.indexOf(changelog));
  assert.doesNotMatch(notes, /nsh|relay|\.app\.tar\.gz|\.sha256|\.sig|\.json/);
  assert.ok(notes.includes(`[Verify downloads](https://github.com/${repo}/blob/${tag}/docs/verify-downloads.md)`));
  assert.match(notes, /Apple silicon .*arm64/);
  assert.match(notes, /Intel/);
  assert.match(notes, /OpenBitFun-Mobile\/releases/);
  const downloads = [...notes.matchAll(/\]\((https:[^)]+\/releases\/download\/[^)]+)\)/g)].map((m) => m[1]);
  const expected = [...Object.values(manifest.manual_installers).map(({ url }) => url), ...cli.map((file) => `${base}/${file}`)];
  assert.deepEqual(downloads.sort(), expected.sort());
  assert.throws(() => releaseNotes({ ...options, assets: assets.filter((name) => name !== cli[2]) }),
    /Missing release download: .*windows-x64\.zip/);

  const manual = `## Downloads\r\n\r\n**macOS**\r\n\r\n| Old | [old](${base}/old.dmg) |\r\n\r\n---\r\n${changelog}`;
  assert.equal(releaseNotes({ ...options, body: manual }), notes);
  const nightly = releaseNotes({ ...options, tag: 'nightly', body: 'Test build' });
  assert.match(nightly, /\/releases\/download\/nightly\//);
  assert.doesNotMatch(nightly, /\/releases\/download\/v/);
});

test('partial releases link available files and keep custom notes while platforms arrive', () => {
  const options = { repo: 'example/OpenBitFun', version: '2.0.0', tag: 'v2.0.0', partial: true };
  const assets = ['OpenBitFun-Desktop-2.0.0-windows-x64.exe', 'OpenBitFun-CLI-2.0.0-macos-arm64.tar.gz'];
  const initial = '### Important\n\nKeep this.\n\n<!-- openbitfun-mobile-release -->\n[Mobile releases](https://example.test)';
  const body = releaseNotes({ ...options, assets, body: initial });
  assert.doesNotMatch(body, /Intel|linux|\.zip|\.dmg/);
  assert.equal(body.match(/Mobile releases/g).length, 1);
  assets.push('OpenBitFun-Desktop-2.0.0-macos-arm64.dmg');
  const updated = releaseNotes({ ...options, assets, body });
  assert.ok(updated.includes(initial));
  assert.equal(updated.match(/## Downloads/g).length, 1);
  assert.match(updated, /macos-arm64\.dmg/);
});

test('release staging rejects stray Relay assets and unrecognized private names', (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'openbitfun-unexpected-asset-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  for (const name of ['relay-image.json', 'openbitfun-relay-server-linux.tar.gz.sha256.sig', 'OpenBitFun-nsh_other.zip']) {
    const source = path.join(temp, name);
    fs.writeFileSync(source, 'unexpected');
    const result = run('scripts/stage-github-release-assets.mjs', ['--out-dir', path.join(temp, 'upload'), source]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Unexpected public asset name/);
  }
});

test('rejects duplicate GitHub release asset names before upload', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'openbitfun-release-duplicates-'));
  const first = path.join(temp, 'macos-x64', 'OpenBitFun.app.tar.gz.sig');
  const second = path.join(temp, 'macos-arm64', 'OpenBitFun.app.tar.gz.sig');
  const out = path.join(temp, 'staged');
  fs.mkdirSync(path.dirname(first), { recursive: true });
  fs.mkdirSync(path.dirname(second), { recursive: true });
  fs.writeFileSync(first, 'x64-signature');
  fs.writeFileSync(second, 'arm64-signature');

  const result = run('scripts/stage-github-release-assets.mjs', [
    '--out-dir', out,
    first,
    second,
  ]);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Duplicate release asset name OpenBitFun\.app\.tar\.gz\.sig/);
  assert.match(result.stderr, /macos-x64/);
  assert.match(result.stderr, /macos-arm64/);
});

for (const version of ['1.0.0-beta', '1.0.0-beta.3']) {
test(`${version} Linux CLI manifests keep signed assets on the versioned repository release`, (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'openbitfun-beta-linux-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const tag = `v${version}`;
  const assets = [];
  for (const target of ['linux-x64', 'linux-arm64']) {
    const name = `OpenBitFun-CLI-${version}-${target}.tar.gz`;
    for (const suffix of ['', '.sha256', '.sig', '.sha256.sig']) {
      const filename = path.join(temp, name + suffix);
      fs.writeFileSync(filename, `fixture ${name}${suffix}`);
      assets.push(filename);
    }
  }
  const out = path.join(temp, 'linux-binaries-v1.json');
  const result = run('scripts/generate-linux-binaries-manifest.mjs', [
    '--assets-dir', temp, '--version', version, '--tag', tag,
    '--repo', 'test-owner/OpenBitFun', '--out', out,
  ]);
  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(manifest.version, version);
  assert.equal(manifest.tag, tag);
  assert.deepEqual(Object.keys(manifest.platforms).sort(), ['linux-aarch64', 'linux-x86_64']);
  for (const platform of Object.values(manifest.platforms)) {
    assert.equal(platform.relay, undefined);
    const artifact = platform.cli;
    assert.equal(artifact.url, `https://github.com/test-owner/OpenBitFun/releases/download/${tag}/${artifact.filename}`);
    assert.equal(artifact.sha256Url, `${artifact.url}.sha256`);
    assert.equal(artifact.sigUrl, `${artifact.url}.sig`);
    assert.equal(artifact.sha256SigUrl, `${artifact.url}.sha256.sig`);
  }
  const staged = path.join(temp, 'staged');
  const staging = run('scripts/stage-github-release-assets.mjs', ['--out-dir', staged, ...assets, out]);
  assert.equal(staging.status, 0, staging.stderr);
  assert.deepEqual(fs.readdirSync(staged).sort(), [...assets, out].map((file) => path.basename(file)).sort());
  fs.unlinkSync(assets.find((file) => file.endsWith('.tar.gz')));
  const missing = run('scripts/generate-linux-binaries-manifest.mjs', [
    '--assets-dir', temp, '--version', version, '--tag', tag,
    '--repo', 'test-owner/OpenBitFun', '--out', out,
  ]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Required CLI release asset was not found/);
});

}

function run(script, args) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  });
}

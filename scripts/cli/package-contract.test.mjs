import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { makeReleaseArchives } from './release-fixture.mjs';
import { tmpdir } from 'node:os';
import test from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (relativePath) =>
  fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');

for (const packageScript of [
  'scripts/cli/package-unix.sh',
  'scripts/cli/package-windows.ps1',
]) {
  const content = read(packageScript);
  assert.match(content, /src[\\/]apps[\\/]cli[\\/]README\.md/);
  assert.match(content, /PROJECT-README\.md/);
  assert.match(content, /THIRD_PARTY_NOTICES\.md/);
  assert.match(content, /models-dev\.LICENSE\.txt/);
  assert.match(content, /models-dev\.provenance\.json/);
  assert.match(content, /extension-host/);
  assert.match(content, /resources[\\/]ext-host/);
  assert.match(content, /extension-host\.js/);
  assert.match(content, /stage-remote-desktop\.mjs/);
  assert.match(content, /stage-remote-desktop\.mjs[^\n]+--verify[^\n]+--probe/);
  assert.match(content, /openbitfun-rd-stream[\\/]viewer[\\/]index\.html/);
}

for (const workflow of [
  '.github/workflows/cli-package.yml',
  '.github/workflows/cli-package-manual.yml',
  '.github/workflows/linux-binaries.yml',
  '.github/workflows/nightly-artifacts.yml',
]) {
  const content = read(workflow);
  assert.match(content, /hashFiles\('src\/crates\/services\/remote-desktop-stream\/Cargo.toml'\) != '' && '-p openbitfun-rd-stream --features openbitfun-rd-stream\/media'/);
  assert.match(content, /oven-sh\/setup-bun@v2/);
  if (content.includes('build-shared-ui.mjs')) {
    const shared = read('scripts/ci/build-shared-ui.mjs');
    assert.match(shared, /extension-host/);
    assert.match(shared, /buildDesktopWebUiAsync/);
    continue;
  }
  assert.match(content, /plugin Host resources/);
  assert.match(content, /plugin-host:prepare|extension-host/);
  assert.match(content, /build-cli-web-ui\.mjs/);
}

for (const workflow of [
  '.github/workflows/cli-package.yml',
  '.github/workflows/cli-package-manual.yml',
]) {
  const content = read(workflow);
  assert.match(content, /target-feature=\+crt-static/);
  assert.match(content, /scripts\/cli\/test-install-unix\.sh/);
  assert.match(content, /scripts\/cli\/test-install-windows\.ps1/);
}

const releaseWorkflow = read('.github/workflows/cli-package.yml');
assert.match(read('scripts/cli/notify-homebrew.sh'), /primary_binary:\s*"openbitfun"/);
assert.doesNotMatch(releaseWorkflow, /deprecated_binary|deprecated:\s*true/);
assert.match(releaseWorkflow, /post-publication/i);
assert.doesNotMatch(releaseWorkflow, /Homebrew release gate/i);
assert.match(releaseWorkflow, /scripts\/cli\/prepare-release\.sh/);
assert.match(read('scripts/cli/prepare-release.sh'), /--require-signatures --require-remote-desktop/);
assert.match(releaseWorkflow, /scripts\/cli\/verify-release\.sh/);
assert.match(releaseWorkflow, /cli-binaries-v1\.json/);
assert.match(releaseWorkflow, /linux-binaries-v1\.json/);
assert.match(releaseWorkflow, /cli-release-assets\/OpenBitFun-CLI-\*/);
assert.match(releaseWorkflow, /generate-release-downloads\.mjs/);

const desktopReleaseWorkflow = read('.github/workflows/desktop-package.yml');
assert.match(desktopReleaseWorkflow, /uses: \.\/\.github\/workflows\/cli-package\.yml/);
assert.doesNotMatch(desktopReleaseWorkflow, /gh workflow run cli-package\.yml/);
assert.doesNotMatch(releaseWorkflow, /^  release:/m);
assert.match(releaseWorkflow, /scripts\/set-build-version\.mjs/);
assert.match(releaseWorkflow, /inputs\.prebuilt_web_ui_artifact/);

test('the staged CLI media unit includes all viewer files and notices and refuses a partial archive', t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'openbitfun CLI media '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stage = path.join(repoRoot, 'scripts/cli/stage-remote-desktop.mjs');
  const dest = path.join(root, 'resources/openbitfun-rd-stream');
  const binary = process.platform === 'win32' ? 'openbitfun-rd-stream.exe' : 'openbitfun-rd-stream';
  const run = source => spawnSync(process.execPath, [stage, source, dest], { encoding: 'utf8', windowsHide: true });
  const native = process.platform === 'linux' ? [binary, 'libglass_gst.so'] : [binary];
  for (const file of native) fs.writeFileSync(path.join(root, file), 'media');
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(run('--verify').status, 0);
  for (const file of ['viewer/audio-worklet.js', 'third-party/glass/LICENSE', 'third-party/glass/NOTICES.txt', ...native]) {
    fs.rmSync(path.join(dest, file));
    const failure = run('--verify');
    assert.notEqual(failure.status, 0);
    assert.ok(failure.stderr.includes(path.basename(file)), failure.stderr);
    assert.equal(run(root).status, 0);
  }
});

test('Jammy builders use isolated SPA headers while keeping the release ABI check', () => {
  for (const workflow of ['linux-binaries', 'cli-package-manual']) {
    const body = read(`.github/workflows/${workflow}.yml`);
    const headers = body.indexOf('bash scripts/ci/prepare-remote-desktop-linux.sh');
    assert.ok(body.indexOf('libpipewire-0.3-dev') > 0 && headers > body.indexOf('libpipewire-0.3-dev'));
    assert.ok(body.indexOf('-p openbitfun-rd-stream') > headers);
    assert.match(body, /stage-remote-desktop\.mjs --build-linux-gst/);
  }
  const linux = read('.github/workflows/linux-binaries.yml');
  assert.match(linux, /check-glibc-floor\.sh 2\.35 [^\n]+openbitfun-rd-stream/);
  assert.match(linux, /check-glibc-floor\.sh 2\.35 [^\n]+libglass_gst\.so/);
  const setup = read('scripts/ci/prepare-remote-desktop-linux.sh');
  assert.equal((setup.match(/digest=[0-9a-f]{64}/g) ?? []).length, 2);
  assert.ok(setup.indexOf('sha256sum --check') > 0 && setup.indexOf('sha256sum --check') < setup.indexOf('dpkg-deb'));
  assert.doesNotMatch(setup, /sudo|dpkg -i|LD_LIBRARY_PATH/);
});

// The release job inspects all archives on Linux, including the Windows ZIP.
test('release manifests bind every media file to its exact platform executable', {
  skip: process.platform === 'win32',
}, t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'openbitfun CLI release '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const version = '2.0.77';
  const expected = makeReleaseArchives(root, version);
  const generate = family => {
    const out = path.join(root, family + '.json');
    const result = spawnSync(process.execPath, [
      path.join(repoRoot, 'scripts/generate-' + family + '-binaries-manifest.mjs'),
      '--assets-dir', root, '--version', version, '--tag', 'release', '--repo', 'test/repo',
      '--require-signatures', '--require-remote-desktop', '--out', out,
    ], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(fs.readFileSync(out)).platforms;
  };
  const platforms = { ...generate('linux'), ...generate('cli') };
  for (const [key, release] of expected) assert.deepEqual(platforms[key].cli.remoteDesktop, release);

  const file = platforms['linux-aarch64'].cli.filename;
  const stem = file.replace(/\.tar\.gz$/, '');
  const notice = path.join(root, stem, 'resources/openbitfun-rd-stream/third-party/glass/LICENSE');
  fs.truncateSync(notice);
  execFileSync('tar', ['-czf', file, stem], { cwd: root, windowsHide: true });
  assert.throws(() => generate('linux'), /Missing CLI release file: .*LICENSE/);
});

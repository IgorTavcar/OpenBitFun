import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  defaultRemoteDesktopDir,
  ensureRemoteDesktop,
  installMoonlightWeb,
  installSunshine,
  MOONLIGHT_WEB_ASSETS,
  MOONLIGHT_WEB_VERSION,
  remoteDesktopTargetDir,
  SUNSHINE_ASSETS,
  SUNSHINE_VERSION,
  targetTripleToPlatformArch,
} from './install-remote-desktop.mjs';

test('pinned Sunshine and Moonlight-Web assets cover all 6 desktop targets with valid SHA-256 digests', () => {
  const targets = [
    'darwin-arm64',
    'darwin-x64',
    'win32-x64',
    'win32-arm64',
    'linux-x64',
    'linux-arm64',
  ];
  for (const key of targets) {
    assert.ok(SUNSHINE_ASSETS[key], `missing Sunshine asset for ${key}`);
    assert.match(SUNSHINE_ASSETS[key].sha256, /^[0-9a-f]{64}$/, `invalid Sunshine sha256 for ${key}`);
    assert.ok(MOONLIGHT_WEB_ASSETS[key], `missing Moonlight-Web asset for ${key}`);
    assert.match(
      MOONLIGHT_WEB_ASSETS[key].sha256,
      /^[0-9a-f]{64}$/,
      `invalid Moonlight-Web sha256 for ${key}`,
    );
  }
});

test('ensureRemoteDesktop skips in CI postinstall, when opted out, or on unsupported platforms', async () => {
  let called = 0;
  const noop = async () => {
    called += 1;
    return { installed: true };
  };

  const optedOut = await ensureRemoteDesktop({
    env: { OPENBITFUN_SKIP_REMOTE_DESKTOP_INSTALL: '1' },
    postinstall: true,
    installSunshineFn: noop,
    installMoonlightWebFn: noop,
  });
  assert.deepEqual(optedOut, { skipped: true, reason: 'env' });

  const ciSkip = await ensureRemoteDesktop({
    env: { CI: 'true' },
    postinstall: true,
    installSunshineFn: noop,
    installMoonlightWebFn: noop,
  });
  assert.deepEqual(ciSkip, { skipped: true, reason: 'ci' });

  const unsupported = await ensureRemoteDesktop({
    env: {},
    platform: 'freebsd',
    arch: 'x64',
    postinstall: true,
    installSunshineFn: noop,
    installMoonlightWebFn: noop,
  });
  assert.deepEqual(unsupported, { skipped: true, reason: 'unsupported-platform' });
  assert.equal(called, 0);
});

test('installSunshine and installMoonlightWeb reuse matching installed versions without downloading', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'openbitfun-rd-test-'));
  try {
    const sunshineBin = path.join(dir, 'sunshine', 'Sunshine.app', 'Contents', 'MacOS', 'Sunshine');
    mkdirSync(path.dirname(sunshineBin), { recursive: true });
    writeFileSync(sunshineBin, 'fake-sunshine');
    writeFileSync(path.join(dir, 'sunshine', '.version'), `${SUNSHINE_VERSION}\n`);

    const mlBin = path.join(dir, 'moonlight-web', 'web-server');
    mkdirSync(path.dirname(mlBin), { recursive: true });
    writeFileSync(mlBin, 'fake-moonlight');
    writeFileSync(path.join(dir, 'moonlight-web', '.version'), `${MOONLIGHT_WEB_VERSION}\n`);

    const failDownload = async () => {
      throw new Error('should not download');
    };

    const s = await installSunshine({
      dir,
      platform: 'darwin',
      arch: 'arm64',
      downloadFn: failDownload,
    });
    assert.equal(s.installed, false);
    assert.equal(s.binary, sunshineBin);

    const m = await installMoonlightWeb({
      dir,
      platform: 'darwin',
      arch: 'arm64',
      downloadFn: failDownload,
    });
    assert.equal(m.installed, false);
    assert.equal(m.binary, mlBin);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('installSunshine rejects SHA-256 checksum mismatches before touching install dir', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'openbitfun-rd-badsha-'));
  try {
    await assert.rejects(
      () =>
        installSunshine({
          dir,
          platform: 'linux',
          arch: 'x64',
          downloadFn: async (_url, file) => writeFileSync(file, 'corrupted-payload'),
        }),
      /Checksum mismatch/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('targetTripleToPlatformArch and remoteDesktopTargetDir map all release triples and isolate cross-targets', async () => {
  assert.deepEqual(targetTripleToPlatformArch('aarch64-apple-darwin'), { platform: 'darwin', arch: 'arm64' });
  assert.deepEqual(targetTripleToPlatformArch('x86_64-apple-darwin'), { platform: 'darwin', arch: 'x64' });
  assert.deepEqual(targetTripleToPlatformArch('x86_64-pc-windows-msvc'), { platform: 'win32', arch: 'x64' });
  assert.deepEqual(targetTripleToPlatformArch('aarch64-pc-windows-msvc'), { platform: 'win32', arch: 'arm64' });
  assert.deepEqual(targetTripleToPlatformArch('x86_64-unknown-linux-gnu'), { platform: 'linux', arch: 'x64' });
  assert.deepEqual(targetTripleToPlatformArch('aarch64-unknown-linux-gnu'), { platform: 'linux', arch: 'arm64' });
  assert.throws(() => targetTripleToPlatformArch('riscv64-unknown-none'), /Unsupported remote desktop target triple/);

  const hostDir = remoteDesktopTargetDir({
    target: 'aarch64-apple-darwin',
    env: {},
    hostPlatform: 'darwin',
    hostArch: 'arm64',
  });
  assert.equal(hostDir, defaultRemoteDesktopDir({}));

  const crossDir = remoteDesktopTargetDir({
    target: 'x86_64-apple-darwin',
    env: {},
    hostPlatform: 'darwin',
    hostArch: 'arm64',
  });
  assert.match(crossDir, /remote-desktop-targets[\\/]darwin-x64$/);

  const seen = [];
  await ensureRemoteDesktop({
    target: 'x86_64-pc-windows-msvc',
    env: {},
    installSunshineFn: async (opts) => {
      seen.push(['sunshine', opts.platform, opts.arch]);
      return { installed: false };
    },
    installMoonlightWebFn: async (opts) => {
      seen.push(['moonlight', opts.platform, opts.arch]);
      return { installed: false };
    },
  });
  assert.deepEqual(seen, [
    ['sunshine', 'win32', 'x64'],
    ['moonlight', 'win32', 'x64'],
  ]);
});

#!/usr/bin/env node
// Installs pinned portable binaries of Sunshine (host) and Moonlight-Web (viewer)
// built from the OpenBitFun fork CI releases (`GPL-3.0-only`, separate sidecar
// processes so OpenBitFun itself stays MIT-clean with zero GPL linkage).
//
// Archives are verified against the SHA-256 digests pinned below, not against a
// checksum downloaded from the same location.
//
// Usage:
//   node scripts/ci/install-remote-desktop.mjs [--dir <dir>] [--target <rust-triple>] [--force] [--only sunshine|moonlight-web]
//   node scripts/ci/install-remote-desktop.mjs --ensure [--dir <dir>] [--target <rust-triple>] [--only sunshine|moonlight-web]
//   node scripts/ci/install-remote-desktop.mjs --postinstall [--dir <dir>]
//
// `--ensure` skips downloading when the pinned version and executable are already
// present under `<dir>/{sunshine,moonlight-web}`. `--postinstall` adds CI and
// opt-out guards (`OPENBITFUN_SKIP_REMOTE_DESKTOP_INSTALL=1`) for `pnpm install`.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SUNSHINE_REPO = 'bobleer/Sunshine';
export const SUNSHINE_VERSION = 'v2026.914.233613-obf.3';

export const MOONLIGHT_WEB_REPO = 'bobleer/moonlight-web-stream';
export const MOONLIGHT_WEB_VERSION = 'v3.1.0-obf.4';

export const SUNSHINE_ASSETS = {
  'darwin-arm64': {
    asset: 'sunshine-darwin-arm64.tar.gz',
    sha256: 'd68b16ed4555156205fcc7a0c6a7449ae35ee54e3bc71e819a8dc1e645c651ab',
    kind: 'tar.gz',
  },
  'darwin-x64': {
    asset: 'sunshine-darwin-x64.tar.gz',
    sha256: '08ca66fafc0d76446d6f1e1ee0182b826dc62dd41cc7a0ecd6b9ee390afa4797',
    kind: 'tar.gz',
  },
  'win32-x64': {
    asset: 'sunshine-win32-x64.zip',
    sha256: '71a7bd4e80200cfed303fa01dd5f55d41c3744736cb417e4662986208cc607fd',
    kind: 'zip',
  },
  'win32-arm64': {
    asset: 'sunshine-win32-arm64.zip',
    sha256: '30b25125a777135252d26ac0bab2fa5314fb8acad569e98cfd57f62f1d16d08d',
    kind: 'zip',
  },
  'linux-x64': {
    asset: 'sunshine-linux-x64.AppImage',
    sha256: '090bc2438f85504d8ecd54228d750d34354f58417680e52e1603d4bacc510425',
    kind: 'appimage',
  },
  'linux-arm64': {
    asset: 'sunshine-linux-arm64.AppImage',
    sha256: '9077a2582ba07ca24f1aee94b97d4cb21ed7d43fa33890d184b53d5530a5f30f',
    kind: 'appimage',
  },
};

export const MOONLIGHT_WEB_ASSETS = {
  'darwin-arm64': {
    asset: 'moonlight-web-aarch64-apple-darwin.tar.gz',
    sha256: '6161c1a7d082dc4cf09d9707b4e20ff9d9f4a1af79e591abefe033298bf8cc3a',
    kind: 'tar.gz',
  },
  'darwin-x64': {
    asset: 'moonlight-web-x86_64-apple-darwin.tar.gz',
    sha256: 'a7a519da0a0bcf337b46b902f28c39c97c50bcc1b5bc50f87139b20ed25e4e90',
    kind: 'tar.gz',
  },
  'win32-x64': {
    asset: 'moonlight-web-x86_64-pc-windows-gnu.zip',
    sha256: 'd88a99d8052c012deb3ca332dfcb710acd18f12c886aa77f5e9ae0f8c8b47d8f',
    kind: 'zip',
  },
  'win32-arm64': {
    asset: 'moonlight-web-x86_64-pc-windows-gnu.zip',
    sha256: 'd88a99d8052c012deb3ca332dfcb710acd18f12c886aa77f5e9ae0f8c8b47d8f',
    kind: 'zip',
  },
  'linux-x64': {
    asset: 'moonlight-web-x86_64-unknown-linux-musl.tar.gz',
    sha256: 'c1902cc48dc9d4bcf6fe8ecb96d2703aa0e716b63c0f9c65101dacb37a0549af',
    kind: 'tar.gz',
  },
  'linux-arm64': {
    asset: 'moonlight-web-aarch64-unknown-linux-musl.tar.gz',
    sha256: 'b7cf53163f1c4099f1d9590bc75e13ca647391ddb8bda8daee4cfa5018bd59a9',
    kind: 'tar.gz',
  },
};

export function targetTripleToPlatformArch(target) {
  const normalized = String(target ?? '').trim();
  if (!normalized) return null;
  const platform = normalized.includes('apple-darwin')
    ? 'darwin'
    : normalized.includes('windows')
      ? 'win32'
      : normalized.includes('linux')
        ? 'linux'
        : null;
  const arch = normalized.startsWith('aarch64-') || normalized.startsWith('arm64-')
    ? 'arm64'
    : normalized.startsWith('x86_64-')
      ? 'x64'
      : null;
  if (!platform || !arch) {
    throw new Error(`Unsupported remote desktop target triple: ${normalized}`);
  }
  return { platform, arch };
}

export function defaultRemoteDesktopDir(env = process.env) {
  const override = String(env.OPENBITFUN_REMOTE_DESKTOP_DIR ?? '').trim();
  return override || path.join(homedir(), '.openbitfun', 'remote-desktop');
}

export function remoteDesktopTargetDir({
  target = null,
  platform = null,
  arch = null,
  env = process.env,
  hostPlatform = process.platform,
  hostArch = process.arch,
} = {}) {
  const override = String(env.OPENBITFUN_REMOTE_DESKTOP_DIR ?? '').trim();
  if (override) return override;
  const resolved = target
    ? targetTripleToPlatformArch(target)
    : { platform: platform ?? hostPlatform, arch: arch ?? hostArch };
  if (resolved.platform === hostPlatform && resolved.arch === hostArch) {
    return defaultRemoteDesktopDir(env);
  }
  return path.join(homedir(), '.openbitfun', 'remote-desktop-targets', `${resolved.platform}-${resolved.arch}`);
}

export function sunshineAsset(platform = process.platform, arch = process.arch) {
  const entry = SUNSHINE_ASSETS[`${platform}-${arch}`];
  if (!entry) {
    throw new Error(`No pinned Sunshine ${SUNSHINE_VERSION} build for ${platform}-${arch}`);
  }
  return {
    ...entry,
    version: SUNSHINE_VERSION,
    url: `https://github.com/${SUNSHINE_REPO}/releases/download/${SUNSHINE_VERSION}/${entry.asset}`,
  };
}

export function moonlightWebAsset(platform = process.platform, arch = process.arch) {
  const entry = MOONLIGHT_WEB_ASSETS[`${platform}-${arch}`];
  if (!entry) {
    throw new Error(`No pinned Moonlight-Web ${MOONLIGHT_WEB_VERSION} build for ${platform}-${arch}`);
  }
  return {
    ...entry,
    version: MOONLIGHT_WEB_VERSION,
    url: `https://github.com/${MOONLIGHT_WEB_REPO}/releases/download/${MOONLIGHT_WEB_VERSION}/${entry.asset}`,
  };
}

export function sunshineBinaryCandidates(componentDir, platform = process.platform) {
  if (platform === 'darwin') {
    return [
      path.join(componentDir, 'Sunshine.app', 'Contents', 'MacOS', 'Sunshine'),
      path.join(componentDir, 'Sunshine.app', 'Contents', 'MacOS', 'sunshine'),
      path.join(componentDir, 'sunshine'),
    ];
  }
  if (platform === 'win32') {
    return [
      path.join(componentDir, 'Sunshine', 'sunshine.exe'),
      path.join(componentDir, 'sunshine.exe'),
    ];
  }
  return [
    path.join(componentDir, 'sunshine.AppImage'),
    path.join(componentDir, 'sunshine'),
  ];
}

export function moonlightWebBinaryCandidates(componentDir, platform = process.platform) {
  const binName = platform === 'win32' ? 'web-server.exe' : 'web-server';
  return [
    path.join(componentDir, binName),
    path.join(componentDir, 'package', binName),
  ];
}

export function findInstalledBinary(componentDir, candidates) {
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function readInstalledVersion(componentDir) {
  const marker = path.join(componentDir, '.version');
  if (!existsSync(marker)) return null;
  try {
    return readFileSync(marker, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

async function download(url, label, attempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(90_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      console.warn(
        `[install-remote-desktop] ${label} download attempt ${attempt}/${attempts} failed: ${error.message}`,
      );
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 3000));
      }
    }
  }
  throw new Error(`Could not download ${url}: ${lastError?.message}`);
}

function verifySha256(bytes, expectedSha256, asset) {
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expectedSha256) {
    throw new Error(`Checksum mismatch for ${asset}: expected ${expectedSha256}, got ${actual}`);
  }
}

function moveDirectory(from, to) {
  try {
    renameSync(from, to);
  } catch (error) {
    if (!['EXDEV', 'EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) throw error;
    cpSync(from, to, { recursive: true, dereference: false, verbatimSymlinks: true });
  }
}

function extractArchive(archivePath, kind, destDir, platform = process.platform) {
  if (kind === 'tar.gz') {
    execFileSync('tar', ['-xzf', archivePath, '-C', destDir], {
      stdio: 'inherit',
      windowsHide: true,
    });
    return;
  }
  if (kind === 'zip') {
    try {
      // Windows 10/11 ships bsdtar (`tar.exe`), which extracts `.zip` directly.
      execFileSync('tar', ['-xf', archivePath, '-C', destDir], {
        stdio: 'inherit',
        windowsHide: true,
      });
      return;
    } catch (tarError) {
      if (platform !== 'win32') throw tarError;
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
        ],
        { stdio: 'inherit', windowsHide: true },
      );
      return;
    }
  }
  throw new Error(`Unsupported archive kind: ${kind}`);
}

function clearMacQuarantine(targetPath, platform = process.platform) {
  if (platform !== 'darwin') return;
  try {
    execFileSync('xattr', ['-dr', 'com.apple.quarantine', targetPath], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch {
    // Attribute is absent or xattr is unavailable; safe to ignore.
  }
}

export async function installSunshine({
  dir = defaultRemoteDesktopDir(),
  platform = process.platform,
  arch = process.arch,
  force = false,
  downloadFn = download,
} = {}) {
  const componentDir = path.join(dir, 'sunshine');
  const existingBin = findInstalledBinary(componentDir, sunshineBinaryCandidates(componentDir, platform));
  if (!force && existingBin && readInstalledVersion(componentDir) === SUNSHINE_VERSION) {
    console.log(`[install-remote-desktop] Using existing Sunshine ${SUNSHINE_VERSION} (${existingBin})`);
    return { binary: existingBin, version: SUNSHINE_VERSION, installed: false };
  }

  const { asset, sha256, kind, url } = sunshineAsset(platform, arch);
  console.log(`[install-remote-desktop] Installing Sunshine ${SUNSHINE_VERSION} (${asset}) into ${componentDir}`);
  const bytes = await downloadFn(url, 'Sunshine');
  verifySha256(bytes, sha256, asset);

  const work = mkdtempSync(path.join(tmpdir(), 'openbitfun-sunshine-'));
  try {
    const stage = path.join(work, 'stage');
    mkdirSync(stage, { recursive: true });
    if (kind === 'appimage') {
      const target = path.join(stage, 'sunshine.AppImage');
      writeFileSync(target, bytes);
      chmodSync(target, 0o755);
    } else {
      const archive = path.join(work, asset);
      writeFileSync(archive, bytes);
      extractArchive(archive, kind, stage, platform);
    }

    const stagedBin = findInstalledBinary(stage, sunshineBinaryCandidates(stage, platform));
    if (!stagedBin) {
      throw new Error(`${asset} did not contain a recognizable Sunshine executable`);
    }
    if (platform !== 'win32') {
      try {
        chmodSync(stagedBin, 0o755);
      } catch {
        // Ignore non-fatal chmod issues.
      }
    }
    writeFileSync(path.join(stage, '.version'), `${SUNSHINE_VERSION}\n`);

    rmSync(componentDir, { recursive: true, force: true });
    mkdirSync(path.dirname(componentDir), { recursive: true });
    moveDirectory(stage, componentDir);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  clearMacQuarantine(componentDir, platform);
  const installedBin = findInstalledBinary(componentDir, sunshineBinaryCandidates(componentDir, platform));
  console.log(`[install-remote-desktop] Installed Sunshine ${SUNSHINE_VERSION} (${installedBin})`);
  return { binary: installedBin, version: SUNSHINE_VERSION, installed: true };
}

export async function installMoonlightWeb({
  dir = defaultRemoteDesktopDir(),
  platform = process.platform,
  arch = process.arch,
  force = false,
  downloadFn = download,
} = {}) {
  const componentDir = path.join(dir, 'moonlight-web');
  const existingBin = findInstalledBinary(
    componentDir,
    moonlightWebBinaryCandidates(componentDir, platform),
  );
  if (!force && existingBin && readInstalledVersion(componentDir) === MOONLIGHT_WEB_VERSION) {
    console.log(
      `[install-remote-desktop] Using existing Moonlight-Web ${MOONLIGHT_WEB_VERSION} (${existingBin})`,
    );
    return { binary: existingBin, version: MOONLIGHT_WEB_VERSION, installed: false };
  }

  const { asset, sha256, kind, url } = moonlightWebAsset(platform, arch);
  console.log(
    `[install-remote-desktop] Installing Moonlight-Web ${MOONLIGHT_WEB_VERSION} (${asset}) into ${componentDir}`,
  );
  const bytes = await downloadFn(url, 'Moonlight-Web');
  verifySha256(bytes, sha256, asset);

  const work = mkdtempSync(path.join(tmpdir(), 'openbitfun-moonlight-web-'));
  try {
    const extractDir = path.join(work, 'extract');
    mkdirSync(extractDir, { recursive: true });
    const archive = path.join(work, asset);
    writeFileSync(archive, bytes);
    extractArchive(archive, kind, extractDir, platform);

    const packageDir = path.join(extractDir, 'package');
    const stage = existsSync(packageDir) ? packageDir : extractDir;
    const stagedBin = findInstalledBinary(stage, moonlightWebBinaryCandidates(stage, platform));
    if (!stagedBin) {
      throw new Error(`${asset} did not contain web-server binary`);
    }
    if (!existsSync(path.join(stage, 'static'))) {
      throw new Error(`${asset} did not contain static/ web assets`);
    }
    if (platform !== 'win32') {
      try {
        chmodSync(stagedBin, 0o755);
      } catch {
        // Ignore non-fatal chmod issues.
      }
    }
    writeFileSync(path.join(stage, '.version'), `${MOONLIGHT_WEB_VERSION}\n`);

    rmSync(componentDir, { recursive: true, force: true });
    mkdirSync(path.dirname(componentDir), { recursive: true });
    moveDirectory(stage, componentDir);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  clearMacQuarantine(componentDir, platform);
  const installedBin = findInstalledBinary(
    componentDir,
    moonlightWebBinaryCandidates(componentDir, platform),
  );
  console.log(`[install-remote-desktop] Installed Moonlight-Web ${MOONLIGHT_WEB_VERSION} (${installedBin})`);
  return { binary: installedBin, version: MOONLIGHT_WEB_VERSION, installed: true };
}

export async function ensureRemoteDesktop({
  dir,
  target = null,
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  postinstall = false,
  force = false,
  only = null,
  installSunshineFn = installSunshine,
  installMoonlightWebFn = installMoonlightWeb,
} = {}) {
  const resolvedTarget = target ? targetTripleToPlatformArch(target) : null;
  const effectivePlatform = resolvedTarget?.platform ?? platform;
  const effectiveArch = resolvedTarget?.arch ?? arch;
  const installDir = dir ?? remoteDesktopTargetDir({
    platform: effectivePlatform,
    arch: effectiveArch,
    env,
  });
  if (env.OPENBITFUN_SKIP_REMOTE_DESKTOP_INSTALL === '1') {
    console.log(
      '[install-remote-desktop] Skipping remote desktop binaries (OPENBITFUN_SKIP_REMOTE_DESKTOP_INSTALL=1).',
    );
    return { skipped: true, reason: 'env' };
  }
  if (postinstall && env.CI) {
    console.log(
      '[install-remote-desktop] Skipping remote desktop downloads in CI postinstall (run "pnpm run remote-desktop:install" when needed).',
    );
    return { skipped: true, reason: 'ci' };
  }

  const key = `${effectivePlatform}-${effectiveArch}`;
  const wantSunshine = !only || only === 'sunshine';
  const wantMoonlight = !only || only === 'moonlight-web';

  if (postinstall && (!SUNSHINE_ASSETS[key] || !MOONLIGHT_WEB_ASSETS[key])) {
    console.warn(
      `[install-remote-desktop] No pinned remote desktop binaries for ${key}; skipping.`,
    );
    return { skipped: true, reason: 'unsupported-platform' };
  }

  const result = { dir: installDir };
  try {
    if (wantSunshine) {
      result.sunshine = await installSunshineFn({
        dir: installDir,
        platform: effectivePlatform,
        arch: effectiveArch,
        force,
      });
    }
    if (wantMoonlight) {
      result.moonlightWeb = await installMoonlightWebFn({
        dir: installDir,
        platform: effectivePlatform,
        arch: effectiveArch,
        force,
      });
    }
    return result;
  } catch (error) {
    if (postinstall && env.OPENBITFUN_REQUIRE_REMOTE_DESKTOP_INSTALL !== '1') {
      console.warn(
        `[install-remote-desktop] Warning: ${error.message}\n` +
          '[install-remote-desktop] Continuing pnpm install. Run "pnpm run remote-desktop:install" to retry, or set OPENBITFUN_SKIP_REMOTE_DESKTOP_INSTALL=1 to silence.',
      );
      return { skipped: true, reason: 'download-failed', error: error.message };
    }
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const dirIndex = args.indexOf('--dir');
  const dir = dirIndex >= 0 ? path.resolve(args[dirIndex + 1]) : undefined;
  const targetIndex = args.indexOf('--target');
  const target = targetIndex >= 0 ? args[targetIndex + 1] : null;
  const onlyIndex = args.indexOf('--only');
  const only = onlyIndex >= 0 ? args[onlyIndex + 1] : null;
  if (only && only !== 'sunshine' && only !== 'moonlight-web') {
    console.error(`[install-remote-desktop] Unknown --only component: ${only}`);
    process.exit(1);
  }
  const postinstall = args.includes('--postinstall');
  const force = args.includes('--force');
  ensureRemoteDesktop({ ...(dir ? { dir } : {}), ...(target ? { target } : {}), postinstall, force, only }).catch((error) => {
    console.error(`[install-remote-desktop] ${error.message}`);
    process.exitCode = 1;
  });
}
